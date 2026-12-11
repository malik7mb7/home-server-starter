# home-server-starter

Turn an old computer into a private home server for photos and files, with no ports open to the internet, tested restores, and an offline config checker.

**Setup guide:** [English](docs/setup-guide.md) | [العربية](docs/setup-guide.ar.md)

## Why home-server-starter

Many home server guides open ports on the router, use `latest` images, and keep passwords in the Compose file. Many also make backups that nobody ever restores. This project starts from the safe side:

- **Nothing is open to the internet.** Every port binds to one address, `BIND_IP`: `127.0.0.1` for a first test, or the server's Tailscale IP. Only your own devices can reach it. Nothing is forwarded on the router.
- **HTTPS everywhere.** Caddy serves the photos and the file sync web interface over HTTPS, with certificates from Tailscale.
- **Backups that are proven.** restic keeps a copy on a second disk and an append-only copy in another place (3-2-1). A restore test restores real files and compares them with the originals. A backup stops if a disk is not mounted, instead of saving an empty folder.
- **A checker that runs before anything starts.** `node bin/home-server.mjs check` reads the Compose files, `.env`, secrets, `.gitignore` and the Caddyfile, and reports open ports, moving image tags, weak secrets and missing backups. It has no dependencies and connects to nothing.

> **Status:** version 0.1.0. **Not yet run on a real home server.** Docker is not used by the local tests. The [Server workflow](.github/workflows/server.yml) on GitHub Actions runs the real thing and passes: `docker compose config` for every profile, Caddy and Syncthing healthy behind HTTPS, the Syncthing login, a real restic backup and restore test, and a backup that stops when the backup disk is not mounted. Immich is only checked with `docker compose config`, and Caddy's Tailscale certificates and a real rest-server are not covered. The local tests pass in CI on Ubuntu, Windows and macOS with Node.js 22 and 24. Read [Limits](#limits) before you rely on it.

## Requirements

| On | Needs |
|---|---|
| The server | A 64-bit computer with a current Debian or Ubuntu, Docker Engine 28 or later with Compose, Tailscale, and Node.js 22 or newer for the backup scripts. For Immich: at least 6 GB of memory and 2 CPU cores. |
| Backups | A second disk (a USB disk works), and a second computer in another place for the off-site copy. |
| The checker | Node.js 22 or newer, on the server or on any other computer. No npm packages. |

## Quick start

These steps create the settings and check them. They start nothing. To set up the whole server, follow the [setup guide](docs/setup-guide.md).

```bash
git clone https://github.com/malik7mb7/home-server-starter.git
cd home-server-starter
node bin/home-server.mjs init --bind-ip 100.101.102.103 --server-name home.tail1234.ts.net
node bin/home-server.mjs check
```

Use your server's own Tailscale IP (`tailscale ip -4`) and full Tailscale name. The values above are examples.

When the check shows no `ERROR`, start the services on the server:

```bash
docker compose up -d                       # Caddy and Syncthing
docker compose --profile photos up -d      # add Immich
docker compose ps                          # every service should become "healthy"
```

## Usage

### Create the settings: `init`

`init` copies `.env.example` to `.env`, generates the database password and the backup password, and makes both files readable only by their owner. It prints file and variable names only, never a value. It replaces `.env` in one step, and refuses a `.env` that sets a value twice.

```bash
node bin/home-server.mjs init --bind-ip 100.101.102.103 --server-name home.tail1234.ts.net
```

```text
created  .env
created  secrets/restic_password
set      BIND_IP in .env
set      SERVER_NAME in .env
set      DB_PASSWORD in .env

Important: secrets/restic_password unlocks every backup. Without it the backups cannot be read.
Keep a copy away from this server, for example in your password manager or on paper in a safe place.

Check that BIND_IP is the address that `tailscale ip` prints. An Internet provider can use the same range.

Next: node bin/home-server.mjs check
```

Running `init` again is safe. It never replaces a value that is already set:

```text
kept     secrets/restic_password (already exists)
kept     .env (every value was already set)

Next: node bin/home-server.mjs check
```

`--bind-ip` accepts `127.0.0.1`, a Tailscale address (100.64.0.0/10, or IPv6 fd7a:115c:a1e0::/48, which it writes in brackets) or a home network address. Any other address is refused:

```bash
node bin/home-server.mjs init --bind-ip 0.0.0.0
```

