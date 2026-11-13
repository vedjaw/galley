#!/usr/bin/env bash
# Runs Galley with rootless Podman on a shared Linux server and restarts it whenever it stops.
# It listens only on the server's loopback interface; people connect through an SSH tunnel.
# Start it inside tmux so it outlives your SSH session (see DEPLOY.md, Option D):
#   tmux new -d -s galley ~/galley/src/deploy/podman-run.sh
# Stop it with: tmux kill-session -t galley
port=${GALLEY_PORT:-3000}

# Under a virtual-memory limit (ulimit -v), V8's default reservations for the embedded database's
# WebAssembly don't fit: skip the trap handler's guard region, cap its memory at 1 GiB and compile it
# with the baseline compiler only.
node_flags=()
[ "$(ulimit -v)" = unlimited ] || node_flags=(--disable-wasm-trap-handler --wasm-max-mem-pages=16384 --liftoff-only)

while true; do
  # label=disable: SELinux blocks rootless container storage outside /home. Compile isolation inside
  # the container does not rely on it.
  nice -n 10 podman run --rm --replace --name galley --no-healthcheck \
    --security-opt label=disable \
    -p "127.0.0.1:$port:3000" -v galley-data:/data \
    -e REGISTRATION=invite -e TRUST_PROXY=false \
    galley node "${node_flags[@]}" server/src/index.ts
  echo "Galley stopped at $(date). Restarting in 10 s; press Ctrl-C now to leave it stopped."
  sleep 10
done
