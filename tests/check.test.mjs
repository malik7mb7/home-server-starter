import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runChecks, mergeCompose, summarize, LIMITS } from "../src/check.mjs";
import { project, templateProject, goodEnv, byId, TEST_SECRET } from "./helpers.mjs";

const DAY = 86400000;
const NOW = Date.parse("2026-12-11T12:00:00Z");

/** The template with a good .env, a secret file, and recent backup and restore stamps. */
function readyProject(t, env = goodEnv()) {
  const dir = templateProject(t);
  writeFileSync(join(dir, ".env"), env);
  mkdirSync(join(dir, "secrets"));
  writeFileSync(join(dir, "secrets", "restic_password"), `${TEST_SECRET}\n`);
  mkdirSync(join(dir, "state"));
  writeFileSync(join(dir, "state", "last-backup"), "2026-12-11T03:00:00Z\n");
  writeFileSync(join(dir, "state", "last-restore-test"), "2026-12-01T04:00:00Z\n");
  if (process.platform !== "win32") {
    chmodSync(join(dir, ".env"), 0o600);
    chmodSync(join(dir, "secrets", "restic_password"), 0o600);
  }
  return dir;
}

test("the shipped template passes with a good .env: no errors and no warnings", (t) => {
  const r = runChecks({ dir: readyProject(t), now: NOW });
  const count = summarize(r.findings);
  assert.deepEqual(r.findings.filter((f) => f.severity !== "info"), []);
  assert.equal(count.error, 0);
  assert.deepEqual(r.services, ["caddy", "syncthing", "immich-server", "immich-machine-learning", "redis", "database", "backup", "backup-offsite"]);
  // The only notes: images without a digest, services that start as root with a written reason,
  // the two backup jobs, and Caddy (not root) using the Tailscale folder for certificates.
  assert.deepEqual([...new Set(r.findings.map((f) => f.id))].sort(),
    ["healthcheck-from-image", "image-no-digest", "one-shot", "root-explained", "tailscale-socket"]);
  assert.deepEqual(byId(r.findings, "tailscale-socket").map((f) => f.service), ["caddy"]);
  assert.deepEqual(byId(r.findings, "one-shot").map((f) => f.service), ["backup", "backup-offsite"]);
});

test("no finding ever contains a secret value", (t) => {
  const dir = readyProject(t, goodEnv({ DB_PASSWORD: "short", BIND_IP: "0.0.0.0" }));
  writeFileSync(join(dir, "compose.override.yaml"), `services:\n  caddy:\n    environment:\n      ADMIN_PASSWORD: ${TEST_SECRET}\n`);
  const r = runChecks({ dir, files: ["compose.yaml", "compose.override.yaml"], now: NOW });
  const text = JSON.stringify(r);
  assert.ok(!text.includes(TEST_SECRET));
  assert.ok(!text.includes("restic_password\\n"));
  assert.ok(!/=short\b|"short"/.test(text));
  assert.equal(byId(r.findings, "secret-in-compose").length, 1);
  assert.equal(byId(r.findings, "secret-weak").length, 1);
});

test("a missing .env stops early with a clear message", (t) => {
  const r = runChecks({ dir: templateProject(t), now: NOW });
  assert.deepEqual(r.findings.map((f) => f.id), ["env-missing"]);
  assert.match(r.findings[0].fix, /--env-file \.env\.example/);
});

test("the template .env.example is reported as not ready (empty password, no secret file)", (t) => {
  const r = runChecks({ dir: templateProject(t), envFile: ".env.example", now: NOW });
  const errors = r.findings.filter((f) => f.severity === "error").map((f) => f.id);
  assert.deepEqual(errors.sort(), ["interpolation", "secret-empty", "secret-file-missing"]);
});

test("a dangerous made-up config fails on every problem", (t) => {
  const dir = project(t, {
    ".env": "ADMIN_TOKEN=abc\n",
    ".gitignore": "node_modules/\n",
    "compose.yaml": [
      "services:",
      "  web:",
      "    image: nginx:latest",
      "    privileged: true",
      "    ports:",
      '      - "80:80"',
      '      - "0.0.0.0:443:443"',
      "    environment:",
      "      DB_PASSWORD: hunter2hunter2hunter2",
      "      ADMIN_TOKEN: ${ADMIN_TOKEN}",
      "    volumes:",
      "      - /var/run/docker.sock:/var/run/docker.sock",
      "      - /:/host",
      "",
    ].join("\n"),
  });
  const r = runChecks({ dir, now: NOW });
  const errors = new Set(r.findings.filter((f) => f.severity === "error").map((f) => f.id));
  for (const id of ["image-moving-tag", "privileged", "port-all-interfaces", "secret-in-compose", "docker-socket", "host-system-path", "gitignore", "secret-weak"]) {
    assert.ok(errors.has(id), id);
  }
  const warns = new Set(r.findings.filter((f) => f.severity === "warn").map((f) => f.id));
  for (const id of ["runs-as-root", "no-new-privileges", "healthcheck-missing", "restart-missing"]) assert.ok(warns.has(id), id);
  assert.ok(!JSON.stringify(r).includes("hunter2"));
});

