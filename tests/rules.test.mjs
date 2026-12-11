import { test } from "node:test";
import assert from "node:assert/strict";
import { checkService } from "../src/rules.mjs";

/** A service that passes every rule. */
const good = () => ({
  image: "example/app:1.2.3@sha256:" + "b".repeat(64),
  user: "1000:1000",
  restart: "unless-stopped",
  ports: ["127.0.0.1:8080:80"],
  security_opt: ["no-new-privileges:true"],
  healthcheck: { test: ["CMD", "true"] },
});

const ids = (svc, raw = svc) => checkService("app", raw, svc).map((f) => `${f.severity}:${f.id}`);

test("a hardened service has no findings", () => {
  assert.deepEqual(ids(good()), []);
});

test("ports on every interface, public or LAN addresses are reported", () => {
  const cases = [
    [["8080:80"], "error:port-all-interfaces"],
    [["80"], "error:port-all-interfaces"],
    [["0.0.0.0:80:80"], "error:port-all-interfaces"],
    [["[::]:80:80"], "error:port-all-interfaces"],
    [[{ target: 80, published: "80" }], "error:port-all-interfaces"],
    [["203.0.113.5:80:80"], "error:port-public"],
    [["192.168.1.5:80:80"], "warn:port-lan"],
    [["myhost:80:80"], "error:port-invalid"],
    [["::1:80:80"], "error:port-invalid"],
  ];
  for (const [ports, want] of cases) assert.deepEqual(ids({ ...good(), ports }), [want], JSON.stringify(ports));
  for (const ok of [["127.0.0.1:80:80"], ["100.100.1.2:443:443"], ["[::1]:80:80"], [{ target: 80, host_ip: "127.0.0.1" }]]) {
    assert.deepEqual(ids({ ...good(), ports: ok }), [], JSON.stringify(ok));
  }
});

test("an empty BIND_IP is named as the cause", () => {
  const raw = { ...good(), ports: ["${BIND_IP}:443:443"] };
  const svc = { ...good(), ports: [":443:443"] };
  const f = checkService("app", raw, svc);
  assert.equal(f[0].id, "port-all-interfaces");
  assert.match(f[0].message, /variable that is empty/);
});

test("images: missing, untagged, moving, floating and undigested", () => {
  const img = (image) => ids({ ...good(), image });
  assert.deepEqual(img("nginx"), ["error:image-no-tag", "info:image-no-digest"]);
  assert.deepEqual(img("nginx:latest"), ["error:image-moving-tag", "info:image-no-digest"]);
  assert.deepEqual(img("nginx:1"), ["warn:image-floating-tag", "info:image-no-digest"]);
  assert.deepEqual(img("nginx:1.27.3"), ["info:image-no-digest"]);
  assert.deepEqual(img("nginx:latest@sha256:" + "c".repeat(64)), []);
  assert.deepEqual(img("nginx@sha256:bad"), ["error:image-invalid"]);
  const { image, ...noImage } = good();
  assert.deepEqual(ids(noImage), ["error:image-missing"]);
  assert.deepEqual(ids({ ...noImage, build: "." }), []);
});

test("privilege rules", () => {
  assert.deepEqual(ids({ ...good(), privileged: true }), ["error:privileged"]);
  assert.deepEqual(ids({ ...good(), pid: "host" }), ["error:host-namespace"]);
  assert.deepEqual(ids({ ...good(), network_mode: "host", ports: [] }), ["error:host-network"]);
  assert.deepEqual(ids({ ...good(), userns_mode: "host" }), ["error:host-namespace"]);
  assert.deepEqual(ids({ ...good(), cgroup: "host" }), ["error:host-namespace"]);
  assert.deepEqual(ids({ ...good(), cap_add: ["SYS_ADMIN", "cap_net_admin", "CHOWN"] }), ["error:dangerous-capability", "warn:risky-capability"]);
  assert.deepEqual(ids({ ...good(), cap_add: "ALL" }), ["error:dangerous-capability"]);
  assert.deepEqual(ids({ ...good(), devices: ["/dev/dri:/dev/dri"] }), ["warn:devices"]);
  assert.deepEqual(ids({ ...good(), security_opt: [] }), ["warn:no-new-privileges"]);
  assert.deepEqual(ids({ ...good(), security_opt: ["no-new-privileges"] }), []);
  assert.deepEqual(ids({ ...good(), security_opt: ["no-new-privileges=true"] }), []);
});

