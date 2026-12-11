// Run scripts/backup.sh and scripts/restore-test.sh with a stand-in for
// "docker compose" (tests/fake-compose.mjs). The real preflight runs (node
// bin/home-server.mjs preflight) on folders in a temporary project. This tests
// the scripts' steps and their failure handling. It does not run Docker or restic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, templateProject, goodEnv, TEST_SECRET } from "./helpers.mjs";

const sh = spawnSync("sh", ["-c", "command -v od cmp grep date sed wc"], { encoding: "utf8" });
const skip = sh.status === 0 ? false : "needs a POSIX sh with od, cmp, grep, date, sed and wc";

const slash = (p) => p.replace(/\\/g, "/");

/**
 * A project folder with the scripts, the CLI, made-up source folders, a mounted
 * "backup disk" and a fake compose command.
 */
function setup(t, extraEnv = {}) {
  const dir = templateProject(t);
  for (const f of ["bin", "src", "package.json"]) cpSync(join(ROOT, f), join(dir, f), { recursive: true });
  mkdirSync(join(dir, "scripts"));
  for (const f of ["backup.sh", "restore-test.sh", "snapshot-files.mjs", "syncthing-password.sh"]) cpSync(join(ROOT, "scripts", f), join(dir, "scripts", f));
  const p = (...parts) => slash(join(dir, ...parts));
  mkdirSync(join(dir, "data", "sync", "Documents"), { recursive: true });
  writeFileSync(join(dir, "data", "sync", "Documents", "letter one.txt"), "a made-up letter\n");
  writeFileSync(join(dir, "data", "sync", "notes.txt"), "made-up notes\n");
  mkdirSync(join(dir, "data", "photos", "library"), { recursive: true });
  writeFileSync(join(dir, "data", "photos", "library", "IMG_0001.jpg"), "not really a photo\n");
  mkdirSync(join(dir, "disk", "restic"), { recursive: true });
  writeFileSync(join(dir, "disk", ".home-server-backup-disk"), "");
  writeFileSync(join(dir, ".env"), goodEnv({
    SYNC_DIR: p("data", "sync"),
    UPLOAD_LOCATION: p("data", "photos"),
    BACKUP_REPO_LOCAL: p("disk", "restic"),
    ...extraEnv,
  }));
  mkdirSync(join(dir, "secrets"));
  writeFileSync(join(dir, "secrets", "restic_password"), `${TEST_SECRET}\n`);
  const repos = { local: p("disk", "restic"), offsite: p("offsite-repo") };
  const log = join(dir, "calls.log");
  const run = (script, extra = {}, args = [], input = "") =>
    spawnSync("sh", [join("scripts", script), ...args], {
      cwd: dir,
      encoding: "utf8",
      input,
      env: {
        ...process.env,
        COMPOSE: `node ${slash(join(ROOT, "tests", "fake-compose.mjs"))}`,
        NODE: "node",
        FAKE_REPO_LOCAL: repos.local,
        FAKE_REPO_OFFSITE: repos.offsite,
        FAKE_SOURCES: `syncthing=${p("data", "sync")};photos=${p("data", "photos")}`,
        FAKE_LOG: log,
        // Git for Windows: keep "/restore/..." and "/source/..." arguments as they are.
        MSYS_NO_PATHCONV: "1",
        MSYS2_ARG_CONV_EXCL: "*",
        ...extra,
      },
    });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
  return { dir, run, calls };
}

