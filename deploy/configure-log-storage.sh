#!/usr/bin/env bash
set -euo pipefail

if ((EUID != 0)); then
  printf 'This helper must run as root.\n' >&2
  exit 2
fi
if ! command -v systemctl >/dev/null 2>&1 || ! command -v journalctl >/dev/null 2>&1; then
  printf 'systemd-journald is required for container log collection.\n' >&2
  exit 2
fi

install -d -o root -g root -m 0755 /etc/systemd/journald.conf.d
install -d -o root -g systemd-journal -m 2755 /var/log/journal
config_path=/etc/systemd/journald.conf.d/60-gde-log-storage.conf
config_tmp="$(mktemp /run/gde-log-storage.XXXXXX)"
trap 'rm -f "$config_tmp"' EXIT
cat > "$config_tmp" <<'EOF'
[Journal]
Storage=persistent
SystemMaxUse=1G
SystemKeepFree=2G
RuntimeMaxUse=128M
MaxRetentionSec=7day
EOF
if ! cmp -s "$config_tmp" "$config_path"; then
  install -o root -g root -m 0644 "$config_tmp" "$config_path"
  systemctl restart systemd-journald
  journalctl --vacuum-size=1G --vacuum-time=7d >/dev/null
fi