```text
init: --bind-ip must be 127.0.0.1, this server's Tailscale IP (100.64.0.0/10 or fd7a:115c:a1e0::/48) or a home network address
```

After `init`, edit `.env` and set the data folders, `PUID`/`PGID`, `TZ` and the backup repositories, and create the folders as the setup guide shows. Then copy `secrets/restic_password` to a safe place. Without it, nobody can read the backups, including you.

### Check the settings: `check`

`check` reads the files in the current folder the way `docker compose` does: `compose.yaml` plus a `compose.override.yaml` next to it, or the files in `COMPOSE_FILE`, with variables from the shell winning over `.env`. It does not start, pull or contact anything. Right after `init`, before any backup has run:

```bash
node bin/home-server.mjs check
```

```text
home-server check: compose.yaml
services: caddy, syncthing, immich-server, immich-machine-learning, redis, database, backup, backup-offsite

WARN  backup-offsite-missing .env: BACKUP_REPO_OFFSITE is empty, so no copy is kept in another place (the 1 in 3-2-1)
                              Fix: Set BACKUP_REPO_OFFSITE to a restic rest-server in another place that runs with --append-only, for example rest:http://100.64.0.20:8000/home.
WARN  backup-never-run       state/last-backup: no backup has finished yet
                              Fix: Run ./scripts/backup.sh and schedule it daily.
WARN  restore-never-tested   state/last-restore-test: no restore test has passed yet, so nobody knows if the backups can be restored
                              Fix: Run ./scripts/restore-test.sh and schedule it monthly.
INFO  image-no-digest        caddy: image "caddy:2.11.9-alpine" has no digest, so the registry decides what the tag points to
INFO  tailscale-socket       caddy: can ask Tailscale on the host for information, and for certificates if TS_PERMIT_CERT_UID allows its user
...
INFO  root-explained         backup-offsite: starts as root: it must write restored files with their owners during a restore test

0 error(s), 3 warning(s), 18 note(s) - passed
```

The warnings go away when `BACKUP_REPO_OFFSITE` is set and the first backup and restore test have run.

This is what a Compose file with common mistakes looks like to the checker (an `nginx:latest` service on `8080:80`, with a password in the file and the Docker socket mounted):

```bash
node bin/home-server.mjs check --file bad.yaml --skip-state
```

```text
home-server check: bad.yaml
services: web

ERROR port-all-interfaces    web: port "8080:80" opens on every network interface (Docker's default), and Docker's rules bypass host firewalls such as ufw
                              Fix: Bind it to one address, for example "${BIND_IP}:443:443" with BIND_IP set to 127.0.0.1 or this server's Tailscale IP (100.x.y.z).
ERROR image-moving-tag       web: image "nginx:latest" uses the moving tag "latest"
                              Fix: Use an exact version, so an update happens only when you choose it.
ERROR docker-socket          web: mounts the container engine socket (/var/run/docker.sock), which gives root on the host
                              Fix: Remove this mount.
ERROR secret-in-compose      web: ADMIN_PASSWORD has a value written in the Compose file
                              Fix: Move it to .env (not committed) and write ADMIN_PASSWORD: ${ADMIN_PASSWORD}, or use a Compose secret.
WARN  no-new-privileges      web: can gain new privileges through setuid programs
                              Fix: Add security_opt: ["no-new-privileges:true"].
WARN  runs-as-root           web: runs as root (no user: is set)
                              Fix: Set user: "1000:1000" if the image supports it, or write why it cannot in x-root-reason.
WARN  healthcheck-missing    web: has no health check, so a stuck service looks healthy
                              Fix: Add a healthcheck that calls the service's own health endpoint.
WARN  restart-missing        web: does not restart after a crash or a reboot
                              Fix: Add restart: unless-stopped.
INFO  image-no-digest        web: image "nginx:latest" has no digest, so the registry decides what the tag points to

4 error(s), 4 warning(s), 1 note(s) - failed
```

The checker never prints the value of a variable or a secret, only its name.

### Options

| Option | What it does |
|---|---|
| `--file FILE` | Compose file to check. Repeat it for several files; later files are merged into earlier ones. Without it, the checker uses `COMPOSE_FILE` (from the shell or `.env`), or `compose.yaml` and its override file, as Compose does. |
| `--env-file FILE` | The settings file (default: `.env`). Use `--env-file .env.example` to check the template. |
| `--strict` | Fail on warnings too. |
| `--skip-state` | Do not report missing or old backups and restore tests. Use it on a computer that is not the server, or in CI. |
| `--quiet` | Print only errors and warnings. |
| `--json` | Print the result as JSON. |
| `--dir DIR` | The home server folder (default: the current folder). |