test("first backup with --init, then the restore test: both repositories, in the right order", { skip }, (t) => {
  const { dir, run, calls } = setup(t);
  const b = run("backup.sh", {}, ["--init"]);
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.match(b.stdout, /ok: source syncthing: 2 file\(s\)/);
  assert.match(b.stdout, /creating the local repository/);
  assert.match(b.stdout, /backup finished/);
  assert.ok(existsSync(join(dir, "state", "last-backup")));
  assert.equal(readFileSync(join(dir, "state", "backup-counts"), "utf8"), "offsite=yes\nsource syncthing 2\nsource photos 1\n");
  assert.match(readFileSync(join(dir, "state", "canary.txt"), "utf8"), /^\d{4}-\d\d-\d\dT[\d:]+Z [0-9a-f]{32}\n$/);
  // check runs before forget --prune; nothing is removed off-site; copy does not lock the local repository.
  assert.deepEqual(calls().map((c) => c.split(" ").slice(0, 2).join(" ")), [
    "backup cat", "backup init", "backup backup", "backup check", "backup forget",
    "backup-offsite cat", "backup-offsite init", "backup-offsite copy", "backup-offsite check",
  ]);
  assert.match(calls()[4], /--keep-daily 7 --keep-weekly 5 --keep-monthly 12 --prune/);
  assert.match(calls()[6], /--copy-chunker-params/);
  assert.match(calls()[7], /^backup-offsite copy --no-lock/);

  const r = run("restore-test.sh");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  // Both sources are tested (the compose stand-in reads stdin, as "docker compose run"
  // does), and the file in a subfolder is counted (ls --recursive, as restic needs).
  assert.match(r.stdout, /local: \/source\/syncthing: 2 files in the snapshot; one restored and checked/);
  assert.match(r.stdout, /local: \/source\/photos: 1 files in the snapshot; one restored and checked/);
  assert.match(r.stdout, /offsite: restore test passed/);
  assert.match(r.stdout, /all restore tests passed/);
  assert.ok(existsSync(join(dir, "state", "last-restore-test")));
  assert.ok(calls().some((c) => c.startsWith("backup check --read-data-subset=5%")));
  assert.ok(calls().some((c) => c.startsWith("backup restore latest --host home-server --target /restore/") && c.includes("--include /source/syncthing/")));
  // The restored files are removed again.
  assert.equal(spawnSync("sh", ["-c", "ls restore-test | wc -l"], { cwd: dir, encoding: "utf8" }).stdout.trim(), "0");
});

test("without --init, a missing repository is an error, not a new empty repository", { skip }, (t) => {
  const { dir, run, calls } = setup(t);
  const b = run("backup.sh");
  assert.equal(b.status, 1);
  assert.match(b.stdout, /local: no restic repository found\. If this is the first backup, run: scripts\/backup\.sh --init/);
  assert.ok(!calls().some((c) => c.startsWith("backup init")));
  assert.ok(!existsSync(join(dir, "state", "last-backup")));
});

test("a second backup does not create the repository again", { skip }, (t) => {
  const { run, calls } = setup(t);
  assert.equal(run("backup.sh", {}, ["--init"]).status, 0);
  assert.equal(run("backup.sh").status, 0);
  assert.equal(calls().filter((c) => c.startsWith("backup init")).length, 1);
});

test("an unmounted backup disk stops the backup before restic runs", { skip }, (t) => {
  const { dir, run, calls } = setup(t);
  rmSync(join(dir, "disk", ".home-server-backup-disk"));
  const b = run("backup.sh", {}, ["--init"]);
  assert.equal(b.status, 1);
  assert.match(b.stdout, /FAILED: the backup disk is not mounted/);
  assert.match(b.stdout, /nothing was backed up/);
  assert.deepEqual(calls(), []);
});

test("a missing or empty source folder stops the backup; an empty one can be allowed on purpose", { skip }, (t) => {
  const a = setup(t);
  rmSync(join(a.dir, "data", "photos"), { recursive: true });
  const ra = a.run("backup.sh", {}, ["--init"]);
  assert.equal(ra.status, 1);
  assert.match(ra.stdout, /source folder .*photos \(photos\) does not exist; is its disk mounted\?/);
  assert.deepEqual(a.calls(), []);

  const b = setup(t);
  rmSync(join(b.dir, "data", "photos"), { recursive: true });
  mkdirSync(join(b.dir, "data", "photos"));
  const rb = b.run("backup.sh", {}, ["--init"]);
  assert.equal(rb.status, 1);
  assert.match(rb.stdout, /photos \(photos\) is empty; is its disk mounted\?/);
  assert.match(rb.stdout, /touch .*\.home-server-empty-ok/);

  writeFileSync(join(b.dir, "data", "photos", ".home-server-empty-ok"), "");
  const rc = b.run("backup.sh", {}, ["--init"]);
  assert.equal(rc.status, 0, rc.stdout + rc.stderr);
  assert.match(rc.stdout, /ok: source photos: 0 file\(s\) \(empty on purpose\)/);
  const rr = b.run("restore-test.sh");
  assert.equal(rr.status, 0, rr.stdout + rr.stderr);
  assert.match(rr.stdout, /\/source\/photos is empty on purpose; nothing to restore/);
});

