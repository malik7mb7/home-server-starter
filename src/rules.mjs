// The checks that run on each service of a Compose file.
// Every finding has a stable id, a severity, a message and a fix. No finding
// ever contains the value of a variable or a secret, only its name.

import { posix } from "node:path";
import { classifyAddress } from "./ip.mjs";
import { parsePort, parseImage, tagPinning, parseVolume, environmentPairs, asList, isTrue, isFalse } from "./compose.mjs";

export const SEVERITIES = ["error", "warn", "info"];

/** Capabilities that give a container control over the host. */
const DANGEROUS_CAPS = new Set(["ALL", "SYS_ADMIN", "SYS_MODULE", "SYS_PTRACE", "SYS_RAWIO", "SYS_BOOT", "BPF", "PERFMON"]);
/**
 * Capabilities that are sometimes needed but widen what a container can do.
 * DAC_READ_SEARCH is here because it allows open_by_handle_at, which has been used to read host files.
 */
const RISKY_CAPS = new Set(["NET_ADMIN", "NET_RAW", "SYS_TIME", "MKNOD", "DAC_READ_SEARCH"]);

/** Sockets that control a container engine. Mounting one gives root on the host. */
const ENGINE_SOCKET = /(^|\/)(docker|podman|containerd)(\.sock)?$|\/containerd\/containerd\.sock$|\/run\/(docker|podman)\b/;

/** Host folders a container should never see, except the read-only files listed below. */
const SYSTEM_PATHS = ["/etc", "/proc", "/sys", "/dev", "/boot", "/root", "/var/lib/docker", "/usr", "/bin", "/sbin", "/lib"];
const SYSTEM_FILES_ALLOWED_RO = new Set(["/etc/localtime", "/etc/timezone"]);

/** The Tailscale socket folder. A container that can use it can talk to tailscaled. */
const TAILSCALE_SOCKET = /^\/(var\/)?run\/tailscale(\/|$)|(^|\/)tailscaled\.sock$/;

/** security_opt values that switch a kernel protection off. */
const PROTECTION_OFF = /^(seccomp|apparmor|systempaths)[:=]unconfined$|^label[:=]disable$/i;

/** Environment names that usually hold a secret. */
export const SECRET_NAME = /(PASS(WORD|WD)?|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?)(_|$)/i;
/** Command-line options that usually take a secret, such as --db-password. */
const SECRET_OPTION = /(^|[-_.])(pass(word|wd)?|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|credentials?)$/i;
/** Label names that usually hold a secret. */
const SECRET_LABEL = /(pass(word|wd)?|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|credentials?)/i;

/** Remove "/./", "/../" and trailing "/" from an absolute path; leave other paths as they are. */
const norm = (p) => (p.startsWith("/") ? posix.normalize(p).replace(/\/+$/, "") || "/" : p.replace(/\/+$/, "") || p);

