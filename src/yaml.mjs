// A small YAML reader for Compose files. Zero dependencies.
//
// It reads the part of YAML that Compose files use: block mappings and sequences,
// plain and quoted scalars, one-line flow collections ([a, b] and {a: b}),
// block scalars (| and >), and comments. Anchors, aliases, tags, merge keys and
// multiple documents are refused with a clear message, so the checker never
// guesses. To check a file that uses them, check the output of
// `docker compose config` instead, which writes them out in full.

export class YamlError extends Error {
  constructor(message, line) {
    super(line ? `line ${line}: ${message}` : message);
    this.name = "YamlError";
    this.line = line;
  }
}

const UNSUPPORTED =
  "is not supported by this checker. Write the values out, or check the output of `docker compose config` instead";

/** Remove a trailing comment. A "#" starts a comment at the line start or after a space, outside quotes. */
export function stripComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (quote === '"' && c === "\\") i++;
      else if (c === quote) {
        if (quote === "'" && text[i + 1] === "'") i++;
        else quote = null;
      }
    } else if (c === '"' || c === "'") {
      // A quote only opens a quoted scalar at the start of a value.
      const before = text.slice(0, i).trimEnd();
      if (before === "" || /[:\-,[{]$/.test(before)) quote = c;
    } else if (c === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text.trimEnd();
}

function splitLines(text) {
  const raw = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  return raw.map((line, i) => {
    const m = line.match(/^( *)(.*)$/);
    const rest = m[2];
    if (rest.startsWith("\t")) {
      return { number: i + 1, indent: m[1].length, raw: line, content: "", tab: true };
    }
    return { number: i + 1, indent: m[1].length, raw: line, content: stripComment(rest) };
  });
}

const KEY_RE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s'"#[\]{},&*!|>%@`-][^:#]*?|-[^\s:#][^:#]*?)\s*:(?:\s+|$)/;

/** If `content` starts a mapping entry, return its key and the text after the colon. */
function mappingEntry(content) {
  const m = content.match(KEY_RE);
  if (!m) return null;
  let key = m[1];
  if (key.startsWith('"')) key = doubleQuoted(key, 0).value;
  else if (key.startsWith("'")) key = key.slice(1, -1).replace(/''/g, "'");
  else key = key.trim();
  return { key, rest: content.slice(m[0].length).trim() };
}

function doubleQuoted(text, line) {
  let out = "";
  for (let i = 1; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      const n = text[++i];
      const map = { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"', "/": "/", 0: "\0", " ": " " };
      if (n in map) out += map[n];
      else if (n === "u" || n === "x") {
        const len = n === "u" ? 4 : 2;
        const hex = text.slice(i + 1, i + 1 + len);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== len) throw new YamlError("bad escape in a quoted string", line);
        out += String.fromCharCode(parseInt(hex, 16));
        i += len;
      } else throw new YamlError("bad escape in a quoted string", line);
    } else if (c === '"') {
      return { value: out, end: i + 1 };
    } else out += c;
  }
  throw new YamlError("a double-quoted string must end on the same line", line);
}

function singleQuoted(text, line) {
  let out = "";
  for (let i = 1; i < text.length; i++) {
    if (text[i] === "'") {
      if (text[i + 1] === "'") {
        out += "'";
        i++;
      } else return { value: out, end: i + 1 };
    } else out += text[i];
  }
  throw new YamlError("a single-quoted string must end on the same line", line);
}

/** Convert a plain (unquoted) scalar. Numbers stay strings, except where Compose expects numbers it accepts both. */
function plainScalar(text) {
  const t = text.trim();
  if (t === "" || t === "~" || /^(null|Null|NULL)$/.test(t)) return null;
  if (/^(true|True|TRUE)$/.test(t)) return true;
  if (/^(false|False|FALSE)$/.test(t)) return false;
  if (/^-?(0|[1-9]\d*)$/.test(t)) return Number(t);
  return t;
}

function checkPlain(text, line) {
  const c = text[0];
  if (c === "&") throw new YamlError(`an anchor (&) ${UNSUPPORTED}`, line);
  if (c === "*") throw new YamlError(`an alias (*) ${UNSUPPORTED}`, line);
  if (c === "!") throw new YamlError(`a tag (!) ${UNSUPPORTED}`, line);
  if (c === "%" || c === "@" || c === "`") throw new YamlError(`"${c}" cannot start a plain value; put the value in quotes`, line);
}

/** Parse a value written on one line: a quoted string, a flow collection or a plain scalar. */
function inlineValue(text, line) {
  const t = text.trim();
  if (t.startsWith('"') || t.startsWith("'")) {
    const r = t[0] === '"' ? doubleQuoted(t, line) : singleQuoted(t, line);
    if (t.slice(r.end).trim()) throw new YamlError("unexpected text after a quoted string", line);
    return r.value;
  }
  if (t.startsWith("[") || t.startsWith("{")) {
    const r = flow(t, 0, line);
    if (t.slice(r.end).trim()) throw new YamlError("unexpected text after a flow collection", line);
    return r.value;
  }
  checkPlain(t, line);
  return plainScalar(t);
}

/** Parse a one-line flow collection starting at text[i]. */
function flow(text, i, line) {
  const open = text[i];
  const close = open === "[" ? "]" : "}";
  const result = open === "[" ? [] : {};
  i++;
  const skip = () => {
    while (i < text.length && /\s/.test(text[i])) i++;
  };
  const item = () => {
    skip();
    const c = text[i];
    if (c === "[" || c === "{") {
      const r = flow(text, i, line);
      i = r.end;
      return r.value;
    }
    if (c === '"' || c === "'") {
      const r = c === '"' ? doubleQuoted(text.slice(i), line) : singleQuoted(text.slice(i), line);
      i += r.end;
      return r.value;
    }
    let j = i;
    while (j < text.length && !",]}".includes(text[j]) && !(open === "{" && text[j] === ":" && /\s|,|}/.test(text[j + 1] ?? " "))) j++;
    const raw = text.slice(i, j).trim();
    if (raw) checkPlain(raw, line);
    i = j;
    return plainScalar(raw);
  };
  skip();
  if (text[i] === close) return { value: result, end: i + 1 };
  for (;;) {
    if (open === "[") {
      result.push(item());
    } else {
      const key = item();
      skip();
      if (text[i] !== ":") throw new YamlError("expected ':' in a flow mapping", line);
      i++;
      const k = String(key);
      if (Object.hasOwn(result, k)) throw new YamlError(`duplicate key "${k}"`, line);
      result[k] = item();
    }
    skip();
    if (text[i] === ",") {
      i++;
      skip();
      if (text[i] === close) return { value: result, end: i + 1 };
      continue;
    }
    if (text[i] === close) return { value: result, end: i + 1 };
    throw new YamlError(`a flow collection must close with "${close}" on the same line`, line);
  }
}

