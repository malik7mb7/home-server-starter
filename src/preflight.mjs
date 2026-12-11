// Checks that scripts/backup.sh runs before it starts restic. They look at the
// folders on this computer that the "backup" service mounts:
//   - the backup disk is mounted: the folder that holds BACKUP_REPO_LOCAL has the
//     marker file .home-server-backup-disk, which is on the disk, not under it;
//   - every source folder exists and is not empty, so an unmounted data disk is
//     never backed up as an empty folder.
// It also counts the files in each source, so that restore-test.sh can compare the
// count with the snapshot. It reads files only and starts nothing.

import { existsSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { loadProject } from "./check.mjs";
import { parseVolume, asList, environmentPairs } from "./compose.mjs";

export const DISK_MARKER = ".home-server-backup-disk";
export const EMPTY_OK_MARKER = ".home-server-empty-ok";

/** Count the regular files under a folder. Symbolic links are not followed. */
export function countFiles(root) {
  let count = 0;
  const stack = [root];
  while (stack.length) {
    const folder = stack.pop();
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) stack.push(join(folder, entry.name));
      else if (entry.isFile() && !(folder === root && entry.name === EMPTY_OK_MARKER)) count++;
    }
  }
  return count;
}

function isFolder(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * @param {object} options the options of runChecks (dir, files, envFile, processEnv)
 * @returns {{ ok: boolean, problems: {message: string, fix: string}[], sources: {name: string, path: string, count: number, emptyOk: boolean}[], offsite: boolean, report: string }}
 */
export function preflight(options = {}) {
  const problems = [];
  const sources = [];
  const fail = (message, fix) => problems.push({ message, fix });
  const project = loadProject(options);
  const result = () => {
    const report = [`offsite=${offsite ? "yes" : "no"}`, ...sources.map((s) => `source ${s.name} ${s.count}`)].join("\n") + "\n";
    return { ok: problems.length === 0, problems, sources, offsite, report };
  };
  let offsite = false;

  for (const f of project.findings.filter((x) => x.severity === "error")) fail(f.message, f.fix);
  if (!project.ok || problems.length) return result();
  const backup = project.services.backup;
  if (!backup || typeof backup !== "object") {
    fail('the Compose file has no "backup" service', "Use the backup service from the home-server-starter compose.yaml.");
    return result();
  }
  const offsiteSvc = project.services["backup-offsite"];
  const repoUrl = environmentPairs(offsiteSvc?.environment).find(([k]) => k === "RESTIC_REPOSITORY")?.[1] ?? "";
  offsite = repoUrl.trim() !== "";

  const host = (p) => (isAbsolute(p) ? p : resolve(project.dir, p));
  let repoSeen = false;
  for (const v of asList(backup.volumes).map(parseVolume)) {
    if (v.type !== "bind") continue;
    if (v.target === "/repo") {
      repoSeen = true;
      const repo = host(v.source);
      const disk = dirname(repo);
      if (!existsSync(join(disk, DISK_MARKER))) {
        fail(`the backup disk is not mounted: ${join(disk, DISK_MARKER)} is missing`,
          `Mount the backup disk. On the first setup only, after mounting it, run: touch ${join(disk, DISK_MARKER)}`);
      } else if (!isFolder(repo)) {
        fail(`the backup folder ${repo} does not exist`, `On the first setup only, run: mkdir ${repo}`);
      }
    } else if (v.target.startsWith("/source/") && v.target !== "/source/state") {
      const name = v.target.slice("/source/".length);
      const path = host(v.source);
      if (!isFolder(path)) {
        fail(`the source folder ${path} (${name}) does not exist; is its disk mounted?`, "Mount the disk, or fix the folder in .env.");
        continue;
      }
      let count;
      try {
        count = countFiles(path);
      } catch (err) {
        fail(`the source folder ${path} (${name}) cannot be read (${err.code ?? err.message})`, "Run the backup as root.");
        continue;
      }
      const emptyOk = existsSync(join(path, EMPTY_OK_MARKER));
      if (count === 0 && !emptyOk) {
        fail(`the source folder ${path} (${name}) is empty; is its disk mounted?`,
          `If it is meant to be empty (for example you do not use Immich), run: touch ${join(path, EMPTY_OK_MARKER)}`);
        continue;
      }
      sources.push({ name, path, count, emptyOk });
    }
  }
  if (!repoSeen) fail('the "backup" service does not mount a folder at /repo', "Use the backup service from the home-server-starter compose.yaml.");
  return result();
}

/** Run preflight and, when it passes, write state/preflight.txt for the scripts. */
export function preflightAndRecord(options = {}) {
  const r = preflight(options);
  if (r.ok) {
    const state = join(resolve(options.dir ?? "."), "state");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "preflight.txt"), r.report);
  }
  return r;
}
