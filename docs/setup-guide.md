# Setup guide

This guide turns an old computer into a home server for your files and photos. Only your own devices can reach it, through Tailscale. Nothing is opened on your router.

[الدليل بالعربية](setup-guide.ar.md)

## What you get

| Service | What it does | Address |
|---|---|---|
| Immich | Photo and video backup from your phones, with albums and search | `https://<server-name>` |
| Syncthing | Keeps folders in sync between your computers and the server | `https://<server-name>:8443` |
| Caddy | Serves both over HTTPS, with certificates from Tailscale | - |
| restic | Encrypted backups to a second disk and to another place | runs from `scripts/backup.sh` |

## Before you start

- A 64-bit computer that can stay on. For Immich: at least 6 GB of memory and 2 CPU cores (8 GB and 4 cores are recommended). Syncthing alone needs much less.
- A second disk for backups (a USB disk works), and a second computer in another place for the off-site copy, such as a small computer at a relative's home.
- A current Debian or Ubuntu installed on the server.
- A Tailscale account.

## 1. Install Docker Engine 28 or later

Follow the official guide for your system: <https://docs.docker.com/engine/install/>. Then check:

```sh
docker version --format '{{.Server.Version}}'   # 28.0.0 or later
docker compose version
```

Version 28 is required. Before Docker Engine 28.0.0, other computers on the same local network could reach a port published on `127.0.0.1` ([Docker Engine 28 release notes](https://docs.docker.com/engine/release-notes/28/)).

Keep the `docker` group empty. Anyone who can run `docker` is root on the server, and `docker inspect` shows every environment variable of a container, including `DB_PASSWORD`. The restic password is a Compose secret, so it does not appear there.

## 2. Install Tailscale and turn on HTTPS

1. Install Tailscale with the official instructions: <https://tailscale.com/download/linux>.
2. Connect the server: `sudo tailscale up`.
3. In the Tailscale admin console, open **DNS**, turn on **MagicDNS**, then **Enable HTTPS**.
4. In the admin console, open **Machines**, open the server's menu, and choose **Disable key expiry**. Otherwise the server leaves your tailnet when its key expires, and nobody can reach it until someone signs in on it again.
5. Note the server's address and name:

   ```sh
   tailscale ip -4          # for example 100.101.102.103
   ```

   Use exactly this address. Some Internet providers give routers addresses from the same range (100.64.0.0/10), so an address that starts with 100 is not always a Tailscale address. The full name is shown in the admin console under **Machines**, for example `home.tail1234.ts.net`.

> Machine names appear in public Certificate Transparency logs when HTTPS certificates are issued. Choose a name that says nothing private.

Install Tailscale on your phone and laptop too, and sign in with the same account. Only devices in your tailnet can reach the server.

### Let Caddy fetch certificates, and nothing else

Caddy runs as the fixed user 10443, not as root. Allow that user to fetch HTTPS certificates from Tailscale. Add this line to `/etc/default/tailscaled`, then restart Tailscale:

```sh
echo 'TS_PERMIT_CERT_UID=10443' | sudo tee -a /etc/default/tailscaled
sudo systemctl restart tailscaled
```

Caddy can then ask for certificates, but it cannot change Tailscale settings such as Funnel, which would publish a service to the internet.

### Start Docker after Tailscale

The ports bind to the Tailscale address. If Docker starts before Tailscale has its address, the containers cannot start. Make Docker wait for it:

```sh
sudo systemctl edit docker.service
```

Add these lines in the empty part at the top, then save:

```ini
[Unit]
After=tailscaled.service
Wants=tailscaled.service

[Service]
ExecStartPre=/bin/sh -c 'for i in $(seq 1 60); do tailscale ip -4 >/dev/null 2>&1 && exit 0; sleep 1; done; exit 0'
```

Docker then waits up to one minute for the Tailscale address.

## 3. Install Node.js 22 or newer

The setup and check commands, and the backup scripts, need it: <https://nodejs.org/en/download>.

## 4. Get the files and create the secrets

```sh
git clone https://github.com/malik7mb7/home-server-starter.git
cd home-server-starter
node bin/home-server.mjs init --bind-ip 100.101.102.103 --server-name home.tail1234.ts.net
```

`init` creates `.env` and `secrets/restic_password` with random values and prints only file names. A Tailscale IPv6 address (`tailscale ip -6`) also works; `init` writes it in brackets. Then:

- Edit `.env`: set the folders (`CADDY_DIR`, `SYNC_DIR`, `UPLOAD_LOCATION`, `DB_DATA_LOCATION`), `PUID`/`PGID` (`id -u`, `id -g`), `TZ`, and the backup repositories.
- **Copy `secrets/restic_password` to your password manager, or write it on paper and keep it safe.** Without it, nobody can read the backups, including you.

### Create the folders

Docker does not create the data folders. If a disk is not mounted, the service does not start, instead of filling an empty folder on the system disk. Create them once, with the paths from `.env`:

```sh
sudo install -d -m 700 -o 10443 -g 10443 /srv/home-server/caddy/data /srv/home-server/caddy/config
sudo install -d -o "$(id -u)" -g "$(id -g)" /srv/home-server/syncthing
sudo install -d /srv/home-server/photos /srv/home-server/postgres
```

## 5. Check before you start anything

```sh
node bin/home-server.mjs check
```

Fix every `ERROR`. The warnings about backups that never ran go away after step 8. Variables set in your shell win over `.env`, as they do in Compose; the checker reports when that happens. Compose can also check the files: `docker compose config --quiet`.

If you add your own `compose.override.yaml`, the checker reads it too, as `docker compose` does. It cannot follow `include:` or `extends:`; for those, check the merged result: `docker compose config --no-interpolate > resolved.yaml`, then `node bin/home-server.mjs check --file resolved.yaml`.

## 6. Start the services

```sh
docker compose up -d                       # Caddy and Syncthing
docker compose --profile photos up -d      # add Immich
docker compose ps                          # every service should become "healthy"
```

Without the `photos` profile, `https://<server-name>` has nothing to show yet; Syncthing is on port 8443. Tailscale must be installed even for a first test on `127.0.0.1`, because Caddy mounts its folder `/var/run/tailscale`.

Immich's database and Redis are on an internal network: they have no route to the internet, and only the Immich server can reach them.

## 7. First use

### Syncthing

Its web interface is not reachable at first: it listens only inside its container, so that nobody can use it before it has a password. Set a user name and a password from the command line:

```sh
./scripts/syncthing-password.sh YOUR-NAME
```

It asks for the password without showing it (at least 12 characters), stops Syncthing, writes the user name and a hash of the password into Syncthing's settings with `syncthing generate`, and starts Syncthing again. The password never appears on a command line or in a log.

Then make the web interface reachable through Caddy: in `.env`, remove the `#` before `SYNCTHING_GUI_ADDRESS=0.0.0.0:8384`, and run `docker compose up -d syncthing`. Open `https://<server-name>:8443` and sign in. To change the password later, run the script again.

Then keep Syncthing inside your tailnet. In **Actions > Settings > Connections**, turn off:

- **Global Discovery**: it announces the server to public discovery servers.
- **Local Discovery**: it announces the server on the local network.
- **Enable Relaying**: it sends data through public relay servers when a direct connection fails.
- **Enable NAT traversal**: it asks the router to open a port.

Without discovery, devices find each other by address. On each of your devices, add the server with the address `tcp://100.101.102.103:22000` (your server's Tailscale address), and on the server, add each device with its own Tailscale address.

### Immich

Open `https://<server-name>` and create the admin account. In the phone app, enter the same address as the server URL.

## 8. Backups: 3-2-1

The 3-2-1 rule: keep **3** copies of your data, on **2** kinds of storage, with **1** copy in another place. Here: the data on the server, a restic repository on a second disk (`BACKUP_REPO_LOCAL`), and a copy in another place (`BACKUP_REPO_OFFSITE`).

### The backup disk

1. Mount the backup disk, for example at `/mnt/backup-disk`, and make it mount at boot.
2. With the disk mounted, mark it and create the repository folder:

   ```sh
   sudo touch /mnt/backup-disk/.home-server-backup-disk
   sudo mkdir /mnt/backup-disk/restic
   ```

   `BACKUP_REPO_LOCAL` must be a folder inside the disk, here `/mnt/backup-disk/restic`. Before every backup, `scripts/backup.sh` checks that the marker file is there. If the disk is not mounted, the marker is missing and nothing is backed up.

The backup also stops if a source folder (`SYNC_DIR`, `UPLOAD_LOCATION`) is missing or empty, because that usually means a disk is not mounted. If you do not use Immich, its folder stays empty; allow that once with `sudo touch /srv/home-server/photos/.home-server-empty-ok`.

### The off-site copy: append-only

The best off-site copy is one that this server can add to but never delete. Then a person or program that takes over the server cannot delete the old backups too.

On a second computer in another place, also in your tailnet, run restic's rest-server ([restic rest-server](https://github.com/restic/rest-server)) with `--append-only` and a password file (htpasswd). Then:

1. Set `BACKUP_REPO_OFFSITE` in `.env`, for example `rest:http://100.64.0.20:8000/home`, with that computer's Tailscale address. The connection runs inside Tailscale, which encrypts it, and restic encrypts the data too.
2. Put the rest-server user name and password in `secrets/offsite.env`:

   ```sh
   RESTIC_REST_USERNAME=home
   RESTIC_REST_PASSWORD=the-password-from-htpasswd
   ```

   Then run `chmod 600 secrets/offsite.env`.

`backup.sh` never removes snapshots from the off-site repository. Remove old ones on the off-site computer itself, with direct access to its folder, for example every few months:

```sh
restic -r /path/to/rest-server/data/home forget --host home-server --keep-daily 7 --keep-weekly 5 --keep-monthly 12 --prune
```

An S3-compatible bucket with object lock is another good choice. `sftp:` repositories do not work as set up here: the restic container has no SSH key and no `known_hosts` file.

### The first backup and the schedule

1. Run the first backup as root. `--init` creates the repositories; later runs refuse to create one, so an unmounted disk is never mistaken for a new one:

   ```sh
   sudo ./scripts/backup.sh --init
   ```

2. Schedule it. Immich writes a database dump every night at 02:00 into `UPLOAD_LOCATION/backups`, so run the backup after that. In root's crontab (`sudo crontab -e`):

   ```cron
   PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
   0 3 * * * /path/to/home-server-starter/scripts/backup.sh >> /path/to/home-server-starter/state/backup.log 2>&1
   0 5 1 * * /path/to/home-server-starter/scripts/restore-test.sh >> /path/to/home-server-starter/state/restore-test.log 2>&1
   ```

Cron starts jobs with a short PATH (often only `/usr/bin:/bin`), so the `PATH=` line is needed. Check that it holds the folder of `command -v node`; if node is somewhere else (for example nvm), add its folder, or set `NODE=/full/path/to/node` at the top of the crontab. When node cannot be found, the scripts stop at once and say so.

Each backup runs `restic check` before it removes old snapshots, so a damaged repository keeps everything it has.

## 9. Test the restore, not just the backup

A backup that cannot be restored is not a backup. `scripts/restore-test.sh` proves it can be. For each repository:

1. It reads and checks 5% of the stored data (`restic check --read-data-subset=5%`).
2. It restores the canary file of the latest snapshot and compares it with the original. `backup.sh` writes a new random canary before every backup.
3. For each source folder, it compares the number of files in the snapshot with the number `backup.sh` counted, then restores one file and checks its size.

It records the date only if every step passes. `home-server check` warns when no restore test has passed in 35 days.

### The yearly drill

Once a year, restore everything, on another disk or a spare computer, never onto the data disk of the server:

1. See how much space a full restore needs: `sudo docker compose --profile backup run --rm backup stats latest --mode restore-size`.
2. Mount a disk with enough free space, for example at `/mnt/drill`, and restore onto it. A one-off mount keeps the restore away from the project folder:

   ```sh
   sudo docker compose --profile backup run --rm -v /mnt/drill:/drill backup restore latest --target /drill
   ```

3. Install this project on the spare computer, put the restored `photos` folder in place as `UPLOAD_LOCATION`, start Immich, and choose **Restore from backup** on its welcome screen. Immich lists its database dumps from the `backups` folder.
4. Open a few photos and a few synced files. Then delete the drill copy.

## 10. Updates

1. Back up first.
2. Read the release notes of the service, especially Immich.
3. Change the exact version (in `compose.yaml`, or `IMMICH_VERSION` in `.env`).
4. Run `node bin/home-server.mjs check`, then `docker compose pull` and `docker compose up -d`.

## Remote access without open ports

Tailscale connects your devices directly, without port forwarding. Do not forward any port on your router to this server.

If you prefer plain WireGuard (<https://www.wireguard.com/quickstart/>), you need to forward one UDP port on the router to the WireGuard server. Then set `BIND_IP` to the server's WireGuard address. The checker reports a home network address as a warning and a public one as an error.

## If something goes wrong

| Problem | What to do |
|---|---|
| `cannot assign requested address` when starting | Tailscale is not connected yet. Run `sudo tailscale up`, then `docker compose up -d` again. See "Start Docker after Tailscale" above. |
| `bind source path does not exist` | A data folder is missing, or its disk is not mounted. Mount the disk, or create the folder (step 4). |
| The browser says the certificate is wrong | `SERVER_NAME` must be the full `.ts.net` name, HTTPS must be on in the Tailscale console, and `TS_PERMIT_CERT_UID=10443` must be set. |
| `docker compose ps` shows `unhealthy` | `docker compose logs <service>` shows why. |
| The backup says the disk is not mounted | Mount the backup disk. On the first setup, create the marker file (step 8). |
| The restore test fails | Do not ignore it. Run `sudo ./scripts/backup.sh`, then the test again. If it still fails, check the disk and `state/backup.log`. |
