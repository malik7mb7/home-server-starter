// Read a Compose ".env" file and fill in ${VARIABLE} references the way Compose does.
// Values are kept in memory only to check them. They are never printed or written
// anywhere by the checker; findings name the variable, never its value.

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse the text of a .env file.
 * @returns {{ vars: Map<string, string>, lines: Map<string, number>, problems: {line: number, message: string}[] }}
 */
export function parseEnvFile(text) {
  const vars = new Map();
  const lines = new Map();
  const problems = [];
  const rows = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i].trim();
    if (!line || line.startsWith("#")) continue;
    const m = line.match(/^(?:export\s+)?([^=\s]+)\s*=\s*(.*)$/);
    if (!m || !NAME.test(m[1])) {
      problems.push({ line: i + 1, message: "is not a NAME=value line" });
      continue;
    }
    const [, key, rest] = m;
    let value;
    if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      if (end === -1) {
        problems.push({ line: i + 1, message: `the value of ${key} has no closing quote` });
        continue;
      }
      value = rest.slice(1, end);
    } else if (rest.startsWith('"')) {
      let out = "";
      let closed = false;
      for (let j = 1; j < rest.length; j++) {
        const c = rest[j];
        if (c === "\\" && j + 1 < rest.length) {
          const n = rest[++j];
          out += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
        } else if (c === '"') {
          closed = true;
          break;
        } else out += c;
      }
      if (!closed) {
        problems.push({ line: i + 1, message: `the value of ${key} has no closing quote` });
        continue;
      }
      value = interpolate(out, vars).value;
    } else {
      // An unquoted value ends at " #" (an inline comment).
      const hash = rest.search(/\s#/);
      value = interpolate((hash === -1 ? rest : rest.slice(0, hash)).trim(), vars).value;
    }
    if (vars.has(key)) problems.push({ line: i + 1, message: `${key} is set more than once; the last one wins` });
    vars.set(key, value);
    lines.set(key, i + 1);
  }
  return { vars, lines, problems };
}

/** Find the "}" that closes a "${" starting at text[start]. */
function closingBrace(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "$" && text[i + 1] === "{") {
      depth++;
      i++;
    } else if (text[i] === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Replace ${NAME}, ${NAME:-default}, ${NAME-default}, ${NAME:?error}, ${NAME?error},
 * ${NAME:+other}, ${NAME+other} and $NAME. "$$" is a literal "$".
 * @returns {{ value: string, used: string[], missing: string[], errors: string[] }}
 */
export function interpolate(text, vars) {
  const used = [];
  const missing = [];
  const errors = [];
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c !== "$") {
      out += c;
      continue;
    }
    const n = text[i + 1];
    if (n === "$") {
      out += "$";
      i++;
      continue;
    }
    if (n === "{") {
      const end = closingBrace(text, i);
      if (end === -1) {
        errors.push("a ${ has no closing }");
        out += text.slice(i);
        break;
      }
      const inner = text.slice(i + 2, end);
      const m = inner.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?+])([\s\S]*))?$/);
      if (!m) {
        errors.push(`"\${${inner.split(/[:?+-]/)[0]}}" is not a valid variable reference`);
        i = end;
        continue;
      }
      const [, name, op, arg = ""] = m;
      used.push(name);
      const set = vars.has(name);
      const val = set ? vars.get(name) : undefined;
      const present = op && op.startsWith(":") ? set && val !== "" : set;
      const sub = () => {
        const r = interpolate(arg, vars);
        used.push(...r.used);
        missing.push(...r.missing);
        errors.push(...r.errors);
        return r.value;
      };
      if (!op) {
        if (!set) missing.push(name);
        out += val ?? "";
      } else if (op.endsWith("-")) {
        out += present ? val : sub();
      } else if (op.endsWith("?")) {
        if (!present) errors.push(`${name} must be set${arg ? ` (${arg})` : ""}`);
        out += val ?? "";
      } else {
        out += present ? sub() : "";
      }
      i = end;
      continue;
    }
    const m = text.slice(i + 1).match(/^[A-Za-z_][A-Za-z0-9_]*/);
    if (m) {
      used.push(m[0]);
      if (!vars.has(m[0])) missing.push(m[0]);
      out += vars.get(m[0]) ?? "";
      i += m[0].length;
      continue;
    }
    out += c;
  }
  return { value: out, used, missing, errors };
}

/**
 * Interpolate every string in a parsed Compose tree. Keys are left as they are.
 * @returns {{ tree: any, used: Set<string>, missing: Set<string>, errors: string[] }}
 */
export function interpolateTree(tree, vars) {
  const used = new Set();
  const missing = new Set();
  const errors = [];
  const walk = (node) => {
    if (typeof node === "string") {
      const r = interpolate(node, vars);
      r.used.forEach((u) => used.add(u));
      r.missing.forEach((u) => missing.add(u));
      errors.push(...r.errors);
      return r.value;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === "object") {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = walk(v);
      return out;
    }
    return node;
  };
  return { tree: walk(tree), used, missing, errors: [...new Set(errors)] };
}