/** Parse YAML text into plain objects, arrays and scalars. */
export function parseYaml(text) {
  const lines = splitLines(text);
  let pos = 0;

  const isBlank = (l) => l.content === "" && !l.tab;
  const next = () => {
    while (pos < lines.length && isBlank(lines[pos])) pos++;
    const l = lines[pos];
    if (l && l.tab) throw new YamlError("tabs cannot be used for indentation; use spaces", l.number);
    return l;
  };

  // Document markers.
  let first = next();
  if (first && first.indent === 0 && /^---(\s|$)/.test(first.content)) {
    if (first.content.slice(3).trim()) throw new YamlError("content after '---' is not supported", first.number);
    pos++;
    first = next();
  }
  if (first && first.content.startsWith("%")) throw new YamlError(`a directive (%) ${UNSUPPORTED}`, first.number);

  const isSeqItem = (l) => l.content === "-" || l.content.startsWith("- ");

  function blockScalar(header, parentIndent, line) {
    const m = header.match(/^([|>])([+-]?)(\d?)([+-]?)$/);
    if (!m) throw new YamlError("bad block scalar header", line);
    const style = m[1];
    const chomp = m[2] || m[4];
    const out = [];
    let contentIndent = m[3] ? parentIndent + Number(m[3]) : null;
    while (pos < lines.length) {
      const l = lines[pos];
      const blank = l.raw.trim() === "";
      if (!blank) {
        if (contentIndent === null) contentIndent = l.indent;
        if (l.indent < contentIndent || l.indent <= parentIndent) break;
      }
      out.push(blank ? "" : l.raw.slice(contentIndent));
      pos++;
    }
    while (out.length && out[out.length - 1] === "" && chomp !== "+") out.pop();
    let body = style === "|" ? out.join("\n") : out.join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1 ");
    if (chomp !== "-" && body !== "") body += "\n";
    return body;
  }

  function value(rest, indent, line) {
    if (/^[|>]/.test(rest)) return blockScalar(rest, indent, line);
    if (rest !== "") return inlineValue(rest, line);
    const l = next();
    if (!l) return null;
    if (l.indent > indent) return block(l.indent);
    if (l.indent === indent && isSeqItem(l)) return sequence(indent);
    return null;
  }

  function block(indent) {
    const l = next();
    if (isSeqItem(l)) return sequence(indent);
    if (mappingEntry(l.content)) return mapping(indent);
    // A lone scalar on its own line.
    pos++;
    const v = inlineValue(l.content, l.number);
    const after = next();
    if (after && after.indent >= indent) throw new YamlError("unexpected content", after.number);
    return v;
  }

  function mapping(indent) {
    const out = {};
    for (;;) {
      const l = next();
      if (!l || l.indent < indent) return out;
      if (l.indent > indent) throw new YamlError("unexpected indentation", l.number);
      if (/^(---|\.\.\.)(\s|$)/.test(l.content) && l.indent === 0) {
        throw new YamlError(`more than one document ${UNSUPPORTED}`, l.number);
      }
      if (isSeqItem(l)) throw new YamlError("a list item cannot appear here", l.number);
      const entry = mappingEntry(l.content);
      if (!entry) throw new YamlError("expected a 'key: value' line", l.number);
      if (entry.key === "<<") throw new YamlError(`a merge key (<<) ${UNSUPPORTED}`, l.number);
      if (entry.key.startsWith("?")) throw new YamlError(`a complex key (?) ${UNSUPPORTED}`, l.number);
      if (Object.hasOwn(out, entry.key)) throw new YamlError(`duplicate key "${entry.key}"`, l.number);
      pos++;
      out[entry.key] = value(entry.rest, indent, l.number);
    }
  }

  function sequence(indent) {
    const out = [];
    for (;;) {
      const l = next();
      if (!l || l.indent < indent) return out;
      if (l.indent > indent) throw new YamlError("unexpected indentation", l.number);
      if (!isSeqItem(l)) return out;
      const rest = l.content === "-" ? "" : l.content.slice(2);
      const offset = l.content.length - rest.trimStart().length;
      const itemText = rest.trim();
      if (itemText === "") {
        pos++;
        out.push(value("", indent, l.number));
      } else if (mappingEntry(itemText)) {
        // "- key: value": the item is a mapping whose keys start at the column after "- ".
        lines[pos] = { ...l, indent: l.indent + offset, content: itemText };
        out.push(mapping(l.indent + offset));
      } else if (itemText.startsWith("- ")) {
        lines[pos] = { ...l, indent: l.indent + offset, content: itemText };
        out.push(sequence(l.indent + offset));
      } else {
        pos++;
        out.push(value(itemText, indent, l.number));
      }
    }
  }

  const start = next();
  if (!start) return null;
  if (start.indent !== 0 && !isSeqItem(start) && !mappingEntry(start.content)) {
    throw new YamlError("unexpected indentation", start.number);
  }
  const result = block(start.indent);
  const rest = next();
  if (rest) {
    if (/^(---|\.\.\.)(\s|$)/.test(rest.content)) throw new YamlError(`more than one document ${UNSUPPORTED}`, rest.number);
    throw new YamlError("unexpected content", rest.number);
  }
  return result;
}