test("without an off-site repository, only the local one is used, and the log says so", { skip }, (t) => {
  const { run, calls } = setup(t, { BACKUP_REPO_OFFSITE: "" });
  const b = run("backup.sh", {}, ["--init"]);
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.match(b.stdout, /BACKUP_REPO_OFFSITE is empty/);
  const r = run("restore-test.sh");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /only the local repository was tested/);
  assert.ok(!calls().some((c) => c.startsWith("backup-offsite")));
});

test("the off-site setting follows Compose: quotes and the shell environment count", { skip }, (t) => {
  // An empty quoted value is empty.
  const a = setup(t, { BACKUP_REPO_OFFSITE: '""' });
  assert.equal(a.run("backup.sh", {}, ["--init"]).status, 0);
  assert.ok(!a.calls().some((c) => c.startsWith("backup-offsite")));
  // A value set in the shell wins over the empty value in .env.
  const b = setup(t, { BACKUP_REPO_OFFSITE: "" });
  const rb = b.run("backup.sh", { BACKUP_REPO_OFFSITE: "rest:http://100.64.0.20:8000/home" }, ["--init"]);
  assert.equal(rb.status, 0, rb.stdout + rb.stderr);
  assert.ok(b.calls().some((c) => c.startsWith("backup-offsite copy")));
});

test("a damaged restore fails the test and does not record a pass", { skip }, (t) => {
  const { dir, run } = setup(t);
  assert.equal(run("backup.sh", {}, ["--init"]).status, 0);
  const r = run("restore-test.sh", { FAKE_CORRUPT: "1" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAILED: local: the restored canary does not match/);
  assert.ok(!existsSync(join(dir, "state", "last-restore-test")));
});

test("a snapshot with far fewer files than were counted fails the restore test", { skip }, (t) => {
  const { dir, run } = setup(t);
  assert.equal(run("backup.sh", {}, ["--init"], ).status, 0);
  rmSync(join(dir, "disk", "restic", "snapshots"), { recursive: true });
  mkdirSync(join(dir, "disk", "restic", "snapshots"));
  const b = run("backup.sh", { FAKE_DROP: "syncthing", BACKUP_REPO_OFFSITE: "" });
  assert.equal(b.status, 0, b.stdout + b.stderr);
  const r = run("restore-test.sh");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAILED: local: the snapshot has no files in \/source\/syncthing, but backup\.sh counted 2/);
  assert.ok(!existsSync(join(dir, "state", "last-restore-test")));
});

test("a few files missing from the snapshot are accepted; more than 10% and more than 2 are not", { skip }, (t) => {
  for (const [removed, ok] of [[2, true], [3, false]]) {
    const { dir, run } = setup(t, { BACKUP_REPO_OFFSITE: "" });
    for (let i = 1; i <= 8; i++) writeFileSync(join(dir, "data", "sync", `made-up-${i}.txt`), `file ${i}\n`);
    assert.equal(run("backup.sh", {}, ["--init"]).status, 0);
    const snaps = join(dir, "disk", "restic", "snapshots");
    const [id] = readdirSync(snaps);
    for (let i = 1; i <= removed; i++) rmSync(join(snaps, id, "source", "syncthing", `made-up-${i}.txt`));
    const r = run("restore-test.sh");
    assert.equal(r.status, ok ? 0 : 1, `${removed} removed: ${r.stdout}${r.stderr}`);
    if (!ok) assert.match(r.stdout, /the snapshot has 7 files in \/source\/syncthing, but backup\.sh counted 10/);
  }
});

test("a canary newer than the latest snapshot fails the test", { skip }, (t) => {
  const { dir, run } = setup(t);
  assert.equal(run("backup.sh", {}, ["--init"]).status, 0);
  writeFileSync(join(dir, "state", "canary.txt"), "a newer canary\n");
  assert.equal(run("restore-test.sh").status, 1);
});

