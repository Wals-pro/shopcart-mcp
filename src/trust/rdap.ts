import { safeFetch } from "../security/ssrf.js";
import type { FeedFetcher } from "./warning-lists.js";

/**
 * Domain registration date lookup via RDAP (RFC 9082/9083), using the IANA
 * bootstrap registry to find the authoritative RDAP server for the TLD.
 * Results are cached per domain; the bootstrap file is cached for a day.
 */
export const IANA_RDAP_BOOTSTRAP_URL = "https://data.iana.org/rdap/dns.json";

/** Second-level public suffixes common in shopping contexts (heuristic, not the full PSL). */
const MULTI_LABEL_SUFFIXES = new Set([
  "co.uk", "org.uk", "me.uk", "ltd.uk", "plc.uk", "ac.uk", "gov.uk",
  "co.at", "or.at", "gv.at", "ac.at",
  "com.au", "net.au", "org.au",
  "co.nz", "co.za", "co.jp", "co.kr", "co.in", "co.il",
  "com.br", "com.cn", "com.hk", "com.sg", "com.tr", "com.mx", "com.ar",
  "com.pl", "net.pl", "org.pl", "com.es", "com.pt", "com.gr", "com.cy", "com.mt",
  "com.ua", "com.ru", "com.tw", "com.my", "com.ph", "com.vn", "com.co", "com.pe"
]);

/** Best-effort registrable domain (`shop.example.co.uk` -> `example.co.uk`). */
export function registrableDomain(host: string): string {
  const labels = host.toLowerCase().replace(/\.$/, "").replace(/^www\./, "").split(".");
  if (labels.length <= 2) return labels.join(".");
  const lastTwo = labels.slice(-2).join(".");
  const take = MULTI_LABEL_SUFFIXES.has(lastTwo) ? 3 : 2;
  return labels.slice(-take).join(".");
}

export type RdapLookup =
  | {
      status: "ok";
      domain: string;
      registered_at: string | null;
      registrar: string | null;
      source_url: string;
    }
  | {
      status: "unsupported_tld" | "not_found" | "error";
      domain: string;
      source_url: string | null;
      error?: string;
    };

interface CacheEntry {
  value: RdapLookup;
  expiresAt: number;
}

export interface RdapClientOptions {
  fetcher?: FeedFetcher;
  now?: () => number;
  timeoutMs?: number;
  cacheTtlMs?: number;
  /** Cache lifetime for authoritative "domain not found" answers. Errors are never cached. */
  notFoundCacheTtlMs?: number;
  maxCacheEntries?: number;
}

const DAY = 24 * 60 * 60 * 1000;

export class RdapClient {
  private readonly fetcher: FeedFetcher;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly notFoundCacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<RdapLookup>>();
  private bootstrap: { services: Map<string, string>; expiresAt: number } | null = null;
  private bootstrapInflight: Promise<Map<string, string>> | null = null;

  constructor(opts: RdapClientOptions = {}) {
    this.fetcher = opts.fetcher ?? safeFetch;
    this.now = opts.now ?? Date.now;
    this.timeoutMs = opts.timeoutMs ?? 5000;
    this.cacheTtlMs = opts.cacheTtlMs ?? DAY;
    this.notFoundCacheTtlMs = opts.notFoundCacheTtlMs ?? 10 * 60 * 1000;
    this.maxCacheEntries = opts.maxCacheEntries ?? 2000;
  }

