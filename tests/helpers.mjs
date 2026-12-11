import { mkdtempSync, rmSync, writeFileSync, mkdirSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** A made-up secret used only in tests. Output must never contain it. */
export const TEST_SECRET = "TestOnlyNotARealPassword0123456789";

/** Make a temporary project folder with the given files, and remove it after the test. */
export function project(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hss-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return dir;
}

/** Copy the real template files (compose.yaml, Caddyfile, .env.example, .gitignore) into a temp folder. */
export function templateProject(t) {
  const dir = project(t);
  for (const f of ["compose.yaml", "Caddyfile", ".env.example", ".gitignore"]) cpSync(join(ROOT, f), join(dir, f));
  return dir;
}

/** A .env for a good, Tailscale-only setup. */
export function goodEnv(extra = {}) {
  const vars = {
    BIND_IP: "100.101.102.103",
    SERVER_NAME: "home.tail1234.ts.net",
    TZ: "Etc/UTC",
    CADDY_DIR: "/srv/home-server/caddy",
    SYNC_DIR: "/srv/home-server/syncthing",
    UPLOAD_LOCATION: "/srv/home-server/photos",
    DB_DATA_LOCATION: "/srv/home-server/postgres",
    PUID: "1000",
    PGID: "1000",
    IMMICH_VERSION: "v3.4.2",
    DB_USERNAME: "postgres",
    DB_DATABASE_NAME: "immich",
    DB_PASSWORD: TEST_SECRET,
    BACKUP_REPO_LOCAL: "/mnt/backup-disk/restic",
    BACKUP_REPO_OFFSITE: "rest:http://100.64.0.20:8000/home",
    ...extra,
  };
  return Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";
}

/** Findings with the given id. */
export const byId = (findings, id) => findings.filter((f) => f.id === id);
