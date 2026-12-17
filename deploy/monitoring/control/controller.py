#!/usr/bin/env python3
"""Restricted, durable executor for owner-confirmed monitoring changes."""

import fcntl
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(os.environ.get("GDE_ROOT", "/opt/gde"))
MANAGED = ROOT / "monitoring-managed"
CONTROL_DIR = ROOT / "control-state"
DB_PATH = CONTROL_DIR / "control-jobs.sqlite3"
LOCK_PATH = ROOT / "monitoring-control.lock"
OBSERVER_URL = os.environ.get("OBSERVER_CONTROL_URL", "http://127.0.0.1:3100")
CONTROL_TOKEN = os.environ.get("OBSERVER_CONTROL_TOKEN", "")
EXECUTOR_ID = os.environ.get("OBSERVER_CONTROL_EXECUTOR_ID", "gde-vps-control")
COMPOSE = ["/usr/bin/docker", "compose", "--project-directory", str(ROOT), "--env-file", str(ROOT / ".env"), "-f", str(ROOT / "compose.yml"), "-f", str(ROOT / "monitoring-managed/compose.observer-managed.yml")]
IMAGE_PROMETHEUS = "prom/prometheus:v3.10.0"
SERVICES = ("prometheus", "grafana", "node-exporter", "observer")
DEPLOY_SERVICES = ("prometheus", "grafana", "node-exporter")
DEPLOYMENT_PAYLOAD = {
    "schemaVersion": 1,
    "services": ["prometheus", "grafana", "node-exporter"],
    "images": {
        "prometheus": "prom/prometheus:v3.10.0",
        "grafana": "grafana/grafana:12.4.0",
        "node-exporter": "prom/node-exporter:v1.10.2",
    },
}
MUTABLE_KEYS = {"mem_limit", "cpus"}
METRICS = {
    "host_cpu_percent": ("Host CPU usage", "percent", '100 * (1 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m])))'),
    "host_memory_percent": ("Host memory usage", "percent", "100 * (1 - node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)"),
    "disk_free_bytes": ("Filesystem free space", "bytes", 'node_filesystem_avail_bytes{mountpoint="/host",fstype!~"tmpfs|overlay"}'),
    "scrape_targets_up": ("Scrape targets", "short", "up"),
    "model_calls_24h": ("Model calls · 24h", "short", "sum by (model, operation, outcome) (increase(gde_llm_calls_total[24h]))"),
    "model_errors_24h": ("Model errors · 24h", "short", 'sum by (model, operation) (increase(gde_llm_calls_total{outcome="error"}[24h]))'),
}
FILES = {
    "monitoring-managed/prometheus.yml": "global:\n  scrape_interval: {interval}s\n  evaluation_interval: {interval}s\n\nscrape_configs:\n  - job_name: prometheus\n    static_configs:\n      - targets: [prometheus:9090]\n  - job_name: node\n    static_configs:\n      - targets: [node-exporter:9100]\n  - job_name: api\n    metrics_path: /metrics\n    static_configs:\n      - targets: [api:3000]\n  - job_name: monitoring\n    metrics_path: /metrics\n    static_configs:\n      - targets: [observer:3100]\n",
    "monitoring-managed/grafana/dashboards/observer-managed.json": None,
    "monitoring-managed/compose.observer-managed.yml": None,
}


