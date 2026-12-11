#!/usr/bin/env node
// A stand-in for "docker compose ... run --rm --no-deps -T <service> <restic args>"
// used by the script tests. It imitates the few restic commands the scripts call,
// with plain folders as repositories. Nothing here talks to Docker or the network.
//
// Like the real tools:
//   - it reads all of its standard input, as "docker compose run" does (it keeps
//     stdin open for the container), so a script that calls it inside a
//     "while read" loop loses the rest of the loop's input;
//   - "ls" lists only the direct entries of a folder unless --recursive is given,
//     as restic 0.20.0 does;
//   - "stop", "up" and "run ... syncthing generate" are recorded for
//     scripts/syncthing-password.sh; FAKE_GENERATE gets the generate arguments and
//     the standard input it was given.
//
// Environment:
//   FAKE_REPO_LOCAL, FAKE_REPO_OFFSITE  folders that act as repositories
//   FAKE_SOURCES                        "name=folder;name=folder": what /source/<name> holds
//   FAKE_LOG                            file that gets one line per call
//   FAKE_FAIL                           "service:command" that should fail
//   FAKE_CORRUPT                        "1" to restore damaged files
//   FAKE_DROP                           a source name whose files a backup leaves out
//   FAKE_GENERATE                       file for "syncthing generate" calls

import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

let stdin = "";
try {
  stdin = readFileSync(0, "utf8");
} catch {
  // no standard input
}

const argv = process.argv.slice(2);
const runAt = argv.indexOf("run");
for (const verb of ["stop", "up"]) {
  if (runAt === -1 && argv.includes(verb)) {
    if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `compose ${argv.slice(argv.indexOf(verb)).join(" ")}\n`);
    if (process.env.FAKE_FAIL === `compose:${verb}`) process.exit(1);
    process.exit(0);
  }
}
if (runAt === -1) process.exit(1);
const rest = argv.slice(runAt + 1).filter((a) => !["--rm", "--no-deps", "-T"].includes(a));
const [service, command, ...args] = rest;
if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${service} ${command} ${args.join(" ")}\n`);
if (process.env.FAKE_FAIL === `${service}:${command}`) process.exit(1);

if (service === "syncthing") {
  if (command !== "generate" || !process.env.FAKE_GENERATE) process.exit(1);
  writeFileSync(process.env.FAKE_GENERATE, JSON.stringify({ args, stdin }));
  process.exit(0);
}

const repo = service === "backup" ? process.env.FAKE_REPO_LOCAL : process.env.FAKE_REPO_OFFSITE;
if (!repo) process.exit(1);
const snapshots = join(repo, "snapshots");
const latest = () => {
  const list = existsSync(snapshots) ? readdirSync(snapshots).sort() : [];
  return list.length ? join(snapshots, list[list.length - 1]) : null;
};
const opt = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : args[i + 1];
};
const initialized = existsSync(join(repo, "config"));
const sources = (process.env.FAKE_SOURCES ?? "").split(";").filter(Boolean).map((s) => s.split("="));

function walk(folder, rel, out) {
  for (const name of readdirSync(folder).sort()) {
    const path = join(folder, name);
    const r = `${rel}/${name}`;
    if (statSync(path).isDirectory()) {
      out.push({ type: "dir", path: r });
      walk(path, r, out);
    } else out.push({ type: "file", path: r, size: statSync(path).size });
  }
  return out;
}

switch (command) {
  case "cat":
    process.exit(initialized ? 0 : 1);
    break;
  case "init":
    if (initialized) process.exit(1);
    mkdirSync(snapshots, { recursive: true });
    writeFileSync(join(repo, "config"), "fake\n");
    break;
  case "backup": {
    if (!initialized) process.exit(1);
    const id = String(Date.now()) + String(Math.random()).slice(2, 8);
    const snap = join(snapshots, id, "source");
    mkdirSync(join(snap, "state"), { recursive: true });
    cpSync(join("state", "canary.txt"), join(snap, "state", "canary.txt"));
    for (const [name, folder] of sources) {
      mkdirSync(join(snap, name), { recursive: true });
      if (name !== process.env.FAKE_DROP) cpSync(folder, join(snap, name), { recursive: true });
    }
    break;
  }
  case "copy": {
    const src = join(process.env.FAKE_REPO_LOCAL, "snapshots");
    if (!initialized || !existsSync(src)) process.exit(1);
    cpSync(src, snapshots, { recursive: true });
    break;
  }
  case "forget":
  case "check":
    if (!initialized) process.exit(1);
    break;
  case "ls": {
    const snap = latest();
    const folder = args.find((a) => a.startsWith("/source/"));
    if (!snap || !folder) process.exit(1);
    const lines = [JSON.stringify({ struct_type: "snapshot", message_type: "snapshot" })];
    const base = join(snap, folder);
    if (existsSync(base)) {
      const depth = folder.split("/").length;
      for (const n of walk(base, folder, [])) {
        if (!args.includes("--recursive") && n.path.split("/").length > depth + 1) continue;
        lines.push(JSON.stringify({ ...n, struct_type: "node", message_type: "node" }));
      }
    }
    process.stdout.write(lines.join("\n") + "\n");
    break;
  }
  case "restore": {
    const snap = latest();
    const target = opt("--target");
    const include = opt("--include");
    if (!snap || !target || !include || !target.startsWith("/restore/")) process.exit(1);
    const from = join(snap, include);
    if (!existsSync(from)) process.exit(1);
    const out = join("restore-test", target.slice("/restore/".length), include);
    mkdirSync(dirname(out), { recursive: true });
    if (process.env.FAKE_CORRUPT === "1") writeFileSync(out, "damaged\n");
    else cpSync(from, out);
    break;
  }
  default:
    process.exit(1);
}
