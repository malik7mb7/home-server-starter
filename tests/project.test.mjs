// Which files and variables the checker reads, the way "docker compose" does;
// the preflight before a backup; and the snapshot file list of the restore test.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runChecks, discoverFiles, gitIgnores } from "../src/check.mjs";
import { preflight, countFiles } from "../src/preflight.mjs";
import { snapshotFiles } from "../scripts/snapshot-files.mjs";
import { main } from "../bin/home-server.mjs";
import { parseYaml } from "../src/yaml.mjs";
import { ROOT } from "./helpers.mjs";
import { project, templateProject, goodEnv, byId, TEST_SECRET } from "./helpers.mjs";

const svc = (extra = "") => [
  "services:",
  "  app:",
  "    image: example/app:1.2.3",
  '    user: "1000:1000"',
  "    restart: unless-stopped",
  '    ports: ["${BIND_IP:?}:8080:80"]',
  '    security_opt: ["no-new-privileges:true"]',
  '    healthcheck: {test: ["CMD", "true"]}',
  extra,
].join("\n");

const base = (files = {}) => ({ ".env": "BIND_IP=127.0.0.1\n", ".gitignore": ".env\n", "compose.yaml": svc(), ...files });
const errors = (r) => r.findings.filter((f) => f.severity === "error").map((f) => f.id);

test("an override file that Compose loads on its own is checked too", (t) => {
  const dir = project(t, base({ "compose.override.yaml": "services:\n  app:\n    ports:\n      - \"8384:8384\"\n" }));
  const r = runChecks({ dir, skipState: true });
  assert.deepEqual(r.files, ["compose.yaml", "compose.override.yaml"]);
  assert.deepEqual(errors(r), ["port-all-interfaces"]);
  assert.equal(byId(r.findings, "compose-override").length, 1);
  // Every override name, in Compose's order; only the first is used.
  for (const name of ["compose.override.yml", "docker-compose.override.yml", "docker-compose.override.yaml"]) {
    const d = project(t, base({ [name]: "services: {}\n" }));
    assert.deepEqual(discoverFiles(d).files, ["compose.yaml", name]);
  }
});

test("several default files: Compose reads only the first, and the checker says so", (t) => {
  const dir = project(t, base({
    "compose.override.yml": "services: {}\n",
    "compose.override.yaml": "services:\n  app:\n    privileged: true\n",
    "docker-compose.yml": "services: {}\n",
  }));
  const r = runChecks({ dir, skipState: true });
  assert.deepEqual(r.files, ["compose.yaml", "compose.override.yml"]);
  assert.equal(byId(r.findings, "compose-several-files").length, 2);
  // A named file or COMPOSE_FILE turns the automatic override off, as in Compose.
  assert.deepEqual(runChecks({ dir, files: ["compose.yaml"], skipState: true }).files, ["compose.yaml"]);
  assert.deepEqual(runChecks({ dir, skipState: true, processEnv: { COMPOSE_FILE: "compose.yaml" } }).files, ["compose.yaml"]);
});

test("include: and extends: are errors that point to docker compose config", (t) => {
  const inc = project(t, base({
    "compose.yaml": `${svc()}\ninclude:\n  - extra.yaml\n`,
    "extra.yaml": 'services:\n  adminer:\n    image: adminer\n    ports: ["8080:8080"]\n',
  }));
  const r = runChecks({ dir: inc, skipState: true });
  assert.deepEqual(errors(r), ["compose-include"]);
  assert.match(byId(r.findings, "compose-include")[0].fix, /docker compose config --no-interpolate > resolved\.yaml/);
  const ext = project(t, base({ "compose.yaml": svc("    extends: {file: base.yaml, service: web}") }));
  const e = runChecks({ dir: ext, skipState: true });
  assert.deepEqual(errors(e), ["compose-extends"]);
  assert.equal(byId(e.findings, "compose-extends")[0].service, "app");
});

