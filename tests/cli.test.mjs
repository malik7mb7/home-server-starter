import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main, parseArgs } from "../bin/home-server.mjs";
import { ROOT, templateProject } from "./helpers.mjs";

function capture(argv, env = {}) {
  const out = [];
  const err = [];
  const code = main(argv, { log: (s) => out.push(s), error: (s) => err.push(s) }, env);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("help, version and wrong usage", () => {
  assert.equal(capture(["--help"]).code, 0);
  assert.match(capture(["--help"]).out, /Usage: node bin\/home-server\.mjs/);
  assert.equal(capture([]).code, 2);
  const version = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
  assert.equal(capture(["--version"]).out, version);
  assert.equal(capture(["check", "--nope"]).code, 2);
  assert.equal(capture(["check", "--dir"]).code, 2);
  assert.equal(capture(["frobnicate"]).code, 2);
  assert.equal(capture(["check", "extra", "arg"]).code, 2);
});

test("parseArgs reads --flag value and --flag=value", () => {
  const o = parseArgs(["check", "--dir=x", "--file", "a.yaml", "-f", "b.yaml", "--strict", "--json", "--quiet", "--skip-state", "--env-file", "e"]);
  assert.deepEqual(
    { c: o.command, d: o.dir, f: o.files, s: o.strict, j: o.json, q: o.quiet, k: o.skipState, e: o.envFile },
    { c: "check", d: "x", f: ["a.yaml", "b.yaml"], s: true, j: true, q: true, k: true, e: "e" },
  );
});

test("init then check: exit 0; --strict fails on the never-run backup warnings", (t) => {
  const dir = templateProject(t);
  const i = capture(["init", "--dir", dir, "--bind-ip", "100.101.102.103", "--server-name", "home.tail1234.ts.net"]);
  assert.equal(i.code, 0);
  assert.match(i.out, /created {2}\.env/);
  const c = capture(["check", "--dir", dir]);
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /0 error\(s\), 3 warning\(s\), \d+ note\(s\) - passed/);
  assert.match(c.out, /WARN  backup-offsite-missing/);
  assert.match(c.out, /WARN {2}backup-never-run/);
  const strict = capture(["check", "--dir", dir, "--strict"]);
  assert.equal(strict.code, 1);
  assert.match(strict.out, /failed \(strict\)/);
  const quiet = capture(["check", "--dir", dir, "--quiet"]);
  assert.ok(!quiet.out.includes("INFO"));
  assert.equal(capture(["check", "--dir", dir, "--strict", "--skip-state"]).code, 1);
  const env = readFileSync(join(dir, ".env"), "utf8").replace(/^BACKUP_REPO_OFFSITE=.*$/m, "BACKUP_REPO_OFFSITE=rest:http://100.64.0.20:8000/home");
  writeFileSync(join(dir, ".env"), env);
  assert.equal(capture(["check", "--dir", dir, "--strict", "--skip-state"]).code, 0);
});

test("--json prints a parsable report without secret values", (t) => {
  const dir = templateProject(t);
  capture(["init", "--dir", dir]);
  const pw = readFileSync(join(dir, ".env"), "utf8").match(/^DB_PASSWORD=(.*)$/m)[1];
  const r = capture(["check", "--dir", dir, "--json"]);
  const report = JSON.parse(r.out);
  assert.equal(report.passed, true);
  assert.equal(report.count.error, 0);
  assert.ok(!r.out.includes(pw));
});

test("check fails with exit 1 on an unsafe change", (t) => {
  const dir = templateProject(t);
  capture(["init", "--dir", dir]);
  const env = readFileSync(join(dir, ".env"), "utf8").replace(/^BIND_IP=.*$/m, "BIND_IP=0.0.0.0");
  writeFileSync(join(dir, ".env"), env);
  const r = capture(["check", "--dir", dir]);
  assert.equal(r.code, 1);
  assert.match(r.out, /ERROR port-all-interfaces +caddy: port "\$\{BIND_IP:\?set BIND_IP in \.env\}:443:443" opens on every network interface/);
});

test("init with a bad address exits 2", (t) => {
  const r = capture(["init", "--dir", templateProject(t), "--bind-ip", "0.0.0.0"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /--bind-ip must be/);
});

test("runs as a program", (t) => {
  const r = spawnSync(process.execPath, [join(ROOT, "bin", "home-server.mjs"), "check", "--dir", templateProject(t)], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /ERROR env-missing/);
});

test("--quiet prints no empty lines for hidden notes, and the header names the Compose file when .env is missing", (t) => {
  const dir = templateProject(t);
  const missing = capture(["check", "--dir", dir]);
  assert.match(missing.out, /^home-server check: compose\.yaml$/m);
  capture(["init", "--dir", dir]);
  const env = readFileSync(join(dir, ".env"), "utf8").replace(/^BACKUP_REPO_OFFSITE=.*$/m, "BACKUP_REPO_OFFSITE=rest:http://100.64.0.20:8000/home");
  writeFileSync(join(dir, ".env"), env);
  const q = capture(["check", "--dir", dir, "--quiet", "--skip-state"]);
  assert.ok(!q.out.includes("\n\n\n"), JSON.stringify(q.out));
});
