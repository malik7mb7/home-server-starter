# What `home-server check` looks at

The checker reads files only. It does not start, pull or contact anything, and it never prints the value of a variable or a secret, only its name.

It reads the files the way `docker compose` does: the first of `compose.yaml`, `compose.yml`, `docker-compose.yml`, `docker-compose.yaml`, plus the first override file next to it (`compose.override.yml`, `compose.override.yaml`, `docker-compose.override.yml`, `docker-compose.override.yaml`), unless `--file` or `COMPOSE_FILE` names the files. Variables set in the shell win over `.env`. It checks the services of every profile, so `COMPOSE_PROFILES` cannot hide one.

Severity: **error** fails the check. **warn** fails it only with `--strict`. **info** is a note.

## Services (each service in the Compose files)

| Id | Severity | What it means |
|---|---|---|
| `port-all-interfaces` | error | A port has no host address, `0.0.0.0` or `::`, so it opens on every network interface. Docker's own firewall rules are applied before ufw's, so ufw does not stop it. Also reported when the address comes from a variable that is empty. |
| `port-public` | error | A port is bound to a public address. |
| `port-lan` | warn | A port is bound to a home network address (10/8, 172.16/12, 192.168/16, link-local, fc00::/7 except the Tailscale range), so every device on the Wi-Fi can reach it. Tailscale addresses (100.64.0.0/10 and fd7a:115c:a1e0::/48) are accepted. |
| `port-invalid` | error | A port mapping cannot be read, or its host address is not an IP address. |
| `host-network` | error | `network_mode: host`: every port the service listens on is open on all addresses. |
| `image-missing` | error | No `image` and no `build`. |
| `image-invalid` | error | A digest that is not `sha256:` and 64 hex characters. |
| `image-no-tag` | error | No tag, which means `latest`. |
| `image-moving-tag` | error | `latest`, `release`, `edge`, `stable` and similar tags. |
| `image-floating-tag` | warn | Only a major or minor version, such as `2` or `v3`. Not reported when a digest is given. |
| `image-no-digest` | info | No `@sha256:` digest. `docker compose config --resolve-image-digests` prints them. |
| `privileged` | error | `privileged: true`. |
| `host-namespace` | error | `pid`, `ipc`, `uts` or `cgroup` set to `host`, or `userns_mode: host`. |
| `protection-off` | error | `security_opt` with `seccomp:unconfined`, `apparmor:unconfined`, `label:disable` or `systempaths=unconfined` (with `:` or `=`). |
| `dangerous-capability` | error | `cap_add` with ALL, SYS_ADMIN, SYS_MODULE, SYS_PTRACE, SYS_RAWIO, SYS_BOOT, BPF or PERFMON. |
| `risky-capability` | warn | `cap_add` with NET_ADMIN, NET_RAW, SYS_TIME, MKNOD or DAC_READ_SEARCH. |
| `devices` | warn | Host devices are passed in. |
| `no-new-privileges` | warn | `security_opt` lacks `no-new-privileges:true`. |
| `runs-as-root` | warn | No `user:`, no `PUID`, and no reason written in `x-root-reason`. |
| `root-explained` | info | Starts as root, with the reason in `x-root-reason` or a `PUID` to switch to. |
| `docker-socket` | error | The Docker, Podman or containerd socket is mounted. That gives root on the host. |
| `tailscale-socket` | warn / info | The Tailscale socket folder is mounted. A warning when the service runs as root: it could change Tailscale settings, for example turn on Funnel. A note for a fixed non-root user, which `TS_PERMIT_CERT_UID` can allow to fetch certificates only. |
| `tailscale-socket-file` | warn | The socket file itself is mounted. tailscaled makes a new file when it restarts; mount the folder `/var/run/tailscale`. |
| `host-system-path` | error | `/`, `/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/root`, `/usr`, `/var/lib/docker` and similar are mounted. `/etc/localtime` and `/etc/timezone` are allowed read-only. Paths are normalised first, so `/srv/../etc` is `/etc`. |
| `healthcheck-missing` | warn | No health check. Skipped for one-shot jobs (see `one-shot`). |
| `healthcheck-disabled` | warn | `disable: true` or `test: ["NONE"]`. |
| `healthcheck-from-image` | info | `disable: false`: the image's own health check is used. |
| `restart-missing` | warn | No restart policy. Skipped for one-shot jobs. |
| `one-shot` | info | `x-one-shot: true` on a job in a profile that publishes no ports and does not restart, such as the backup. It needs no health check or restart policy. |
| `one-shot-invalid` | warn | `x-one-shot: true` on any other service. It is ignored, and every check runs. |
| `secret-in-compose` | error | A password, token or key is written in the Compose file: as the value of a variable named like one, in `command`, `entrypoint` or the health check (`--password x`, `--token=x`, `PASSWORD=x`, `user:password@host`), or in a label. `${NAME}` references, `*_FILE` variables and `$$NAME` are fine. |
| `secret-default` | error | `${PASSWORD:-value}`: a password-like variable has a default written in the Compose file, used whenever `.env` does not set it. |
| `env-file-all` | info | `env_file: .env` passes every variable, including passwords, to the service. |
| `service-invalid` | error | A service is not a mapping. |

