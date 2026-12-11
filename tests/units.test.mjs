import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEnvFile, interpolate, interpolateTree } from "../src/env.mjs";
import { classifyAddress } from "../src/ip.mjs";
import { parsePort, parseImage, tagPinning, parseVolume, environmentPairs, asList } from "../src/compose.mjs";

test(".env: comments, export, quotes, inline comments, references, problems", () => {
  const { vars, lines, problems } = parseEnvFile([
    "# comment",
    "",
    "A=1",
    "export B=two words",
    "C='single $A'",
    'D="double $A\\n"',
    "E=value # inline comment",
    "F=x#not-a-comment",
    "G=${A}-ref",
    "not a line",
    "1BAD=x",
    "A=again",
    'H="unclosed',
  ].join("\n"));
  assert.equal(vars.get("A"), "again");
  assert.equal(vars.get("B"), "two words");
  assert.equal(vars.get("C"), "single $A");
  assert.equal(vars.get("D"), "double 1\n");
  assert.equal(vars.get("E"), "value");
  assert.equal(vars.get("F"), "x#not-a-comment");
  assert.equal(vars.get("G"), "1-ref");
  assert.equal(vars.has("H"), false);
  assert.equal(lines.get("B"), 4);
  assert.deepEqual(problems.map((p) => p.line), [10, 11, 12, 13]);
});

test("interpolation follows Compose rules", () => {
  const vars = new Map([["SET", "v"], ["EMPTY", ""]]);
  const run = (s) => interpolate(s, vars);
  assert.equal(run("${SET}").value, "v");
  assert.equal(run("$SET/x").value, "v/x");
  assert.equal(run("$$SET").value, "$SET");
  assert.equal(run("${UNSET:-d}").value, "d");
  assert.equal(run("${EMPTY:-d}").value, "d");
  assert.equal(run("${EMPTY-d}").value, "");
  assert.equal(run("${UNSET-d}").value, "d");
  assert.equal(run("${SET:+alt}").value, "alt");
  assert.equal(run("${EMPTY:+alt}").value, "");
  assert.equal(run("${EMPTY+alt}").value, "alt");
  assert.equal(run("${UNSET:-${SET}}").value, "v");
  assert.deepEqual(run("${UNSET}").missing, ["UNSET"]);
  assert.deepEqual(run("${EMPTY:?need it}").errors, ["EMPTY must be set (need it)"]);
  assert.deepEqual(run("${EMPTY?x}").errors, []);
  assert.deepEqual(run("${UNSET?}").errors, ["UNSET must be set"]);
  assert.match(run("${bad name}").errors[0], /not a valid/);
  assert.match(run("${OPEN").errors[0], /no closing/);
  assert.equal(run("cost: $5").value, "cost: $5");
});

test("interpolateTree fills values but not keys, and collects names", () => {
  const r = interpolateTree({ "${K}": ["${A}", 3, true, { b: "$B" }] }, new Map([["A", "1"]]));
  assert.deepEqual(r.tree, { "${K}": ["1", 3, true, { b: "" }] });
  assert.deepEqual([...r.used].sort(), ["A", "B"]);
  assert.deepEqual([...r.missing], ["B"]);
});

test("addresses are classified", () => {
  const cases = {
    "127.0.0.1": "loopback", "127.8.9.1": "loopback", "::1": "loopback", "[::1]": "loopback",
    "100.64.0.1": "tailscale", "100.127.255.254": "tailscale", "100.63.255.255": "public", "100.128.0.1": "public",
    "10.0.0.5": "private", "172.16.0.1": "private", "172.31.9.9": "private", "172.32.0.1": "public",
    "192.168.1.10": "private", "169.254.1.1": "private", "fd7a:115c:a1e0::1": "tailscale", "[fd7a:115c:a1e0:ab12::1]": "tailscale", "fd7a:115c:a1e1::1": "private", "fe80::1": "private",
    "0.0.0.0": "all", "::": "all", "[::]": "all", "": "all", undefined: "all",
    "8.8.8.8": "public", "2001:db8::1": "public", "::ffff:127.0.0.1": "loopback", "::ffff:192.168.0.2": "private",
    "localhost": "invalid", "999.1.1.1": "invalid",
  };
  for (const [addr, kind] of Object.entries(cases)) {
    assert.equal(classifyAddress(addr === "undefined" ? undefined : addr), kind, addr);
  }
});

