#!/usr/bin/env bash
set -euo pipefail

staging_dir="${1:?staging directory is required}"
domain="${2:?domain is required}"
git_sha="${3:?git sha is required}"

if [[ "$staging_dir" != /tmp/gde-bootstrap-* || ! -d "$staging_dir" ]]; then
  printf 'Invalid bootstrap staging directory.\n' >&2
  exit 2
fi

export DEBIAN_FRONTEND=noninteractive
missing_packages=()
for package in ca-certificates curl fail2ban openssh-server ufw; do
  if ! dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null | grep -qx installed; then
    missing_packages+=("$package")
  fi
done
if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
  missing_packages+=(docker.io docker-compose-v2)
fi
if ((${#missing_packages[@]})); then
  apt-get -o Acquire::Retries=1 -o Acquire::http::Timeout=15 -o Acquire::https::Timeout=15 update
  apt-get install -y "${missing_packages[@]}"
fi

install -o root -g root -m 0755 "$staging_dir/install-docker.sh" /usr/local/sbin/gde-install-docker
/usr/local/sbin/gde-install-docker
install -o root -g root -m 0755 "$staging_dir/source/deploy/configure-log-storage.sh" /usr/local/sbin/gde-configure-log-storage

if ! id deploy >/dev/null 2>&1; then
  useradd --create-home --shell /bin/bash deploy
fi
usermod --append --groups docker deploy

deploy_ssh_dir=/home/deploy/.ssh
install -d -o deploy -g deploy -m 0700 "$deploy_ssh_dir"
authorized_keys="$deploy_ssh_dir/authorized_keys"
touch "$authorized_keys"
chown deploy:deploy "$authorized_keys"
chmod 0600 "$authorized_keys"

python3 - "$staging_dir/deploy-key.pub" "$authorized_keys" <<'PY'
import pathlib
import sys

source = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8").strip().split()
if len(source) < 2 or not source[0].startswith("ssh-"):
    raise SystemExit("The deploy public key is invalid.")
key = (source[0], source[1])
path = pathlib.Path(sys.argv[2])
lines = path.read_text(encoding="utf-8").splitlines()
kept = []
for line in lines:
    fields = line.split()
    if len(fields) >= 3 and (fields[-3], fields[-2]) == key:
        continue
    kept.append(line)
kept.append(
    "no-agent-forwarding,no-port-forwarding,no-X11-forwarding,no-pty "
    + " ".join(source)
)
path.write_text("\n".join(kept) + "\n", encoding="utf-8")
PY
chown deploy:deploy "$authorized_keys"
chmod 0600 "$authorized_keys"

install -d -o root -g root -m 0755 /etc/sudoers.d
printf '%s\n' 'deploy ALL=(root) NOPASSWD: /usr/local/sbin/gde-install-docker' > /etc/sudoers.d/gde-deploy-docker
chmod 0440 /etc/sudoers.d/gde-deploy-docker
visudo -cf /etc/sudoers.d/gde-deploy-docker >/dev/null

install -d -o root -g root -m 0755 /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/00-gde-security.conf <<'EOF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PermitRootLogin prohibit-password
MaxAuthTries 3
LoginGraceTime 30
EOF
chmod 0644 /etc/ssh/sshd_config.d/00-gde-security.conf
sshd -t
systemctl reload ssh

ufw limit 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable

cat > /etc/fail2ban/jail.d/gde-sshd.conf <<'EOF'
[sshd]
enabled = true
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h
EOF
systemctl enable --now fail2ban
systemctl restart fail2ban

app_dir=/opt/gde
mkdir -p "$app_dir"
chown deploy:deploy "$app_dir"
chmod 0750 "$app_dir"

source_next="$app_dir/source.next"
rm -rf "$source_next"
mkdir -m 0755 "$source_next"
tar --warning=no-unknown-keyword -xzf "$staging_dir/source.tar.gz" -C "$source_next"
chmod -R a+rX "$source_next"
if [[ -d "$app_dir/source" ]]; then
  rm -rf "$app_dir/source.previous"
  mv "$app_dir/source" "$app_dir/source.previous"
fi
mv "$source_next" "$app_dir/source"

install -o deploy -g deploy -m 0644 "$staging_dir/compose.yml" "$app_dir/compose.yml"
install -d -o deploy -g deploy -m 0755 "$app_dir/monitoring"
cp -R "$staging_dir/source/deploy/monitoring/." "$app_dir/monitoring/"
chown -R deploy:deploy "$app_dir/monitoring"
chmod -R a+rX "$app_dir/monitoring"
install -d -o deploy -g deploy -m 0755 "$app_dir/monitoring-managed/grafana/dashboards"
for relative_path in monitoring-managed/prometheus.yml monitoring-managed/grafana/dashboards/observer-managed.json monitoring-managed/compose.observer-managed.yml; do
  if [[ ! -e "$app_dir/$relative_path" ]]; then
    install -o deploy -g deploy -m 0644 "$staging_dir/source/deploy/$relative_path" "$app_dir/$relative_path"
  fi
done
chown -R deploy:deploy "$app_dir/monitoring-managed"
chmod -R a+rX "$app_dir/monitoring-managed"
install -d -o deploy -g docker -m 0750 "$app_dir/control"
install -o deploy -g docker -m 0644 "$staging_dir/source/deploy/monitoring/control/controller.py" "$app_dir/control/controller.py"
install -d -o deploy -g deploy -m 0700 "$app_dir/control-state"
install -o deploy -g deploy -m 0600 "$staging_dir/control.env" "$app_dir/control-state/controller.env"
install -o root -g root -m 0644 "$staging_dir/source/deploy/monitoring/control/gde-monitoring-control.service" /etc/systemd/system/gde-monitoring-control.service
systemctl daemon-reload
systemctl enable gde-monitoring-control.service >/dev/null
systemctl_bin="$(command -v systemctl)"
printf 'deploy ALL=(root) NOPASSWD: %s restart gde-monitoring-control.service\n' "$systemctl_bin" > /etc/sudoers.d/gde-monitoring-control
chmod 0440 /etc/sudoers.d/gde-monitoring-control
visudo -cf /etc/sudoers.d/gde-monitoring-control >/dev/null
printf '%s\n' 'deploy ALL=(root) NOPASSWD: /usr/local/sbin/gde-configure-log-storage ""' > /etc/sudoers.d/gde-log-storage
chmod 0440 /etc/sudoers.d/gde-log-storage
visudo -cf /etc/sudoers.d/gde-log-storage >/dev/null
/usr/local/sbin/gde-configure-log-storage
install -o deploy -g deploy -m 0644 "$staging_dir/compose.build.yml" "$app_dir/compose.build.yml"
install -o deploy -g deploy -m 0600 "$staging_dir/.env" "$app_dir/.env"

cd "$app_dir"
docker compose --parallel 1 -f compose.yml -f monitoring-managed/compose.observer-managed.yml -f compose.build.yml build --pull
docker compose -f compose.yml -f monitoring-managed/compose.observer-managed.yml -f compose.build.yml up -d --wait --wait-timeout 300
systemctl restart gde-monitoring-control.service

rm -rf "$staging_dir"
printf 'Bootstrap deployment completed for %s at commit %s.\n' "$domain" "$git_sha"
docker compose -f compose.yml -f monitoring-managed/compose.observer-managed.yml -f compose.build.yml ps
systemctl is-enabled docker
systemctl is-active docker
ufw status
fail2ban-client status sshd
