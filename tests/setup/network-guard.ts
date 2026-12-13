/**
 * Default-deny network guard for the whole test suite (local runs and CI).
 *
 * Only loopback TCP and local IPC/Unix sockets are allowed. Every other outbound connection or
 * DNS lookup is refused before any packet leaves the process, recorded, and fails the running
 * test, so no test can contact merchants, marketplaces or partner networks by accident.
 */
import dns from "node:dns";
import net from "node:net";
import { afterEach } from "vitest";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "::ffff:127.0.0.1", ""]);

export const blockedNetworkAttempts: string[] = [];
(globalThis as Record<string, unknown>).__shopcartBlockedNetworkAttempts = blockedNetworkAttempts;

function isLoopback(host: unknown): boolean {
  if (host === undefined || host === null) return true;
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTS.has(h) || /^127\./.test(h);
}

function blockedError(what: string): Error {
  const err = new Error(`Network access blocked in tests: ${what}`) as NodeJS.ErrnoException;
  err.code = "ECONNREFUSED";
  return err;
}

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
  let first = args[0];
  if (Array.isArray(first)) first = first[0];
  let host: unknown;
  let port: unknown;
  let path: unknown;
  if (first && typeof first === "object") {
    ({ host, port, path } = first as { host?: unknown; port?: unknown; path?: unknown });
  } else if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    port = first;
    host = typeof args[1] === "string" ? args[1] : undefined;
  } else if (typeof first === "string") {
    path = first;
  }
  if (path || isLoopback(host)) {
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  }
  // Pinned test dispatchers resolve a fixture hostname to loopback via a custom `lookup`:
  // allow it only if every address it yields is loopback.
  const opts = first as { lookup?: unknown } | undefined;
  if (opts && typeof opts === "object" && typeof opts.lookup === "function") {
    const original = opts.lookup as (h: string, o: unknown, cb: (...r: unknown[]) => void) => void;
    opts.lookup = (h: string, o: unknown, cb: (...r: unknown[]) => void) =>
      original(h, o, (err: unknown, address: unknown, family: unknown) => {
        const list = Array.isArray(address)
          ? (address as Array<{ address: string }>).map((a) => a.address)
          : [address];
        if (!err && !list.every((a) => isLoopback(a))) {
          const target = `tcp ${String(h)} -> ${list.join("/")}`;
          blockedNetworkAttempts.push(target);
          cb(blockedError(target));
          return;
        }
        cb(err, address, family);
      });
    return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
  }
  const target = `tcp ${String(host)}:${String(port)}`;
  blockedNetworkAttempts.push(target);
  process.nextTick(() => this.destroy(blockedError(target)));
  return this;
} as typeof net.Socket.prototype.connect;

function guardLookup<T extends (...a: never[]) => unknown>(original: T, kind: string, isPromise: boolean): T {
  return function guarded(this: unknown, ...args: unknown[]) {
    const host = args[0];
    if (isLoopback(host)) return (original as (...a: unknown[]) => unknown).apply(this, args);
    const target = `${kind} ${String(host)}`;
    blockedNetworkAttempts.push(target);
    const err = blockedError(target);
    (err as NodeJS.ErrnoException).code = "ENOTFOUND";
    if (isPromise) return Promise.reject(err);
    const cb = args.find((a) => typeof a === "function") as ((e: Error) => void) | undefined;
    if (cb) process.nextTick(() => cb(err));
    return undefined;
  } as unknown as T;
}

dns.lookup = guardLookup(dns.lookup, "dns.lookup", false);
dns.promises.lookup = guardLookup(dns.promises.lookup, "dns.promises.lookup", true);
const RESOLVE_METHODS = ["resolve", "resolve4", "resolve6", "resolveAny", "resolveCname", "resolveMx", "resolveTxt", "resolveNs", "resolveSrv"] as const;
for (const m of RESOLVE_METHODS) {
  const cbProto = dns.Resolver.prototype as unknown as Record<string, (...a: never[]) => unknown>;
  const pProto = dns.promises.Resolver.prototype as unknown as Record<string, (...a: never[]) => unknown>;
  if (typeof cbProto[m] === "function") cbProto[m] = guardLookup(cbProto[m]!, `dns.${m}`, false);
  if (typeof pProto[m] === "function") pProto[m] = guardLookup(pProto[m]!, `dns.promises.${m}`, true);
  const cbTop = dns as unknown as Record<string, (...a: never[]) => unknown>;
  const pTop = dns.promises as unknown as Record<string, (...a: never[]) => unknown>;
  if (typeof cbTop[m] === "function") cbTop[m] = guardLookup(cbTop[m]!, `dns.${m}`, false);
  if (typeof pTop[m] === "function") pTop[m] = guardLookup(pTop[m]!, `dns.promises.${m}`, true);
}

afterEach(() => {
  if (blockedNetworkAttempts.length > 0) {
    const list = blockedNetworkAttempts.splice(0).join(", ");
    throw new Error(`Test attempted outbound network access (blocked): ${list}`);
  }
});