test("a failing step stops the backup and does not record it; a failed check removes nothing", { skip }, (t) => {
  for (const step of ["backup:backup", "backup:check", "backup-offsite:copy", "backup:forget"]) {
    const { dir, run, calls } = setup(t);
    const b = run("backup.sh", { FAKE_FAIL: step }, ["--init"]);
    assert.equal(b.status, 1, step);
    assert.match(b.stdout, /FAILED/, step);
    assert.ok(!existsSync(join(dir, "state", "last-backup")), step);
    if (step === "backup:check") assert.ok(!calls().some((c) => c.startsWith("backup forget")), step);
  }
  const { run } = setup(t);
  assert.equal(run("backup.sh", {}, ["--init"]).status, 0);
  const r = run("restore-test.sh", { FAKE_FAIL: "backup:check" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /FAILED: local: the repository has errors/);
});

test("missing .env, password or earlier backup stop the scripts before anything runs", { skip }, (t) => {
  const a = setup(t);
  rmSync(join(a.dir, ".env"));
  assert.match(a.run("backup.sh").stdout, /\.env is missing/);
  const b = setup(t);
  writeFileSync(join(b.dir, "secrets", "restic_password"), "");
  assert.match(b.run("backup.sh").stdout, /restic_password is missing/);
  const c = setup(t);
  assert.match(c.run("restore-test.sh").stdout, /canary\.txt is missing/);
  const d = setup(t);
  assert.equal(d.run("backup.sh", {}, ["--wrong"]).status, 2);
  assert.deepEqual([...a.calls(), ...b.calls(), ...c.calls(), ...d.calls()], []);
});

test("syncthing-password.sh sets the login with syncthing generate, password on stdin only", { skip }, (t) => {
  const { dir, run, calls } = setup(t);
  const gen = join(dir, "generate.json");
  const password = "made-up-password-for-tests";
  const r = run("syncthing-password.sh", { FAKE_GENERATE: gen }, ["ci-user"], `${password}\n`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(calls(), [
    "compose stop syncthing",
    "syncthing generate --gui-user ci-user --gui-password -",
    "compose up -d syncthing",
  ]);
  assert.deepEqual(JSON.parse(readFileSync(gen, "utf8")), {
    args: ["--gui-user", "ci-user", "--gui-password", "-"],
    stdin: `${password}\n`,
  });
  assert.ok(!(r.stdout + r.stderr).includes(password), "the password is never printed");
  assert.match(r.stdout, /asks for user ci-user/);
});

test("syncthing-password.sh refuses a short password, a bad user name, and stops on errors", { skip }, (t) => {
  const { dir, run, calls } = setup(t);
  const gen = join(dir, "generate.json");
  const short = run("syncthing-password.sh", { FAKE_GENERATE: gen }, ["ci-user"], "short\n");
  assert.equal(short.status, 1);
  assert.match(short.stderr, /at least 12 characters; nothing was changed/);
  assert.deepEqual(calls(), []);
  assert.equal(run("syncthing-password.sh", {}, [], "").status, 2);
  assert.equal(run("syncthing-password.sh", {}, ["a", "b"], "").status, 2);
  const bad = run("syncthing-password.sh", {}, ["bad name"], "made-up-password-123\n");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /only letters, digits/);
  assert.equal(run("syncthing-password.sh", {}, ["--gui-user"], "made-up-password-123\n").status, 1);
  assert.deepEqual(calls(), []);
  // generate fails: Syncthing is not started with an unknown state, and the user is told how to start it.
  const failed = run("syncthing-password.sh", { FAKE_FAIL: "syncthing:generate", FAKE_GENERATE: gen }, ["ci-user"], "made-up-password-123\n");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /could not set the password; start Syncthing again with: docker compose up -d syncthing/);
  assert.deepEqual(calls(), ["compose stop syncthing", "syncthing generate --gui-user ci-user --gui-password -"]);
  // stop fails: nothing else runs.
  const { run: run2, calls: calls2 } = setup(t);
  const stop = run2("syncthing-password.sh", { FAKE_FAIL: "compose:stop" }, ["ci-user"], "made-up-password-123\n");
  assert.equal(stop.status, 1);
  assert.deepEqual(calls2(), ["compose stop syncthing"]);
});

test("a node command that cannot be found stops both scripts first, with the PATH hint", { skip }, (t) => {
  const { run, calls } = setup(t);
  for (const script of ["backup.sh", "restore-test.sh"]) {
    const r = run(script, { NODE: "no-such-node-command" });
    assert.equal(r.status, 1, script);
    assert.match(r.stdout, /FAILED: the node command "no-such-node-command" was not found\. Cron starts jobs with a short PATH: set PATH at the top of the crontab, or NODE to the full path of node\./, script);
  }
  assert.deepEqual(calls(), []);
});