class ControlError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def log_event(event, **fields):
    record = {"component": "monitoring-control", "event": event,
              "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), **fields}
    print(json.dumps(record, separators=(",", ":"), ensure_ascii=False), file=sys.stderr, flush=True)


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


def dashboard_json(config):
    panels = []
    for index, panel in enumerate(config["dashboardPanels"]):
        title, unit, query = METRICS[panel["metric"]]
        panels.append({
            "datasource": {"type": "prometheus", "uid": "prometheus"},
            "fieldConfig": {"defaults": {"unit": unit}, "overrides": []},
            "gridPos": {"h": 8, "w": 12, "x": (index % 2) * 12, "y": (index // 2) * 8},
            "id": index + 1,
            "targets": [{"expr": query, "legendFormat": title, "refId": "A"}],
            "title": panel["title"].strip(),
            "type": "timeseries",
        })
    dashboard = {"annotations": {"list": []}, "editable": False, "graphTooltip": 0, "panels": panels,
                 "refresh": "30s", "schemaVersion": 39, "tags": ["observer", "managed"],
                 "time": {"from": "now-24h", "to": "now"}, "title": "Observer managed metrics",
                 "uid": "observer-managed", "version": 1}
    return json.dumps(dashboard, ensure_ascii=False, indent=2) + "\n"


def compose_override(config):
    resources = config["resources"]
    p, g, n, o = (resources[name] for name in SERVICES)
    return ("services:\n  prometheus:\n    command:\n"
            "      - --config.file=/etc/prometheus/managed/prometheus.yml\n"
            "      - --storage.tsdb.path=/prometheus\n"
            f"      - --storage.tsdb.retention.time={config['retentionDays']}d\n"
            f"      - --storage.tsdb.retention.size={config['retentionSizeGB']}GB\n"
            "      - --web.enable-lifecycle\n"
            f"    mem_limit: {p['memoryMB']}m\n    cpus: {p['cpus']:.2f}\n"
            f"  grafana:\n    mem_limit: {g['memoryMB']}m\n    cpus: {g['cpus']:.2f}\n"
            f"  node-exporter:\n    mem_limit: {n['memoryMB']}m\n    cpus: {n['cpus']:.2f}\n"
            f"  observer:\n    mem_limit: {o['memoryMB']}m\n    cpus: {o['cpus']:.2f}\n")


def validate_config(config):
    if not isinstance(config, dict) or set(config) != {"scrapeIntervalSeconds", "retentionDays", "retentionSizeGB", "resources", "dashboardPanels"}:
        raise ControlError("invalid_config_shape")
    for name, low, high in (("scrapeIntervalSeconds", 15, 300), ("retentionDays", 1, 30), ("retentionSizeGB", 1, 10)):
        value = config[name]
        if type(value) is not int or not low <= value <= high:
            raise ControlError("config_value_out_of_range")
    if not isinstance(config["resources"], dict) or set(config["resources"]) != set(SERVICES):
        raise ControlError("invalid_resources")
    bounds = {"prometheus": (256, 4096, 25, 400), "grafana": (256, 4096, 25, 400),
              "node-exporter": (32, 512, 5, 100), "observer": (128, 2048, 10, 200)}
    for service in SERVICES:
        resource = config["resources"][service]
        if not isinstance(resource, dict) or set(resource) != {"memoryMB", "cpus"}:
            raise ControlError("invalid_resources")
        min_mem, max_mem, min_cpu, max_cpu = bounds[service]
        memory, cpus = resource["memoryMB"], resource["cpus"]
        if type(memory) is not int or not min_mem <= memory <= max_mem or type(cpus) not in (int, float) or not min_cpu / 100 <= cpus <= max_cpu / 100 or abs(round(cpus * 100) - cpus * 100) > 1e-8:
            raise ControlError("resource_limit_out_of_range")
    panels = config["dashboardPanels"]
    if not isinstance(panels, list) or len(panels) > 12:
        raise ControlError("invalid_dashboard_panels")
    for panel in panels:
        if not isinstance(panel, dict) or set(panel) != {"title", "metric"}:
            raise ControlError("invalid_dashboard_panel")
        title, metric = panel["title"], panel["metric"]
        if not isinstance(title, str) or not 1 <= len(title) <= 80 or any(ord(char) < 32 or ord(char) == 127 for char in title) or metric not in METRICS:
            raise ControlError("invalid_dashboard_panel")
    return config


def render_files(config):
    validate_config(config)
    interval = config["scrapeIntervalSeconds"]
    return {
        "monitoring-managed/prometheus.yml": FILES["monitoring-managed/prometheus.yml"].format(interval=interval),
        "monitoring-managed/grafana/dashboards/observer-managed.json": dashboard_json(config),
        "monitoring-managed/compose.observer-managed.yml": compose_override(config),
    }


def safe_path(relative):
    if relative not in FILES:
        raise ControlError("managed_path_forbidden")
    target = ROOT / relative
    current = ROOT
    for part in Path(relative).parts:
        current = current / part
        if current.is_symlink():
            raise ControlError("managed_path_unsafe")
    return target


def read_active_files():
    output = {}
    for relative in FILES:
        path = safe_path(relative)
        if not path.is_file() or path.stat().st_size > 256 * 1024:
            raise ControlError("managed_config_missing_or_large")
        output[relative] = path.read_text(encoding="utf-8")
    return output


def parse_active_config(files):
    prometheus = files["monitoring-managed/prometheus.yml"]
    compose = files["monitoring-managed/compose.observer-managed.yml"]
    interval_match = re.search(r"^  scrape_interval: (\d+)s$", prometheus, re.M)
    evaluation_match = re.search(r"^  evaluation_interval: (\d+)s$", prometheus, re.M)
    retention_match = re.search(r"^      - --storage\.tsdb\.retention\.time=(\d+)d$", compose, re.M)
    size_match = re.search(r"^      - --storage\.tsdb\.retention\.size=(\d+)GB$", compose, re.M)
    if not all((interval_match, evaluation_match, retention_match, size_match)):
        raise ControlError("managed_config_drift")
    interval, evaluation = int(interval_match.group(1)), int(evaluation_match.group(1))
    if interval != evaluation:
        raise ControlError("managed_config_drift")
    resources = {}
    for service in SERVICES:
        match = re.search(rf"^  {re.escape(service)}:\n(?P<body>(?:(?!^  [a-z-]+:\n).)*?)^    mem_limit: (\d+)m\n    cpus: ([0-9]+\.[0-9]{{2}})$", compose, re.M | re.S)
        if not match:
            raise ControlError("managed_config_drift")
        resources[service] = {"memoryMB": int(match.group(2)), "cpus": float(match.group(3))}
    try:
        dashboard = json.loads(files["monitoring-managed/grafana/dashboards/observer-managed.json"])
        panels = []
        for panel in dashboard["panels"]:
            expr = panel["targets"][0]["expr"]
            metric = next((name for name, (_, _, query) in METRICS.items() if query == expr), None)
            if metric is None:
                raise ControlError("managed_config_drift")
            panels.append({"title": panel["title"], "metric": metric})
    except ControlError:
        raise
    except Exception as error:
        raise ControlError("managed_config_drift") from error
    config = {"scrapeIntervalSeconds": interval, "retentionDays": int(retention_match.group(1)),
              "retentionSizeGB": int(size_match.group(1)), "resources": resources, "dashboardPanels": panels}
    expected = render_files(config)
    if expected != files:
        raise ControlError("managed_config_policy_mismatch")
    return config


def run_command(args, timeout=180, input_text=None):
    try:
        result = subprocess.run(args, cwd=ROOT, text=True, input=input_text, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=timeout, check=False)
    except subprocess.TimeoutExpired as error:
        raise ControlError("command_timeout") from error
    except OSError as error:
        raise ControlError("command_unavailable") from error
    if result.returncode != 0:
        raise ControlError("command_failed")
    return result.stdout.strip()


def compose_json(override):
    output = run_command(COMPOSE + ["-f", str(override), "config", "--format", "json"], timeout=30)
    try:
        return json.loads(output)
    except ValueError as error:
        raise ControlError("compose_config_invalid") from error


def validate_compose_change(candidate_override):
    current = compose_json(ROOT / "monitoring-managed/compose.observer-managed.yml")
    proposed = compose_json(candidate_override)
    if set(current.get("services", {})) != set(proposed.get("services", {})) or current.get("volumes") != proposed.get("volumes"):
        raise ControlError("compose_service_or_volume_drift")
    if {key: value for key, value in current.items() if key not in ("services", "volumes")} != {key: value for key, value in proposed.items() if key not in ("services", "volumes")}:
        raise ControlError("compose_topology_change_forbidden")
    for service, before in current["services"].items():
        after = proposed["services"][service]
        allowed = set(MUTABLE_KEYS) | ({"command"} if service == "prometheus" else set()) if service in SERVICES else set()
        old_fixed = {key: value for key, value in before.items() if key not in allowed}
        new_fixed = {key: value for key, value in after.items() if key not in allowed}
        if old_fixed != new_fixed:
            raise ControlError("compose_service_change_forbidden")
    for service, image in (("prometheus", IMAGE_PROMETHEUS), ("grafana", "grafana/grafana:12.4.0"), ("node-exporter", "prom/node-exporter:v1.10.2")):
        if proposed["services"][service].get("image") != image:
            raise ControlError("compose_image_change_forbidden")
    return proposed


def verify_artifact(job, active_files):
    if job.get("kind") == "deploy":
        payload = job.get("payload")
        expected_hash = digest({"kind": job["kind"], "baseRevision": job["baseRevision"], "payload": payload})
        if expected_hash != job.get("artifactHash"):
            raise ControlError("artifact_hash_mismatch")
        if digest(active_files) != job.get("baseRevision"):
            raise ControlError("base_revision_conflict")
        if payload != DEPLOYMENT_PAYLOAD:
            raise ControlError("deployment_policy_mismatch")
        parse_active_config(active_files)
        return None, None
    if job.get("kind") != "monitoring_config" or not isinstance(job.get("payload"), dict):
        raise ControlError("unsupported_change_kind")
    payload = job["payload"]
    if set(payload) != {"config", "files"}:
        raise ControlError("invalid_artifact")
    expected_hash = digest({"kind": job["kind"], "baseRevision": job["baseRevision"], "payload": payload})
    if expected_hash != job.get("artifactHash"):
        raise ControlError("artifact_hash_mismatch")
    active_revision = digest(active_files)
    if active_revision != job.get("baseRevision"):
        raise ControlError("base_revision_conflict")
    expected_files = render_files(payload["config"])
    if payload["files"] != expected_files:
        raise ControlError("artifact_policy_mismatch")
    current_config = parse_active_config(active_files)
    if set(expected_files) != set(FILES):
        raise ControlError("managed_path_forbidden")
    return expected_files, current_config


def validate_artifact(job, active_files):
    expected_files, current_config = verify_artifact(job, active_files)
    if job.get("kind") == "deploy":
        return None, validate_deployment_manifest()
    payload = job["payload"]
    with tempfile.TemporaryDirectory(prefix="gde-control-check-", dir=MANAGED) as temp:
        temp_root = Path(temp)
        override = temp_root / "compose.observer-managed.yml"
        override.write_text(expected_files["monitoring-managed/compose.observer-managed.yml"], encoding="utf-8")
        effective = validate_compose_change(override)
        if payload["config"]["resources"] != current_config["resources"]:
            total_memory = sum(item["memoryMB"] for item in payload["config"]["resources"].values())
            total_cpu = sum(item["cpus"] for item in payload["config"]["resources"].values())
            host_memory = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / (1024 * 1024)
            host_cpu = os.cpu_count() or 1
            old_memory = sum(item["memoryMB"] for item in current_config["resources"].values())
            old_cpu = sum(item["cpus"] for item in current_config["resources"].values())
            if total_memory > max(old_memory, host_memory * 0.85) or total_cpu > max(old_cpu, host_cpu * 0.95):
                raise ControlError("host_resource_preflight_failed")
        if payload["config"]["retentionSizeGB"] != current_config["retentionSizeGB"] and shutil.disk_usage("/var/lib/docker").free < 512 * 1024 * 1024:
            raise ControlError("host_disk_preflight_failed")
        prom = temp_root / "prometheus.yml"
        prom.write_text(expected_files["monitoring-managed/prometheus.yml"], encoding="utf-8")
        run_command(["/usr/bin/docker", "run", "--rm", "--network=none", "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m",
                     "-v", f"{prom}:/etc/prometheus/prometheus.yml:ro", "--entrypoint", "/bin/promtool", IMAGE_PROMETHEUS,
                     "check", "config", "/etc/prometheus/prometheus.yml"], timeout=60)
        run_command(COMPOSE[:-2] + ["-f", str(override), "config", "--quiet"], timeout=30)
    return expected_files, effective


def parse_compose_ps(output):
    if not output.strip():
        return {}
    try:
        decoded = json.loads(output)
        rows = decoded if isinstance(decoded, list) else [decoded]
    except ValueError:
        try:
            rows = [json.loads(line) for line in output.splitlines() if line.strip()]
        except ValueError as error:
            raise ControlError("compose_status_invalid") from error
    statuses = {}
    for row in rows:
        if not isinstance(row, dict) or row.get("Service") not in DEPLOY_SERVICES:
            raise ControlError("compose_status_invalid")
        state = row.get("State")
        container_id = row.get("ID")
        if not isinstance(state, str) or not isinstance(container_id, str) or not re.fullmatch(r"[A-Fa-f0-9]{12,64}", container_id):
            raise ControlError("compose_status_invalid")
        statuses.setdefault(row["Service"], []).append(state.lower())
    return statuses


def validate_deployment_manifest():
    run_command(COMPOSE + ["config", "--quiet"], timeout=30)
    effective = compose_json(ROOT / "monitoring-managed/compose.observer-managed.yml")
    services = effective.get("services", {})
    expected_images = DEPLOYMENT_PAYLOAD["images"]
    for service, image in expected_images.items():
        current = services.get(service)
        if not isinstance(current, dict) or current.get("image") != image:
            raise ControlError("deployment_image_policy_mismatch")
    prometheus = services["prometheus"]
    if "/etc/prometheus/managed/prometheus.yml" not in prometheus.get("command", []):
        raise ControlError("deployment_config_mount_mismatch")
    for service, data_volume, target in (("prometheus", "prometheus-data", "/prometheus"), ("grafana", "grafana-data", "/var/lib/grafana")):
        mounts = services[service].get("volumes", [])
        if not any(item.get("type") == "volume" and item.get("source") == data_volume and item.get("target") == target for item in mounts):
            raise ControlError("deployment_data_volume_mismatch")
    return effective


def deployment_status():
    output = run_command(COMPOSE + ["ps", "--all", "--format", "json", *DEPLOY_SERVICES], timeout=20)
    return parse_compose_ps(output)


def deploy_monitoring_stack(artifact_hash, active_files):
    validate_deployment_manifest()
    status = deployment_status()
    if not status:
        before_state = "absent"
    elif set(status) == set(DEPLOY_SERVICES) and all(len(states) == 1 and states[0].startswith("running") for states in status.values()):
        health = verify_stack()
        return "succeeded", {"activeRevision": digest(active_files), "artifactHash": artifact_hash,
                              "deployment": "already_healthy", "health": health, "verified": True}
    else:
        raise ControlError("monitoring_stack_partial_state")

    available_memory = 0
    try:
        for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
            if line.startswith("MemAvailable:"):
                available_memory = int(line.split()[1]) * 1024
                break
    except (OSError, ValueError, IndexError):
        raise ControlError("host_memory_preflight_unavailable")
    if available_memory < 1536 * 1024 * 1024 or shutil.disk_usage(ROOT).free < 2 * 1024 * 1024 * 1024:
        raise ControlError("host_capacity_preflight_failed")

    try:
        run_command(COMPOSE + ["pull", *DEPLOY_SERVICES], timeout=600)
        run_command(COMPOSE + ["up", "-d", "--wait", "--wait-timeout", "180", "--no-deps", *DEPLOY_SERVICES], timeout=220)
        health = verify_stack()
        return "succeeded", {"activeRevision": digest(active_files), "artifactHash": artifact_hash,
                              "deployment": "installed", "health": health, "verified": True}
    except Exception as error:
        code = error.code if isinstance(error, ControlError) else "deployment_failed"
        try:
            if before_state == "absent":
                run_command(COMPOSE + ["rm", "--force", "--stop", *DEPLOY_SERVICES], timeout=60)
                if deployment_status():
                    raise ControlError("deployment_cleanup_incomplete")
                return "rolled_back", {"code": code, "rolledBack": True, "rollbackVerified": True,
                                        "dataVolumesPreserved": True}
        except Exception as rollback_error:
            rollback_code = rollback_error.code if isinstance(rollback_error, ControlError) else "deployment_cleanup_failed"
            return "failed", {"code": code, "rolledBack": True, "rollbackVerified": False,
                              "rollbackError": rollback_code, "dataVolumesPreserved": True}
        return "failed", {"code": code, "rolledBack": False, "rollbackVerified": False,
                          "dataVolumesPreserved": True}


def atomic_write(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists() and path.is_symlink():
        raise ControlError("managed_path_unsafe")
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.chmod(temporary, 0o644)
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def write_files(files):
    for relative, content in files.items():
        atomic_write(safe_path(relative), content)


def init_db():
    MANAGED.mkdir(parents=True, exist_ok=True)
    CONTROL_DIR.mkdir(parents=True, exist_ok=True)
    os.chmod(CONTROL_DIR, 0o700)
    db = sqlite3.connect(DB_PATH, timeout=5)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("CREATE TABLE IF NOT EXISTS jobs(job_id TEXT PRIMARY KEY, artifact_hash TEXT NOT NULL, state TEXT NOT NULL, snapshot_json TEXT, result_json TEXT, updated_at TEXT NOT NULL)")
    db.commit()
    return db


def api_request(path, method="GET", body=None):
    if not CONTROL_TOKEN or len(CONTROL_TOKEN) < 32:
        raise ControlError("control_token_missing")
    data = None if body is None else json.dumps(body, separators=(",", ":")).encode("utf-8")
    request = urllib.request.Request(OBSERVER_URL + path, data=data, method=method,
                                     headers={"Authorization": f"Bearer {CONTROL_TOKEN}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=5) as response:
            return json.loads(response.read(256 * 1024).decode("utf-8"))
    except urllib.error.HTTPError as error:
        raise ControlError(f"observer_api_http_{error.code}") from error
    except (OSError, ValueError) as error:
        raise ControlError("observer_api_unavailable") from error


def wait_http(url, expected, timeout=120, authorization=None):
    deadline = time.monotonic() + timeout
    last_error = "health_check_failed"
    while time.monotonic() < deadline:
        try:
            headers = {} if authorization is None else {"Authorization": authorization}
            request = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(request, timeout=3) as response:
                body = json.loads(response.read(512 * 1024).decode("utf-8"))
            if expected(body):
                return body
        except Exception as error:
            last_error = type(error).__name__
        time.sleep(3)
    raise ControlError(last_error)


def verify_stack():
    targets = wait_http("http://127.0.0.1:9090/api/v1/targets", lambda body: body.get("status") == "success" and
                        all(any(target.get("labels", {}).get("job") == job and target.get("health") == "up"
                                for target in body.get("data", {}).get("activeTargets", []))
                            for job in ("prometheus", "node", "api", "monitoring")), timeout=150)
    grafana = wait_http("http://127.0.0.1:3030/api/health", lambda body: body.get("database") == "ok", timeout=120)
    user = run_command(COMPOSE + ["exec", "-T", "grafana", "printenv", "GF_SECURITY_ADMIN_USER"], timeout=10)
    password = run_command(COMPOSE + ["exec", "-T", "grafana", "printenv", "GF_SECURITY_ADMIN_PASSWORD"], timeout=10)
    token = __import__("base64").b64encode(f"{user}:{password}".encode()).decode()
    datasource = wait_http("http://127.0.0.1:3030/api/datasources/uid/prometheus/health", lambda body: body.get("status") == "OK", timeout=60,
                          authorization=f"Basic {token}")
    return {"prometheus": "healthy", "scrapeTargets": 4, "grafana": "healthy", "datasource": "healthy",
            "targetSnapshotAt": targets.get("data", {}).get("activeTargets", [{}])[0].get("lastScrape"),
            "grafanaVersion": grafana.get("version"), "datasourceStatus": datasource.get("status")}


def db_get(db, job_id):
    row = db.execute("SELECT artifact_hash,state,snapshot_json,result_json FROM jobs WHERE job_id=?", (job_id,)).fetchone()
    return row


def db_save(db, job_id, artifact_hash, state, snapshot=None, result=None):
    db.execute("INSERT INTO jobs(job_id,artifact_hash,state,snapshot_json,result_json,updated_at) VALUES(?,?,?,?,?,?) "
               "ON CONFLICT(job_id) DO UPDATE SET state=excluded.state,snapshot_json=COALESCE(excluded.snapshot_json,jobs.snapshot_json),result_json=excluded.result_json,updated_at=excluded.updated_at",
               (job_id, artifact_hash, state, None if snapshot is None else json.dumps(snapshot, ensure_ascii=False),
                None if result is None else json.dumps(result, ensure_ascii=False), time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())))
    db.commit()


def complete_api(job_id, state, result):
    return api_request(f"/internal/control/jobs/{job_id}/complete", "POST", {"executorId": EXECUTOR_ID, "state": state, "result": result})


def recover_interrupted(db, job_id, artifact_hash):
    row = db_get(db, job_id)
    if not row or row[0] != artifact_hash:
        raise ControlError("controller_job_revision_conflict")
    if row[1] == "applying":
        snapshot = json.loads(row[2] or "{}")
        if snapshot.get("kind") == "deploy":
            result = {"code": "deployment_interrupted", "rollbackVerified": False,
                      "dataVolumesPreserved": True, "verified": False}
            db_save(db, job_id, artifact_hash, "failed", result=result)
            try:
                complete_api(job_id, "failed", result)
            except Exception:
                pass
            return "done"
        write_files(snapshot)
        run_command(COMPOSE + ["up", "-d", "--wait", "--wait-timeout", "180", "--no-deps", "prometheus", "grafana", "node-exporter", "observer"], timeout=220)
        verify_stack()
        result = {"code": "interrupted_apply_restored", "verified": True}
        db_save(db, job_id, artifact_hash, "rolled_back", result=result)
        try:
            complete_api(job_id, "rolled_back", result)
        except Exception as error:
            log_event("completion_callback_failed", job_id=job_id, error_type=type(error).__name__)
        return "done"
    if row[1] in ("succeeded", "rolled_back", "failed"):
        result = json.loads(row[3] or "{}")
        try:
            complete_api(job_id, row[1], result)
        except Exception as error:
            log_event("completion_callback_failed", job_id=job_id, error_type=type(error).__name__)
        return "done"
    return "new"


def process_job(db, job):
    job_id = job.get("id")
    if not isinstance(job_id, str) or not re.fullmatch(r"[0-9a-f-]{36}", job_id):
        raise ControlError("invalid_job_id")
    if job.get("state") == "queued":
        job = api_request(f"/internal/control/jobs/{job_id}/claim", "POST", {"executorId": EXECUTOR_ID}).get("job", {})
    elif job.get("state") != "running" or job.get("executorId") != EXECUTOR_ID:
        return
    if recover_interrupted(db, job_id, job.get("artifactHash", "")) == "done":
        return
    active = read_active_files()
    if job.get("kind") == "deploy":
        validate_artifact(job, active)
        db_save(db, job_id, job["artifactHash"], "applying", snapshot={"kind": "deploy"})
        final_state, result = deploy_monitoring_stack(job["artifactHash"], active)
        db_save(db, job_id, job["artifactHash"], final_state, result=result)
        try:
            complete_api(job_id, final_state, result)
        except Exception as error:
            log_event("completion_callback_failed", job_id=job_id, error_type=type(error).__name__)
        log_event("job_completed", job_id=job_id, kind="deploy", state=final_state)
        return
    files, _effective = validate_artifact(job, active)
    snapshot = active
    db_save(db, job_id, job["artifactHash"], "applying", snapshot=snapshot)
    try:
        write_files(files)
        active_revision = digest(files)
        atomic_write(CONTROL_DIR / "active.json", json.dumps({"revision": active_revision, "changeId": job_id}, separators=(",", ":")) + "\n")
        run_command(COMPOSE + ["up", "-d", "--wait", "--wait-timeout", "180", "--no-deps", "prometheus", "grafana", "node-exporter", "observer"], timeout=220)
        health = verify_stack()
        result = {"activeRevision": active_revision, "artifactHash": job["artifactHash"], "health": health, "verified": True}
        db_save(db, job_id, job["artifactHash"], "succeeded", result=result)
        final_state = "succeeded"
    except Exception as error:
        code = error.code if isinstance(error, ControlError) else "apply_failed"
        try:
            write_files(snapshot)
            atomic_write(CONTROL_DIR / "active.json", json.dumps({"revision": digest(snapshot), "rolledBackChangeId": job_id}, separators=(",", ":")) + "\n")
            run_command(COMPOSE + ["up", "-d", "--wait", "--wait-timeout", "180", "--no-deps", "prometheus", "grafana", "node-exporter", "observer"], timeout=220)
            verify_stack()
            result = {"code": code, "rolledBack": True, "rollbackVerified": True}
            db_save(db, job_id, job["artifactHash"], "rolled_back", result=result)
            final_state = "rolled_back"
        except Exception as rollback_error:
            rollback_code = rollback_error.code if isinstance(rollback_error, ControlError) else "rollback_failed"
            result = {"code": code, "rolledBack": True, "rollbackVerified": False, "rollbackError": rollback_code}
            db_save(db, job_id, job["artifactHash"], "failed", result=result)
            final_state = "failed"
    try:
        complete_api(job_id, final_state, result)
    except Exception as error:
        log_event("completion_callback_failed", job_id=job_id, error_type=type(error).__name__)
    log_event("job_completed", job_id=job_id, kind=job.get("kind"), state=final_state)


def fail_job(db, job, code, error_type):
    job_id = job.get("id")
    if not isinstance(job_id, str) or not re.fullmatch(r"[0-9a-f-]{36}", job_id):
        return
    existing = db_get(db, job_id)
    if existing and existing[1] in ("succeeded", "rolled_back", "failed"):
        return
    try:
        claimed = job if job.get("state") == "running" else api_request(f"/internal/control/jobs/{job_id}/claim", "POST", {"executorId": EXECUTOR_ID}).get("job", {})
        if claimed.get("state") != "running" or claimed.get("executorId") != EXECUTOR_ID:
            return
        result = {"code": code, "errorType": error_type, "verified": False, "rollbackVerified": False}
        db_save(db, job_id, claimed.get("artifactHash", ""), "failed", result=result)
        complete_api(job_id, "failed", result)
        log_event("job_failed", job_id=job_id, code=code, error_type=error_type)
    except Exception as callback_error:
        log_event("failure_callback_failed", job_id=job_id, error_type=type(callback_error).__name__)


def main():
    if not CONTROL_TOKEN or len(CONTROL_TOKEN) < 32:
        raise SystemExit("observer control token is missing")
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,80}", EXECUTOR_ID):
        raise SystemExit("observer control executor id is invalid")
    db = init_db()
    while True:
        try:
            response = api_request("/internal/control/jobs")
            jobs = response.get("jobs", [])
            for job in jobs:
                try:
                    with open(LOCK_PATH, "a", encoding="utf-8") as lock:
                        try:
                            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                        except BlockingIOError:
                            continue
                        process_job(db, job)
                except ControlError as error:
                    log_event("job_error", job_id=job.get("id"), code=error.code)
                    fail_job(db, job, error.code, type(error).__name__)
                except Exception as error:
                    log_event("job_unexpected_error", job_id=job.get("id"), error_type=type(error).__name__)
                    fail_job(db, job, "controller_unexpected_error", type(error).__name__)
        except Exception:
            log_event("poll_failed", error_type="control_api_unavailable")
        time.sleep(3)


if __name__ == "__main__":
    main()
