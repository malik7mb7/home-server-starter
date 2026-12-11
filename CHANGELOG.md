# Changelog

All notable changes to home-server-starter are listed here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-11

### Added

- `compose.yaml` with Caddy (HTTPS) and Syncthing, an optional `photos` profile with Immich, and a `backup` profile with restic. Every port binds to `BIND_IP` (127.0.0.1 or a Tailscale IP); exact image versions; health checks; `no-new-privileges`.
- `home-server init`: creates `.env` and generates the database and backup passwords without printing them.
- `home-server check`: an offline checker for the Compose files, `.env`, secrets, `.gitignore`, the Caddyfile, the 3-2-1 backup settings, and the age of the last backup and restore test.
- `scripts/backup.sh` and `scripts/restore-test.sh`: restic backups to a local and an off-site repository, and a restore test that restores a canary file and compares it.
- Setup guide in English and Arabic.
- `home-server preflight`, run by `scripts/backup.sh`: stops the backup when the backup disk is not mounted (marker file `.home-server-backup-disk`), or a source folder is missing or empty, and counts the files of each source.
- `scripts/backup.sh --init`: repositories are created only on request; `restic check` runs before `forget --prune`; the off-site copy uses `restic copy --no-lock` and is never pruned from the server.
- `scripts/restore-test.sh` compares the number of files in each source with the count from the backup, and restores and checks one file per source.
- Checker: reads override files, `COMPOSE_FILE` and shell variables the way Compose does; new rules `compose-override`, `compose-several-files`, `compose-include`, `compose-extends`, `env-from-shell`, `protection-off`, `tailscale-socket`, `tailscale-socket-file`, `secret-default`, `one-shot`, `one-shot-invalid` and `backup-offsite-sftp`.
- `.github/workflows/server.yml`: runs `docker compose config` for every profile, starts Caddy and Syncthing, and runs a real backup and restore test on GitHub Actions.
- `scripts/syncthing-password.sh`: sets the Syncthing web interface login with `syncthing generate`, reading the password without showing it.
- The checker reads `privileged`, `healthcheck.disable`, `read_only` and `x-one-shot` as true also when written as a string (`"true"`, `yes`, `on`) or set from a variable, as Compose does. `privileged: "true"` and `privileged: ${PRIV}` used to pass.
- `scripts/backup.sh` and `scripts/restore-test.sh` stop at once when the node command cannot be found, and name cron's short PATH as the likely cause. The crontab examples in both guides start with a `PATH=` line.
- CI runs the tests on Ubuntu, Windows and macOS.
- `scripts/restore-test.sh` counts files in subfolders too (`restic ls --recursive`) and tests every source folder: `docker compose run` gets no standard input, so it cannot read the rest of the loop's input.
- The restore test accepts up to 2 missing files as well as up to 10%, because Syncthing's database files change during a backup; a source with files that comes back empty always fails.
- The Server workflow proves the Syncthing login the way the web page signs in (`/rest/noauth/auth/password`, then the session cookie and the `X-CSRF-Token-<id>` header), because Basic auth alone is refused on `/rest` with "CSRF Error" (403).

### Changed

- Caddy runs as user 10443, with `TS_PERMIT_CERT_UID` in Tailscale; its data is in folders on disk, and it mounts the folder `/var/run/tailscale`.
- Every data folder has `create_host_path: false`. Docker Engine 28 or later is required.
- PostgreSQL and Valkey are on an internal network.
- The Syncthing web interface listens only inside its container until a password is set.
- `network_mode: host` is an error; `userns_mode: host` and `cgroup: host` are reported; `../` in paths is resolved before the check; secrets in commands, health checks, labels and `${VAR:-default}` values are reported.
- `init` writes `.env` in one step, refuses duplicate keys, and accepts Tailscale IPv6 addresses in brackets.
- The `.gitignore` check honours `!` lines.
- The off-site example is a restic rest-server with `--append-only`, not SFTP.