test("security_opt that switches a kernel protection off is an error", () => {
  for (const o of ["seccomp:unconfined", "seccomp=unconfined", "apparmor:unconfined", "apparmor=unconfined", "label:disable", "label=disable", "systempaths=unconfined"]) {
    assert.deepEqual(ids({ ...good(), security_opt: ["no-new-privileges:true", o] }), ["error:protection-off"], o);
  }
  assert.deepEqual(ids({ ...good(), security_opt: ["no-new-privileges:true", "seccomp:/etc/docker/profile.json", "apparmor:docker-default"] }), []);
});

test("root: reported unless a user, PUID or a written reason is given", () => {
  const { user, ...root } = good();
  assert.deepEqual(ids(root), ["warn:runs-as-root"]);
  assert.deepEqual(ids({ ...good(), user: "root" }), ["warn:runs-as-root"]);
  assert.deepEqual(ids({ ...good(), user: "0:0" }), ["warn:runs-as-root"]);
  assert.deepEqual(ids({ ...root, "x-root-reason": "needs it" }), ["info:root-explained"]);
  assert.deepEqual(ids({ ...root, environment: { PUID: "1000" } }), ["info:root-explained"]);
  assert.deepEqual(ids({ ...root, "x-root-reason": "  " }), ["warn:runs-as-root"]);
});

test("volumes: engine sockets and system paths", () => {
  const vol = (volumes) => ids({ ...good(), volumes });
  assert.deepEqual(vol(["/var/run/docker.sock:/var/run/docker.sock"]), ["error:docker-socket"]);
  assert.deepEqual(vol(["/var/run/docker.sock:/x:ro"]), ["error:docker-socket"]);
  assert.deepEqual(vol([{ type: "bind", source: "/run/podman/podman.sock", target: "/s" }]), ["error:docker-socket"]);
  assert.deepEqual(vol(["/:/host"]), ["error:host-system-path"]);
  assert.deepEqual(vol(["/etc:/host-etc:ro"]), ["error:host-system-path"]);
  assert.deepEqual(vol(["/etc/localtime:/etc/localtime"]), ["error:host-system-path"]);
  assert.deepEqual(vol(["/etc/localtime:/etc/localtime:ro"]), []);
  assert.deepEqual(vol(["./data:/data", "named:/x", "/srv/photos:/photos"]), []);
});

test("bind paths with ../ are normalised before the checks", () => {
  const vol = (volumes) => ids({ ...good(), volumes });
  assert.deepEqual(vol(["/srv/../etc:/host-etc"]), ["error:host-system-path"]);
  assert.deepEqual(vol(["/srv/photos/../../var/run/docker.sock:/s"]), ["error:docker-socket"]);
  assert.deepEqual(vol(["/srv/./a/../..:/host"]), ["error:host-system-path"]);
  assert.deepEqual(vol(["/srv/photos/../music:/music"]), []);
});

test("the Tailscale socket: the folder, not the file, and only for a non-root user", () => {
  const vol = (volumes, extra = {}) => ids({ ...good(), volumes, ...extra });
  assert.deepEqual(vol(["/var/run/tailscale:/var/run/tailscale:ro"]), ["info:tailscale-socket"]);
  assert.deepEqual(vol(["/var/run/tailscale/tailscaled.sock:/var/run/tailscale/tailscaled.sock"]),
    ["warn:tailscale-socket-file", "info:tailscale-socket"]);
  const { user, ...root } = good();
  assert.deepEqual(ids({ ...root, "x-root-reason": "r", volumes: [{ type: "bind", source: "/run/tailscale", target: "/t" }] }),
    ["info:root-explained", "warn:tailscale-socket"]);
});

test("health checks and restart policy, except for one-shot jobs", () => {
  const { healthcheck, restart, ...bare } = good();
  assert.deepEqual(ids(bare), ["warn:healthcheck-missing", "warn:restart-missing"]);
  // x-one-shot is accepted only for a job in a profile, without ports or restarts, and it is always reported.
  const job = { ...bare, ports: [], profiles: ["backup"], "x-one-shot": true };
  assert.deepEqual(ids(job), ["info:one-shot"]);
  assert.deepEqual(ids({ ...job, restart: "no" }), ["info:one-shot"]);
  assert.deepEqual(ids({ ...bare, "x-one-shot": true }), ["warn:one-shot-invalid", "warn:healthcheck-missing", "warn:restart-missing"]);
  assert.deepEqual(ids({ ...job, ports: ["127.0.0.1:80:80"] }), ["warn:one-shot-invalid", "warn:healthcheck-missing", "warn:restart-missing"]);
  assert.deepEqual(ids({ ...job, restart: "always" }), ["warn:one-shot-invalid", "warn:healthcheck-missing"]);
  assert.deepEqual(ids({ ...good(), healthcheck: { disable: true } }), ["warn:healthcheck-disabled"]);
  assert.deepEqual(ids({ ...good(), healthcheck: { test: ["NONE"] } }), ["warn:healthcheck-disabled"]);
  assert.deepEqual(ids({ ...good(), healthcheck: { disable: false } }), ["info:healthcheck-from-image"]);
});

