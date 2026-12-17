#!/usr/bin/env bash
set -euo pipefail

: "${SSH_HOST:?SSH_HOST is required}"
: "${SSH_PRIVATE_KEY:?SSH_PRIVATE_KEY is required}"
: "${SSH_KNOWN_HOSTS:?SSH_KNOWN_HOSTS is required}"
: "${GITHUB_TOKEN:?GITHUB_TOKEN is required}"
: "${GITHUB_ACTOR:?GITHUB_ACTOR is required}"
: "${GITHUB_SHA:?GITHUB_SHA is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${DOMAIN:?DOMAIN is required}"
: "${LLM_BASE_URL:?LLM_BASE_URL is required}"
: "${LLM_API_KEY:?LLM_API_KEY is required}"
: "${LLM_VISION_MODEL:?LLM_VISION_MODEL is required}"
: "${LLM_TEXT_MODEL:?LLM_TEXT_MODEL is required}"
: "${APP_ACCESS_TOKEN:?APP_ACCESS_TOKEN is required}"
: "${GRAFANA_ADMIN_PASSWORD:?GRAFANA_ADMIN_PASSWORD is required}"
: "${MONITORING_API_TOKEN:?MONITORING_API_TOKEN is required}"
GRAFANA_ADMIN_USER="${GRAFANA_ADMIN_USER:-admin}"
if (( ${#GRAFANA_ADMIN_PASSWORD} < 24 )); then
  printf 'GRAFANA_ADMIN_PASSWORD must contain at least 24 characters.\n' >&2
  exit 2
fi
if (( ${#MONITORING_API_TOKEN} < 32 )); then
  printf 'MONITORING_API_TOKEN must contain at least 32 characters.\n' >&2
  exit 2
fi
ASSISTANT_ENABLED="${ASSISTANT_ENABLED:-false}"
LLM_ASSISTANT_MODEL="${LLM_ASSISTANT_MODEL:-$LLM_TEXT_MODEL}"
LLM_EMBEDDING_MODEL="${LLM_EMBEDDING_MODEL:-}"
LLM_EMBEDDING_BASE_URL="${LLM_EMBEDDING_BASE_URL:-$LLM_BASE_URL}"
LLM_EMBEDDING_API_KEY="${LLM_EMBEDDING_API_KEY:-$LLM_API_KEY}"
PHOTO_STORAGE_WARNING_BYTES="${PHOTO_STORAGE_WARNING_BYTES:-8589934592}"
TELEGRAM_BOT_TOKEN="${TELEGRAM_BOT_TOKEN:-}"
TELEGRAM_OWNER_ID="${TELEGRAM_OWNER_ID:-159769594}"
TELEGRAM_CHAT_ID="${TELEGRAM_CHAT_ID:-159769594}"
OBSERVER_MODEL="${OBSERVER_MODEL:-$LLM_ASSISTANT_MODEL}"
export ASSISTANT_ENABLED LLM_ASSISTANT_MODEL LLM_EMBEDDING_MODEL LLM_EMBEDDING_BASE_URL LLM_EMBEDDING_API_KEY PHOTO_STORAGE_WARNING_BYTES GRAFANA_ADMIN_USER GRAFANA_ADMIN_PASSWORD TELEGRAM_BOT_TOKEN TELEGRAM_OWNER_ID TELEGRAM_CHAT_ID OBSERVER_MODEL

if [[ "$ASSISTANT_ENABLED" != 'true' && "$ASSISTANT_ENABLED" != 'false' ]]; then
  printf 'ASSISTANT_ENABLED must be true or false.\n' >&2
  exit 2
fi
if [[ "$ASSISTANT_ENABLED" == 'true' && -z "$LLM_EMBEDDING_MODEL" ]]; then
  printf 'LLM_EMBEDDING_MODEL is required when the assistant is enabled.\n' >&2
  exit 2
fi

if [[ "$DOMAIN" == *://* || "$DOMAIN" == */* || "$DOMAIN" == *$'\n'* ]]; then
  printf 'DOMAIN must be a hostname without a scheme or path.\n' >&2
  exit 2
fi

if (( ${#APP_ACCESS_TOKEN} < 32 )); then
  printf 'APP_ACCESS_TOKEN must contain at least 32 characters.\n' >&2
  exit 2
fi

if [[ ! "$PHOTO_STORAGE_WARNING_BYTES" =~ ^[1-9][0-9]*$ ]] \
  || ! python3 -c 'import sys; sys.exit(0 if int(sys.argv[1]) <= 9007199254740991 else 1)' "$PHOTO_STORAGE_WARNING_BYTES"; then
  printf 'PHOTO_STORAGE_WARNING_BYTES must be a positive safe integer.\n' >&2
  exit 2
fi

for value in "$LLM_BASE_URL" "$LLM_API_KEY" "$LLM_VISION_MODEL" "$LLM_TEXT_MODEL" "$APP_ACCESS_TOKEN" "$ASSISTANT_ENABLED" "$LLM_ASSISTANT_MODEL" "$LLM_EMBEDDING_MODEL" "$LLM_EMBEDDING_BASE_URL" "$LLM_EMBEDDING_API_KEY" "$GRAFANA_ADMIN_USER" "$GRAFANA_ADMIN_PASSWORD" "$MONITORING_API_TOKEN" "$TELEGRAM_BOT_TOKEN" "$TELEGRAM_OWNER_ID" "$TELEGRAM_CHAT_ID" "$OBSERVER_MODEL"; do
  if [[ "$value" == *$'\n'* || "$value" == *$'\r'* ]]; then
    printf 'Deployment environment values must not contain line breaks.\n' >&2
    exit 2
  fi
done

if ! python3 - "$LLM_BASE_URL" "$LLM_EMBEDDING_BASE_URL" <<'PY'
import sys
from urllib.parse import urlparse
for value in sys.argv[1:]:
    parsed = urlparse(value)
    if parsed.scheme not in ('http', 'https') or not parsed.netloc:
        raise SystemExit(1)
PY
then
  printf 'LLM and embedding base URLs must be valid HTTP(S) URLs.\n' >&2
  exit 2
fi

temp_dir="$(mktemp -d)"
key_file="$temp_dir/id_deploy"
known_hosts_file="$temp_dir/known_hosts"
env_file="$temp_dir/.env"
registry_logged_in=0
ssh_options=(
  -i "$key_file"
  -o BatchMode=yes
  -o IdentitiesOnly=yes
  -o StrictHostKeyChecking=yes
  -o UserKnownHostsFile="$known_hosts_file"
  -o GlobalKnownHostsFile=/dev/null
  -o ConnectTimeout=15
  -o ControlMaster=auto
  -o ControlPersist=300
  -o ControlPath="$temp_dir/ssh-%C"
)

cleanup() {
  if (( registry_logged_in )); then
    ssh -T "${ssh_options[@]}" "$SSH_HOST" 'docker logout ghcr.io >/dev/null 2>&1 || true' || true
  fi
  if [[ -f "$key_file" && -f "$known_hosts_file" ]]; then
    ssh -O exit "${ssh_options[@]}" "$SSH_HOST" >/dev/null 2>&1 || true
  fi
  rm -rf "$temp_dir"
}

trap cleanup EXIT

printf '%s\n' "$SSH_PRIVATE_KEY" > "$key_file"
printf '%s\n' "$SSH_KNOWN_HOSTS" > "$known_hosts_file"
chmod 600 "$key_file" "$known_hosts_file"
if ! ssh-keygen -y -f "$key_file" >/dev/null 2>&1; then
  printf 'SSH_PRIVATE_KEY is not a readable private key.\n' >&2
  exit 2
fi

image_repository="ghcr.io/$(printf '%s' "$GITHUB_REPOSITORY" | tr '[:upper:]' '[:lower:]')"
api_image="$image_repository-api:$GITHUB_SHA"
web_image="$image_repository-web:$GITHUB_SHA"
observer_image="$image_repository-observer:$GITHUB_SHA"
export API_IMAGE="$api_image" WEB_IMAGE="$web_image" OBSERVER_IMAGE="$observer_image"

python3 - "$env_file" <<'PY'
import os
import sys

def quote(value):
    if "\n" in value or "\r" in value:
        raise SystemExit("Deployment environment values must not contain line breaks.")
    return "'" + value.replace("\\", "\\\\").replace("'", "\\'") + "'"

values = {
    "API_IMAGE": os.environ["API_IMAGE"],
    "WEB_IMAGE": os.environ["WEB_IMAGE"],
    "OBSERVER_IMAGE": os.environ["OBSERVER_IMAGE"],
    "DOMAIN": os.environ["DOMAIN"],
    "LLM_BASE_URL": os.environ["LLM_BASE_URL"],
    "LLM_API_KEY": os.environ["LLM_API_KEY"],
    "LLM_VISION_MODEL": os.environ["LLM_VISION_MODEL"],
    "LLM_TEXT_MODEL": os.environ["LLM_TEXT_MODEL"],
    "ASSISTANT_ENABLED": os.environ["ASSISTANT_ENABLED"],
    "LLM_ASSISTANT_MODEL": os.environ["LLM_ASSISTANT_MODEL"],
    "LLM_EMBEDDING_MODEL": os.environ["LLM_EMBEDDING_MODEL"],
    "LLM_EMBEDDING_BASE_URL": os.environ["LLM_EMBEDDING_BASE_URL"],
    "LLM_EMBEDDING_API_KEY": os.environ["LLM_EMBEDDING_API_KEY"],
    "APP_ACCESS_TOKEN": os.environ["APP_ACCESS_TOKEN"],
    "PHOTO_STORAGE_WARNING_BYTES": os.environ["PHOTO_STORAGE_WARNING_BYTES"],
    "GRAFANA_ADMIN_USER": os.environ["GRAFANA_ADMIN_USER"],
    "GRAFANA_ADMIN_PASSWORD": os.environ["GRAFANA_ADMIN_PASSWORD"],
    "MONITORING_API_TOKEN": os.environ["MONITORING_API_TOKEN"],
    "TELEGRAM_BOT_TOKEN": os.environ["TELEGRAM_BOT_TOKEN"],
    "TELEGRAM_OWNER_ID": os.environ["TELEGRAM_OWNER_ID"],
    "TELEGRAM_CHAT_ID": os.environ["TELEGRAM_CHAT_ID"],
    "OBSERVER_MODEL": os.environ["OBSERVER_MODEL"],
}

with open(sys.argv[1], "w", encoding="utf-8") as env_file:
    for key, value in values.items():
        env_file.write(f"{key}={quote(value)}\n")
PY
chmod 600 "$env_file"

ssh -T "${ssh_options[@]}" "$SSH_HOST" \
  'sudo -n /usr/local/sbin/gde-install-docker'

ssh -T "${ssh_options[@]}" "$SSH_HOST" \
  'mkdir -p /opt/gde && chmod 700 /opt/gde'
scp "${ssh_options[@]}" deploy/compose.yml "$SSH_HOST:/opt/gde/compose.yml"
scp -r "${ssh_options[@]}" deploy/monitoring "$SSH_HOST:/opt/gde/monitoring"
ssh -T "${ssh_options[@]}" "$SSH_HOST" 'chmod -R a+rX /opt/gde/monitoring'
ssh -T "${ssh_options[@]}" "$SSH_HOST" 'chmod 644 /opt/gde/compose.yml'
ssh -T "${ssh_options[@]}" "$SSH_HOST" 'umask 077; cat > /opt/gde/.env' < "$env_file"

printf '%s' "$GITHUB_TOKEN" | ssh -T "${ssh_options[@]}" "$SSH_HOST" \
  "docker login ghcr.io --username '$GITHUB_ACTOR' --password-stdin"
registry_logged_in=1

ssh -T "${ssh_options[@]}" "$SSH_HOST" \
  'cd /opt/gde && docker compose pull && docker compose up -d --remove-orphans --wait --wait-timeout 180 && docker image prune -af'

ssh -T "${ssh_options[@]}" "$SSH_HOST" 'docker logout ghcr.io >/dev/null'
registry_logged_in=0

health_url="https://$DOMAIN/api/health"
health_deadline=$((SECONDS + 180))
while (( SECONDS < health_deadline )); do
  remaining=$((health_deadline - SECONDS))
  curl_timeout=$((remaining < 5 ? remaining : 5))
  response="$(curl --silent --fail --max-time "$curl_timeout" "$health_url" || true)"
  if printf '%s' "$response" | EXPECTED_SHA="$GITHUB_SHA" python3 -c \
    'import json, os, sys; sys.exit(0 if json.load(sys.stdin).get("sha") == os.environ["EXPECTED_SHA"] else 1)' \
    2>/dev/null; then
    printf 'Deployment %s is healthy at %s.\n' "$GITHUB_SHA" "$health_url"
    exit 0
  fi
  remaining=$((health_deadline - SECONDS))
  if (( remaining > 0 )); then
    sleep_seconds=$((remaining < 5 ? remaining : 5))
    sleep "$sleep_seconds"
  fi
done

printf 'Deployment health check did not report SHA %s. Current containers:\n' "$GITHUB_SHA" >&2
ssh -T "${ssh_options[@]}" "$SSH_HOST" 'cd /opt/gde && docker compose ps' >&2 || true
exit 1
