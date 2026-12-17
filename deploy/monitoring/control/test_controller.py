import copy
import importlib.util
import json
import pathlib
import types
import unittest
from unittest import mock

MODULE_PATH = pathlib.Path(__file__).with_name("controller.py")
SPEC = importlib.util.spec_from_file_location("gde_monitoring_control", MODULE_PATH)
controller = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(controller)


class ControllerArtifactTests(unittest.TestCase):
    def setUp(self):
        self.active_files = {name: pathlib.Path("deploy", name).read_text(encoding="utf-8") for name in controller.FILES}
        self.config = controller.parse_active_config(self.active_files)

    def make_job(self, config=None, files=None, base_revision=None):
        payload = {
            "config": copy.deepcopy(self.config if config is None else config),
            "files": controller.render_files(self.config if config is None else config) if files is None else files,
        }
        revision = controller.digest(self.active_files) if base_revision is None else base_revision
        job = {"kind": "monitoring_config", "baseRevision": revision, "payload": payload}
        job["artifactHash"] = controller.digest({"kind": job["kind"], "baseRevision": revision, "payload": payload})
        return job

    def test_controller_renderer_matches_seed_release_and_hash_contract(self):
        self.assertEqual(controller.render_files(self.config), self.active_files)
        self.assertEqual(controller.digest(self.active_files), "39b007d564a535b694cd0901f86d154816e7bfc0c0df763363279a0ba771b261")

    def test_accepts_structured_config_and_rejects_modified_file_content(self):
        config = copy.deepcopy(self.config)
        config["scrapeIntervalSeconds"] = 60
        config["dashboardPanels"].append({"title": "Ошибки модели", "metric": "model_errors_24h"})
        job = self.make_job(config)
        expected, current = controller.verify_artifact(job, self.active_files)
        self.assertEqual(expected, job["payload"]["files"])
        self.assertEqual(current, self.config)

        tampered_files = dict(job["payload"]["files"])
        tampered_files["monitoring-managed/prometheus.yml"] = tampered_files["monitoring-managed/prometheus.yml"].replace("api:3000", "attacker.example:443")
        tampered = self.make_job(config, tampered_files)
        with self.assertRaisesRegex(controller.ControlError, "artifact_policy_mismatch"):
            controller.verify_artifact(tampered, self.active_files)

    def test_rejects_stale_base_revision_and_forged_hash(self):
        job = self.make_job(base_revision="stale-revision")
        job["artifactHash"] = "0" * 64
        with self.assertRaisesRegex(controller.ControlError, "artifact_hash_mismatch"):
            controller.verify_artifact(job, self.active_files)
        job["artifactHash"] = controller.digest({"kind": job["kind"], "baseRevision": job["baseRevision"], "payload": job["payload"]})
        with self.assertRaisesRegex(controller.ControlError, "base_revision_conflict"):
            controller.verify_artifact(job, self.active_files)

    def test_rejects_unmanaged_targets_services_and_resource_escalation(self):
        for invalid in (
            {**self.config, "targets": ["attacker.example:443"]},
            {**self.config, "resources": {**self.config["resources"], "api": {"memoryMB": 512, "cpus": 1}}},
            {**self.config, "resources": {**self.config["resources"], "prometheus": {"memoryMB": 9000, "cpus": 1}}},
            {**self.config, "dashboardPanels": [{"title": "bad", "metric": "up or vector(1)"}]},
        ):
            with self.subTest(config=invalid), self.assertRaises(controller.ControlError):
                controller.render_files(invalid)

    def test_effective_override_contains_only_fixed_fields(self):
        rendered = controller.render_files(self.config)["monitoring-managed/compose.observer-managed.yml"]
        self.assertNotIn("image:", rendered)
        self.assertNotIn("volumes:", rendered)
        self.assertNotIn("privileged:", rendered)
        self.assertIn("--storage.tsdb.retention.time=15d", rendered)

    def test_deployment_artifact_is_bound_to_fixed_services_and_current_revision(self):
        payload = copy.deepcopy(controller.DEPLOYMENT_PAYLOAD)
        job = {"kind": "deploy", "baseRevision": controller.digest(self.active_files), "payload": payload}
        job["artifactHash"] = controller.digest({"kind": job["kind"], "baseRevision": job["baseRevision"], "payload": payload})
        self.assertEqual(controller.verify_artifact(job, self.active_files), (None, None))
        payload["services"].append("api")
        job["artifactHash"] = controller.digest({"kind": job["kind"], "baseRevision": job["baseRevision"], "payload": payload})
        with self.assertRaisesRegex(controller.ControlError, "deployment_policy_mismatch"):
            controller.verify_artifact(job, self.active_files)

    def test_deployment_validation_uses_fixed_manifest_validator(self):
        payload = copy.deepcopy(controller.DEPLOYMENT_PAYLOAD)
        job = {"kind": "deploy", "baseRevision": controller.digest(self.active_files), "payload": payload}
        job["artifactHash"] = controller.digest({"kind": job["kind"], "baseRevision": job["baseRevision"], "payload": payload})
        effective = {"services": {name: {} for name in controller.DEPLOY_SERVICES}}
        with mock.patch.object(controller, "MANAGED", pathlib.Path("deploy/monitoring-managed")), \
             mock.patch.object(controller, "validate_deployment_manifest", return_value=effective) as validate:
            self.assertEqual(controller.validate_artifact(job, self.active_files), (None, effective))
        validate.assert_called_once_with()

    def test_parses_fixed_compose_status_and_rejects_unknown_services(self):
        status = controller.parse_compose_ps('\n'.join([
            json.dumps({"ID": "a" * 12, "Service": "prometheus", "State": "running"}),
            json.dumps({"ID": "b" * 12, "Service": "grafana", "State": "running"}),
        ]))
        self.assertEqual(status, {"prometheus": ["running"], "grafana": ["running"]})
        with self.assertRaisesRegex(controller.ControlError, "compose_status_invalid"):
            controller.parse_compose_ps(json.dumps({"ID": "c" * 12, "Service": "api", "State": "running"}))

    def test_installs_absent_stack_then_verifies_health_without_touching_data_volumes(self):
        health = {"prometheus": "healthy", "scrapeTargets": 4, "grafana": "healthy", "datasource": "healthy"}
        with mock.patch.object(controller, "validate_deployment_manifest"), \
             mock.patch.object(controller, "deployment_status", return_value={}), \
             mock.patch.object(controller.Path, "read_text", return_value="MemAvailable: 4096000 kB"), \
             mock.patch.object(controller.shutil, "disk_usage", return_value=types.SimpleNamespace(free=3 * 1024**3)), \
             mock.patch.object(controller, "run_command") as command, \
             mock.patch.object(controller, "verify_stack", return_value=health):
            state, result = controller.deploy_monitoring_stack("a" * 64, self.active_files)
        self.assertEqual(state, "succeeded")
        self.assertEqual(result["deployment"], "installed")
        self.assertTrue(result["verified"])
        command_names = [next((item for item in call.args[0] if item in ("pull", "up", "rm")), "") for call in command.call_args_list]
        self.assertEqual(command_names, ["pull", "up"])

    def test_failed_initial_install_removes_only_the_three_new_service_containers(self):
        with mock.patch.object(controller, "validate_deployment_manifest"), \
             mock.patch.object(controller, "deployment_status", side_effect=[{}, {}]), \
             mock.patch.object(controller.Path, "read_text", return_value="MemAvailable: 4096000 kB"), \
             mock.patch.object(controller.shutil, "disk_usage", return_value=types.SimpleNamespace(free=3 * 1024**3)), \
             mock.patch.object(controller, "run_command") as command:
            def execute(args, **_kwargs):
                if "up" in args:
                    raise controller.ControlError("health_check_failed")
                return ""
            command.side_effect = execute
            state, result = controller.deploy_monitoring_stack("a" * 64, self.active_files)
        self.assertEqual(state, "rolled_back")
        self.assertTrue(result["rollbackVerified"])
        self.assertTrue(result["dataVolumesPreserved"])
        rm = next(call.args[0] for call in command.call_args_list if "rm" in call.args[0])
        self.assertEqual(rm[-3:], list(controller.DEPLOY_SERVICES))

    def test_partial_stack_is_reported_without_running_compose_changes(self):
        with mock.patch.object(controller, "validate_deployment_manifest"), \
             mock.patch.object(controller, "deployment_status", return_value={"prometheus": ["running"]}), \
             mock.patch.object(controller, "run_command") as command:
            with self.assertRaisesRegex(controller.ControlError, "monitoring_stack_partial_state"):
                controller.deploy_monitoring_stack("a" * 64, self.active_files)
        command.assert_not_called()


if __name__ == "__main__":
    unittest.main()