test("secrets written into the Compose file are errors, and the value is never shown", () => {
  const secret = "hunter2-very-secret";
  const raw = { ...good(), environment: { DB_PASSWORD: secret, API_KEY: "${API_KEY}", TOKEN_FILE: "/run/secrets/t", MODE: "x", EMPTY_PASSWORD: "" } };
  const findings = checkService("app", raw, raw);
  assert.deepEqual(findings.map((f) => f.id), ["secret-in-compose"]);
  assert.ok(!JSON.stringify(findings).includes(secret));
  const list = { ...good(), environment: ["POSTGRES_PASSWORD=abc", "REDIS_PASSWORD=${R:-}", "AUTH_TOKEN"] };
  assert.deepEqual(checkService("app", list, list).map((f) => f.message), ["POSTGRES_PASSWORD has a value written in the Compose file"]);
});

test("a secret default value in ${VAR:-...} is an error, wherever it is written", () => {
  const secret = "hunter2hunter2";
  const raw = { ...good(), environment: { ADMIN_PASSWORD: `\${ADMIN_PASSWORD:-${secret}}`, MODE: "${MODE:-fast}", T: "${API_TOKEN-}", K: "${API_KEY:-${OTHER}}" } };
  const f = checkService("app", raw, raw);
  assert.deepEqual(f.map((x) => x.id), ["secret-default"]);
  assert.match(f[0].message, /\$\{ADMIN_PASSWORD\} has a default value/);
  assert.ok(!JSON.stringify(f).includes(secret));
  const cmd = { ...good(), command: ["--token", "${TOKEN-abc123}"] };
  assert.deepEqual(checkService("app", cmd, cmd).map((x) => x.id), ["secret-default"]);
});

test("secrets in command, entrypoint, healthcheck and labels are errors", () => {
  const secret = "hunter2";
  const cases = [
    { command: ["--db-password", secret] },
    { command: `serve --password=${secret}` },
    { entrypoint: ["sh", "-c", `ADMIN_TOKEN=${secret} exec app`] },
    { healthcheck: { test: ["CMD-SHELL", `curl -f http://admin:${secret}@127.0.0.1/health`] } },
    { labels: { "app.api-key": secret } },
    { labels: [`app.password=${secret}`] },
  ];
  for (const extra of cases) {
    const svc = { ...good(), ...extra };
    const f = checkService("app", svc, svc);
    assert.deepEqual(f.map((x) => x.id), ["secret-in-compose"], JSON.stringify(extra));
    assert.ok(!JSON.stringify(f).includes(secret));
  }
  const fine = [
    { command: ["--db-password", "${DB_PASSWORD}"] },
    { command: ["--password-file", "/run/secrets/db"] },
    { command: "--token $$TOKEN" },
    { entrypoint: ["sh", "-c", "PASSWORD_FILE=/run/secrets/p exec app"] },
    { command: ["--verbose", "--port", "8080"] },
    { labels: { "app.password-hint": "${HINT}" } },
  ];
  for (const extra of fine) assert.deepEqual(ids({ ...good(), ...extra }), [], JSON.stringify(extra));
});

test("env_file pointing at .env is noted", () => {
  assert.deepEqual(ids({ ...good(), env_file: ".env" }), ["info:env-file-all"]);
  assert.deepEqual(ids({ ...good(), env_file: [{ path: "./.env", required: true }] }), ["info:env-file-all"]);
  assert.deepEqual(ids({ ...good(), env_file: ["./app.env"] }), []);
});

test("a service that is not a mapping", () => {
  assert.deepEqual(ids("nope"), ["error:service-invalid"]);
});

test("true written as a string, or coming from a variable, counts as true", () => {
  for (const value of ["true", "True", "yes", "on", "1", " TRUE "]) {
    assert.deepEqual(ids({ ...good(), privileged: value }), ["error:privileged"], JSON.stringify(value));
    assert.deepEqual(ids({ ...good(), healthcheck: { disable: value } }), ["warn:healthcheck-disabled"], JSON.stringify(value));
  }
  for (const value of ["false", "no", "off", "0", ""]) assert.deepEqual(ids({ ...good(), privileged: value }), [], JSON.stringify(value));
  const job = { ...good(), healthcheck: undefined, restart: undefined, ports: [], profiles: ["backup"], "x-one-shot": "true" };
  assert.deepEqual(ids(job), ["info:one-shot"]);
});
