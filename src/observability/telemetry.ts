import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, pbkdf2Sync, timingSafeEqual } from "node:crypto";
import { logEvent } from "./log.js";

/**
 * Privacy-preserving usage telemetry for the hosted service (Cloud Logging only).
 *
 * - Identifiers are never logged in clear text; they are keyed with a secret server-side salt and
 *   truncated, so counts of distinct users are possible without storing personal data:
 *   - user and OAuth client ID of authenticated `/mcp` calls: PBKDF2-HMAC-SHA256, only after
 *     successful bearer authentication and memoized per process;
 *   - client IP key of anonymous store checks: single-round HMAC-SHA256, so unauthenticated
 *     traffic can never trigger key stretching.
 * - Events are only emitted inside an explicit hosted context (hosted `/mcp` tool calls and the
 *   public store check). The local stdio server and the one-shot CLI never enter such a context,
 *   so nothing is ever written to their stdout (which carries the MCP JSON-RPC stream).
 */

export type UserAgentClass = "bot" | "human";

export interface TelemetryConfig {
  /** Secret salt for identifier hashing. */
  hashSalt: string;
  /** Shared secret for the `X-ShopCart-Internal` header; header is ignored when unset. */
  internalToken?: string;
  /** Account IDs whose tool calls are internal (team accounts). */
  internalUserIds: ReadonlySet<string>;
}

export const INTERNAL_HEADER = "x-shopcart-internal";

const HASH_HEX_LENGTH = 16;

/** Known internal automation (QA suite, smoke tests, live checks) identifies itself via its User-Agent. */
const INTERNAL_UA_RE = /\b(?:shopcart-qa|shopcart-internal|shopcart-smoke|walspro-qa)\b/i;

/**
 * Automation, crawlers, monitoring, and generic HTTP libraries. MCP traffic from assistant apps
 * acting on behalf of a person (Claude, ChatGPT, Gemini, IDE clients, browsers) is "human".
 */