test("the shell environment wins over .env, and the checker says when it does", (t) => {
  const dir = project(t, base());
  const r = runChecks({ dir, skipState: true, processEnv: { BIND_IP: "0.0.0.0", UNUSED: "x" } });
  assert.deepEqual(errors(r), ["port-all-interfaces"]);
  assert.deepEqual(byId(r.findings, "env-from-shell").map((f) => `${f.severity}:${f.message}`),
    ["warn:BIND_IP is set in the shell environment, which wins over the value in .env"]);
  // Same value: nothing to say. Not in .env: a note.
  assert.deepEqual(byId(runChecks({ dir, skipState: true, processEnv: { BIND_IP: "127.0.0.1" } }).findings, "env-from-shell"), []);
  const d2 = project(t, base({ ".env": "\n" }));
  const r2 = runChecks({ dir: d2, skipState: true, processEnv: { BIND_IP: "127.0.0.1" } });
  assert.deepEqual(byId(r2.findings, "env-from-shell").map((f) => f.severity), ["info"]);
  assert.deepEqual(errors(r2), []);
  // COMPOSE_FILE from the shell picks the files.
  const d3 = project(t, base({ "other.yaml": svc("    privileged: true") }));
  const r3 = runChecks({ dir: d3, skipState: true, processEnv: { COMPOSE_FILE: "other.yaml" } });
  assert.deepEqual(r3.files, ["other.yaml"]);
  assert.deepEqual(errors(r3), ["privileged"]);
  // A shell secret is checked like one in .env, and never shown.
  const d4 = project(t, base({ "compose.yaml": svc("    environment:\n      DB_PASSWORD: ${DB_PASSWORD:?}") }));
  const r4 = runChecks({ dir: d4, skipState: true, processEnv: { DB_PASSWORD: "short" } });
  assert.deepEqual(errors(r4), ["secret-weak"]);
  assert.ok(!JSON.stringify(r4).includes('"short"'));
});

test(".gitignore: later lines win, and !.env takes .env back into git", () => {
  assert.equal(gitIgnores([".env"], ".env", false), true);
  assert.equal(gitIgnores(["/.env"], ".env", false), true);
  assert.equal(gitIgnores([".env*"], ".env", false), true);
  assert.equal(gitIgnores([".env.*"], ".env", false), false);
  assert.equal(gitIgnores([".env", "!.env"], ".env", false), false);
  assert.equal(gitIgnores([".env", "!.env.example"], ".env", false), true);
  assert.equal(gitIgnores(["!.env", ".env"], ".env", false), true);
  assert.equal(gitIgnores(["secrets/"], "secrets", true), true);
  assert.equal(gitIgnores(["secrets/"], "secrets", false), false);
  assert.equal(gitIgnores(["secrets/", "!secrets/"], "secrets", true), false);
  assert.equal(gitIgnores(["/secrets/*"], "secrets", true), true);
});

test("a .gitignore that takes .env back with !.env is an error", (t) => {
  const dir = project(t, base({ ".gitignore": ".env\n!.env\n" }));
  assert.deepEqual(errors(runChecks({ dir, skipState: true })), ["gitignore"]);
});

test("an sftp off-site repository is reported: the container has no SSH key", (t) => {
  const dir = templateProject(t);
  writeFileSync(join(dir, ".env"), goodEnv({ BACKUP_REPO_OFFSITE: "sftp:backup@203.0.113.10:/srv/restic" }));
  const r = runChecks({ dir, skipState: true });
  assert.equal(byId(r.findings, "backup-offsite-sftp").length, 1);
  assert.equal(byId(r.findings, "backup-offsite-missing").length, 0);
});

