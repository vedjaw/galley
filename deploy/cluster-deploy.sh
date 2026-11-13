#!/usr/bin/env bash
# Ships this folder to the shared server that runs Galley under rootless Podman (DEPLOY.md, Option D):
# copies the source, builds the image while the old one keeps serving, backs up the database, then restarts.
# Usage: deploy/cluster-deploy.sh [user@host]   (default: $GALLEY_HOST)
set -euo pipefail
host=${1:-${GALLEY_HOST:?Pass user@host or set GALLEY_HOST}}
cd "$(dirname "$0")/.."
ssh_opts=(-a -x -o ClearAllForwardings=yes -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=30)

echo "Copying the source to $host:~/galley/src"
rsync -az --delete -e "ssh ${ssh_opts[*]}" \
  --exclude=/data --exclude=/web/dist --exclude=node_modules --exclude=/.claude --exclude=/.git \
  --exclude=.env --exclude='.env.*' --exclude='*.log' --exclude=.DS_Store \
  ./ "$host:galley/src/"

ssh "${ssh_opts[@]}" "$host" 'bash -s' 2>/dev/null <<'EOF'
set -euo pipefail
echo "Building the image (the running Galley keeps serving)"
cd ~/galley/src
if ! nice -n 10 podman build --security-opt label=disable --format docker \
    --build-arg NODE_IMAGE=docker.io/library/node:24-trixie-slim -t galley . > ~/galley/build.log 2>&1; then
  echo "Build failed; Galley was left running. Last lines of ~/galley/build.log:"; tail -15 ~/galley/build.log; exit 1
fi

echo "Stopping Galley and backing up its database"
tmux kill-session -t galley 2>/dev/null || true
for i in $(seq 1 30); do podman container exists galley || break; sleep 1; done
podman container exists galley && podman stop galley >/dev/null
mkdir -p ~/galley/backups && chmod 700 ~/galley/backups
backup=~/galley/backups/galley-data-$(date +%Y%m%d-%H%M%S).tar
podman volume export galley-data -o "$backup"
echo "Backup: $backup ($(du -h "$backup" | cut -f1))"

tmux new -d -s galley ~/galley/src/deploy/podman-run.sh
for i in $(seq 1 60); do curl -sf http://127.0.0.1:3000/healthz >/dev/null && break; sleep 1; done
if curl -sf http://127.0.0.1:3000/healthz >/dev/null; then
  echo "Galley is running the new version."
else
  echo "Galley did not come back; check: tmux attach -t galley"; exit 1
fi
EOF
