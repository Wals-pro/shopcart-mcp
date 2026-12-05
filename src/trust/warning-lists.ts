import { getDomain } from "tldts";
import { isValidLdhHostname } from "../security/identifiers.js";
import { safeFetch, type SafeFetchOptions, type SafeFetchResponse } from "../security/ssrf.js";

/**
 * Third-party warning lists used by `check_store_trust`.
 *
 * Only lists whose published terms explicitly allow automated use in a
 * commercial service are wired in here. Each entry carries the URL of those
 * terms so the evidence travels with the data:
 *
 * - CERT Polska Warning List: "may be used by any user for any purpose,
 *   including commercial purposes" and "Attribution of the data source is not
 *   required" (https://cert.pl/en/warning-list/). Attribution must not imply
 *   cooperation or endorsement by NASK-PIB / CERT Polska.
 * - Phishing.Database by Mitchell Krog: MIT licence
 *   (https://github.com/Phishing-Database/Phishing.Database/blob/master/LICENSE).
 *
 * Lists that need a cooperation or licence (Watchlist Internet / Fake-Shop
 * Detector, Verbraucherzentrale Fakeshop-Finder, Google Safe Browsing for
 * commercial use, URLhaus commercial use) are deliberately NOT queried.
 */
export interface WarningListDefinition {
  id: string;
  name: string;
  publisher: string;
  /** What kind of entries the list holds, phrased for the end user. */
  coverage: string;
  feedUrl: string;
  infoUrl: string;
  termsUrl: string;
  /** How often a fresh copy is fetched. */
  refreshMs: number;
  /** Data older than this is discarded instead of served (removed entries must disappear). */
  maxStaleMs: number;
  maxBytes: number;
  /**
   * Feed format: one domain per line (plain, hosts-file or adblock style, default) or a CSV/TSV
   * export with the domain or URL in column `csvColumn` (0-based).
   */
  format?: "lines" | "csv";
  csvColumn?: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const WARNING_LISTS: readonly WarningListDefinition[] = [
  {
    id: "cert_polska",
    name: "CERT Polska Warning List",
    publisher: "CERT Polska / NASK-PIB",
    coverage: "dangerous websites such as fake shops, fake payment pages and phishing",
    feedUrl: "https://hole.cert.pl/domains/v2/domains.txt",
    infoUrl: "https://cert.pl/en/warning-list/",
    termsUrl: "https://cert.pl/en/warning-list/",
    refreshMs: 30 * MINUTE,
    maxStaleMs: 6 * HOUR,
    maxBytes: 16 * 1024 * 1024
  },
  {
    id: "phishing_database",
    name: "Phishing.Database (active phishing domains)",
    publisher: "Phishing.Database project (Mitchell Krog et al.)",
    coverage: "domains actively used for phishing",
    feedUrl:
      "https://raw.githubusercontent.com/Phishing-Database/Phishing.Database/master/phishing-domains-ACTIVE.txt",
    infoUrl: "https://github.com/Phishing-Database/Phishing.Database",
    termsUrl: "https://github.com/Phishing-Database/Phishing.Database/blob/master/LICENSE",
    refreshMs: 6 * HOUR,
    maxStaleMs: 48 * HOUR,
    maxBytes: 48 * 1024 * 1024
  }
];

/** Normalizes one feed line (plain, hosts-file or adblock style) to a bare hostname. */
export function normalizeListDomain(rawLine: string): string | null {
  let line = rawLine.trim();
  if (!line || line.startsWith("#") || line.startsWith("!")) return null;
  const hashIdx = line.indexOf("#");
  if (hashIdx > 0) line = line.slice(0, hashIdx).trim();
  const parts = line.split(/\s+/);
  let host = parts[parts.length - 1] ?? "";
  host = host.replace(/^\|\|/, "").replace(/\^$/, "");
  host = host.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("*.")) host = host.slice(2);
  if (!host.includes(".") || host.length > 253) return null;
  if (!isValidLdhHostname(host)) return null;
  return host;
}

/** Reads the domain from one CSV/TSV row: the given column, a bare host or a URL. */
export function normalizeCsvDomain(rawLine: string, column: number): string | null {
  const line = rawLine.trim();
  if (!line || line.startsWith("#")) return null;
  const cells = line.split(line.includes("\t") ? "\t" : /[,;]/);
  let cell = (cells[column] ?? "").trim().replace(/^"|"$/g, "");
  if (/^https?:\/\//i.test(cell)) {
    try {
      cell = new URL(cell).hostname;
    } catch {
      return null;
    }
  }
  return normalizeListDomain(cell);
}

function lineParser(list: WarningListDefinition): (line: string) => string | null {
  return list.format === "csv" ? (line) => normalizeCsvDomain(line, list.csvColumn ?? 0) : normalizeListDomain;
}

