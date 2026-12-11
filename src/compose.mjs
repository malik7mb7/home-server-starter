// Read the parts of a Compose service that the checker looks at.

/**
 * Parse one entry of `ports:` (short string or long mapping).
 * @returns {{ hostIp: string|null, published: string|null, target: string, protocol: string, error?: string }}
 */
export function parsePort(entry) {
  if (entry && typeof entry === "object" && !Array.isArray(entry)) {
    return {
      hostIp: entry.host_ip != null && entry.host_ip !== "" ? String(entry.host_ip) : null,
      published: entry.published != null ? String(entry.published) : null,
      target: String(entry.target ?? ""),
      protocol: String(entry.protocol ?? "tcp"),
    };
  }
  if (typeof entry !== "string" && typeof entry !== "number") {
    return { hostIp: null, published: null, target: "", protocol: "tcp", error: "is not a port mapping" };
  }
  let text = String(entry).trim();
  let protocol = "tcp";
  const slash = text.lastIndexOf("/");
  if (slash !== -1) {
    protocol = text.slice(slash + 1);
    text = text.slice(0, slash);
  }
  let hostIp = null;
  if (text.startsWith("[")) {
    const end = text.indexOf("]");
    if (end === -1 || text[end + 1] !== ":") {
      return { hostIp: null, published: null, target: "", protocol, error: "has an unclosed [IPv6] address" };
    }
    hostIp = text.slice(1, end);
    text = text.slice(end + 2);
    const parts = text.split(":");
    if (parts.length !== 2) return { hostIp, published: null, target: "", protocol, error: "is not IP:HOST:CONTAINER" };
    return { hostIp, published: parts[0], target: parts[1], protocol };
  }
  const parts = text.split(":");
  if (parts.length === 1) return { hostIp: null, published: null, target: parts[0], protocol };
  if (parts.length === 2) return { hostIp: null, published: parts[0], target: parts[1], protocol };
  if (parts.length === 3) return { hostIp: parts[0] || null, published: parts[1], target: parts[2], protocol };
  return { hostIp: null, published: null, target: "", protocol, error: "has too many ':' (put an IPv6 address in [brackets])" };
}

/**
 * Split an image reference into its parts.
 * @returns {{ name: string, tag: string|null, digest: string|null, error?: string }}
 */
export function parseImage(ref) {
  const text = String(ref ?? "").trim();
  if (!text) return { name: "", tag: null, digest: null, error: "is empty" };
  let rest = text;
  let digest = null;
  const at = rest.indexOf("@");
  if (at !== -1) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
  }
  const slash = rest.lastIndexOf("/");
  const colon = rest.lastIndexOf(":");
  let tag = null;
  if (colon > slash) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  const out = { name: rest, tag: tag || null, digest };
  if (digest !== null && !/^sha256:[0-9a-f]{64}$/.test(digest)) out.error = "has a digest that is not sha256:<64 hex characters>";
  return out;
}

/** Tags that move to new versions on their own. */
const MOVING_TAGS = /^(latest|stable|edge|release|main|master|nightly|beta|rc|dev|develop|next|current|lts)$/i;

/**
 * How firmly a tag pins a version.
 * @returns {"exact"|"floating"|"moving"|"none"}
 *  exact    - a full version such as 2.11.9, v3.4.2 or 2.11.9-alpine
 *  floating - only a major or minor version, such as 2, v3 or 2.11-alpine
 *  moving   - latest, release, edge and similar
 *  none     - no tag at all, which means "latest"
 */
export function tagPinning(tag) {
  if (!tag) return "none";
  if (MOVING_TAGS.test(tag) || /^(latest|stable|release|edge)[-_.]/i.test(tag)) return "moving";
  if (/^v?\d+\.\d+\.\d+/.test(tag)) return "exact";
  return "floating";
}

/**
 * Parse one entry of `volumes:` in a service.
 * @returns {{ type: "bind"|"volume"|"tmpfs"|"other", source: string, target: string, readOnly: boolean }}
 */
export function parseVolume(entry) {
  if (entry && typeof entry === "object") {
    const type = ["bind", "volume", "tmpfs"].includes(entry.type) ? entry.type : "other";
    return {
      type,
      source: String(entry.source ?? ""),
      target: String(entry.target ?? ""),
      readOnly: isTrue(entry.read_only),
    };
  }
  const text = String(entry ?? "");
  const parts = text.split(":");
  let source = "";
  let target = "";
  let mode = "";
  if (parts.length === 1) target = parts[0];
  else {
    source = parts[0];
    target = parts[1] ?? "";
    mode = parts.slice(2).join(":");
  }
  const bind = /^([./~]|\$)/.test(source);
  return {
    type: source === "" ? "volume" : bind ? "bind" : "volume",
    source,
    target,
    readOnly: mode.split(",").includes("ro"),
  };
}

/**
 * The environment of a service as [name, rawValue] pairs, from a mapping or a list of "NAME=value".
 * A list item without "=" takes its value from the shell, so its value is null.
 */
export function environmentPairs(env) {
  if (!env) return [];
  if (Array.isArray(env)) {
    return env.map((item) => {
      const s = String(item);
      const eq = s.indexOf("=");
      return eq === -1 ? [s, null] : [s.slice(0, eq), s.slice(eq + 1)];
    });
  }
  if (typeof env === "object") return Object.entries(env).map(([k, v]) => [k, v === null ? null : String(v)]);
  return [];
}

/** A list in Compose may also be written as a single string. */
/**
 * A Compose boolean. A quoted value ("true") or one that comes from a variable (${PRIV}) is a
 * string after parsing, and Compose reads it as a boolean too, so the strings count as well.
 */
export function isTrue(value) {
  return value === true || value === 1 || (typeof value === "string" && /^(?:true|yes|y|on|1)$/i.test(value.trim()));
}

export function isFalse(value) {
  return value === false || value === 0 || (typeof value === "string" && /^(?:false|no|n|off|0)$/i.test(value.trim()));
}

export function asList(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}
