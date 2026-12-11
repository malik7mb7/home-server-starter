#!/usr/bin/env node
// home-server: set up and check a home server folder. Zero dependencies. Node.js 22+.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runChecks, summarize } from "../src/check.mjs";
import { init } from "../src/init.mjs";
import { preflightAndRecord } from "../src/preflight.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const HELP = `Usage: node bin/home-server.mjs <command> [options]

Commands:
  init     Create .env from .env.example and generate the secrets.
           Never prints a secret and never replaces a value that is set.
             --bind-ip IP        address every port binds to (127.0.0.1 or your Tailscale IP)
             --server-name NAME  this machine's Tailscale name, for HTTPS
  check    Check the Compose files, .env, secrets, Caddyfile and backups.
           Reads files only: it starts, pulls and connects to nothing.
             --file FILE         Compose file to check (repeat for several)
             --env-file FILE     .env file (default: .env)
             --strict            fail on warnings too
             --skip-state        do not report missing or old backups and restore tests
             --quiet             print only errors and warnings
             --json              print the result as JSON
           Variables set in the shell win over .env, as in Compose.
  preflight
           The checks scripts/backup.sh runs first: the backup disk is
           mounted and no source folder is missing or empty. Writes
           state/preflight.txt. Takes --file and --env-file too.

Common options:
  --dir DIR    the home server folder (default: current folder)
  --help       show this help
  --version    show the version

Exit codes: 0 passed, 1 problems found, 2 wrong usage.`;

export function parseArgs(argv) {
  const opts = { command: null, dir: ".", files: [], envFile: undefined, strict: false, json: false, quiet: false, skipState: false };
  const value = (i, flag) => {
    const v = argv[i];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)] : [a, undefined];
    const take = () => (inline !== undefined ? inline : value(++i, flag));
    if (flag === "--help" || flag === "-h") opts.help = true;
    else if (flag === "--version") opts.version = true;
    else if (flag === "--dir") opts.dir = take();
    else if (flag === "--file" || flag === "-f") opts.files.push(take());
    else if (flag === "--env-file") opts.envFile = take();
    else if (flag === "--bind-ip") opts.bindIp = take();
    else if (flag === "--server-name") opts.serverName = take();
    else if (flag === "--strict") opts.strict = true;
    else if (flag === "--json") opts.json = true;
    else if (flag === "--quiet") opts.quiet = true;
    else if (flag === "--skip-state") opts.skipState = true;
    else if (a.startsWith("-")) throw new Error(`Unknown option: ${a}`);
    else if (!opts.command) opts.command = a;
    else throw new Error(`Unexpected argument: ${a}`);
  }
  return opts;
}

const LABEL = { error: "ERROR", warn: "WARN ", info: "INFO " };

export function main(argv = process.argv.slice(2), out = console, env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    out.error(`${err.message}\n\n${HELP}`);
    return 2;
  }
  if (opts.version) {
    out.log(VERSION);
    return 0;
  }
  if (opts.help || !opts.command) {
    out.log(HELP);
    return opts.help ? 0 : 2;
  }
  if (opts.command === "init") {
    try {
      const r = init({ dir: opts.dir, bindIp: opts.bindIp, serverName: opts.serverName });
      for (const m of r.messages) out.log(m);
      out.log("\nNext: node bin/home-server.mjs check");
      return 0;
    } catch (err) {
      out.error(`init: ${err.message}`);
      return err.code ? 1 : 2;
    }
  }
  if (opts.command === "preflight") {
    const r = preflightAndRecord({ dir: opts.dir, files: opts.files, envFile: opts.envFile, processEnv: env });
    for (const p of r.problems) {
      out.log(`FAILED: ${p.message}`);
      out.log(`        Fix: ${p.fix}`);
    }
    if (!r.ok) return 1;
    for (const s of r.sources) out.log(`ok: source ${s.name}: ${s.count} file(s)${s.emptyOk && !s.count ? " (empty on purpose)" : ""}`);
    out.log(`ok: backup disk mounted; off-site copy ${r.offsite ? "on" : "off"}`);
    return 0;
  }
  if (opts.command === "check") {
    const result = runChecks({ dir: opts.dir, files: opts.files, envFile: opts.envFile, skipState: opts.skipState, processEnv: env });
    const count = summarize(result.findings);
    const passed = count.error === 0 && (!opts.strict || count.warn === 0);
    if (opts.json) {
      out.log(JSON.stringify({ version: VERSION, passed, strict: opts.strict, files: result.files, services: result.services, count, findings: result.findings }, null, 2));
      return passed ? 0 : 1;
    }
    out.log(`home-server check: ${result.files.join(", ") || "(no Compose file)"}`);
    if (result.services.length) out.log(`services: ${result.services.join(", ")}`);
    out.log("");
    const shown = result.findings.filter((f) => !(opts.quiet && f.severity === "info"));
    for (const f of shown) {
      const where = f.service ? `${f.service}: ` : f.file ? `${f.file}: ` : "";
      out.log(`${LABEL[f.severity]} ${f.id.padEnd(22)} ${where}${f.message}`);
      if (f.severity !== "info") out.log(`       ${"".padEnd(22)} Fix: ${f.fix}`);
    }
    if (shown.length) out.log("");
    out.log(`${count.error} error(s), ${count.warn} warning(s), ${count.info} note(s) - ${passed ? "passed" : "failed"}${opts.strict ? " (strict)" : ""}`);
    return passed ? 0 : 1;
  }
  out.error(`Unknown command: ${opts.command}\n\n${HELP}`);
  return 2;
}

function isMain() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = main();