/**
 * Additional warning lists from configuration (env `STORE_TRUST_EXTRA_LISTS`, a JSON array).
 * Meant for lists ShopCart has licensed (e.g. an AT/DE fake-shop list under contract); none is
 * configured by default. Every entry must name its terms URL; invalid entries are ignored.
 */
export function parseExtraWarningLists(raw: string | undefined): WarningListDefinition[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const out: WarningListDefinition[] = [];
  const builtIn = new Set(WARNING_LISTS.map((l) => l.id));
  for (const entry of parsed.slice(0, 10)) {
    const e = entry as Record<string, unknown>;
    const str = (k: string) => (typeof e[k] === "string" ? (e[k] as string).trim() : "");
    const id = str("id");
    const https = (k: string) => /^https:\/\/[^\s]+$/.test(str(k));
    if (!/^[a-z0-9_]{2,40}$/.test(id) || builtIn.has(id) || out.some((l) => l.id === id)) continue;
    if (!str("name") || !str("publisher") || !str("coverage")) continue;
    if (!https("feedUrl") || !https("infoUrl") || !https("termsUrl")) continue;
    const hours = (k: string, fallback: number) =>
      typeof e[k] === "number" && (e[k] as number) > 0 ? Math.min(e[k] as number, 24 * 30) * HOUR : fallback;
    out.push({
      id,
      name: str("name").slice(0, 120),
      publisher: str("publisher").slice(0, 120),
      coverage: str("coverage").slice(0, 200),
      feedUrl: str("feedUrl"),
      infoUrl: str("infoUrl"),
      termsUrl: str("termsUrl"),
      refreshMs: hours("refreshHours", 6 * HOUR),
      maxStaleMs: hours("maxStaleHours", 48 * HOUR),
      maxBytes: 32 * 1024 * 1024,
      format: e.format === "csv" ? "csv" : "lines",
      csvColumn: typeof e.csvColumn === "number" && e.csvColumn >= 0 ? Math.floor(e.csvColumn) : 0
    });
  }
  return out;
}

/**
 * Memory-lean exact-match index: all domains sorted and joined into one string
 * plus an offset table, searched by binary search. ~400k domains cost roughly
 * the size of the raw feed instead of a Set with per-entry object overhead.
 */
export class SortedDomainIndex {
  private constructor(
    private readonly blob: string,
    private readonly offsets: Uint32Array,
    readonly size: number
  ) {}

  static fromText(text: string, parse: (line: string) => string | null = normalizeListDomain): SortedDomainIndex {
    const unique = new Set<string>();
    let start = 0;
    while (start <= text.length) {
      let end = text.indexOf("\n", start);
      if (end === -1) end = text.length;
      const domain = parse(text.slice(start, end));
      if (domain) unique.add(domain);
      start = end + 1;
    }
    return SortedDomainIndex.fromDomains(unique);
  }

  static fromDomains(domains: Iterable<string>): SortedDomainIndex {
    const sorted = [...new Set(domains)].sort();
    const offsets = new Uint32Array(sorted.length + 1);
    let pos = 0;
    for (let i = 0; i < sorted.length; i++) {
      offsets[i] = pos;
      pos += sorted[i]!.length + 1;
    }
    offsets[sorted.length] = pos;
    return new SortedDomainIndex(sorted.join("\n") + (sorted.length ? "\n" : ""), offsets, sorted.length);
  }

  has(domain: string): boolean {
    let lo = 0;
    let hi = this.size - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const entry = this.blob.slice(this.offsets[mid]!, this.offsets[mid + 1]! - 1);
      if (entry === domain) return true;
      if (entry < domain) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  }
}

/**
 * The domains a list entry may match for `host`: the exact host and its registrable
 * domain per the Public Suffix List, including the private section. Nothing else counts:
 * - a platform domain (`myshopify.com`, `github.io`) is a public suffix and never matches;
 * - an entry for another subdomain (`evil.example.com`) does not taint `shop.example.com`;
 * - an entry for an intermediate parent (`b.example.com` for `a.b.example.com`) does not count.
 * A host that is itself a public suffix yields no candidates at all.
 */
export function matchCandidates(host: string): string[] {
  const clean = host.toLowerCase().replace(/\.$/, "");
  const registrable = getDomain(clean, { allowPrivateDomains: true });
  if (!registrable) return [];
  return registrable === clean ? [clean] : [clean, registrable];
}

export type FeedFetcher = (url: string, opts: SafeFetchOptions) => Promise<SafeFetchResponse>;

export interface WarningListResult {
  id: string;
  name: string;
  publisher: string;
  coverage: string;
  status: "checked" | "unavailable";
  listed: boolean;
  matched_domain: string | null;
  list_size: number | null;
  list_loaded_at: string | null;
  info_url: string;
  terms_url: string;
  error?: string;
}