test("YAML that the checker does not read is reported, not guessed", (t) => {
  const dir = project(t, { ".env": "A=1\n", "compose.yaml": "x-common: &c\n  restart: always\nservices:\n  a:\n    <<: *c\n" });
  const r = runChecks({ dir, now: NOW });
  assert.equal(r.findings[0].id, "compose-syntax");
  assert.match(r.findings[0].message, /compose\.yaml: line 1: an anchor/);
});

test("no Compose file, an unreadable one, an empty one, and a list at the top", (t) => {
  assert.equal(runChecks({ dir: project(t, { ".env": "" }), now: NOW }).findings[0].id, "compose-missing");
  assert.equal(runChecks({ dir: project(t, { ".env": "" }), files: ["nope.yaml"], now: NOW }).findings[0].id, "compose-missing");
  const empty = runChecks({ dir: project(t, { ".env": "", "compose.yaml": "# nothing\n" }), now: NOW });
  assert.ok(byId(empty.findings, "no-services").length);
  const list = runChecks({ dir: project(t, { ".env": "", "compose.yaml": "- a\n" }), now: NOW });
  assert.match(list.findings[0].message, /top level must be a mapping/);
});

test("finds compose.yml and docker-compose.yml, and follows COMPOSE_FILE", (t) => {
  const svc = "services:\n  a:\n    image: x:1.0.0\n";
  assert.deepEqual(runChecks({ dir: project(t, { ".env": "", "docker-compose.yml": svc }), now: NOW }).files, ["docker-compose.yml"]);
  const dir = project(t, {
    ".env": "COMPOSE_FILE=base.yaml:extra.yaml\n",
    "base.yaml": svc,
    "extra.yaml": 'services:\n  a:\n    ports:\n      - "9000:9000"\n',
  });
  const r = runChecks({ dir, now: NOW, platform: "linux" });
  assert.deepEqual(r.files, ["base.yaml", "extra.yaml"]);
  assert.equal(byId(r.findings, "port-all-interfaces").length, 1);
});

test("mergeCompose: mappings merge, lists add up, scalars are replaced", () => {
  assert.deepEqual(mergeCompose({ a: { b: 1, l: [1] }, c: 1 }, { a: { d: 2, l: [2] }, c: 2 }), { a: { b: 1, d: 2, l: [1, 2] }, c: 2 });
});

test("variables used but not set are warned about", (t) => {
  const dir = project(t, { ".env": "", "compose.yaml": "services:\n  a:\n    image: x:${TAG}\n" });
  const r = runChecks({ dir, now: NOW });
  assert.equal(byId(r.findings, "env-unset-variable")[0].message, "TAG is used in the Compose file but not set in .env, so it is empty");
});

test("DB_PASSWORD must be long, not a default, and letters and digits only", (t) => {
  const run = (pw) => runChecks({ dir: readyProject(t, goodEnv({ DB_PASSWORD: pw })), now: NOW }).findings.filter((f) => f.severity === "error").map((f) => f.id);
  assert.deepEqual(run("postgres"), ["secret-weak"]);
  assert.deepEqual(run("abc"), ["secret-weak"]);
  assert.deepEqual(run("Abcdefghijklmnopqrstuv-wxyz!"), ["secret-characters"]);
  assert.deepEqual(run(""), ["interpolation", "secret-empty"]);
});

test(".gitignore must list .env and the secrets folder", (t) => {
  const dir = readyProject(t);
  writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
  const r = runChecks({ dir, now: NOW });
  assert.deepEqual(byId(r.findings, "gitignore").map((f) => f.message), [
    ".gitignore does not keep .env out of git, so passwords could be committed",
    ".gitignore does not keep secrets out of git, where secret files are kept",
  ]);
});

test("secret files: missing and empty", (t) => {
  const dir = readyProject(t);
  writeFileSync(join(dir, "secrets", "restic_password"), "");
  assert.equal(byId(runChecks({ dir, now: NOW }).findings, "secret-file-empty").length, 1);
});

test("file permissions are checked on Linux and macOS", { skip: process.platform === "win32" && "no POSIX modes on Windows" }, (t) => {
  const dir = readyProject(t);
  chmodSync(join(dir, ".env"), 0o644);
  chmodSync(join(dir, "secrets", "restic_password"), 0o640);
  const ids = runChecks({ dir, now: NOW }).findings.map((f) => f.id);
  assert.ok(ids.includes("env-permissions"));
  assert.ok(ids.includes("secret-file-permissions"));
});

test("3-2-1: missing off-site copy, missing local repo, and a backup inside the data", (t) => {
  const ids = (env) => runChecks({ dir: readyProject(t, goodEnv(env)), now: NOW }).findings.map((f) => f.id);
  assert.ok(ids({ BACKUP_REPO_OFFSITE: "" }).includes("backup-offsite-missing"));
  assert.ok(ids({ BACKUP_REPO_LOCAL: "" }).includes("backup-repo-missing"));
  assert.ok(ids({ BACKUP_REPO_OFFSITE: "/media/usb/restic" }).includes("backup-offsite-local-path"));
  assert.ok(ids({ BACKUP_REPO_LOCAL: "/srv/home-server/photos/backup" }).includes("backup-inside-data"));
  assert.ok(!ids({ BACKUP_REPO_LOCAL: "/srv/home-server/photos-backup" }).includes("backup-inside-data"));
});