/** A project with source folders and a mounted backup disk, for preflight. */
function backupProject(t) {
  const dir = templateProject(t);
  const p = (...parts) => join(dir, ...parts).replace(/\\/g, "/");
  mkdirSync(join(dir, "sync", "a"), { recursive: true });
  writeFileSync(join(dir, "sync", "a", "one.txt"), "1");
  writeFileSync(join(dir, "sync", "two.txt"), "2");
  mkdirSync(join(dir, "photos"));
  writeFileSync(join(dir, "photos", "p.jpg"), "x");
  mkdirSync(join(dir, "disk", "restic"), { recursive: true });
  writeFileSync(join(dir, "disk", ".home-server-backup-disk"), "");
  writeFileSync(join(dir, ".env"), goodEnv({ SYNC_DIR: p("sync"), UPLOAD_LOCATION: p("photos"), BACKUP_REPO_LOCAL: p("disk", "restic") }));
  mkdirSync(join(dir, "secrets"));
  writeFileSync(join(dir, "secrets", "restic_password"), `${TEST_SECRET}\n`);
  return dir;
}

test("preflight passes on a mounted disk and counts the files of each source", (t) => {
  const dir = backupProject(t);
  const r = preflight({ dir });
  assert.deepEqual(r.problems, []);
  assert.equal(r.report, "offsite=yes\nsource syncthing 2\nsource photos 1\n");
  assert.equal(countFiles(join(dir, "sync")), 2);
});

test("preflight stops on an unmounted disk, a missing repository folder, and missing or empty sources", (t) => {
  const messages = (dir, env) => preflight({ dir, processEnv: env }).problems.map((p) => p.message);
  const dir = backupProject(t);
  writeFileSync(join(dir, "disk", "other-marker"), "");
  const p = (...parts) => join(dir, ...parts).replace(/\\/g, "/");
  // The marker is on the disk, not in the empty mount point.
  mkdirSync(join(dir, "mnt", "restic"), { recursive: true });
  assert.match(messages(dir, { BACKUP_REPO_LOCAL: p("mnt", "restic") })[0], /the backup disk is not mounted: .*\.home-server-backup-disk is missing/);
  assert.match(messages(dir, { BACKUP_REPO_LOCAL: p("disk", "nothere") })[0], /the backup folder .*nothere does not exist/);
  assert.match(messages(dir, { SYNC_DIR: p("gone") })[0], /gone \(syncthing\) does not exist; is its disk mounted\?/);
  mkdirSync(join(dir, "empty"));
  assert.match(messages(dir, { UPLOAD_LOCATION: p("empty") })[0], /empty \(photos\) is empty; is its disk mounted\?/);
  writeFileSync(join(dir, "empty", ".home-server-empty-ok"), "");
  const ok = preflight({ dir, processEnv: { UPLOAD_LOCATION: p("empty") } });
  assert.deepEqual(ok.problems, []);
  assert.match(ok.report, /source photos 0/);
  // Errors of the Compose files stop it too, and the off-site setting follows the shell.
  assert.match(messages(dir, { DB_PASSWORD: "" })[0], /DB_PASSWORD must be set/);
  assert.match(preflight({ dir, processEnv: { BACKUP_REPO_OFFSITE: "" } }).report, /^offsite=no$/m);
});

test("the preflight command prints the problems and writes nothing when they are found", (t) => {
  const dir = backupProject(t);
  const out = [];
  const code = main(["preflight", "--dir", dir], { log: (s) => out.push(s), error: (s) => out.push(s) }, {});
  assert.equal(code, 0, out.join("\n"));
  assert.match(out.join("\n"), /ok: source syncthing: 2 file\(s\)/);
  assert.equal(readFileSync(join(dir, "state", "preflight.txt"), "utf8"), "offsite=yes\nsource syncthing 2\nsource photos 1\n");
  const bad = [];
  writeFileSync(join(dir, "disk", ".home-server-backup-disk"), "");
  const code2 = main(["preflight", "--dir", dir], { log: (s) => bad.push(s), error: (s) => bad.push(s) },
    { BACKUP_REPO_LOCAL: "/nowhere/restic" });
  assert.equal(code2, 1);
  assert.match(bad.join("\n"), /^FAILED: the backup disk is not mounted/m);
  assert.match(bad.join("\n"), /Fix: Mount the backup disk/);
});