## The project

| Id | Severity | What it means |
|---|---|---|
| `env-from-shell` | warn / info | A variable the Compose files use (or `COMPOSE_FILE`, `COMPOSE_PROFILES`) is set in the shell. A warning when it differs from `.env`, a note when `.env` does not set it. |
| `env-missing`, `env-unreadable` | error | No `.env`. The other checks need it; use `--env-file .env.example` to check the template. |
| `env-syntax` | warn | A line in `.env` is not `NAME=value`, or a name is set twice. |
| `env-permissions` | warn | `.env` can be read by other users (Linux and macOS). |
| `compose-missing` | error | No `compose.yaml`, `compose.yml`, `docker-compose.yml` or `docker-compose.yaml`, or a named file is missing. `COMPOSE_FILE` is followed. |
| `compose-override` | info | An override file is read too, because Compose loads it on its own. |
| `compose-several-files` | warn | Several default files, or several override files, exist. Compose reads only the first of each. |
| `compose-include`, `compose-extends` | error | `include:` or `extends:` brings in settings from other files, which the checker does not follow. Check the output of `docker compose config --no-interpolate` instead. |
| `compose-syntax` | error | The YAML cannot be read, or uses anchors, aliases, tags, merge keys or several documents. Check the output of `docker compose config` instead; it writes these out. |
| `no-services` | error | No `services:`. |
| `interpolation` | error | A `${NAME:?message}` variable is empty, or a reference is broken. |
| `env-unset-variable` | warn | The Compose file uses a variable that `.env` does not set. |
| `secret-empty` | error | A password-like variable that the Compose file uses is empty. |
| `secret-weak` | error | It is a default (`postgres`, `changeme`, ...) or shorter than 16 characters. |
| `secret-characters` | error | `DB_PASSWORD` has characters other than A-Z, a-z and 0-9, which Immich asks for. |
| `secret-file-missing`, `secret-file-empty` | error | A file under top-level `secrets:` is missing or empty. |
| `secret-file-permissions` | warn | Other users can read a secret file (Linux and macOS). |
| `gitignore` | error | `.gitignore` does not keep `.env`, or the folder that holds secret files, out of git. Later lines win, as in git, so `!.env` after `.env` is reported. |
| `backup-repo-missing` | warn | `BACKUP_REPO_LOCAL` is empty. |
| `backup-inside-data` | warn | The local backup repository is inside a folder it backs up. |
| `backup-offsite-missing` | warn | `BACKUP_REPO_OFFSITE` is empty: no copy in another place. |
| `backup-offsite-sftp` | warn | The off-site repository uses `sftp:`, but the restic container has no SSH key or `known_hosts`. Use a rest-server with `--append-only`. |
| `backup-offsite-local-path` | info | The off-site repository is a local path (fine for a disk you take elsewhere). |
| `backup-never-run`, `backup-old` | warn | No finished backup, or none in the last 2 days. Reads `state/last-backup`. |
| `restore-never-tested`, `restore-test-old` | warn | No passed restore test, or none in the last 35 days. Reads `state/last-restore-test`. |
| `caddyfile-missing` | warn | The Caddyfile mounted into the Caddy service cannot be read. |
| `caddy-https-off` | error | `auto_https off`. |
| `caddy-http-site` | warn | A site address starts with `http://`. |
| `caddy-unknown-upstream` | warn | `reverse_proxy` points at a name that is not a service. |
| `server-name` | warn | `BIND_IP` is a Tailscale address but `SERVER_NAME` is not a `.ts.net` name. |

The backup checks run when the Compose files use `BACKUP_REPO_LOCAL` or `BACKUP_REPO_OFFSITE`. Use `--skip-state` on a computer that is not the server.

## Before a backup: `home-server preflight`

`scripts/backup.sh` runs `node bin/home-server.mjs preflight` before restic starts. It stops the backup when:

- the Compose files have an error (the same as `check`);
- the folder that holds `BACKUP_REPO_LOCAL` has no `.home-server-backup-disk` file, which means the backup disk is not mounted;
- the `BACKUP_REPO_LOCAL` folder does not exist;
- a source folder of the `backup` service (`SYNC_DIR`, `UPLOAD_LOCATION`) is missing, or empty without a `.home-server-empty-ok` file.

When it passes, it writes `state/preflight.txt` with the number of files in each source, which `restore-test.sh` compares with the snapshot.
