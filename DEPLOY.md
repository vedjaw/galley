# Hosting Galley for free

Galley is one Docker container (about 1.5–2 GB, because it includes TeX Live). It needs long-lived WebSockets, some CPU for LaTeX, and somewhere to keep data: either a persistent disk for the embedded database, or an external Postgres.

> **Before you deploy:** deploying makes the app reachable from the internet. Keep the Git repository **private**; Render and the VM options below all work with private repositories or local builds. If this is work for your employer, check with your security team before exposing it. Always set `REGISTRATION=invite` (the provided configs do).

Free tiers change often. These notes are from November 2026.

## Option A: Oracle Cloud Always Free VM (recommended)

The only free option with real resources and a persistent disk. It provides an Arm (Ampere A1) VM with up to 2 OCPU and 12 GB RAM, plus 200 GB of block storage. The image builds natively on Arm.

1. Create an Oracle Cloud account (it requires a card for verification; Always Free resources are not charged). Create an **Ampere A1** instance with Ubuntu, and open ports 80 and 443 in the instance's security list.
2. Point a DNS name at the VM's public IP. Any domain works, or a free DuckDNS subdomain.
3. On the VM:

   ```bash
   curl -fsSL https://get.docker.com | sh
   git clone <your private repo> galley && cd galley
   echo "GALLEY_DOMAIN=latex.example.com" > .env
   sudo docker compose up -d --build
   ```

   Caddy obtains the HTTPS certificate automatically. Open `https://latex.example.com`, then create your account first: with `REGISTRATION=invite`, only the first account and invited people can sign up.
4. Connect Claude Code with `https://latex.example.com/mcp`, as described in the README.

Caveats:
- Oracle may reclaim Always Free instances that sit idle (CPU, network and memory all under 20% for 7 days). Users report that upgrading the account to Pay As You Go, while staying within free limits, prevents this; Oracle's docs don't state it.
- Oracle halved the A1 allowance in mid-2026 without notice, so keep backups off the VM.
- Back up the embedded database by stopping the stack and copying the `galley-data` volume, or set `DATABASE_URL` to an external Postgres.

## Option B: Google Compute Engine e2-micro (Always Free)

One e2-micro VM in `us-west1`, `us-central1` or `us-east1`, with a 30 GB disk. It needs a billing account. Use the same `docker compose` steps as Option A. With only 1 GB of RAM, add swap first:

```bash
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
```

Compiles run at burst CPU for short jobs and slow down under sustained use. Only 1 GB/month of egress is free.

## Option C: Render free web service + Neon free Postgres (managed, demo-grade)

No server to maintain, but slow. Free instances have 0.1 CPU and 512 MB, sleep after 15 idle minutes, and take about a minute to wake. They have no persistent disk, so the database must be external.

1. Create a free Postgres at [neon.com](https://neon.com) and copy its connection string.
2. Push this repository to a **private** GitHub repository. In Render, choose **New → Blueprint** and select it; `render.yaml` defines the service.
3. When prompted, set `DATABASE_URL` to the Neon connection string and `PUBLIC_URL` to the Render URL (for example `https://galley.onrender.com`).

## Option D: A shared Linux server without root (rootless Podman)

For a university or lab server you can SSH into, such as a cluster's login node. Galley stays private: it listens only on the server's loopback interface, and each person reaches it through an SSH tunnel, so you need no open port or domain. Ask the server's admins first, since many clusters want work run through their scheduler instead of directly on a login node. You need Podman with rootless containers (`grep $USER /etc/subuid` shows a range) and tmux.

1. Copy the source, without `node_modules` and `data`, to `~/galley/src` on the server, and build it there:

   ```bash
   cd ~/galley/src && podman build --security-opt label=disable --format docker -t galley --build-arg NODE_IMAGE=docker.io/library/node:24-trixie-slim .
   ```

2. Start Galley in tmux, so it keeps running after you log out and restarts if it stops:

   ```bash
   tmux new -d -s galley ~/galley/src/deploy/podman-run.sh
   ```

3. On each person's computer, open a tunnel and leave it running, then open <http://localhost:3000>:

   ```bash
   ssh -N -L 3000:127.0.0.1:3000 you@server
   ```

   Everyone should use local port 3000, because invite links contain the address of whoever created them. Claude Code connects through the same tunnel at `http://localhost:3000/mcp`.

Notes:
- [`deploy/podman-run.sh`](deploy/podman-run.sh) sets three things for shared servers:
  - `--security-opt label=disable`, because SELinux blocks rootless containers when your home directory is outside `/home`.
  - V8 flags that let the embedded database start under a virtual-memory limit (`ulimit -v`), added only when such a limit is set.
  - `TRUST_PROXY=false`, because no proxy sits in front of Galley.
- Anyone logged in to the server can reach its loopback port, so keep `REGISTRATION=invite`.
- Stop Galley with `tmux kill-session -t galley`. After the server reboots, run the tmux command again.
- To move an existing database out of Docker, stop the Docker container and stream its volume into Podman:

  ```bash
  docker stop galley && docker run --rm -v galley-data:/data --entrypoint tar galley -C /data -cf - . | ssh you@server 'podman volume create galley-data && podman volume import galley-data -'
  ```

## Not free (or not suitable) any more

- **Koyeb**: free tier closed to new users in 2026.
- **Fly.io**: trial only.
- **Railway**: $1/month credit.
- **Cloudflare Containers**: needs Workers Paid.
- **Hugging Face Spaces**: Docker Spaces need PRO, and a public Space publishes your source code.
- **Render Postgres free**: expires after 30 days. Use Neon or Supabase (Supabase pauses after a week without activity).

## Updating

```bash
git pull && sudo docker compose up -d --build
```

With rootless Podman (Option D), copy the new source to `~/galley/src`, then rebuild and stop the running container. `podman-run.sh` starts the new image 10 seconds later:

```bash
cd ~/galley/src && podman build --security-opt label=disable --format docker -t galley --build-arg NODE_IMAGE=docker.io/library/node:24-trixie-slim . && podman stop galley
```

Galley creates and updates its database tables automatically at startup.
