// Check a home server folder: the Compose files, .env, secrets, Caddyfile, backups
// and restore tests. It reads files only. It starts nothing, pulls nothing and
// connects to nothing.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve, isAbsolute, posix } from "node:path";
import { parseYaml, YamlError } from "./yaml.mjs";
import { parseEnvFile, interpolateTree } from "./env.mjs";
import { checkService, SEVERITIES, SECRET_NAME } from "./rules.mjs";
import { parseVolume, asList, parseImage, isTrue } from "./compose.mjs";
import { classifyAddress } from "./ip.mjs";

/** The file names Compose looks for, in its order of preference. It uses only the first one found. */
export const DEFAULT_COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];
/** The override files Compose loads on its own, next to the main file. It uses only the first one found. */
export const DEFAULT_OVERRIDE_FILES = ["compose.override.yml", "compose.override.yaml", "docker-compose.override.yml", "docker-compose.override.yaml"];
/** Compose settings that the shell environment may set. */
const COMPOSE_SETTINGS = ["COMPOSE_FILE", "COMPOSE_PATH_SEPARATOR", "COMPOSE_PROFILES"];

/** Days after which an old backup or restore test is reported. */
export const LIMITS = { backupDays: 2, restoreTestDays: 35 };

const PLACEHOLDERS = new Set(["changeme", "change-me", "change_me", "password", "postgres", "secret", "example", "admin", "root", "123456", "12345678", "test", "default"]);

/**
 * The files "docker compose" reads when no file is named: the first default file,
 * and the first override file next to it.
 * @returns {{ files: string[], several: string[][] }} several: lists where Compose ignores all but the first
 */
export function discoverFiles(dir) {
  const main = DEFAULT_COMPOSE_FILES.filter((f) => existsSync(join(dir, f)));
  if (!main.length) return { files: [], several: [] };
  const over = DEFAULT_OVERRIDE_FILES.filter((f) => existsSync(join(dir, f)));
  return { files: [main[0], ...over.slice(0, 1)], several: [main, over].filter((l) => l.length > 1) };
}

/** Merge a later Compose file into an earlier one: mappings merge, lists add up, other values are replaced. */
export function mergeCompose(base, over) {
  if (Array.isArray(base) && Array.isArray(over)) return [...base, ...over];
  if (base && over && typeof base === "object" && typeof over === "object" && !Array.isArray(base) && !Array.isArray(over)) {
    const out = { ...base };
    for (const [k, v] of Object.entries(over)) out[k] = k in out ? mergeCompose(out[k], v) : v;
    return out;
  }
  return over === undefined ? base : over;
}

function readText(path) {
  try {
    return { text: readFileSync(path, "utf8") };
  } catch (err) {
    return { error: err.code ?? err.message };
  }
}