const BOT_UA_RE =
  /bot\b|crawl|spider|slurp|scrapy|headless|phantomjs|puppeteer|playwright|selenium|lighthouse|pingdom|uptime|monitor|statuscake|curl\/|wget\/|python-requests|python-urllib|python-httpx|aiohttp|httpie|go-http-client|okhttp|java\/|libwww|axios\/|node-fetch|undici|got \(|postmanruntime|insomnia|apache-httpclient|guzzle|^$/i;

export function loadTelemetryConfig(
  env: NodeJS.ProcessEnv,
  sessionSecret: string
): TelemetryConfig {
  const explicitSalt = env.TELEMETRY_HASH_SALT?.trim();
  const hashSalt =
    explicitSalt && explicitSalt.length >= 16
      ? explicitSalt
      : createHmac("sha256", sessionSecret).update("shopcart-telemetry-salt-v1").digest("hex");
  const internalToken = env.SHOPCART_INTERNAL_TOKEN?.trim();
  const internalUserIds = new Set(
    (env.SHOPCART_INTERNAL_USER_IDS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
  );
  return {
    hashSalt,
    internalToken: internalToken && internalToken.length >= 16 ? internalToken : undefined,
    internalUserIds
  };
}

/** Identifiers of authenticated `/mcp` calls; the kind is a domain separator. */
export type AuthenticatedIdKind = "user" | "client";

/** PBKDF2 iterations: a few ms per distinct identifier, paid once per process thanks to the cache. */
const PSEUDONYM_ITERATIONS = 4096;
const PSEUDONYM_CACHE_MAX = 10_000;
const pseudonymCache = new Map<string, string>();

/**
 * Stable pseudonym for the user or OAuth client ID of an authenticated request:
 * PBKDF2-HMAC-SHA256 with the secret telemetry salt, truncated to 64 bits, memoized per process
 * (bounded, oldest evicted first). Call only after successful bearer authentication: anonymous
 * callers can never trigger it, and each distinct authenticated identity pays the key stretching
 * once per process.
 *
 * Deliberately synchronous: the async `crypto.pbkdf2` variant makes CodeQL treat the `/mcp`
 * handler as an expensive authorization route without a rate limiter (js/missing-rate-limiting),
 * and the cost here is bounded by the number of distinct authenticated users and clients.
 */
export function pseudonymizeAuthenticatedId(
  kind: AuthenticatedIdKind,
  id: string,
  salt: string
): string {
  const cacheKey = `${salt}\u0000${kind}\u0000${id}`;
  const cached = pseudonymCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const pseudonym = pbkdf2Sync(
    `${kind}:${id}`,
    salt,
    PSEUDONYM_ITERATIONS,
    HASH_HEX_LENGTH / 2,
    "sha256"
  ).toString("hex");
  if (pseudonymCache.size >= PSEUDONYM_CACHE_MAX) {
    const oldest = pseudonymCache.keys().next().value;
    if (oldest !== undefined) pseudonymCache.delete(oldest);
  }
  pseudonymCache.set(cacheKey, pseudonym);
  return pseudonym;
}

/**
 * Pseudonym for the client IP key of anonymous traffic (store check): HMAC-SHA256 with the secret
 * telemetry salt, truncated to 64 bits. Deliberately cheap and synchronous, so rotating anonymous
 * keys cannot turn telemetry into a CPU lever. Domain-separated from authenticated pseudonyms.
 */
export function pseudonymizeClientIpKey(clientKey: string, salt: string): string {
  return createHmac("sha256", salt).update(`ip:${clientKey}`).digest("hex").slice(0, HASH_HEX_LENGTH);
}

export function classifyUserAgent(userAgent: string | undefined): UserAgentClass {
  const ua = (userAgent ?? "").trim();
  return BOT_UA_RE.test(ua) ? "bot" : "human";
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Internal if the request carries the internal header secret or a known internal automation UA. */
export function isInternalRequest(
  headers: Record<string, string | string[] | undefined>,
  config: TelemetryConfig
): boolean {
  const ua = firstHeader(headers["user-agent"]) ?? "";
  if (INTERNAL_UA_RE.test(ua)) return true;
  const presented = firstHeader(headers[INTERNAL_HEADER])?.trim();
  if (!presented || !config.internalToken) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(config.internalToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

const SRC_VALUE_RE = /^[A-Za-z0-9._~-]{1,64}$/;

function cleanSrc(raw: string | null): string | undefined {
  const v = raw?.trim();
  return v && SRC_VALUE_RE.test(v) ? v.toLowerCase() : undefined;
}

export interface TrafficSource {
  src?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
}

/**
 * Reads `src` and UTM parameters from a same-origin page URL (e.g. the Referer of the check page's
 * fetch). Values outside a short slug charset are dropped, so no free text ends up in logs.
 */
export function extractTrafficSource(pageUrl: string | undefined, appOrigin: string): TrafficSource {
  if (!pageUrl) return {};
  let parsed: URL;
  try {
    parsed = new URL(pageUrl);
  } catch {
    return {};
  }
  if (parsed.origin !== new URL(appOrigin).origin) return {};
  const p = parsed.searchParams;
  const out: TrafficSource = {};
  const src = cleanSrc(p.get("src"));
  const utmSource = cleanSrc(p.get("utm_source"));
  const utmMedium = cleanSrc(p.get("utm_medium"));
  const utmCampaign = cleanSrc(p.get("utm_campaign"));
  if (src) out.src = src;
  if (utmSource) out.utm_source = utmSource;
  if (utmMedium) out.utm_medium = utmMedium;
  if (utmCampaign) out.utm_campaign = utmCampaign;
  return out;
}

/** Per-request identity of a hosted `/mcp` call, already hashed. */
export interface McpRequestTelemetry {
  userHash?: string;
  clientHash?: string;
  uaClass: UserAgentClass;
  internal: boolean;
}

interface ToolCallContext {
  tool: string;
  request: McpRequestTelemetry;
}

const toolCallStorage = new AsyncLocalStorage<ToolCallContext>();

/** Name of the hosted MCP tool currently executing, or undefined outside a hosted tool call. */
export function currentToolName(): string | undefined {
  return toolCallStorage.getStore()?.tool;
}

/** True while a hosted `/mcp` tool call is executing (MCP channel). */
export function inHostedToolCall(): boolean {
  return toolCallStorage.getStore() !== undefined;
}

export type ToolCallOutcome = "ok" | "error" | "quota_exceeded";

/**
 * Runs a hosted MCP tool call inside a telemetry context and logs one `mcp_tool_call` event.
 * Without request telemetry (stdio server, CLI, tests) it just runs `fn`.
 */
export async function runToolCallWithTelemetry<T>(
  tool: string,
  request: McpRequestTelemetry | undefined,
  fn: () => Promise<T>,
  outcomeOf: (result: T) => ToolCallOutcome
): Promise<T> {
  if (!request) return fn();
  const started = Date.now();
  let outcome: ToolCallOutcome = "error";
  try {
    const result = await toolCallStorage.run({ tool, request }, fn);
    outcome = outcomeOf(result);
    return result;
  } finally {
    logEvent("INFO", "mcp tool call", {
      event: "mcp_tool_call",
      tool,
      outcome,
      user: request.userHash,
      client: request.clientHash,
      ua_class: request.uaClass,
      internal: request.internal,
      duration_ms: Date.now() - started
    });
  }
}

/** Logs one `affiliate_link_emitted` event when a monetized link is returned from a hosted tool call. */
export function recordAffiliateLinkEmitted(network: string, host: string): void {
  const ctx = toolCallStorage.getStore();
  if (!ctx) return;
  logEvent("INFO", "affiliate link emitted", {
    event: "affiliate_link_emitted",
    network,
    tool: ctx.tool,
    host,
    internal: ctx.request.internal,
    ua_class: ctx.request.uaClass,
    user: ctx.request.userHash
  });
}