### Fail on warnings: `--strict`

By default, only errors fail the check. With `--strict`, warnings fail it too. On the same folder as above, before any backup has run:

```bash
node bin/home-server.mjs check --strict --quiet
```

```text
home-server check: compose.yaml
services: caddy, syncthing, immich-server, immich-machine-learning, redis, database, backup, backup-offsite

WARN  backup-offsite-missing .env: BACKUP_REPO_OFFSITE is empty, so no copy is kept in another place (the 1 in 3-2-1)
                              Fix: Set BACKUP_REPO_OFFSITE to a restic rest-server in another place that runs with --append-only, for example rest:http://100.64.0.20:8000/home.
WARN  backup-never-run       state/last-backup: no backup has finished yet
                              Fix: Run ./scripts/backup.sh and schedule it daily.
WARN  restore-never-tested   state/last-restore-test: no restore test has passed yet, so nobody knows if the backups can be restored
                              Fix: Run ./scripts/restore-test.sh and schedule it monthly.

0 error(s), 3 warning(s), 18 note(s) - failed (strict)
```

### Machine-readable output: `--json`

With `BACKUP_REPO_OFFSITE` set in `.env`:

```bash
node bin/home-server.mjs check --json --skip-state
```

```json
{
  "version": "0.1.0",
  "passed": true,
  "strict": false,
  "files": [
    "compose.yaml"
  ],
  "services": [
    "caddy",
    "syncthing",
    "immich-server",
    "immich-machine-learning",
    "redis",
    "database",
    "backup",
    "backup-offsite"
  ],
  "count": {
    "error": 0,
    "warn": 0,
    "info": 18
  },
  "findings": [
    {
      "id": "image-no-digest",
      "severity": "info",
      "service": "caddy",
      "message": "image \"caddy:2.11.9-alpine\" has no digest, so the registry decides what the tag points to",
      "fix": "Optional: add the digest that `docker compose config --resolve-image-digests` prints."
    },
    {
      "id": "tailscale-socket",
      "severity": "info",
      "service": "caddy",
      "message": "can ask Tailscale on the host for information, and for certificates if TS_PERMIT_CERT_UID allows its user",
      "fix": "Nothing to do if this is Caddy fetching HTTPS certificates."
    },
...
  ]
}
```

Each finding has a stable `id`, a `severity` (`error`, `warn` or `info`), a `message` and a `fix`, plus `service` or `file` to show where it is.

### Before a backup: `preflight`

`scripts/backup.sh` runs this first. It checks that the backup disk is mounted (the file `.home-server-backup-disk` is next to the repository folder) and that no source folder is missing or empty, and counts the files of each source for the restore test. On a test folder where the disk was not mounted:

```bash
node bin/home-server.mjs preflight
```

```text
FAILED: the backup disk is not mounted: /mnt/backup-disk/.home-server-backup-disk is missing
        Fix: Mount the backup disk. On the first setup only, after mounting it, run: touch /mnt/backup-disk/.home-server-backup-disk
```

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Passed: no errors (and no warnings with `--strict`). |
| `1` | Problems found. |
| `2` | Wrong usage, for example an unknown option or an address that `init` refuses. |

## What is in the stack

| Service | Role | Version | Licence | Link |
|---|---|---|---|---|
| Caddy | HTTPS for both web interfaces, certificates from Tailscale. Runs as user 10443, not root. | `caddy:2.11.9-alpine` | Apache-2.0 | <https://caddyserver.com/> |
| Syncthing | Keeps folders in sync between your computers and the server | `syncthing/syncthing:2.2.0` | MPL-2.0 | <https://syncthing.net/> |
| Immich (profile `photos`) | Photo and video backup from phones, with albums and search | `v3.4.2` (`IMMICH_VERSION`) | AGPL-3.0 | <https://immich.app/> |
| Valkey (profile `photos`) | Cache for Immich | `valkey:9`, pinned by digest | BSD-3-Clause | <https://valkey.io/> |
| PostgreSQL (profile `photos`) | Database for Immich, Immich's own image with VectorChord | `14-vectorchord0.4.3-pgvectors0.2.0`, pinned by digest | PostgreSQL License (the extensions have their own licences) | <https://www.postgresql.org/> |
| restic (profile `backup`) | Encrypted backups to a local and an off-site repository | `restic/restic:0.20.0` | BSD-2-Clause | <https://restic.net/> |
| Tailscale | Private network between your devices. Installed on the host, not in Compose. | your distribution's current package | BSD-3-Clause (client) | <https://tailscale.com/> |