test("ports: short and long syntax", () => {
  assert.deepEqual(parsePort("3000"), { hostIp: null, published: null, target: "3000", protocol: "tcp" });
  assert.deepEqual(parsePort(8080), { hostIp: null, published: null, target: "8080", protocol: "tcp" });
  assert.deepEqual(parsePort("8000:80"), { hostIp: null, published: "8000", target: "80", protocol: "tcp" });
  assert.deepEqual(parsePort("127.0.0.1:8001:8001/udp"), { hostIp: "127.0.0.1", published: "8001", target: "8001", protocol: "udp" });
  assert.deepEqual(parsePort("[::1]:6001:6001"), { hostIp: "::1", published: "6001", target: "6001", protocol: "tcp" });
  assert.deepEqual(parsePort(":443:443"), { hostIp: null, published: "443", target: "443", protocol: "tcp" });
  assert.deepEqual(parsePort({ target: 80, published: "8080", host_ip: "100.64.1.1" }), { hostIp: "100.64.1.1", published: "8080", target: "80", protocol: "tcp" });
  assert.equal(parsePort({ target: 80 }).hostIp, null);
  assert.match(parsePort("::1:6001:6001").error, /too many/);
  assert.match(parsePort("[::1:6001").error, /unclosed/);
  assert.match(parsePort(null).error, /not a port/);
});

test("images: tags, digests and pinning", () => {
  assert.deepEqual(parseImage("caddy:2.11.9-alpine"), { name: "caddy", tag: "2.11.9-alpine", digest: null });
  assert.deepEqual(parseImage("localhost:5000/team/app"), { name: "localhost:5000/team/app", tag: null, digest: null });
  const d = "sha256:" + "a".repeat(64);
  assert.deepEqual(parseImage(`docker.io/valkey/valkey:9@${d}`), { name: "docker.io/valkey/valkey", tag: "9", digest: d });
  assert.match(parseImage("x@sha256:short").error, /digest/);
  assert.match(parseImage("").error, /empty/);
  assert.equal(tagPinning(null), "none");
  assert.equal(tagPinning("latest"), "moving");
  assert.equal(tagPinning("release"), "moving");
  assert.equal(tagPinning("latest-alpine"), "moving");
  assert.equal(tagPinning("2"), "floating");
  assert.equal(tagPinning("v3"), "floating");
  assert.equal(tagPinning("2.11-alpine"), "floating");
  assert.equal(tagPinning("2.11.9"), "exact");
  assert.equal(tagPinning("v3.4.2"), "exact");
  assert.equal(tagPinning("0.20.0"), "exact");
});

test("volumes, environment and lists", () => {
  assert.deepEqual(parseVolume("./a:/b:ro"), { type: "bind", source: "./a", target: "/b", readOnly: true });
  assert.deepEqual(parseVolume("/a:/b:rw,z"), { type: "bind", source: "/a", target: "/b", readOnly: false });
  assert.deepEqual(parseVolume("data:/b"), { type: "volume", source: "data", target: "/b", readOnly: false });
  assert.deepEqual(parseVolume("/anon"), { type: "volume", source: "", target: "/anon", readOnly: false });
  assert.deepEqual(parseVolume({ type: "bind", source: "/s", target: "/t", read_only: true }), { type: "bind", source: "/s", target: "/t", readOnly: true });
  assert.deepEqual(environmentPairs(["A=1", "B", "C=x=y"]), [["A", "1"], ["B", null], ["C", "x=y"]]);
  assert.deepEqual(environmentPairs({ A: 1, B: null }), [["A", "1"], ["B", null]]);
  assert.deepEqual(environmentPairs(undefined), []);
  assert.deepEqual(asList("x"), ["x"]);
  assert.deepEqual(asList(undefined), []);
});
