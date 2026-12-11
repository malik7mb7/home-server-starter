// Create .env from .env.example and generate the secrets. It never prints a secret
// and never replaces a value that is already set.

import { randomInt } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, openSync, closeSync, writeSync } from "node:fs";
import { isIP } from "node:net";
import { join, resolve } from "node:path";
import { classifyAddress } from "./ip.mjs";
import { parseEnvFile } from "./env.mjs";

const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** A random string from `alphabet`, without modulo bias. */
export function randomString(length, alphabet = ALPHANUMERIC) {
  let out = "";
  for (let i = 0; i < length; i++) out += alphabet[randomInt(alphabet.length)];
  return out;
}

/** Variables that init fills with a new random value when they are empty. */
export const GENERATED = { DB_PASSWORD: 32 };
/** Files that hold a secret, created when missing. */
export const SECRET_FILES = { "secrets/restic_password": 48 };

/**
 * Set NAME=value lines in .env text. Only lines whose value is empty are changed,
 * unless `force` names the variable. Missing names are added at the end.
 */
export function setEnvValues(text, values, force = new Set()) {
  const lines = text.split(/\r?\n/);
  const done = new Set();
  const changed = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m || !(m[2] in values)) continue;
    const key = m[2];
    done.add(key);
    const current = m[3].replace(/(^|\s+)#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2");
    if (current !== "" && !force.has(key)) continue;
    lines[i] = `${m[1]}${key}=${values[key]}`;
    changed.push(key);
  }
  const missing = Object.keys(values).filter((k) => !done.has(k));
  if (missing.length) {
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    for (const k of missing) {
      lines.push(`${k}=${values[k]}`);
      changed.push(k);
    }
    lines.push("");
  }
  return { text: lines.join("\n"), changed };
}

/** Write a file that only its owner can read. Fails if it exists. */
function writePrivate(path, content) {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows has no POSIX modes.
  }
}

/** Replace a file in one step: write a new private file next to it, then rename it over the old one. */
function replacePrivate(path, content) {
  const tmp = `${path}.${randomString(8)}.tmp`;
  writePrivate(tmp, content);
  try {
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** An address as it must be written in a port mapping: IPv6 in [brackets]. */
export function bindAddress(address) {
  const bare = String(address).replace(/^\[(.*)\]$/, "$1");
  return isIP(bare) === 6 ? `[${bare}]` : bare;
}

/**
 * @param {object} options
 * @param {string} [options.dir]
 * @param {string} [options.bindIp] set BIND_IP
 * @param {string} [options.serverName] set SERVER_NAME
 * @returns {{ messages: string[], created: string[], changed: string[] }}
 */
export function init(options = {}) {
  const dir = resolve(options.dir ?? ".");
  const messages = [];
  const created = [];
  const envPath = join(dir, ".env");
  const examplePath = join(dir, ".env.example");

  if (options.bindIp !== undefined) {
    const kind = classifyAddress(options.bindIp);
    if (!["loopback", "tailscale", "private"].includes(kind)) {
      throw new Error("--bind-ip must be 127.0.0.1, this server's Tailscale IP (100.64.0.0/10 or fd7a:115c:a1e0::/48) or a home network address");
    }
  }
  if (options.serverName !== undefined && !/^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(options.serverName)) {
    throw new Error("--server-name must be a host name, for example home.tail1234.ts.net");
  }

  let text;
  if (existsSync(envPath)) {
    text = readFileSync(envPath, "utf8");
    const twice = parseEnvFile(text).problems.filter((p) => /more than once/.test(p.message));
    if (twice.length) {
      throw new Error(`.env sets a value more than once (${twice.map((p) => `line ${p.line}`).join(", ")}). Remove the extra lines, then run init again.`);
    }
  } else {
    if (!existsSync(examplePath)) throw new Error(".env.example not found. Run this in the home-server-starter folder, or pass --dir.");
    text = readFileSync(examplePath, "utf8");
    created.push(".env");
  }

  const values = {};
  for (const [k, len] of Object.entries(GENERATED)) values[k] = randomString(len);
  const force = new Set();
  if (options.bindIp !== undefined) {
    values.BIND_IP = bindAddress(options.bindIp);
    force.add("BIND_IP");
  }
  if (options.serverName !== undefined) {
    values.SERVER_NAME = options.serverName;
    force.add("SERVER_NAME");
  }
  const result = setEnvValues(text, values, force);
  if (created.includes(".env")) {
    writePrivate(envPath, result.text);
  } else if (result.changed.length) {
    replacePrivate(envPath, result.text);
  }
  try {
    chmodSync(envPath, 0o600);
  } catch {
    // Windows has no POSIX modes.
  }

  for (const [rel, len] of Object.entries(SECRET_FILES)) {
    const path = join(dir, rel);
    const folder = join(path, "..");
    if (!existsSync(folder)) {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
    }
    if (existsSync(path)) {
      messages.push(`kept     ${rel} (already exists)`);
      continue;
    }
    writePrivate(path, `${randomString(len)}\n`);
    created.push(rel);
  }
  mkdirSync(join(dir, "state"), { recursive: true });

  messages.unshift(...created.map((c) => `created  ${c}`));
  for (const k of result.changed) messages.push(`set      ${k} in .env`);
  if (!result.changed.length && !created.includes(".env")) messages.push("kept     .env (every value was already set)");
  if (created.includes("secrets/restic_password")) {
    messages.push(
      "",
      "Important: secrets/restic_password unlocks every backup. Without it the backups cannot be read.",
      "Keep a copy away from this server, for example in your password manager or on paper in a safe place.",
    );
  }
  if (options.bindIp !== undefined && classifyAddress(options.bindIp) === "tailscale") {
    messages.push("", "Check that BIND_IP is the address that `tailscale ip` prints. An Internet provider can use the same range.");
  }
  return { messages, created, changed: result.changed };
}
