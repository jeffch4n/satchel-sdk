import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { BlockList, isIP, Socket } from "node:net";

// Networks a server-side connection must never reach (SSRF guard).
const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["100::", 64],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["64:ff9b::", 96],
  ["::ffff:0:0:0", 96],
] as const) {
  blocked.addSubnet(net, bits, "ipv6");
}

/** True for loopback, private, link-local, metadata, multicast and reserved addresses, and for anything that isn't an IP. */
export function isPrivateAddress(address: string): boolean {
  const v = isIP(address);
  if (v === 4) return blocked.check(address, "ipv4");
  if (v === 6) {
    const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (dotted) return blocked.check(dotted[1], "ipv4");
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16);
      const lo = parseInt(hexMapped[2], 16);
      const ipv4 = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      return blocked.check(ipv4, "ipv4");
    }
    return blocked.check(address, "ipv6");
  }
  return true;
}

/** Host names that only make sense inside a private network. */
export function isPrivateHostname(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
  return isIP(h) !== 0 && isPrivateAddress(h);
}

export class PrivateNetworkError extends Error {
  constructor() {
    super("Satchel can only connect to databases on the public internet, not private or local addresses");
    this.name = "PrivateNetworkError";
  }
}

type LookupFn = (
  hostname: string,
  options: { all: true; family?: number },
  callback: (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void;

/**
 * A `stream` factory for node-postgres (`new pg.Pool({ stream })`) that only
 * connects to public addresses. The address is checked at the moment of
 * connecting, using the same DNS answer the socket connects to, so a name
 * that later resolves somewhere private can't slip through. Unix sockets
 * are refused.
 */
export function publicOnlyStream(lookup: LookupFn = dnsLookup as unknown as LookupFn): () => Socket {
  const guardedLookup = (
    hostname: string,
    options: { all?: boolean; family?: number },
    callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
  ) => {
    lookup(hostname, { family: options.family, all: true }, (err, addresses) => {
      if (err) return callback(err, options.all ? [] : "", 0);
      if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) {
        return callback(new PrivateNetworkError() as NodeJS.ErrnoException, options.all ? [] : "", 0);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
  return () => {
    const socket = new Socket();
    const connect = socket.connect.bind(socket) as (...args: unknown[]) => Socket;
    (socket as unknown as { connect: (...args: unknown[]) => Socket }).connect = (...args: unknown[]) => {
      const [port, host] = args;
      if (typeof port !== "number" && !/^\d+$/.test(String(port))) {
        // A path: node-postgres connects to Unix sockets this way.
        process.nextTick(() => socket.destroy(new PrivateNetworkError()));
        return socket;
      }
      const h = String(host ?? "localhost");
      if (isPrivateHostname(h)) {
        process.nextTick(() => socket.destroy(new PrivateNetworkError()));
        return socket;
      }
      return connect({ port: Number(port), host: h, lookup: guardedLookup });
    };
    return socket;
  };
}