test("backup and restore-test age", (t) => {
  const dir = readyProject(t);
  const at = (days) => runChecks({ dir, now: NOW + days * DAY }).findings.map((f) => f.id);
  assert.ok(!at(0).includes("backup-old"));
  assert.ok(at(LIMITS.backupDays + 1).includes("backup-old"));
  assert.ok(at(LIMITS.restoreTestDays).includes("restore-test-old"));
  writeFileSync(join(dir, "state", "last-restore-test"), "not a date");
  // A stamp without a date falls back to the file's time, which is now.
  assert.ok(!runChecks({ dir }).findings.some((f) => f.id.startsWith("restore")));
  const fresh = readyProject(t);
  writeFileSync(join(fresh, "state", "last-backup"), "");
  const ids = runChecks({ dir: fresh, now: Date.now() }).findings.map((f) => f.id);
  assert.ok(!ids.includes("backup-never-run"));
});

test("never-run backups and restore tests are warned about, unless --skip-state", (t) => {
  const dir = readyProject(t);
  rmSync(join(dir, "state"), { recursive: true });
  const ids = runChecks({ dir, now: NOW }).findings.map((f) => f.id);
  assert.ok(ids.includes("backup-never-run"));
  assert.ok(ids.includes("restore-never-tested"));
  const skipped = runChecks({ dir, now: NOW, skipState: true }).findings.map((f) => f.id);
  assert.ok(!skipped.includes("backup-never-run"));
});

test("Caddyfile: HTTPS off, plain HTTP sites, unknown upstreams, and a name that does not match Tailscale", (t) => {
  const dir = readyProject(t, goodEnv({ SERVER_NAME: "localhost" }));
  writeFileSync(join(dir, "Caddyfile"), [
    "{",
    "\tauto_https off",
    "}",
    "http://home.example {",
    "\treverse_proxy nothere:80",
    "\treverse_proxy syncthing:8384",
    "\treverse_proxy http://immich-server:2283",
    "\treverse_proxy {$UPSTREAM}",
    "}",
    "# auto_https off in a comment is fine",
  ].join("\n"));
  const r = runChecks({ dir, now: NOW });
  assert.deepEqual(r.findings.filter((f) => f.file === "./Caddyfile" || f.file === ".env").map((f) => f.id).sort(),
    ["caddy-http-site", "caddy-https-off", "caddy-unknown-upstream", "server-name"]);
});

test("a missing Caddyfile is reported", (t) => {
  const dir = readyProject(t);
  rmSync(join(dir, "Caddyfile"));
  assert.equal(byId(runChecks({ dir, now: NOW }).findings, "caddyfile-missing").length, 1);
});

test("findings are sorted errors first", (t) => {
  const dir = readyProject(t, goodEnv({ BIND_IP: "192.168.1.20", BACKUP_REPO_OFFSITE: "" }));
  writeFileSync(join(dir, "compose.yaml"), "services:\n  a:\n    image: x\n");
  const sev = runChecks({ dir, now: NOW }).findings.map((f) => f.severity);
  assert.deepEqual(sev, [...sev].sort((a, b) => ["error", "warn", "info"].indexOf(a) - ["error", "warn", "info"].indexOf(b)));
});


test(".env.example names every variable that compose.yaml uses", (t) => {
  const dir = templateProject(t);
  const r = runChecks({ dir, envFile: ".env.example", now: NOW });
  assert.deepEqual(byId(r.findings, "env-unset-variable"), []);
});

test("findings name the .env file that was checked, and a missing .env still names the Compose file", (t) => {
  const dir = templateProject(t);
  const r = runChecks({ dir, envFile: ".env.example", now: NOW });
  assert.ok(r.findings.filter((f) => f.file && f.file.startsWith(".env")).every((f) => f.file === ".env.example"));
  assert.ok(byId(r.findings, "secret-empty")[0].file === ".env.example");
  assert.deepEqual(runChecks({ dir, now: NOW }).files, ["compose.yaml"]);
});

test("one pattern decides which names are secrets, in .env and in the Compose file", (t) => {
  const dir = project(t, {
    ".env": "X_AUTH=\nAPI_KEY=\n",
    ".gitignore": ".env\n",
    "compose.yaml": "services:\n  a:\n    image: x:1.0.0\n    environment:\n      X_AUTH: literal\n      API_KEY: ${API_KEY}\n      ROUTE: ${X_AUTH}\n",
  });
  const ids = runChecks({ dir, now: NOW }).findings.map((f) => `${f.id}:${f.message.split(" ")[0]}`);
  assert.ok(ids.includes("secret-empty:API_KEY"));
  assert.ok(!ids.some((i) => i.endsWith(":X_AUTH")));
});