/** True when a value has text of its own, not only ${VARIABLE} references. */
const literal = (value) => value !== null && value !== undefined &&
  String(value).replace(/\$\$\{[^}]*\}|\$\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$\$/g, "").replace(/^["']|["']$/g, "").trim() !== "";

/** Split a command (a string or a list) into words. */
const words = (value) => asList(value).flatMap((w) => String(w).split(/\s+/)).map((w) => w.replace(/^["']+|["']+$/g, "")).filter(Boolean);

/** Find a secret written into a command, such as --password hunter2, PASSWORD=x or user:pass@host. */
function secretInWords(list) {
  for (let i = 0; i < list.length; i++) {
    const w = list[i];
    let m = w.match(/^-{1,2}([A-Za-z0-9_.-]+)=(.*)$/);
    if (m && SECRET_OPTION.test(m[1]) && literal(m[2])) return true;
    m = w.match(/^-{1,2}([A-Za-z0-9_.-]+)$/);
    if (m && SECRET_OPTION.test(m[1]) && list[i + 1] !== undefined && !list[i + 1].startsWith("-") && literal(list[i + 1])) return true;
    m = w.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/);
    if (m && SECRET_NAME.test(m[1]) && !/_FILE$/i.test(m[1]) && literal(m[2])) return true;
    m = w.match(/:\/\/[^\s/:@]+:([^\s/@]+)@/);
    if (m && literal(m[1])) return true;
  }
  return false;
}

/** Every string in a parsed value. */
function strings(node, out = []) {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) node.forEach((n) => strings(n, out));
  else if (node && typeof node === "object") Object.values(node).forEach((n) => strings(n, out));
  return out;
}

/**
 * Check one service.
 * @param {string} name service name
 * @param {object} raw the service as written (before ${VARIABLE} values are filled in)
 * @param {object} svc the service after interpolation
 * @param {{ vars: Map<string,string> }} ctx
 */
export function checkService(name, raw, svc, ctx = { vars: new Map() }) {
  const findings = [];
  const add = (id, severity, message, fix) => findings.push({ id, severity, service: name, message, fix });
  if (!svc || typeof svc !== "object" || Array.isArray(svc)) {
    add("service-invalid", "error", `service "${name}" is not a mapping`, "Write the service as a mapping of settings.");
    return findings;
  }
  // x-one-shot marks a job that scripts start with "docker compose run", such as the
  // backup. It is accepted only for such jobs, and it is always reported.
  const oneShotAsked = isTrue(svc["x-one-shot"]);
  const oneShot = oneShotAsked && asList(svc.profiles).length > 0 && !asList(svc.ports).length &&
    (svc.restart === undefined || svc.restart === null || svc.restart === "no");
  if (oneShot) {
    add("one-shot", "info", "is a one-shot job (x-one-shot), so it needs no health check and no restart policy", "Nothing to do.");
  } else if (oneShotAsked) {
    add("one-shot-invalid", "warn", "x-one-shot is ignored: a one-shot job must be in a profile, publish no ports and not restart",
      "Use x-one-shot only for jobs that a script starts with docker compose run, such as the backup.");
  }

  // Ports.
  const hostNet = svc.network_mode === "host";
  if (hostNet) {
    add("host-network", "error",
      "uses the host network, so every port it listens on is open on all of the computer's addresses",
      "Remove network_mode: host and publish only the ports you need, bound to 127.0.0.1 or your Tailscale IP.");
  }
  const rawPorts = asList(raw?.ports);
  asList(svc.ports).forEach((entry, i) => {
    const p = parsePort(entry);
    const shown = typeof rawPorts[i] === "object" ? `${p.published ?? "?"}:${p.target}` : String(rawPorts[i] ?? entry);
    if (p.error) {
      add("port-invalid", "error", `port "${shown}" ${p.error}`, 'Write it as "IP:HOST_PORT:CONTAINER_PORT", for example "127.0.0.1:8080:80".');
      return;
    }
    const rawText = typeof rawPorts[i] === "string" ? rawPorts[i] : JSON.stringify(rawPorts[i] ?? "");
    const fromVariable = /\$\{?[A-Za-z_]/.test(rawText);
    const kind = classifyAddress(p.hostIp);
    if (kind === "all") {
      add("port-all-interfaces", "error",
        fromVariable && p.hostIp === null && /^\s*\$\{?[A-Za-z_]/.test(rawText)
          ? `port "${shown}" gets its address from a variable that is empty, so it opens on every network interface`
          : `port "${shown}" opens on every network interface (Docker's default), and Docker's rules bypass host firewalls such as ufw`,
        "Bind it to one address, for example \"${BIND_IP}:443:443\" with BIND_IP set to 127.0.0.1 or this server's Tailscale IP (100.x.y.z).");
    } else if (kind === "public") {
      add("port-public", "error", `port "${shown}" is bound to a public address`,
        "Bind it to 127.0.0.1 or to this server's Tailscale IP, and reach it through Tailscale or WireGuard.");
    } else if (kind === "private") {
      add("port-lan", "warn", `port "${shown}" is reachable by every device on the local network`,
        "If only your own devices should reach it, bind it to the Tailscale IP instead.");
    } else if (kind === "invalid") {
      add("port-invalid", "error", `port "${shown}" has a host address that is not an IP address`,
        "Use an IP address such as 127.0.0.1 or 100.x.y.z.");
    }
  });

  // Image.
  if (svc.image === undefined || svc.image === null) {
    if (!svc.build) add("image-missing", "error", "has no image", "Add image: name:exact-version.");
  } else {
    const img = parseImage(svc.image);
    const ref = String(svc.image);
    if (img.error) {
      add("image-invalid", "error", `image "${ref}" ${img.error}`, "Fix the image reference.");
    } else {
      const pin = tagPinning(img.tag);
      if (img.digest) {
        // A digest pins the exact image whatever the tag says.
      } else if (pin === "none") {
        add("image-no-tag", "error", `image "${ref}" has no tag, which means "latest" and changes without warning`,
          "Add an exact version, for example caddy:2.11.9-alpine.");
      } else if (pin === "moving") {
        add("image-moving-tag", "error", `image "${ref}" uses the moving tag "${img.tag}"`,
          "Use an exact version, so an update happens only when you choose it.");
      } else if (pin === "floating") {
        add("image-floating-tag", "warn", `image "${ref}" pins only a major or minor version ("${img.tag}")`,
          "Use a full version such as 2.11.9, or add a digest (@sha256:...).");
      }
      if (!img.digest) {
        add("image-no-digest", "info", `image "${ref}" has no digest, so the registry decides what the tag points to`,
          "Optional: add the digest that `docker compose config --resolve-image-digests` prints.");
      }
    }
  }

  // Privileges.
  if (isTrue(svc.privileged)) {
    add("privileged", "error", "runs privileged, which gives it full control of the host",
      "Remove privileged: true. Add only the one capability or device it really needs.");
  }
  for (const ns of ["pid", "ipc", "uts", "cgroup"]) {
    if (svc[ns] === "host") {
      add("host-namespace", "error", `shares the host's ${ns} namespace`, `Remove ${ns}: host.`);
    }
  }
  if (svc.userns_mode === "host") {
    add("host-namespace", "error", "turns user namespace remapping off (userns_mode: host), so root in the container is root on the host",
      "Remove userns_mode: host.");
  }
  for (const cap of asList(svc.cap_add).map((c) => String(c).toUpperCase().replace(/^CAP_/, ""))) {
    if (DANGEROUS_CAPS.has(cap)) {
      add("dangerous-capability", "error", `adds the capability ${cap}, which gives control over the host`, `Remove ${cap} from cap_add.`);
    } else if (RISKY_CAPS.has(cap)) {
      add("risky-capability", "warn", `adds the capability ${cap}`, `Keep ${cap} only if the service documents that it needs it.`);
    }
  }
  if (asList(svc.devices).length) {
    add("devices", "warn", "has access to host devices", "Keep only the devices the service documents, such as a GPU for transcoding.");
  }
  const opts = asList(svc.security_opt).map(String);
  for (const o of opts.filter((x) => PROTECTION_OFF.test(x))) {
    add("protection-off", "error", `switches a kernel protection off (security_opt ${o})`,
      `Remove "${o}". If the service fails without it, look for the one permission it needs instead.`);
  }
  if (!opts.some((o) => /^no-new-privileges([:=]true)?$/.test(o))) {
    add("no-new-privileges", "warn", "can gain new privileges through setuid programs",
      "Add security_opt: [\"no-new-privileges:true\"].");
  }
  const envPairs = environmentPairs(svc.environment);
  const hasPuid = envPairs.some(([k]) => k === "PUID" || k === "UID");
  if (svc.user === undefined || svc.user === null || /^(0|root)(:|$)/.test(String(svc.user))) {
    if (typeof svc["x-root-reason"] === "string" && svc["x-root-reason"].trim()) {
      add("root-explained", "info", `starts as root: ${svc["x-root-reason"].trim()}`, "Nothing to do; the reason is written next to the service.");
    } else if (hasPuid) {
      add("root-explained", "info", "starts as root and switches to the user in PUID", "Nothing to do.");
    } else {
      add("runs-as-root", "warn", "runs as root (no user: is set)",
        'Set user: "1000:1000" if the image supports it, or write why it cannot in x-root-reason.');
    }
  }

  // Volumes.
  const nonRoot = svc.user !== undefined && svc.user !== null && !/^(0|root)(:|$)/.test(String(svc.user));
  for (const entry of asList(svc.volumes)) {
    const v = parseVolume(entry);
    if (v.type !== "bind") continue;
    const src = norm(v.source);
    if (TAILSCALE_SOCKET.test(src)) {
      if (src.endsWith(".sock")) {
        add("tailscale-socket-file", "warn", "mounts the Tailscale socket file; tailscaled makes a new file when it restarts, and the container keeps the old one",
          "Mount the folder instead: /var/run/tailscale:/var/run/tailscale:ro");
      }
      if (nonRoot) {
        add("tailscale-socket", "info", "can ask Tailscale on the host for information, and for certificates if TS_PERMIT_CERT_UID allows its user",
          "Nothing to do if this is Caddy fetching HTTPS certificates.");
      } else {
        add("tailscale-socket", "warn", "can control Tailscale on the host as root, for example turn on Funnel, which publishes services to the internet",
          "Run it as a fixed non-root user and allow that user only certificates with TS_PERMIT_CERT_UID (see the setup guide), or remove the mount.");
      }
      continue;
    }
    if (ENGINE_SOCKET.test(src)) {
      add("docker-socket", "error", `mounts the container engine socket (${src}), which gives root on the host`,
        "Remove this mount.");
      continue;
    }
    if (src === "/") {
      add("host-system-path", "error", "mounts the whole host file system", "Mount only the folders the service needs.");
      continue;
    }
    const sys = SYSTEM_PATHS.find((p) => src === p || src.startsWith(`${p}/`));
    if (sys && !(SYSTEM_FILES_ALLOWED_RO.has(src) && v.readOnly)) {
      add("host-system-path", "error", `mounts the system path ${src}`, "Mount only the folders the service needs.");
    }
  }

  // Health and restarts.
  if (!oneShot) {
    const hc = svc.healthcheck;
    if (!hc || typeof hc !== "object") {
      add("healthcheck-missing", "warn", "has no health check, so a stuck service looks healthy",
        "Add a healthcheck that calls the service's own health endpoint.");
    } else if (isTrue(hc.disable) || (Array.isArray(hc.test) && String(hc.test[0]).toUpperCase() === "NONE")) {
      add("healthcheck-disabled", "warn", "turns its health check off", "Remove disable: true, or write a working test.");
    } else if (hc.test === undefined && isFalse(hc.disable)) {
      add("healthcheck-from-image", "info", "uses the health check built into its image", "Nothing to do.");
    }
    if (!svc.restart) {
      add("restart-missing", "warn", "does not restart after a crash or a reboot", "Add restart: unless-stopped.");
    }
  }

  // Secrets written into the Compose file itself.
  for (const [key, value] of environmentPairs(raw?.environment)) {
    if (value === null || value === "" || !SECRET_NAME.test(key) || /_FILE$/i.test(key)) continue;
    const onlyReferences = value.replace(/\$\{[^}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$\$/g, "").trim() === "";
    if (!onlyReferences) {
      add("secret-in-compose", "error", `${key} has a value written in the Compose file`,
        `Move it to .env (not committed) and write ${key}: \${${key}}, or use a Compose secret.`);
    }
  }
  for (const text of strings(raw)) {
    for (const m of text.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*):?-((?:\$\{[^}]*\}|[^}])*)\}/g)) {
      if (SECRET_NAME.test(m[1]) && literal(m[2])) {
        add("secret-default", "error", `\${${m[1]}} has a default value written in the Compose file, which is used whenever .env does not set it`,
          `Remove the default: write \${${m[1]}:?set ${m[1]} in .env}.`);
      }
    }
  }
  const places = [["command", raw?.command], ["entrypoint", raw?.entrypoint], ["healthcheck", raw?.healthcheck?.test]];
  for (const [where, value] of places) {
    if (value !== undefined && secretInWords(words(value))) {
      add("secret-in-compose", "error", `its ${where} has a password or key written in the Compose file, where docker inspect and ps also show it`,
        "Pass it as a Compose secret or a *_FILE variable, or at least as a ${VARIABLE} from .env.");
    }
  }
  const labels = raw?.labels;
  const labelPairs = Array.isArray(labels) ? environmentPairs(labels) : labels && typeof labels === "object" ? Object.entries(labels) : [];
  for (const [key, value] of labelPairs) {
    if (SECRET_LABEL.test(key) && literal(value)) {
      add("secret-in-compose", "error", `the label ${key} has a secret value written in the Compose file`,
        "Labels are public to anyone who can run docker inspect. Keep secrets out of labels.");
    }
  }
  for (const file of asList(svc.env_file)) {
    const path = typeof file === "object" && file ? file.path : file;
    if (/(^|\/)\.env$/.test(String(path))) {
      add("env-file-all", "info", "receives every variable in .env, including passwords it does not need",
        "List only the variables it needs under environment:.");
    }
  }
  return findings;
}