/** Parse an ISO date written by the backup scripts; fall back to the file's modification time. */
function stampTime(path) {
  const r = readText(path);
  if (r.error) return null;
  const t = Date.parse(r.text.trim().split(/\s+/)[0]);
  if (Number.isFinite(t)) return t;
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function groupOrOtherCanRead(path) {
  try {
    return (statSync(path).mode & 0o077) !== 0;
  } catch {
    return false;
  }
}

/**
 * Read .env and the Compose files the way "docker compose" does, and fill in the
 * ${VARIABLE} references. Variables set in the shell win over .env, as in Compose.
 * @param {object} options see runChecks
 * @returns {object} { ok, dir, envName, vars, files, raw, filled, compose, rawServices, services, findings }
 *   ok is false when the files could not be read; findings then says why.
 */
export function loadProject(options = {}) {
  const dir = resolve(options.dir ?? ".");
  const platform = options.platform ?? process.platform;
  const shell = options.processEnv ?? {};
  const findings = [];
  const add = (id, severity, message, fix, extra = {}) => findings.push({ id, severity, message, fix, ...extra });
  const out = { ok: false, dir, envName: options.envFile ?? ".env", vars: new Map(), files: [], findings };
  const envName = out.envName;

  // .env
  const envPath = resolve(dir, envName);
  const envRead = readText(envPath);
  if (envRead.error === "ENOENT") {
    add("env-missing", "error", `${envName} does not exist, so the other checks cannot run`,
      "Run `node bin/home-server.mjs init` to create it with new secrets, or check the template with --env-file .env.example.", { file: envName });
    out.files = options.files?.length ? options.files : discoverFiles(dir).files;
    return out;
  }
  if (envRead.error) {
    add("env-unreadable", "error", `${envName} cannot be read (${envRead.error})`, "Check the file's owner and permissions.", { file: envName });
    out.files = options.files?.length ? options.files : discoverFiles(dir).files;
    return out;
  }
  const env = parseEnvFile(envRead.text);
  for (const p of env.problems) add("env-syntax", "warn", `line ${p.line} ${p.message}`, "Write each setting as NAME=value.", { file: envName });
  if (platform !== "win32" && groupOrOtherCanRead(envPath)) {
    add("env-permissions", "warn", `${envName} can be read by other users on this computer`, `Run: chmod 600 ${envName}`, { file: envName });
  }
  // The shell environment wins over .env, as in Compose.
  const vars = new Map(env.vars);
  const fromShell = new Map();
  for (const [k, v] of Object.entries(shell)) {
    if (typeof v !== "string") continue;
    if (vars.get(k) !== v) fromShell.set(k, vars.has(k));
    vars.set(k, v);
  }
  out.vars = vars;

  // Compose files.
  let files = options.files?.length ? options.files : null;
  if (!files && vars.get("COMPOSE_FILE")) {
    const sep = vars.get("COMPOSE_PATH_SEPARATOR") || (platform === "win32" ? ";" : ":");
    files = vars.get("COMPOSE_FILE").split(sep).filter(Boolean);
  }
  if (!files) {
    const found = discoverFiles(dir);
    files = found.files;
    for (const list of found.several) {
      add("compose-several-files", "warn", `${list.join(", ")} all exist; Compose reads only ${list[0]}`,
        `Merge them into ${list[0]} and delete the others, so nobody edits a file that is not used.`, { file: list.join(", ") });
    }
    if (files[1]) {
      add("compose-override", "info", `${files[1]} is read too, because Compose loads it on its own`,
        "Nothing to do if you meant to use it. Every check covers it.", { file: files[1] });
    }
  }
  out.files = files;
  if (!files.length) {
    add("compose-missing", "error", "no Compose file found", `Add ${DEFAULT_COMPOSE_FILES[0]}, or name one with --file.`);
    return out;
  }
  let raw = null;
  for (const f of files) {
    const path = isAbsolute(f) ? f : join(dir, f);
    const r = readText(path);
    if (r.error) {
      add("compose-missing", "error", `${f} cannot be read (${r.error})`, "Check the file name.", { file: f });
      continue;
    }
    try {
      const doc = parseYaml(r.text);
      if (doc !== null && (typeof doc !== "object" || Array.isArray(doc))) throw new YamlError("the top level must be a mapping");
      raw = mergeCompose(raw ?? {}, doc ?? {});
    } catch (err) {
      if (!(err instanceof YamlError)) throw err;
      add("compose-syntax", "error", `${f}: ${err.message}`, "Fix the YAML. The checker reads the YAML that Compose files normally use.", { file: f });
    }
  }
  if (!raw) return out;

  // include: and extends: bring in services from other files, which the checker does not follow.
  const resolveFix = "Check the merged result instead: docker compose config --no-interpolate > resolved.yaml, then node bin/home-server.mjs check --file resolved.yaml";
  if (raw.include !== undefined) {
    add("compose-include", "error", "the Compose file uses include:, and the checker cannot see the services it adds", resolveFix, { file: files.join(", ") });
  }
  const rawServices = raw.services && typeof raw.services === "object" && !Array.isArray(raw.services) ? raw.services : {};
  for (const [name, svc] of Object.entries(rawServices)) {
    if (svc && typeof svc === "object" && svc.extends !== undefined) {
      add("compose-extends", "error", `service "${name}" uses extends:, and the checker cannot see the settings it takes from there`, resolveFix,
        { service: name });
    }
  }

  const filled = interpolateTree(raw, vars);
  for (const e of filled.errors) add("interpolation", "error", e, "Set the variable in .env.", { file: files.join(", ") });
  for (const name of [...filled.missing].sort()) {
    add("env-unset-variable", "warn", `${name} is used in the Compose file but not set in .env, so it is empty`,
      `Add ${name}=... to ${envName} (see .env.example).`, { file: envName });
  }
  for (const [name, inDotenv] of [...fromShell].sort()) {
    if (!filled.used.has(name) && !COMPOSE_SETTINGS.includes(name)) continue;
    if (inDotenv) {
      add("env-from-shell", "warn", `${name} is set in the shell environment, which wins over the value in ${envName}`,
        `Unset it in the shell (unset ${name}), or make both the same, so that what you check is what runs.`, { file: envName });
    } else {
      add("env-from-shell", "info", `${name} comes from the shell environment, not from ${envName}`,
        `Put it in ${envName}, so that cron jobs and other shells use the same value.`, { file: envName });
    }
  }
  const compose = filled.tree;
  const services = compose.services && typeof compose.services === "object" && !Array.isArray(compose.services) ? compose.services : {};
  Object.assign(out, { ok: true, raw, filled, compose, rawServices, services });
  return out;
}

/**
 * Run every check.
 * @param {object} options
 * @param {string} [options.dir] project folder (default: current folder)
 * @param {string[]} [options.files] Compose files, relative to dir
 * @param {string} [options.envFile] .env file, relative to dir
 * @param {object} [options.processEnv] the shell environment, which wins over .env (the CLI passes process.env)
 * @param {number} [options.now] current time in ms (for tests)
 * @param {string} [options.platform] process.platform (for tests)
 * @param {boolean} [options.skipState] do not report missing or old backups and restore tests
 * @returns {{ findings: object[], files: string[], services: string[] }}
 */
export function runChecks(options = {}) {
  const now = options.now ?? Date.now();
  const platform = options.platform ?? process.platform;
  const loaded = loadProject(options);
  const { dir, envName, vars, files, findings } = loaded;
  const add = (id, severity, message, fix, extra = {}) => findings.push({ id, severity, message, fix, ...extra });
  if (!loaded.ok) return { findings: sortFindings(findings), files, services: [] };
  const { filled, compose, rawServices, services } = loaded;
  if (!Object.keys(services).length) add("no-services", "error", "the Compose file has no services", "Add a services: section.");
  for (const [name, svc] of Object.entries(services)) {
    for (const f of checkService(name, rawServices[name], svc, { vars, dir })) findings.push(f);
  }

  // Secrets in .env that the Compose file uses.
  for (const name of [...filled.used].filter((n) => SECRET_NAME.test(n)).sort()) {
    if (!vars.has(name)) continue;
    const value = vars.get(name);
    if (value === "") {
      add("secret-empty", "error", `${name} is empty`, "Run `node bin/home-server.mjs init` to generate it.", { file: envName });
    } else if (PLACEHOLDERS.has(value.toLowerCase()) || value.length < 16) {
      add("secret-weak", "error", `${name} is a default or short value`,
        "Delete the value and run `node bin/home-server.mjs init` to generate a long random one.", { file: envName });
    } else if (name === "DB_PASSWORD" && !/^[A-Za-z0-9]+$/.test(value)) {
      add("secret-characters", "error", "DB_PASSWORD has characters other than A-Z, a-z and 0-9, which Immich does not accept",
        "Delete the value and run `node bin/home-server.mjs init` to generate a new one.", { file: envName });
    }
  }

  // Compose secrets stored in files.
  const secrets = compose.secrets && typeof compose.secrets === "object" ? compose.secrets : {};
  for (const [name, def] of Object.entries(secrets)) {
    if (!def || typeof def !== "object" || !def.file) continue;
    const path = resolve(dir, String(def.file));
    let st = null;
    try {
      st = statSync(path);
    } catch {
      add("secret-file-missing", "error", `the secret "${name}" file ${def.file} does not exist`,
        "Run `node bin/home-server.mjs init` to create it.", { file: String(def.file) });
      continue;
    }
    if (!st.isFile() || st.size === 0) {
      add("secret-file-empty", "error", `the secret "${name}" file ${def.file} is empty`, "Run `node bin/home-server.mjs init`.", { file: String(def.file) });
    } else if (platform !== "win32" && (st.mode & 0o077) !== 0) {
      add("secret-file-permissions", "warn", `the secret "${name}" file can be read by other users`, `Run: chmod 600 ${def.file}`, { file: String(def.file) });
    }
  }

  // .gitignore must keep secrets out of git.
  const gi = readText(join(dir, ".gitignore"));
  const patterns = gi.error ? [] : gi.text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (!gitIgnores(patterns, ".env", false)) {
    add("gitignore", "error", ".gitignore does not keep .env out of git, so passwords could be committed",
      "Add a line: .env (and remove any later line such as !.env)", { file: ".gitignore" });
  }
  const secretDirs = new Set(Object.values(secrets).filter((d) => d && d.file).map((d) => String(d.file).replace(/^\.\//, "").split("/")[0]));
  for (const d of secretDirs) {
    if (!gitIgnores(patterns, d, true)) {
      add("gitignore", "error", `.gitignore does not keep ${d} out of git, where secret files are kept`, `Add a line: ${d}/`, { file: ".gitignore" });
    }
  }

  // Backups: the 3-2-1 rule asks for 3 copies, on 2 kinds of media, with 1 copy off-site.
  const usesBackup = filled.used.has("BACKUP_REPO_LOCAL") || filled.used.has("BACKUP_REPO_OFFSITE");
  if (usesBackup) {
    const local = vars.get("BACKUP_REPO_LOCAL") ?? "";
    const offsite = vars.get("BACKUP_REPO_OFFSITE") ?? "";
    if (!local) {
      add("backup-repo-missing", "warn", "BACKUP_REPO_LOCAL is empty, so there is no backup on a second disk",
        "Set BACKUP_REPO_LOCAL to a folder on another disk, for example /mnt/backup-disk/restic.", { file: envName });
    } else {
      const dataSources = [];
      for (const [name, svc] of Object.entries(services)) {
        if (svc && isTrue(svc["x-one-shot"])) continue;
        for (const v of asList(svc?.volumes).map(parseVolume)) {
          if (v.type === "bind" && v.source.startsWith("/") && !v.readOnly) dataSources.push({ name, source: posix.normalize(v.source) });
        }
      }
      const repo = posix.normalize(local);
      const inside = dataSources.find((s) => s.source !== "/" && (repo === s.source || repo.startsWith(`${s.source}/`)));
      if (inside) {
        add("backup-inside-data", "warn", `BACKUP_REPO_LOCAL is inside the data folder of "${inside.name}", so one disk failure loses both`,
          "Put the backup repository on a different disk.", { file: envName });
      }
    }
    if (!offsite) {
      add("backup-offsite-missing", "warn", "BACKUP_REPO_OFFSITE is empty, so no copy is kept in another place (the 1 in 3-2-1)",
        "Set BACKUP_REPO_OFFSITE to a restic rest-server in another place that runs with --append-only, for example rest:http://100.64.0.20:8000/home.", { file: envName });
    } else if (/^sftp:/i.test(offsite)) {
      add("backup-offsite-sftp", "warn", "BACKUP_REPO_OFFSITE uses sftp, but the restic container has no SSH key or known_hosts file, so the copy fails",
        "Use a rest-server with --append-only instead (see the setup guide), or an S3 bucket with object lock.", { file: envName });
    } else if (offsite.startsWith("/")) {
      add("backup-offsite-local-path", "info", "BACKUP_REPO_OFFSITE is a local path",
        "That is fine for a disk you take to another place. Otherwise use a remote repository.", { file: envName });
    }
    if (!options.skipState) {
      const day = 86400000;
      const lastBackup = stampTime(join(dir, "state", "last-backup"));
      const lastRestore = stampTime(join(dir, "state", "last-restore-test"));
      if (lastBackup === null) {
        add("backup-never-run", "warn", "no backup has finished yet", "Run ./scripts/backup.sh and schedule it daily.", { file: "state/last-backup" });
      } else if (now - lastBackup > LIMITS.backupDays * day) {
        add("backup-old", "warn", `the last backup finished ${Math.floor((now - lastBackup) / day)} days ago`,
          "Check the backup schedule and its log in state/backup.log.", { file: "state/last-backup" });
      }
      if (lastRestore === null) {
        add("restore-never-tested", "warn", "no restore test has passed yet, so nobody knows if the backups can be restored",
          "Run ./scripts/restore-test.sh and schedule it monthly.", { file: "state/last-restore-test" });
      } else if (now - lastRestore > LIMITS.restoreTestDays * day) {
        add("restore-test-old", "warn", `the last restore test passed ${Math.floor((now - lastRestore) / day)} days ago`,
          "Run ./scripts/restore-test.sh.", { file: "state/last-restore-test" });
      }
    }
  }

  // Caddy: HTTPS must stay on.
  const caddy = Object.entries(services).find(([, s]) => s && /(^|\/)caddy$/.test(parseImage(s.image).name));
  if (caddy) checkCaddy(dir, caddy, services, vars, add, envName);

  return { findings: sortFindings(findings), files, services: Object.keys(services) };
}

function checkCaddy(dir, [name, svc], services, vars, add, envName) {
  const mount = asList(svc.volumes).map(parseVolume).find((v) => v.type === "bind" && v.target === "/etc/caddy/Caddyfile");
  const rel = mount ? mount.source : "./Caddyfile";
  const r = readText(resolve(dir, rel));
  if (r.error) {
    add("caddyfile-missing", "warn", `the Caddyfile for "${name}" (${rel}) cannot be read`, "Mount ./Caddyfile at /etc/caddy/Caddyfile.", { file: rel });
    return;
  }
  const text = r.text.split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, "")).join("\n");
  if (/\bauto_https\s+off\b/.test(text)) {
    add("caddy-https-off", "error", "the Caddyfile turns automatic HTTPS off", "Remove auto_https off.", { file: rel });
  }
  for (const m of text.matchAll(/^\s*(http:\/\/\S+)/gm)) {
    add("caddy-http-site", "warn", `the Caddyfile serves ${m[1]} without HTTPS`, "Use the https:// name, or just the host name.", { file: rel });
  }
  const names = new Set(Object.keys(services));
  for (const s of Object.values(services)) if (s && s.hostname) names.add(String(s.hostname));
  for (const m of text.matchAll(/\breverse_proxy\s+([^\s{]+)/g)) {
    const host = m[1].replace(/^[a-z]+:\/\//, "").replace(/:\d+$/, "");
    if (!names.has(host) && !/^(localhost|127\.0\.0\.1)$/.test(host) && !host.startsWith("{")) {
      add("caddy-unknown-upstream", "warn", `reverse_proxy points at "${host}", which is not a service in the Compose file`,
        "Use the service name, for example reverse_proxy immich-server:2283.", { file: rel });
    }
  }
  const bind = vars.get("BIND_IP");
  const server = vars.get("SERVER_NAME") ?? "";
  if (bind && classifyAddress(bind) === "tailscale" && !/\.ts\.net$/i.test(server)) {
    add("server-name", "warn", "BIND_IP is a Tailscale address but SERVER_NAME is not a .ts.net name, so the HTTPS certificate will not match",
      "Set SERVER_NAME to this machine's full Tailscale name, for example home.tail1234.ts.net.", { file: envName });
  }
}

/**
 * Whether .gitignore patterns keep `name` (a file or folder at the top of the
 * project) out of git. Later lines win, and "!" lines take a name back in, as in git.
 */
export function gitIgnores(patterns, name, isDir) {
  let ignored = false;
  for (const line of patterns) {
    const negate = line.startsWith("!");
    let p = negate ? line.slice(1) : line;
    const dirOnly = p.endsWith("/");
    p = p.replace(/^\//, "").replace(/\/(\*\*?)?$/, "");
    if (!p || p.includes("/")) continue;
    if (dirOnly && !isDir) continue;
    const re = new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
    if (re.test(name)) ignored = !negate;
  }
  return ignored;
}

export function sortFindings(findings) {
  const rank = (s) => SEVERITIES.indexOf(s);
  return findings
    .map((f, i) => ({ f, i }))
    .sort((a, b) => rank(a.f.severity) - rank(b.f.severity) || a.i - b.i)
    .map(({ f }) => f);
}

/** Count findings by severity. */
export function summarize(findings) {
  const count = { error: 0, warn: 0, info: 0 };
  for (const f of findings) count[f.severity]++;
  return count;
}