test("snapshot file list: counts the files of one folder and names the first", () => {
  const text = [
    JSON.stringify({ struct_type: "snapshot", paths: ["/source"] }),
    JSON.stringify({ struct_type: "node", type: "dir", path: "/source/syncthing" }),
    JSON.stringify({ struct_type: "node", type: "file", path: "/source/syncthing/a b.txt", size: 12 }),
    JSON.stringify({ message_type: "node", type: "file", path: "/source/syncthing/c/d.txt", size: 3 }),
    JSON.stringify({ struct_type: "node", type: "symlink", path: "/source/syncthing/l" }),
    JSON.stringify({ struct_type: "node", type: "file", path: "/source/syncthingX/e.txt", size: 1 }),
    "not json",
    "",
  ].join("\n");
  assert.deepEqual(snapshotFiles(text, "/source/syncthing"), { count: 2, size: "12", path: "/source/syncthing/a b.txt" });
  assert.deepEqual(snapshotFiles(text, "/source/photos"), { count: 0, size: "", path: "" });
});

test("Server workflow: the Syncthing login is set and proven the ways Syncthing v2 supports", () => {
  const wf = parseYaml(readFileSync(join(ROOT, ".github", "workflows", "server.yml"), "utf8"));
  const steps = wf.jobs.docker.steps;
  const step = steps.find((s) => /Syncthing user name and password/.test(s.name ?? ""));
  assert.ok(step, "the Syncthing login step exists");
  const run = step.run;
  // "syncthing cli" needs --gui-apikey in the official image (STGUIADDRESS is set there).
  assert.doesNotMatch(run, /syncthing cli/);
  assert.match(run, /\| \.\/scripts\/syncthing-password\.sh ci-user/);
  assert.match(run, /::add-mask::\$password/);
  // Basic auth is refused on /rest without a CSRF token: sign in like the web page does.
  assert.match(run, /https:\/\/localhost:8443\/rest\/noauth\/auth\/password/);
  assert.match(run, /CSRF-Token-/);
  assert.match(run, /-H "@\$RUNNER_TEMP\/syncthing-header"/);
  assert.match(run, /\[ "\$code" = 200 \]/);
  // The password reaches commands only on standard input.
  for (const line of run.split("\n")) {
    if (line.includes("$password") && !/::add-mask::|grep -q "\$password"/.test(line)) {
      assert.match(line, /^\s*(code="\$\()?printf '[^']*' "\$password" \|/, line);
    }
  }
  // Later steps run the real scripts as root, with the CI off-site repository.
  const names = steps.map((s) => s.name ?? "");
  assert.ok(names.indexOf("Backup with real restic, then the restore test") > names.indexOf(step.name));
});

test("privileged and a disabled health check are found when written as strings or variables", (t) => {
  const compose = [
    "services:",
    "  a:",
    "    image: caddy:2.11.9-alpine",
    "    restart: unless-stopped",
    '    user: "1000:1000"',
    '    privileged: "true"',
    '    security_opt: ["no-new-privileges:true"]',
    "    healthcheck:",
    '      test: ["CMD", "true"]',
    "  b:",
    "    image: caddy:2.11.9-alpine",
    "    restart: unless-stopped",
    '    user: "1000:1000"',
    "    privileged: ${PRIV}",
    '    security_opt: ["no-new-privileges:true"]',
    "    healthcheck:",
    '      disable: "true"',
    "",
  ].join("\n");
  const dir = project(t, { ".env": "PRIV=true\n", ".gitignore": ".env\nsecrets/\n", "compose.yaml": compose });
  const r = runChecks({ dir, skipState: true });
  assert.deepEqual(byId(r.findings, "privileged").map((f) => f.service).sort(), ["a", "b"]);
  assert.deepEqual(byId(r.findings, "healthcheck-disabled").map((f) => f.service), ["b"]);
});
