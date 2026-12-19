#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
temp_dir="$(mktemp -d)"
trap 'rm -rf "$temp_dir"' EXIT

ssh-keygen -q -t ed25519 -N '' -f "$temp_dir/test-key"
mkdir -p "$temp_dir/bin"
mkdir -p "$temp_dir/deploy-tmp"

invalid_key_status=0
invalid_key_output="$temp_dir/invalid-key.log"
TMPDIR="$temp_dir/deploy-tmp" \
SSH_HOST='root@example.invalid' \
SSH_PRIVATE_KEY='not a private key' \
SSH_KNOWN_HOSTS='example.invalid ssh-ed25519 AAAATEST' \
GITHUB_TOKEN='test-token' \
GITHUB_ACTOR='test-user' \
GITHUB_SHA='deadbeef' \
GITHUB_REPOSITORY='Drider/ai-project' \
DOMAIN='example.test' \
LLM_BASE_URL='https://llm.example.invalid/v1' \
LLM_API_KEY='test-key' \
LLM_VISION_MODEL='test-vision' \
LLM_TEXT_MODEL='test-text' \
APP_ACCESS_TOKEN='test-app-access-token-at-least-32-chars' \
GRAFANA_ADMIN_PASSWORD='test-grafana-admin-password-at-least-24-chars' \
MONITORING_API_TOKEN='test-monitoring-api-token-at-least-32-chars' \
  "$repo_root/deploy/deploy.sh" >"$invalid_key_output" 2>&1 || invalid_key_status=$?

if [[ "$invalid_key_status" != 2 ]] \
  || ! grep -Fxq 'SSH_PRIVATE_KEY is not a readable private key.' "$invalid_key_output" \
  || [[ -n "$(find "$temp_dir/deploy-tmp" -mindepth 1 -maxdepth 1 -name 'tmp.*' -print -quit)" ]]; then
  printf 'Deployment did not clean up temporary files after an invalid SSH key.\n' >&2
  exit 1
fi

missing_embedding_status=0
TMPDIR="$temp_dir/deploy-tmp" \
SSH_HOST='root@example.invalid' \
SSH_PRIVATE_KEY="$(cat "$temp_dir/test-key")" \
SSH_KNOWN_HOSTS='example.invalid ssh-ed25519 AAAATEST' \
GITHUB_TOKEN='test-token' \
GITHUB_ACTOR='test-user' \
GITHUB_SHA='deadbeef' \
GITHUB_REPOSITORY='Drider/ai-project' \
DOMAIN='example.test' \
LLM_BASE_URL='https://llm.example.invalid/v1' \
LLM_API_KEY='test-key' \
LLM_VISION_MODEL='test-vision' \
LLM_TEXT_MODEL='test-text' \
APP_ACCESS_TOKEN='test-app-access-token-at-least-32-chars' \
GRAFANA_ADMIN_PASSWORD='test-grafana-admin-password-at-least-24-chars' \
MONITORING_API_TOKEN='test-monitoring-api-token-at-least-32-chars' \
ASSISTANT_ENABLED='true' \
  "$repo_root/deploy/deploy.sh" >/dev/null 2>&1 || missing_embedding_status=$?
if [[ "$missing_embedding_status" != 2 ]]; then
  printf 'Deployment accepted an enabled assistant without an embedding model.\n' >&2
  exit 1
fi

cat > "$temp_dir/bin/ssh" <<'SH'
#!/usr/bin/env bash
set -euo pipefail

key_file=''
while (($#)); do
  case "$1" in
    -i)
      key_file="$2"
      shift 2
      ;;
    -o)
      shift 2
      ;;
    -T)
      shift
      ;;
    *)
      break
      ;;
  esac
done

if [[ -z "$key_file" ]] || ! ssh-keygen -y -f "$key_file" >/dev/null 2>&1; then
  exit 42
fi

shift
remote_command="${1:-}"
if [[ "$remote_command" == *'docker login'* ]]; then
  cat >/dev/null
elif [[ "$remote_command" == *'apply-release-remote.sh'* ]]; then
  exit 0
fi
SH

cat > "$temp_dir/bin/scp" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
source_path=''
while (($#)); do
  case "$1" in
    -r) shift ;;
    -i|-o) shift 2 ;;
    *)
      if [[ -z "$source_path" ]]; then source_path="$1"; fi
      shift
      ;;
  esac
done
if [[ "$source_path" == */release/. ]]; then
  cp "$source_path/.env" "$DEPLOY_TEST_ENV_CAPTURE"
