import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseYaml, stripComment, YamlError } from "../src/yaml.mjs";
import { ROOT } from "./helpers.mjs";

test("reads the project's own compose.yaml", () => {
  const doc = parseYaml(readFileSync(join(ROOT, "compose.yaml"), "utf8"));
  assert.equal(doc.name, "home-server");
  assert.deepEqual(Object.keys(doc.services), [
    "caddy", "syncthing", "immich-server", "immich-machine-learning", "redis", "database", "backup", "backup-offsite",
  ]);
  assert.equal(doc.services.caddy.ports[0], "${BIND_IP:?set BIND_IP in .env}:443:443");
  assert.deepEqual(doc.services.caddy.healthcheck.test, ["CMD", "wget", "-q", "-O", "/dev/null", "http://127.0.0.1:2019/config/"]);
  assert.equal(doc.services.caddy.volumes[3].bind.create_host_path, false);
  assert.equal(doc.services.caddy.volumes[3].source, "/var/run/tailscale");
  assert.equal(doc.services.caddy.user, "10443:10443");
  assert.equal(doc.networks["immich-internal"].internal, true);
  assert.deepEqual(doc.services.database.networks, ["immich-internal"]);
  assert.equal(doc.services.caddy.read_only, true);
  assert.deepEqual(doc.services["immich-server"].profiles, ["photos"]);
  assert.equal(doc.services["immich-server"].depends_on.redis.condition, "service_healthy");
  assert.equal(doc.services.database.environment.POSTGRES_INITDB_ARGS, "--data-checksums");
  assert.equal(doc.services.database.healthcheck.test[1], 'pg_isready -U "$${POSTGRES_USER}" -d "$${POSTGRES_DB}" || exit 1');
  assert.equal(doc.services["backup-offsite"].env_file[0].required, false);
  assert.equal(doc.volumes["restic-cache"], null);
  assert.equal(doc.secrets.restic_password.file, "./secrets/restic_password");
});

test("scalars: plain, quoted, booleans, numbers, null", () => {
  const doc = parseYaml([
    "a: plain text",
    'b: "double \\"quoted\\" \\u00e9"',
    "c: 'single ''quoted'''",
    "d: true",
    "e: no",
    "f: 42",
    "g: 1.5",
    "h: ~",
    "i:",
    "j: http://example.test:8080/x",
    "k: a#b",
    "l: value # comment",
    'm: "has # hash"',
  ].join("\n"));
  assert.deepEqual(doc, {
    a: "plain text", b: 'double "quoted" é', c: "single 'quoted'", d: true, e: "no", f: 42, g: "1.5",
    h: null, i: null, j: "http://example.test:8080/x", k: "a#b", l: "value", m: "has # hash",
  });
});

test("sequences: block, nested, compact under a key, and mappings in items", () => {
  const doc = parseYaml([
    "list:",
    "- one",
    "- two",
    "nested:",
    "  - - a",
    "    - b",
    "  - c",
    "items:",
    "  - name: x",
    "    port: 1",
    "  - name: y",
    "empty: []",
    "flow: [a, 'b c', \"d\", [e, f], {g: h}]",
    "map: {a: 1, b: two}",
  ].join("\n"));
  assert.deepEqual(doc.list, ["one", "two"]);
  assert.deepEqual(doc.nested, [["a", "b"], "c"]);
  assert.deepEqual(doc.items, [{ name: "x", port: 1 }, { name: "y" }]);
  assert.deepEqual(doc.empty, []);
  assert.deepEqual(doc.flow, ["a", "b c", "d", ["e", "f"], { g: "h" }]);
  assert.deepEqual(doc.map, { a: 1, b: "two" });
});

test("block scalars keep or fold lines", () => {
  const doc = parseYaml(["lit: |", "  one", "  two", "fold: >-", "  one", "  two", "after: x"].join("\n"));
  assert.equal(doc.lit, "one\ntwo\n");
  assert.equal(doc.fold, "one two");
  assert.equal(doc.after, "x");
});

test("a leading document marker, comments and blank lines are fine; CRLF too", () => {
  assert.deepEqual(parseYaml("---\r\n# comment\r\n\r\na: 1\r\n  # indented comment\r\nb: 2\r\n"), { a: 1, b: 2 });
  assert.equal(parseYaml(""), null);
  assert.equal(parseYaml("# only a comment\n"), null);
});

test("refuses what it does not support, with the line number", () => {
  const cases = [
    ["a: &anchor 1\nb: *anchor\n", /line 1: an anchor/],
    ["a: 1\nb: *x\n", /line 2: an alias/],
    ["a: !!str 1\n", /line 1: a tag/],
    ["base:\n  x: 1\nc:\n  <<: 1\n", /line 4: a merge key/],
    ["a: 1\n---\nb: 2\n", /line 2: more than one document/],
    ["a: 1\na: 2\n", /line 2: duplicate key "a"/],
    ["a:\n\tb: 1\n", /line 2: tabs cannot be used/],
    ['a: "open\n', /line 1: a double-quoted string must end/],
    ["a: [1, 2\n", /line 1: a flow collection must close/],
    ["a: 1\n  b: 2\n", /line 2: unexpected indentation/],
    ["- a\nb: 1\n", /line 2/],
    ["a: {x: 1, x: 2}\n", /duplicate key "x"/],
    ["%YAML 1.2\n---\na: 1\n", /directive/],
  ];
  for (const [text, re] of cases) {
    assert.throws(() => parseYaml(text), (err) => err instanceof YamlError && re.test(err.message), text);
  }
});

test("stripComment ignores # inside quotes and in words", () => {
  assert.equal(stripComment('a: "x # y" # z'), 'a: "x # y"');
  assert.equal(stripComment("a: 'it''s # here' # z"), "a: 'it''s # here'");
  assert.equal(stripComment("a: x#y"), "a: x#y");
  assert.equal(stripComment("# all"), "");
  assert.equal(stripComment("a: don't # c"), "a: don't");
});

test("keys may be quoted and contain dots, slashes and dashes", () => {
  const doc = parseYaml('"quoted key": 1\nx-root-reason: why\ncom.example/label: v\n-dash: d\n');
  assert.deepEqual(doc, { "quoted key": 1, "x-root-reason": "why", "com.example/label": "v", "-dash": "d" });
});
