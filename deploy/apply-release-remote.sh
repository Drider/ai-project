#!/usr/bin/env bash
set -euo pipefail

release_sha="${1:?release SHA is required}"
if [[ ! "$release_sha" =~ ^[A-Fa-f0-9]{7,64}$ ]]; then
  printf 'Invalid release SHA.\n' >&2
  exit 2
fi

root=/opt/gde
stage="$root/deploy-staging/$release_sha"
systemctl_bin="$(command -v systemctl)"
if ! sudo -n -l "$systemctl_bin" restart gde-monitoring-control.service >/dev/null 2>&1; then
  printf 'Deployment user cannot restart gde-monitoring-control.service. Run the VPS bootstrap first.\n' >&2
  exit 1
fi
if ! sudo -n -l /usr/local/sbin/gde-configure-log-storage >/dev/null 2>&1; then
  printf 'Deployment user cannot configure bounded journald storage. Run the VPS bootstrap first.\n' >&2
  exit 1
fi
backup=""
mkdir -p "$root/control-state/releases" "$root/monitoring-managed" "$root/control-state"
chmod 0700 "$root/control-state" "$root/control-state/releases"
if [[ ! -d "$stage" || ! -f "$stage/compose.yml" || ! -d "$stage/monitoring" || ! -f "$stage/.env" ]]; then
  printf 'The staged release is incomplete.\n' >&2
  exit 2
fi
exec 9>"$root/monitoring-control.lock"
if ! flock -w 300 9; then
  printf 'Monitoring control lock is busy.\n' >&2
  exit 1
fi

backup="$(mktemp -d "$root/control-state/releases/$release_sha.XXXXXX")"
chmod 0700 "$backup"
backup_ready=0
rollback_release() {
  status=$?
  if (( status == 0 )) || (( backup_ready == 0 )); then
    exit "$status"
  fi
  set +e
  printf 'Release failed; restoring the previous application revision.\n' >&2
  if [[ -f "$root/compose.yml" ]]; then
    /usr/bin/docker compose -f "$root/compose.yml" rm --force --stop loki alloy >/dev/null 2>&1 || true
  fi
  for item in compose.yml compose.build.yml monitoring .env control/controller.py control-state/controller.env; do
    if [[ -e "$backup/$item" ]]; then
      rm -rf "$root/$item"
      mkdir -p "$(dirname "$root/$item")"
      cp -a "$backup/$item" "$root/$item"
    elif [[ "$item" == compose.build.yml || "$item" == control/controller.py || "$item" == control-state/controller.env ]]; then
      rm -f "$root/$item"
    fi
  done
  chmod 0600 "$root/.env" "$root/control-state/controller.env" 2>/dev/null
  if command -v systemctl >/dev/null 2>&1; then
    sudo -n "$systemctl_bin" restart gde-monitoring-control.service >/dev/null 2>&1
  fi
  if [[ -f "$root/compose.yml" && -f "$root/monitoring-managed/compose.observer-managed.yml" ]]; then
    cd "$root"
    /usr/bin/docker compose -f compose.yml -f monitoring-managed/compose.observer-managed.yml up -d --wait --wait-timeout 180 >/dev/null 2>&1
  fi
  exit "$status"
}
trap rollback_release EXIT

for item in compose.yml compose.build.yml monitoring .env control/controller.py control-state/controller.env; do
  if [[ -e "$root/$item" ]]; then
    mkdir -p "$(dirname "$backup/$item")"
    cp -a "$root/$item" "$backup/$item"
  fi
done
backup_ready=1

control_token=""
if [[ -f "$root/control-state/controller.env" ]]; then
  control_token="$(sed -n 's/^OBSERVER_CONTROL_TOKEN=//p' "$root/control-state/controller.env" | head -n 1)"
fi
if [[ ! "$control_token" =~ ^[A-Fa-f0-9]{64}$ ]]; then
  control_token="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
fi

install -o deploy -g deploy -m 0644 "$stage/compose.yml" "$root/compose.yml"
for relative_path in monitoring-managed/prometheus.yml monitoring-managed/grafana/dashboards/observer-managed.json monitoring-managed/compose.observer-managed.yml; do
  if [[ ! -e "$root/$relative_path" ]]; then
  mkdir -p "$root/monitoring-managed/grafana/dashboards"
    install -o deploy -g deploy -m 0644 "$stage/$relative_path" "$root/$relative_path"
  fi
done
rm -rf "$root/monitoring.next"
mkdir -m 0755 "$root/monitoring.next"
cp -a "$stage/monitoring/." "$root/monitoring.next/"
rm -rf "$root/monitoring.previous"
if [[ -d "$root/monitoring" ]]; then mv "$root/monitoring" "$root/monitoring.previous"; fi
mv "$root/monitoring.next" "$root/monitoring"
chown -R deploy:deploy "$root/monitoring"
chmod -R a+rX "$root/monitoring"
install -o deploy -g deploy -m 0644 "$stage/compose.build.yml" "$root/compose.build.yml"
install -d -o deploy -g docker -m 0750 "$root/control"
install -o deploy -g deploy -m 0644 "$stage/control/controller.py" "$root/control/controller.py"
printf 'OBSERVER_CONTROL_TOKEN=%s\n' "$control_token" > "$root/control-state/controller.env.next"
chown deploy:deploy "$root/control-state/controller.env.next"
chmod 0600 "$root/control-state/controller.env.next"
mv "$root/control-state/controller.env.next" "$root/control-state/controller.env"
cat "$stage/.env" > "$root/.env.next"
printf "OBSERVER_CONTROL_TOKEN='%s'\n" "$control_token" >> "$root/.env.next"
chown deploy:deploy "$root/.env.next"
chmod 0600 "$root/.env.next"
mv "$root/.env.next" "$root/.env"

cd "$root"
sudo -n /usr/local/sbin/gde-configure-log-storage
/usr/bin/docker compose -f compose.yml -f monitoring-managed/compose.observer-managed.yml config --quiet
/usr/bin/docker compose -f compose.yml -f monitoring-managed/compose.observer-managed.yml pull
/usr/bin/docker compose -f compose.yml -f monitoring-managed/compose.observer-managed.yml up -d --wait --wait-timeout 180
sudo -n "$systemctl_bin" restart gde-monitoring-control.service

domain="$(python3 - "$root/.env" <<'PY'
import pathlib
import re
import sys

for line in pathlib.Path(sys.argv[1]).read_text(encoding="utf-8").splitlines():
    if line.startswith("DOMAIN="):
        value = line.split("=", 1)[1].strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
            value = value[1:-1]
        if re.fullmatch(r"[A-Za-z0-9.-]{1,253}", value) and ".." not in value:
            print(value)
            raise SystemExit(0)
raise SystemExit(1)
PY
)"
health_deadline=$((SECONDS + 180))
healthy=0
while (( SECONDS < health_deadline )); do
  response="$(curl --silent --fail --max-time 5 "https://$domain/api/health" 2>/dev/null || true)"
  if printf '%s' "$response" | EXPECTED_SHA="$release_sha" python3 -c 'import json,os,sys; sys.exit(0 if json.load(sys.stdin).get("sha")==os.environ["EXPECTED_SHA"] else 1)' 2>/dev/null; then
    healthy=1
    break
  fi
  sleep 3
done
if (( healthy == 0 )); then
  printf 'New release did not pass the public health check.\n' >&2
  exit 1
fi

rm -rf "$root/monitoring.previous"
rm -rf "$root/deploy-staging/$release_sha"
trap - EXIT
printf 'Release %s passed health checks. Previous revision is saved in %s.\n' "$release_sha" "$backup"