interface FeedState {
  index: SortedDomainIndex | null;
  loadedAt: number;
  lastAttemptAt: number;
  lastError: string | null;
  inflight: Promise<void> | null;
}

export interface WarningListProviderOptions {
  lists?: readonly WarningListDefinition[];
  fetcher?: FeedFetcher;
  now?: () => number;
  downloadTimeoutMs?: number;
  /** Minimum pause after a failed download before the next attempt (rate-limit friendly). */
  retryBackoffMs?: number;
  enabled?: boolean;
}

export class WarningListProvider {
  private readonly lists: readonly WarningListDefinition[];
  private readonly fetcher: FeedFetcher;
  private readonly now: () => number;
  private readonly downloadTimeoutMs: number;
  private readonly retryBackoffMs: number;
  private readonly states = new Map<string, FeedState>();
  readonly enabled: boolean;

  constructor(opts: WarningListProviderOptions = {}) {
    this.lists = opts.lists ?? WARNING_LISTS;
    this.fetcher = opts.fetcher ?? safeFetch;
    this.now = opts.now ?? Date.now;
    this.downloadTimeoutMs = opts.downloadTimeoutMs ?? 25_000;
    this.retryBackoffMs = opts.retryBackoffMs ?? 5 * MINUTE;
    this.enabled = opts.enabled ?? true;
    for (const list of this.lists) {
      this.states.set(list.id, {
        index: null,
        loadedAt: 0,
        lastAttemptAt: 0,
        lastError: null,
        inflight: null
      });
    }
  }

  get definitions(): readonly WarningListDefinition[] {
    return this.lists;
  }

  /**
   * Looks the host (and its parent domains) up in every list. Waits at most
   * `waitMs` for a list that has no usable data yet; a slow download keeps
   * running in the background and serves the next call.
   */
  async lookup(host: string, waitMs: number): Promise<WarningListResult[]> {
    if (!this.enabled) return [];
    const candidates = matchCandidates(host);
    return Promise.all(
      this.lists.map(async (list) => {
        const state = this.states.get(list.id)!;
        this.refreshIfDue(list, state);
        if (!this.usableIndex(list, state) && state.inflight) {
          await waitAtMost(state.inflight, waitMs);
        }
        const index = this.usableIndex(list, state);
        const base = {
          id: list.id,
          name: list.name,
          publisher: list.publisher,
          coverage: list.coverage,
          info_url: list.infoUrl,
          terms_url: list.termsUrl
        };
        if (!index) {
          return {
            ...base,
            status: "unavailable" as const,
            listed: false,
            matched_domain: null,
            list_size: null,
            list_loaded_at: null,
            error: state.lastError ?? "Warning list is still loading; try again shortly."
          };
        }
        const matched = candidates.find((candidate) => index.has(candidate)) ?? null;
        return {
          ...base,
          status: "checked" as const,
          listed: matched !== null,
          matched_domain: matched,
          list_size: index.size,
          list_loaded_at: new Date(state.loadedAt).toISOString()
        };
      })
    );
  }

  private usableIndex(list: WarningListDefinition, state: FeedState): SortedDomainIndex | null {
    if (!state.index) return null;
    if (this.now() - state.loadedAt > list.maxStaleMs) return null;
    return state.index;
  }

  private refreshIfDue(list: WarningListDefinition, state: FeedState): void {
    if (state.inflight) return;
    const now = this.now();
    const fresh = state.index && now - state.loadedAt < list.refreshMs;
    if (fresh) return;
    if (state.lastError && now - state.lastAttemptAt < this.retryBackoffMs) return;
    state.lastAttemptAt = now;
    state.inflight = this.download(list, state).finally(() => {
      state.inflight = null;
    });
  }

  private async download(list: WarningListDefinition, state: FeedState): Promise<void> {
    try {
      const res = await this.fetcher(list.feedUrl, {
        timeoutMs: this.downloadTimeoutMs,
        maxBytes: list.maxBytes,
        maxRedirects: 2,
        concurrencyKey: "trust:warning-lists",
        maxConcurrency: 2,
        headers: { accept: "text/plain" }
      });
      if (res.status !== 200) {
        throw new Error(`HTTP ${res.status}`);
      }
      const index = SortedDomainIndex.fromText(res.bodyText, lineParser(list));
      if (index.size === 0) {
        throw new Error("feed contained no domains");
      }
      state.index = index;
      state.loadedAt = this.now();
      state.lastError = null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.lastError = `Warning list download failed: ${msg.slice(0, 160)}`;
    }
  }
}

async function waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
  if (ms <= 0) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    promise.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    })
  ]);
  if (timer) clearTimeout(timer);
}
