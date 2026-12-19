#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage: deploy/bootstrap-vps.sh root@VPS_HOST DOMAIN [ROOT_SSH_KEY]

Requires a local .env, a verified VPS host key in ~/.ssh/known_hosts, and the
GitHub Actions deploy key at ~/.ssh/gde-deploy-github-actions[.pub].
EOF
}

if (($# < 2 || $# > 3)); then
  usage
  exit 2
fi

ssh_host="$1"
domain="$2"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

if [[ ! "$ssh_host" =~ ^root@[A-Za-z0-9._:-]+$ ]]; then
  printf 'SSH host must be root@hostname or root@IPv4.\n' >&2
  exit 2
fi
if [[ ! "$domain" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || [[ "$domain" == *..* ]]; then
  printf 'DOMAIN must be a hostname without a scheme or path.\n' >&2
  exit 2
fi

env_source="$repo_root/.env"
if [[ ! -f "$env_source" ]]; then
  printf 'Missing %s. Copy .env.example to .env and fill in the required values.\n' "$env_source" >&2
  exit 2
fi
chmod 0600 "$env_source"

root_key="${3:-${BOOTSTRAP_SSH_KEY:-$HOME/.ssh/id_ed25519_beget}}"
deploy_key="${DEPLOY_SSH_KEY:-$HOME/.ssh/gde-deploy-github-actions}"
deploy_public_key="${DEPLOY_SSH_PUBLIC_KEY:-$deploy_key.pub}"
for key_path in "$root_key" "$deploy_key" "$deploy_public_key"; do
  if [[ ! -f "$key_path" ]]; then
    printf 'Required SSH key file is missing: %s\n' "$key_path" >&2
    exit 2
  fi
done

host_name="${ssh_host#root@}"
if ! ssh-keygen -F "$host_name" -f "$HOME/.ssh/known_hosts" >/dev/null 2>&1; then
  printf 'No verified host key for %s in ~/.ssh/known_hosts. Verify and add it before bootstrapping.\n' "$host_name" >&2
  exit 2
fi
if ! ssh-keygen -y -f "$root_key" >/dev/null 2>&1; then
  printf 'ROOT_SSH_KEY is not a readable private key.\n' >&2
  exit 2
fi

derived_deploy_key="$(ssh-keygen -y -f "$deploy_key" 2>/dev/null | awk '{print $1, $2}')"
declared_deploy_key="$(awk 'NF >= 2 {print $1, $2; exit}' "$deploy_public_key")"
if [[ -z "$derived_deploy_key" || "$derived_deploy_key" != "$declared_deploy_key" ]]; then
  printf 'The deploy public key does not match the private key used by GitHub Actions.\n' >&2
  exit 2
fi

git_sha="$(git -C "$repo_root" rev-parse HEAD)"
if [[ -n "$(git -C "$repo_root" status --porcelain --untracked-files=normal)" ]]; then
  printf 'Commit or discard local changes before bootstrapping; the deployed source must match commit %s.\n' "$git_sha" >&2
  exit 2
fi

temp_dir="$(mktemp -d /tmp/gde.XXXXXX)"
remote_dir="/tmp/gde-bootstrap-$$"
remote_created=0
deploy_ssh_options=()
ssh_options=(
  -i "$root_key"
  -o BatchMode=yes
  -o IdentitiesOnly=yes
  -o StrictHostKeyChecking=yes
  -o ConnectTimeout=15
  -o ControlMaster=auto
  -o ControlPersist=300
  -o ControlPath="$temp_dir/ssh-%C"
)

cleanup() {
  if ((remote_created)) && [[ -n "${remote_dir:-}" ]]; then
    ssh "${ssh_options[@]}" "$ssh_host" "rm -rf '$remote_dir'" >/dev/null 2>&1 || true
  fi
  ssh -O exit "${ssh_options[@]}" "$ssh_host" >/dev/null 2>&1 || true
  if ((${#deploy_ssh_options[@]})); then
    ssh -O exit "${deploy_ssh_options[@]}" "deploy@$host_name" >/dev/null 2>&1 || true
  fi
  rm -rf "$temp_dir"
}
trap cleanup EXIT

python3 - "$env_source" "$temp_dir/.env" "$temp_dir/control.env" "$domain" "$git_sha" <<'PY'
import pathlib
import re
import secrets
import sys

source_path, output_path, control_env_path, domain, git_sha = sys.argv[1:]
values = {}
for raw_line in pathlib.Path(source_path).read_text(encoding="utf-8").splitlines():
    line = raw_line.strip()
    if not line or line.startswith("#"):
        continue
    if line.startswith("export "):
        line = line[7:].lstrip()
    if "=" not in line:
        continue
    key, value = line.split("=", 1)
    key = key.strip()
    value = value.strip()
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
        continue
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "'\"":
        quote = value[0]
        value = value[1:-1]
        if quote == '"':
            value = re.sub(r"\\([\\\"$`])", r"\1", value)
    else:
        value = re.split(r"\s+#", value, maxsplit=1)[0].rstrip()
    values[key] = value

required = ("LLM_BASE_URL", "LLM_API_KEY", "LLM_VISION_MODEL", "LLM_TEXT_MODEL", "APP_ACCESS_TOKEN")
if any(not values.get(key) for key in required):
    raise SystemExit(".env must define LLM_BASE_URL, LLM_API_KEY, both model IDs, and APP_ACCESS_TOKEN.")
if len(values["APP_ACCESS_TOKEN"]) < 32:
    raise SystemExit("APP_ACCESS_TOKEN must contain at least 32 characters.")
warning_bytes = values.get("PHOTO_STORAGE_WARNING_BYTES", "8589934592")
if not re.fullmatch(r"[1-9][0-9]*", warning_bytes) or int(warning_bytes) > 9007199254740991:
    raise SystemExit("PHOTO_STORAGE_WARNING_BYTES must be a positive safe integer.")
grafana_password = values.get("GRAFANA_ADMIN_PASSWORD", "")
if len(grafana_password) < 24:
    raise SystemExit("GRAFANA_ADMIN_PASSWORD must contain at least 24 characters.")
grafana_user = values.get("GRAFANA_ADMIN_USER", "admin")
monitoring_token = values.get("MONITORING_API_TOKEN", "")
if len(monitoring_token) < 32:
    raise SystemExit("MONITORING_API_TOKEN must contain at least 32 characters.")
monitoring_read_token = values.get("MONITORING_READ_TOKEN", "").strip() or monitoring_token
monitoring_ingest_token = values.get("MONITORING_INGEST_TOKEN", "").strip() or monitoring_token
monitoring_settings_token = values.get("MONITORING_SETTINGS_TOKEN", "").strip() or monitoring_token
for key, value in (("MONITORING_READ_TOKEN", monitoring_read_token), ("MONITORING_INGEST_TOKEN", monitoring_ingest_token), ("MONITORING_SETTINGS_TOKEN", monitoring_settings_token)):
    if len(value) < 32:
        raise SystemExit(f"{key} must contain at least 32 characters.")
observer_control_token = values.get("OBSERVER_CONTROL_TOKEN", "").strip() or secrets.token_hex(32)
if not re.fullmatch(r"[A-Fa-f0-9]{64}", observer_control_token):
    raise SystemExit("OBSERVER_CONTROL_TOKEN must be 64 hexadecimal characters.")
for key in required:
    if "\n" in values[key] or "\r" in values[key]:
        raise SystemExit("Deployment environment values must not contain line breaks.")

assistant_enabled = values.get("ASSISTANT_ENABLED", "false").strip().lower() or "false"
if assistant_enabled not in ("true", "false"):
    raise SystemExit("ASSISTANT_ENABLED must be true or false.")
embedding_model = values.get("LLM_EMBEDDING_MODEL", "").strip()
if assistant_enabled == "true" and not embedding_model:
    raise SystemExit("LLM_EMBEDDING_MODEL is required when the assistant is enabled.")
assistant_model = values.get("LLM_ASSISTANT_MODEL", "").strip() or values["LLM_TEXT_MODEL"]
economy_model = values.get("LLM_ECONOMY_MODEL", "").strip() or "mistralai/mistral-nemo"
for key in ("LLM_VISION_REASONING_EFFORT", "LLM_TEXT_REASONING_EFFORT"):
    values[key] = values.get(key) or "none"
    if values[key] not in ("none", "low", "high", "default"):
        raise SystemExit(f"{key} must be none, low, high or default.")
ai_user_request_limit = values.get("AI_USER_REQUEST_LIMIT", "").strip() or "1400"
ai_daily_budget_rub = values.get("AI_DAILY_BUDGET_RUB", "").strip() or "100"
if not re.fullmatch(r"[1-9][0-9]{0,6}", ai_user_request_limit):
    raise SystemExit("AI_USER_REQUEST_LIMIT must be between 1 and 1000000.")
if int(ai_user_request_limit) > 1000000:
    raise SystemExit("AI_USER_REQUEST_LIMIT must be between 1 and 1000000.")
if not re.fullmatch(r"0|[1-9][0-9]{0,6}", ai_daily_budget_rub) or int(ai_daily_budget_rub) > 1000000:
    raise SystemExit("AI_DAILY_BUDGET_RUB must be between 0 and 1000000.")
observer_model = values.get("OBSERVER_MODEL", "").strip() or "deepseek/deepseek-v4.1-flash-1214"
if observer_model != "deepseek/deepseek-v4.1-flash-1214":
    raise SystemExit("OBSERVER_MODEL must be deepseek/deepseek-v4.1-flash-1214.")
observer_context_tokens = values.get("OBSERVER_CONTEXT_TOKENS", "").strip() or "65536"
observer_output_tokens = values.get("OBSERVER_OUTPUT_TOKENS", "").strip() or "4096"
observer_recent_messages = values.get("OBSERVER_RECENT_MESSAGES", "").strip() or "12"
for key, value, minimum, maximum in (
    ("OBSERVER_CONTEXT_TOKENS", observer_context_tokens, 8192, 1048576),
    ("OBSERVER_OUTPUT_TOKENS", observer_output_tokens, 256, 32768),
    ("OBSERVER_RECENT_MESSAGES", observer_recent_messages, 1, 50),
):
    if not value.isdigit() or not minimum <= int(value) <= maximum:
        raise SystemExit(f"{key} is outside its allowed range.")
embedding_base_url = values.get("LLM_EMBEDDING_BASE_URL", "").strip() or values["LLM_BASE_URL"]
embedding_api_key = values.get("LLM_EMBEDDING_API_KEY", "").strip() or values["LLM_API_KEY"]
from urllib.parse import urlparse
for value in (values["LLM_BASE_URL"], embedding_base_url):
    parsed = urlparse(value)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise SystemExit("LLM and embedding base URLs must be valid HTTP(S) URLs.")
for value in (assistant_enabled, assistant_model, economy_model, ai_user_request_limit, ai_daily_budget_rub, embedding_model, embedding_base_url, embedding_api_key):
    if "\n" in value or "\r" in value:
        raise SystemExit("Deployment environment values must not contain line breaks.")

deployment_values = {
    "API_IMAGE": f"gde-api:{git_sha}",
    "WEB_IMAGE": f"gde-web:{git_sha}",
    "OBSERVER_IMAGE": f"gde-observer:{git_sha}",
    "DOMAIN": domain,
    "GIT_SHA": git_sha,
    **{key: values[key] for key in required},
    "ASSISTANT_ENABLED": assistant_enabled,
    "LLM_ASSISTANT_MODEL": assistant_model,
    "LLM_ECONOMY_MODEL": economy_model,
    "LLM_VISION_REASONING_EFFORT": values["LLM_VISION_REASONING_EFFORT"],
    "LLM_TEXT_REASONING_EFFORT": values["LLM_TEXT_REASONING_EFFORT"],
    "AI_USER_REQUEST_LIMIT": ai_user_request_limit,
    "AI_DAILY_BUDGET_RUB": ai_daily_budget_rub,
    "LLM_EMBEDDING_MODEL": embedding_model,
    "LLM_EMBEDDING_BASE_URL": embedding_base_url,
    "LLM_EMBEDDING_API_KEY": embedding_api_key,
    "PHOTO_STORAGE_WARNING_BYTES": warning_bytes,
    "GRAFANA_ADMIN_USER": grafana_user,
    "GRAFANA_ADMIN_PASSWORD": grafana_password,
    "MONITORING_API_TOKEN": monitoring_token,
    "MONITORING_READ_TOKEN": monitoring_read_token,
    "MONITORING_INGEST_TOKEN": monitoring_ingest_token,
    "MONITORING_SETTINGS_TOKEN": monitoring_settings_token,
    "OBSERVER_CONTROL_TOKEN": observer_control_token,
    "TELEGRAM_BOT_TOKEN": values.get("TELEGRAM_BOT_TOKEN", ""),
    "TELEGRAM_OWNER_ID": values.get("TELEGRAM_OWNER_ID", "").strip() or "159769594",
    "TELEGRAM_CHAT_ID": values.get("TELEGRAM_CHAT_ID", "").strip() or "159769594",
    "OBSERVER_MODEL": observer_model,
    "OBSERVER_CONTEXT_TOKENS": observer_context_tokens,
    "OBSERVER_OUTPUT_TOKENS": observer_output_tokens,
    "OBSERVER_RECENT_MESSAGES": observer_recent_messages,
}
with open(output_path, "w", encoding="utf-8") as output:
    for key, value in deployment_values.items():
        if "\n" in value or "\r" in value:
            raise SystemExit("Deployment environment values must not contain line breaks.")
        escaped_value = value.replace("\\", "\\\\").replace("'", "\\'")
        output.write(f"{key}='{escaped_value}'\n")
with open(control_env_path, "w", encoding="utf-8") as control_env:
    control_env.write(f"OBSERVER_CONTROL_TOKEN={observer_control_token}\n")
PY
chmod 0600 "$temp_dir/.env"
chmod 0600 "$temp_dir/control.env"

git -C "$repo_root" ls-files -co --exclude-standard -z \
  | COPYFILE_DISABLE=1 tar --null -czf "$temp_dir/source.tar.gz" -T -
cp "$deploy_public_key" "$temp_dir/deploy-key.pub"
chmod 0600 "$temp_dir/deploy-key.pub"

ssh "${ssh_options[@]}" "$ssh_host" "umask 077; mkdir '$remote_dir'"
remote_created=1
scp "${ssh_options[@]}" \
  "$temp_dir/source.tar.gz" \
  "$temp_dir/.env" \
  "$temp_dir/control.env" \
  "$temp_dir/deploy-key.pub" \
  "$repo_root/deploy/bootstrap-vps-remote.sh" \
  "$repo_root/deploy/install-docker.sh" \
  "$repo_root/deploy/compose.yml" \
  "$repo_root/deploy/compose.build.yml" \
  "$ssh_host:$remote_dir/"

ssh "${ssh_options[@]}" "$ssh_host" \
  "chmod 0600 '$remote_dir/.env' '$remote_dir/control.env' '$remote_dir/deploy-key.pub' && bash '$remote_dir/bootstrap-vps-remote.sh' '$remote_dir' '$domain' '$git_sha'"
remote_dir=
remote_created=0

deploy_ssh_options=(
  -i "$deploy_key"
  -o BatchMode=yes
  -o IdentitiesOnly=yes
  -o StrictHostKeyChecking=yes
  -o ConnectTimeout=15
  -o ControlMaster=auto
  -o ControlPersist=300
  -o ControlPath="$temp_dir/deploy-ssh-%C"
)
ssh "${deploy_ssh_options[@]}" "deploy@$host_name" 'sudo -n /usr/local/sbin/gde-install-docker && cd /opt/gde && docker compose ps'

health_url="https://$domain/api/health"
health_deadline=$((SECONDS + 300))
while (( SECONDS < health_deadline )); do
  response="$(curl --silent --fail --max-time 5 "$health_url" 2>/dev/null || true)"
  if printf '%s' "$response" | EXPECTED_SHA="$git_sha" python3 -c \
    'import json, os, sys; sys.exit(0 if json.load(sys.stdin).get("sha") == os.environ["EXPECTED_SHA"] else 1)' \
    2>/dev/null; then
    printf 'Deployment %s is healthy at %s.\n' "$git_sha" "$health_url"
    exit 0
  fi
  sleep 5
done

printf 'Deployment health check did not report commit %s. Container status:\n' "$git_sha" >&2
ssh "${deploy_ssh_options[@]}" "deploy@$host_name" 'cd /opt/gde && docker compose ps' >&2 || true
exit 1