Immich serves `https://<server-name>`. The Syncthing web interface serves `https://<server-name>:8443`. The Immich, Valkey and PostgreSQL settings follow Immich's official Compose file for v3.4.2.

## Security defaults

- **One address for every port.** Each published port is written as `${BIND_IP}:PORT:PORT`. Docker publishes ports on every address by default, and its rules are applied before firewalls such as ufw, so a port without an address is open to every network the computer is on. `BIND_IP` is `127.0.0.1` or the Tailscale IP. Compose refuses to start if it is empty.
- **Nothing opened on the router.** Tailscale connects your devices without port forwarding. Docker Engine 28 or later is required: before 28.0.0, computers on the same local network could reach ports published on `127.0.0.1`.
- **Data folders are never created by Docker.** Every data mount has `create_host_path: false`, so an unmounted disk stops the service instead of filling the system disk.
- **Secrets generated on the server.** `init` creates `DB_PASSWORD` (32 letters and digits, as Immich requires) and `secrets/restic_password` (48 characters), with mode 600. It never prints them and never overwrites them. `.gitignore` keeps `.env`, `secrets/`, `state/` and `restore-test/` out of git, and the checker fails if it does not.
- **Exact image versions.** No `latest`. The Valkey and PostgreSQL images are also pinned by digest, as in Immich's Compose file.
- **Fewer privileges.** Every service has `no-new-privileges:true`. Caddy runs as a fixed non-root user that Tailscale allows to fetch certificates only (`TS_PERMIT_CERT_UID`). Caddy and restic run with a read-only file system and `cap_drop: ALL`, and add back only the capabilities they need. Every service that starts as root says why in `x-root-reason`.
- **Internal network for the database.** Immich's PostgreSQL and Valkey are on an `internal: true` network, with no route to the internet.
- **Syncthing kept private.** Its web interface listens only inside its container until you have set a password with `scripts/syncthing-password.sh`, which reads the password without showing it and never puts it on a command line. The guide also turns off global discovery, relays, NAT traversal and local discovery.
- **Visible to `docker inspect`.** Environment variables such as `DB_PASSWORD` can be read by anyone who can run `docker`. Keep the `docker` group empty. The restic password is a Compose secret and is not shown there.
- **Health checks and restarts.** Every long-running service has a health check (Immich uses the one in its image) and `restart: unless-stopped`.

## Backups and the restore test

