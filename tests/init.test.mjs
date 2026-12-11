import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { init, randomString, setEnvValues, bindAddress } from "../src/init.mjs";
import { parseEnvFile } from "../src/env.mjs";
import { runChecks } from "../src/check.mjs";
import { project, templateProject } from "./helpers.mjs";

const readEnv = (dir) => parseEnvFile(readFileSync(join(dir, ".env"), "utf8")).vars;

test("init creates .env and the restic password, and never prints them", (t) => {
  const dir = templateProject(t);
  const r = init({ dir, bindIp: "100.101.102.103", serverName: "home.tail1234.ts.net" });
  const vars = readEnv(dir);
  const pw = vars.get("DB_PASSWORD");
  const restic = readFileSync(join(dir, "secrets", "restic_password"), "utf8").trim();
  assert.match(pw, /^[A-Za-z0-9]{32}$/);
  assert.match(restic, /^[A-Za-z0-9]{48}$/);
  assert.equal(vars.get("BIND_IP"), "100.101.102.103");
  assert.equal(vars.get("SERVER_NAME"), "home.tail1234.ts.net");
  const text = r.messages.join("\n");
  assert.ok(!text.includes(pw) && !text.includes(restic));
  assert.deepEqual(r.created, [".env", "secrets/restic_password"]);
  assert.deepEqual(r.changed, ["BIND_IP", "SERVER_NAME", "DB_PASSWORD"]);
  assert.match(text, /Keep a copy away from this server/);
  // Comments of .env.example are kept.
  assert.match(readFileSync(join(dir, ".env"), "utf8"), /# Every published port binds to this address\./);
});

test("after init and a backup, the template passes the checker", (t) => {
  const dir = templateProject(t);
  init({ dir, bindIp: "100.101.102.103", serverName: "home.tail1234.ts.net" });
  const errors = runChecks({ dir, skipState: true }).findings.filter((f) => f.severity === "error");
  assert.deepEqual(errors, []);
});

test("init never replaces a value or a secret file that exists", (t) => {
  const dir = templateProject(t);
  init({ dir });
  const before = readFileSync(join(dir, ".env"), "utf8");
  const secret = readFileSync(join(dir, "secrets", "restic_password"), "utf8");
  const r = init({ dir });
  assert.equal(readFileSync(join(dir, ".env"), "utf8"), before);
  assert.equal(readFileSync(join(dir, "secrets", "restic_password"), "utf8"), secret);
  assert.deepEqual(r.created, []);
  assert.deepEqual(r.changed, []);
  assert.match(r.messages.join("\n"), /kept {5}\.env/);
});

test("init fills only empty values in an existing .env, and adds missing ones", (t) => {
  const dir = project(t, { ".env": "DB_PASSWORD=\nBIND_IP=127.0.0.1\n" });
  init({ dir });
  const vars = readEnv(dir);
  assert.match(vars.get("DB_PASSWORD"), /^[A-Za-z0-9]{32}$/);
  assert.equal(vars.get("BIND_IP"), "127.0.0.1");
  const dir2 = project(t, { ".env": "OTHER=1\n" });
  init({ dir: dir2, bindIp: "127.0.0.1" });
  assert.deepEqual([...readEnv(dir2).keys()], ["OTHER", "DB_PASSWORD", "BIND_IP"]);
});

test("files are private on Linux and macOS", { skip: process.platform === "win32" && "no POSIX modes on Windows" }, (t) => {
  const dir = templateProject(t);
  init({ dir });
  assert.equal(statSync(join(dir, ".env")).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "secrets", "restic_password")).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "secrets")).mode & 0o777, 0o700);
});

test("init refuses unsafe or wrong options", (t) => {
  const dir = templateProject(t);
  assert.throws(() => init({ dir, bindIp: "0.0.0.0" }), /--bind-ip/);
  assert.throws(() => init({ dir, bindIp: "8.8.8.8" }), /--bind-ip/);
  assert.throws(() => init({ dir, bindIp: "home" }), /--bind-ip/);
  assert.throws(() => init({ dir, serverName: "bad name;rm" }), /--server-name/);
  assert.throws(() => init({ dir: project(t) }), /\.env\.example not found/);
});

test("setEnvValues keeps comments, export, and set values", () => {
  const r = setEnvValues("# c\nexport A=\nB=keep\nC=  # comment only\n", { A: "1", B: "2", C: "3" });
  assert.equal(r.text, "# c\nexport A=1\nB=keep\nC=3\n");
  assert.deepEqual(r.changed, ["A", "C"]);
  const forced = setEnvValues("B=keep\n", { B: "new" }, new Set(["B"]));
  assert.equal(forced.text, "B=new\n");
  const quoted = setEnvValues('A=""\n', { A: "x" });
  assert.equal(quoted.text, "A=x\n");
});

test("randomString uses only the given alphabet", () => {
  const s = randomString(2000, "ab");
  assert.match(s, /^[ab]{2000}$/);
  assert.ok(s.includes("a") && s.includes("b"));
  assert.notEqual(randomString(32), randomString(32));
});

test("init does not write over a file it is about to create", (t) => {
  const dir = templateProject(t);
  writeFileSync(join(dir, ".env"), "BIND_IP=127.0.0.1\n");
  init({ dir });
  assert.equal(readEnv(dir).get("BIND_IP"), "127.0.0.1");
});

test("init refuses a .env that sets a value twice, and leaves it as it was", (t) => {
  const dir = templateProject(t);
  const text = readFileSync(join(dir, ".env.example"), "utf8") + "BIND_IP=192.168.1.5\n";
  writeFileSync(join(dir, ".env"), text);
  assert.throws(() => init({ dir, bindIp: "100.101.102.103" }), /sets a value more than once \(line \d+, line \d+\)|sets a value more than once \(line \d+\)/);
  assert.equal(readFileSync(join(dir, ".env"), "utf8"), text);
});

test("init replaces .env in one step and leaves no temporary file", (t) => {
  const dir = templateProject(t);
  init({ dir });
  writeFileSync(join(dir, ".env"), readFileSync(join(dir, ".env"), "utf8").replace(/^DB_PASSWORD=.*$/m, "DB_PASSWORD="));
  const r = init({ dir });
  assert.deepEqual(r.changed, ["DB_PASSWORD"]);
  assert.match(readEnv(dir).get("DB_PASSWORD"), /^[A-Za-z0-9]{32}$/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), []);
  if (process.platform !== "win32") assert.equal(statSync(join(dir, ".env")).mode & 0o777, 0o600);
});

test("init writes a Tailscale IPv6 address in brackets, and the checker accepts it", (t) => {
  const dir = templateProject(t);
  const r = init({ dir, bindIp: "fd7a:115c:a1e0::1234", serverName: "home.tail1234.ts.net" });
  assert.equal(readEnv(dir).get("BIND_IP"), "[fd7a:115c:a1e0::1234]");
  assert.match(r.messages.join("\n"), /tailscale ip/);
  const f = runChecks({ dir, skipState: true }).findings;
  assert.deepEqual(f.filter((x) => x.id.startsWith("port-")), []);
  assert.equal(bindAddress("[::1]"), "[::1]");
  assert.equal(bindAddress("127.0.0.1"), "127.0.0.1");
});
