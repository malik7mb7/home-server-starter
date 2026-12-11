// Classify the host address a port is published on.
import { isIP } from "node:net";

/**
 * @typedef {"loopback"|"tailscale"|"private"|"all"|"public"|"invalid"} AddressKind
 *  loopback  - only this computer (127.0.0.0/8, ::1)
 *  tailscale - the Tailscale ranges 100.64.0.0/10 and fd7a:115c:a1e0::/48: only devices in your tailnet.
 *              100.64.0.0/10 is also the "carrier-grade NAT" range, so an Internet provider may give
 *              such an address to a router; compare it with the output of `tailscale ip`.
 *  private   - a home network address (10/8, 172.16/12, 192.168/16, 169.254/16, fc00::/7, fe80::/10)
 *  all       - every interface (0.0.0.0, ::, or no address at all)
 *  public    - any other address
 */

function v4(addr) {
  return addr.split(".").map(Number);
}

/** Expand an IPv6 address to 8 numbers. */
function v6(addr) {
  let a = addr.toLowerCase();
  const zone = a.indexOf("%");
  if (zone !== -1) a = a.slice(0, zone);
  // An IPv4 tail, as in ::ffff:192.168.1.1.
  const tail = a.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (tail) {
    const [p, q, r, s] = v4(tail[1]);
    a = a.slice(0, -tail[1].length) + `${((p << 8) | q).toString(16)}:${((r << 8) | s).toString(16)}`;
  }
  const [head, rest] = a.split("::");
  const h = head ? head.split(":") : [];
  const t = rest !== undefined && rest ? rest.split(":") : [];
  const fill = rest !== undefined ? new Array(8 - h.length - t.length).fill("0") : [];
  return [...h, ...fill, ...t].map((x) => parseInt(x, 16));
}

/**
 * @param {string|undefined|null} address host address as written in a port mapping (brackets allowed)
 * @returns {AddressKind}
 */
export function classifyAddress(address) {
  if (address === undefined || address === null || address === "") return "all";
  const a = String(address).replace(/^\[(.*)\]$/, "$1");
  const family = isIP(a.split("%")[0]);
  if (family === 4) {
    const [p, q] = v4(a);
    if (a === "0.0.0.0") return "all";
    if (p === 127) return "loopback";
    if (p === 100 && q >= 64 && q <= 127) return "tailscale";
    if (p === 10 || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 169 && q === 254)) {
      return "private";
    }
    return "public";
  }
  if (family === 6) {
    const w = v6(a);
    if (w.every((x) => x === 0)) return "all";
    if (w.slice(0, 7).every((x) => x === 0) && w[7] === 1) return "loopback";
    // An IPv4 address written in IPv6 form.
    if (w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff) {
      return classifyAddress(`${w[6] >> 8}.${w[6] & 255}.${w[7] >> 8}.${w[7] & 255}`);
    }
    if (w[0] === 0xfd7a && w[1] === 0x115c && w[2] === 0xa1e0) return "tailscale";
    if ((w[0] & 0xfe00) === 0xfc00 || (w[0] & 0xffc0) === 0xfe80) return "private";
    return "public";
  }
  return "invalid";
}
