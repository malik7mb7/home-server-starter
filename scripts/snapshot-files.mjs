#!/usr/bin/env node
// Read the output of "restic ls --json" on standard input and print three lines
// for the files under the folder given as the first argument:
//   1. how many files there are,
//   2. the size in bytes of the first file (empty if there is none),
//   3. the path of that file (empty if there is none).
// Used by scripts/restore-test.sh. It reads only its input.

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function snapshotFiles(text, folder) {
  const prefix = `${folder.replace(/\/+$/, "")}/`;
  let count = 0;
  let first = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let node;
    try {
      node = JSON.parse(line);
    } catch {
      continue;
    }
    const isNode = node.struct_type === "node" || node.message_type === "node";
    if (!isNode || node.type !== "file" || typeof node.path !== "string" || !node.path.startsWith(prefix)) continue;
    if (/[\r\n]/.test(node.path)) continue;
    count++;
    if (!first) first = node;
  }
  return { count, size: first ? String(first.size ?? 0) : "", path: first ? first.path : "" };
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isMain) {
  const folder = process.argv[2];
  if (!folder) {
    console.error("Usage: node scripts/snapshot-files.mjs /source/NAME < restic-ls.json");
    process.exit(2);
  }
  const r = snapshotFiles(readFileSync(0, "utf8"), folder);
  process.stdout.write(`${r.count}\n${r.size}\n${r.path}\n`);
}