  async lookup(domain: string): Promise<RdapLookup> {
    const key = domain.toLowerCase();
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.value;
    const running = this.inflight.get(key);
    if (running) return running;
    const task = this.lookupUncached(key).then((value) => {
      // The cache is shared by all users. Errors may be caused by the current caller
      // (a saturated concurrency limit, a timeout under load), so only successful,
      // authoritative answers are shared; errors stay local to this lookup.
      if (value.status === "error") return value;
      const ttl = value.status === "not_found" ? this.notFoundCacheTtlMs : this.cacheTtlMs;
      if (this.cache.size >= this.maxCacheEntries) {
        const oldest = this.cache.keys().next().value;
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.set(key, { value, expiresAt: this.now() + ttl });
      return value;
    });
    this.inflight.set(key, task);
    try {
      return await task;
    } finally {
      this.inflight.delete(key);
    }
  }

  private async lookupUncached(domain: string): Promise<RdapLookup> {
    let services: Map<string, string>;
    try {
      services = await this.loadBootstrap();
    } catch (err) {
      return { status: "error", domain, source_url: null, error: errorText(err) };
    }
    const tld = domain.split(".").pop() ?? "";
    const base = services.get(tld);
    if (!base) {
      return { status: "unsupported_tld", domain, source_url: null };
    }
    const url = `${base.replace(/\/+$/, "")}/domain/${encodeURIComponent(domain)}`;
    try {
      const res = await this.fetcher(url, {
        timeoutMs: this.timeoutMs,
        maxBytes: 512 * 1024,
        maxRedirects: 3,
        concurrencyKey: "trust:rdap",
        maxConcurrency: 4,
        headers: { accept: "application/rdap+json, application/json" }
      });
      if (res.status === 404) return { status: "not_found", domain, source_url: url };
      if (res.status !== 200) {
        return { status: "error", domain, source_url: url, error: `HTTP ${res.status}` };
      }
      const parsed = JSON.parse(res.bodyText) as unknown;
      return {
        status: "ok",
        domain,
        registered_at: extractRegistrationDate(parsed),
        registrar: extractRegistrar(parsed),
        source_url: url
      };
    } catch (err) {
      return { status: "error", domain, source_url: url, error: errorText(err) };
    }
  }

  private async loadBootstrap(): Promise<Map<string, string>> {
    if (this.bootstrap && this.bootstrap.expiresAt > this.now()) return this.bootstrap.services;
    if (this.bootstrapInflight) return this.bootstrapInflight;
    this.bootstrapInflight = (async () => {
      const res = await this.fetcher(IANA_RDAP_BOOTSTRAP_URL, {
        timeoutMs: this.timeoutMs,
        maxBytes: 1024 * 1024,
        concurrencyKey: "trust:rdap",
        maxConcurrency: 4,
        headers: { accept: "application/json" }
      });
      if (res.status !== 200) throw new Error(`RDAP bootstrap HTTP ${res.status}`);
      const services = parseBootstrap(JSON.parse(res.bodyText) as unknown);
      this.bootstrap = { services, expiresAt: this.now() + DAY };
      return services;
    })();
    try {
      return await this.bootstrapInflight;
    } finally {
      this.bootstrapInflight = null;
    }
  }
}

export function parseBootstrap(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const services = (raw as { services?: unknown })?.services;
  if (!Array.isArray(services)) return out;
  for (const service of services) {
    if (!Array.isArray(service) || service.length < 2) continue;
    const [tlds, urls] = service as [unknown, unknown];
    if (!Array.isArray(tlds) || !Array.isArray(urls)) continue;
    const httpsUrl = urls.find((u): u is string => typeof u === "string" && u.startsWith("https://"));
    if (!httpsUrl) continue;
    for (const tld of tlds) {
      if (typeof tld === "string") out.set(tld.toLowerCase(), httpsUrl);
    }
  }
  return out;
}

export function extractRegistrationDate(raw: unknown): string | null {
  const events = (raw as { events?: unknown })?.events;
  if (!Array.isArray(events)) return null;
  for (const ev of events) {
    const action = (ev as { eventAction?: unknown })?.eventAction;
    const date = (ev as { eventDate?: unknown })?.eventDate;
    if (action === "registration" && typeof date === "string") {
      const ms = Date.parse(date);
      return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    }
  }
  return null;
}

function extractRegistrar(raw: unknown): string | null {
  const entities = (raw as { entities?: unknown })?.entities;
  if (!Array.isArray(entities)) return null;
  for (const entity of entities) {
    const roles = (entity as { roles?: unknown })?.roles;
    if (!Array.isArray(roles) || !roles.includes("registrar")) continue;
    const vcard = (entity as { vcardArray?: unknown })?.vcardArray;
    if (Array.isArray(vcard) && Array.isArray(vcard[1])) {
      for (const prop of vcard[1] as unknown[]) {
        if (Array.isArray(prop) && prop[0] === "fn" && typeof prop[3] === "string") {
          return prop[3].slice(0, 120);
        }
      }
    }
  }
  return null;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 160);
}