The 3-2-1 rule asks for three copies of your important files, on two different kinds of storage, with one copy in another place ([CISA: Back up business data](https://www.cisa.gov/back-business-data)). Here:

1. The data on the server.
2. A restic repository on a second disk (`BACKUP_REPO_LOCAL`).
3. A copy in another place (`BACKUP_REPO_OFFSITE`): best, a restic rest-server with `--append-only` on a computer at a relative's home, reached over Tailscale. This server can add snapshots there but never delete them.

`scripts/backup.sh` first runs `preflight` (above). Then it writes a new random canary file, backs up the Syncthing folders, the Immich library (with its nightly database dumps) and the canary to the local repository, checks the repository, and only then removes old snapshots (7 daily, 5 weekly, 12 monthly). It copies the snapshots to the off-site repository with `restic copy --no-lock`, so the local repository can stay read-only for that job, and checks the copy. Old off-site snapshots are removed on the off-site computer itself.

`scripts/restore-test.sh` proves that the backups can be restored. For each repository it reads and checks 5% of the stored data, restores the canary file from the latest snapshot and compares it with the original, and for each source folder compares the number of files in the snapshot with the number counted at backup time and restores one file. It records the date only when every step passes.

Run both as root on the server, and schedule them (the setup guide has the crontab lines). The first backup needs `--init` to create the repositories; later runs refuse to create one, so an unmounted disk is not mistaken for a new one:

```bash
sudo ./scripts/backup.sh --init
sudo ./scripts/restore-test.sh
```

`check` warns when no backup has finished in 2 days, and when no restore test has passed in 35 days. Keep `secrets/restic_password` away from the server too: without it, the backups cannot be read. The [setup guide](docs/setup-guide.md#9-test-the-restore-not-just-the-backup) also describes a full restore drill on a spare computer.

## The checker's rules

The checker has about 70 rules. Each has a stable id and a severity: **error** fails the check, **warn** fails it only with `--strict`, and **info** is a note. In short:

- **Files:** override files that Compose loads on its own, several default files, `include:` and `extends:`, variables from the shell that win over `.env`.
- **Ports:** no address or `0.0.0.0`, public addresses, home network addresses, the host network.
- **Images:** no tag, moving tags such as `latest`, major-only tags, no digest.
- **Privileges:** `privileged`, host namespaces, `userns_mode: host`, seccomp or AppArmor turned off, dangerous capabilities, devices, missing `no-new-privileges`, root without a written reason.
- **Mounts:** the Docker socket, the Tailscale socket, and system paths such as `/etc` or `/` (also written as `/srv/../etc`).
- **Health:** missing or disabled health checks, no restart policy.
- **Secrets:** passwords written in the Compose file (in variables, `${VAR:-default}` values, commands, health checks or labels), empty, short or default secrets in `.env`, missing secret files, files that other users can read, and a `.gitignore` that does not keep them out of git.
- **Backups:** no local or off-site repository, an `sftp:` off-site repository that cannot work in the container, a repository inside the data it backs up, old backups and old restore tests.
- **Caddy:** automatic HTTPS turned off, `http://` sites, unknown upstreams, a `SERVER_NAME` that does not match the Tailscale address.

The full list, with every id, is in [docs/CHECKS.md](docs/CHECKS.md).

## FAQ

### Can I try it on the server alone first?

Yes. Keep `BIND_IP=127.0.0.1` and `SERVER_NAME=localhost`, the defaults in `.env.example`. Then only the server itself can reach the services, and Caddy uses its own local certificate. Tailscale must still be installed, because the Caddy service mounts the Tailscale folder `/var/run/tailscale` and Compose does not create it.

### Can I use it without Immich?

Yes. Immich is in the `photos` profile. `docker compose up -d` starts only Caddy and Syncthing. Caddy still points `https://<server-name>` at Immich, so that address will not work until you start the `photos` profile.

### Can I use WireGuard instead of Tailscale?

Yes, but WireGuard needs one UDP port forwarded on the router. Set `BIND_IP` to the server's WireGuard address. The checker reports a home network address as a warning and a public address as an error. The setup guide explains this.

### Does `check` need Docker?

No. It reads the files with its own YAML reader and fills in the `${VARIABLE}` values from the shell and `.env` the way Compose does. If Docker is installed, `docker compose config --quiet` is a useful second check. The checker does not read YAML anchors, aliases or merge keys, and does not follow `include:` or `extends:`; it reports them. For those files, check the output of `docker compose config --no-interpolate`.

### Why do some services start as root?

The images need it: restic to read files owned by every service, Syncthing's entrypoint to switch to the user in `PUID`, and the Immich, Valkey and PostgreSQL images as in Immich's own Compose file. Caddy does not: it runs as user 10443. Each reason is written in `x-root-reason` next to the service, and the checker shows it as a note.

### What if I lose `secrets/restic_password`?

Then the backups cannot be read by anyone. restic has no way to recover it. Keep a copy in your password manager or on paper in a safe place.

## Limits

- **Not yet run on a real home server.** The [Server workflow](.github/workflows/server.yml) passes on GitHub Actions: it runs `docker compose config` for every profile, starts Caddy and Syncthing, sets and tests the Syncthing login, runs a real restic backup and restore test, and checks that an unmounted backup disk stops the backup. Immich is only checked with `docker compose config`; Caddy's Tailscale certificates and a real rest-server are not covered by it.
- **The local tests use a stand-in for Docker.** `scripts/backup.sh` and `scripts/restore-test.sh` are tested against [tests/fake-compose.mjs](tests/fake-compose.mjs), which imitates the few restic commands the scripts call, with plain folders as repositories.
- **The checker reads files, not the running system.** It cannot see a port opened by another program, a container started by hand, or a router setting.
- **Linux servers only.** Windows and macOS servers are not covered. The file permission checks run on Linux and macOS only.
- **No automatic digest pinning.** The checker reports images without a digest as a note; adding digests is up to you.

## Contributing

Bug reports and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you start. Run the tests with `npm test`. For security problems, follow [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE).

Made by [malik7mb7](https://malik7mb7.com/en/).