fi
exit 0
SH

cat > "$temp_dir/bin/curl" <<'SH'
#!/usr/bin/env bash
printf '{"status":"ok","sha":"%s"}' "$GITHUB_SHA"
SH

chmod +x "$temp_dir/bin/ssh" "$temp_dir/bin/scp" "$temp_dir/bin/curl"

SSH_HOST='root@example.invalid' \
SSH_PRIVATE_KEY="$(cat "$temp_dir/test-key")" \
SSH_KNOWN_HOSTS='example.invalid ssh-ed25519 AAAATEST' \
GITHUB_TOKEN='test-token' \
GITHUB_ACTOR='test-user' \
GITHUB_SHA='deadbeef' \
GITHUB_REPOSITORY='Drider/ai-project' \
DOMAIN='example.test' \
LLM_BASE_URL='https://llm.example.invalid/v1' \
LLM_API_KEY='test-key' \
LLM_VISION_MODEL='test-vision' \
LLM_TEXT_MODEL='test-text' \
APP_ACCESS_TOKEN='test-app-access-token-at-least-32-chars' \
GRAFANA_ADMIN_PASSWORD='test-grafana-admin-password-at-least-24-chars' \
MONITORING_API_TOKEN='test-monitoring-api-token-at-least-32-chars' \
MONITORING_READ_TOKEN='test-monitoring-read-token-at-least-32-chars' \
MONITORING_INGEST_TOKEN='test-monitoring-ingest-token-at-least-32-chars' \
MONITORING_SETTINGS_TOKEN='test-monitoring-settings-token-at-least-32-chars' \
ASSISTANT_ENABLED='true' \
LLM_ASSISTANT_MODEL='test-assistant' \
LLM_TEXT_REASONING_EFFORT='default' \
LLM_EMBEDDING_MODEL='test-embedding' \
LLM_EMBEDDING_BASE_URL='https://embed.example.invalid/v1' \
LLM_EMBEDDING_API_KEY='test-embedding-key' \
PHOTO_STORAGE_WARNING_BYTES='1234' \
DEPLOY_TEST_ENV_CAPTURE="$temp_dir/captured.env" \
PATH="$temp_dir/bin:$PATH" \
  "$repo_root/deploy/deploy.sh" >/dev/null

if ! grep -Fxq "PHOTO_STORAGE_WARNING_BYTES='1234'" "$temp_dir/captured.env"; then
  printf 'Deployment did not preserve the configured photo warning threshold.\n' >&2
  exit 1
fi

for expected in \
  "ASSISTANT_ENABLED='true'" \
  "MONITORING_API_TOKEN='test-monitoring-api-token-at-least-32-chars'" \
  "MONITORING_READ_TOKEN='test-monitoring-read-token-at-least-32-chars'" \
  "MONITORING_INGEST_TOKEN='test-monitoring-ingest-token-at-least-32-chars'" \
  "MONITORING_SETTINGS_TOKEN='test-monitoring-settings-token-at-least-32-chars'" \
  "GRAFANA_ADMIN_PASSWORD='test-grafana-admin-password-at-least-24-chars'" \
  "TELEGRAM_OWNER_ID='159769594'" \
  "TELEGRAM_CHAT_ID='159769594'" \
  "LLM_ASSISTANT_MODEL='test-assistant'" \
  "LLM_VISION_REASONING_EFFORT='none'" \
  "LLM_TEXT_REASONING_EFFORT='default'" \
  "LLM_ECONOMY_MODEL='mistralai/mistral-nemo'" \
  "AI_USER_REQUEST_LIMIT='1400'" \
  "AI_DAILY_BUDGET_RUB='100'" \
  "OBSERVER_MODEL='deepseek/deepseek-v4.1-flash-1214'" \
  "OBSERVER_CONTEXT_TOKENS='65536'" \
  "OBSERVER_OUTPUT_TOKENS='4096'" \
  "OBSERVER_RECENT_MESSAGES='12'" \
  "LLM_EMBEDDING_MODEL='test-embedding'" \
  "LLM_EMBEDDING_BASE_URL='https://embed.example.invalid/v1'" \
  "LLM_EMBEDDING_API_KEY='test-embedding-key'"; do
  if ! grep -Fxq "$expected" "$temp_dir/captured.env"; then
    printf 'Deployment did not preserve an assistant setting.\n' >&2
    exit 1
  fi
done

printf 'Deployment script smoke test passed.\n'
