/**
 * Outbound link attribution: neutral, non-monetized UTM parameters only.
 *
 * ShopCart has no affiliate or partner programs. Every outbound link is additionally
 * neutralized: inherited affiliate/partner tracking parameters are stripped and known
 * affiliate redirect wrappers are unwrapped to their destination (also inside nested URLs),
 * so no partner ID can be re-introduced by legacy configuration, shop data, or cached input.
 */

import {
  findAffiliateRedirect,
  isEbayHost,
  isShortlinkHost,
  normalizeHostname
} from "../security/excluded-hosts.js";
import { validateExternalUrl } from "../security/ssrf.js";

export const DEFAULT_UTM_SOURCE = "shopcart.wals.pro";
export const DEFAULT_UTM_MEDIUM = "ai_mcp";
export const DEFAULT_UTM_CAMPAIGN = "shopcart_mcp";

/**
 * Env variables of the removed affiliate/partner integrations (Amazon Associates & PA-API,
 * AFFILIATE_RULES_JSON, Awin, Sovrn, Kelkoo, eBay). They are ignored; a set value only
 * produces a startup warning so operators can delete it.
 */
export const RETIRED_AFFILIATE_ENV_RE =
  /^(?:AMAZON_ASSOCIATE_|AMAZON_PAAPI_|AFFILIATE_|AWIN_|SOVRN_|KELKOO_|EBAY_)/;

export interface AttributionConfig {
  disableUtm: boolean;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
  warnings: string[];
}

export interface AttributedLinkResult {
  url: string;
  utm_applied: boolean;
}

/** Tracking parameters of affiliate networks, stripped on every host (keys compared lowercase). */
const GLOBAL_AFFILIATE_PARAMS: ReadonlySet<string> = new Set([
  // Awin
  "awc",
  "awinaffid",
  "awinmid",
  "clickref",
  "sv1",
  "sv_campaign_id",
  // Impact
  "irclickid",
  "irgwc",
  // CJ
  "cjevent",
  "cjdata",
  // Rakuten
  "ranmid",
  "raneaid",
  "ransiteid",
  // Tradedoubler, ShareASale
  "tduid",
  "sscid",
  "afftrack"
]);

/** Amazon Associates parameters, stripped on Amazon hosts only (e.g. `tag` is a normal shop filter elsewhere). */
const AMAZON_AFFILIATE_PARAMS: ReadonlySet<string> = new Set([
  "tag",
  "associatetag",
  "linkcode",
  "linkid",
  "ascsubtag",
  "creative",
  "creativeasin",
  "camp"
]);

const MAX_NEUTRALIZE_DEPTH = 5;

function isAmazonHost(host: string): boolean {
  return (
    /(?:^|\.)amazon\.[a-z]{2,3}(?:\.[a-z]{2,3})?$/.test(host) || host === "amzn.com" || host === "www.amzn.com"
  );
}

/** Safe, active outbound target: absolute `https://`, no credentials/ports/IP literals, not an excluded host. */
export function isSafeHttpsTarget(rawUrl: string): boolean {
  try {
    const parsed = validateExternalUrl(rawUrl);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * An unwrapped hop is acceptable if it is a safe HTTPS target or another (never contacted)
 * affiliate wrapper with a plain `https://` URL, which is then unwrapped and checked in turn.
 */
function isSafeUnwrappedHop(rawUrl: string): boolean {
  if (isSafeHttpsTarget(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "https:" &&
      !parsed.username &&
      !parsed.password &&
      (parsed.port === "" || parsed.port === "443") &&
      Boolean(findAffiliateRedirect(parsed.hostname))
    );
  } catch {
    return false;
  }
}

/**
 * Amazon Associates IDs can also sit in the path: `/exec/obidos/ASIN/<ASIN>/<tag>`,
 * `/o/ASIN/<ASIN>/<tag>` or `/ref=as_li_...` segments. ASIN paths become `/dp/<ASIN>`;
 * any other legacy `obidos` path is unclear and yields `null`.
 */
function neutralizeAmazonPath(pathname: string): string | null {
  const asinPath = pathname.match(/^\/(?:exec\/obidos|o)\/(?:tg\/detail\/-\/|ASIN\/)([A-Z0-9]{10})(?:[/?#]|$)/i);
  if (asinPath?.[1]) return `/dp/${asinPath[1].toUpperCase()}`;
  if (/^\/(?:exec\/obidos|o)(?:\/|$)/i.test(pathname)) return null;
  const segments = pathname.split("/");
  const kept = segments.filter((seg) => !/^ref=as_/i.test(seg));
  return kept.length === segments.length ? pathname : kept.join("/") || "/";
}

/** Destination of an affiliate wrapper URL; `null` if the wrapper cannot be resolved. */
function unwrapAffiliateWrapper(parsed: URL, targetParams: readonly string[]): string | null {
  // Partnerize-style `/destination:<encoded url>` paths
  const destIdx = parsed.pathname.indexOf("/destination:");
  if (destIdx !== -1) {
    try {
      return decodeURIComponent(parsed.pathname.slice(destIdx + "/destination:".length));
    } catch {
      return null;
    }
  }
  for (const [k, v] of parsed.searchParams.entries()) {
    if (targetParams.includes(k.toLowerCase())) {
      return v.trim();
    }
  }
  return null;
}

function looksLikeNestedUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim()) || /^https?%3a%2f%2f/i.test(value.trim());
}

/**
 * Removes every affiliate/partner trace from a URL without touching normal shop parameters:
 * - eBay links (all country/short domains) and opaque short links (amzn.to, a.co, bit.ly, …) yield `null`,
 * - known affiliate redirect wrappers are unwrapped offline (never contacted); each unwrapped
 *   target must itself be a safe HTTPS URL, otherwise the result is `null` (bounded depth),
 * - affiliate tracking params are stripped (Amazon/eBay-specific ones only on those hosts),
 *   Amazon path IDs (`/exec/obidos/ASIN/<ASIN>/<tag>`, `/ref=as_…`) are removed,
 * - nested URLs carried in query parameters are neutralized; unusable ones are dropped.
 *
 * Non-URL input is returned unchanged.
 */
export function neutralizeAffiliateUrl(rawUrl: string, depth = 0): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return rawUrl;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return depth > 0 ? null : rawUrl;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return depth > 0 ? null : rawUrl;

  const host = normalizeHostname(parsed.hostname);
  if (isEbayHost(host) || isShortlinkHost(host)) return null;
  const wrapper = findAffiliateRedirect(host);
  if (wrapper) {
    if (depth >= MAX_NEUTRALIZE_DEPTH) return null;
    const target = unwrapAffiliateWrapper(parsed, wrapper.targetParams);
    // Every unwrapped hop must be a safe HTTPS URL before it is followed (offline) any further.
    if (!target || !isSafeUnwrappedHop(target)) return null;
    return neutralizeAffiliateUrl(target, depth + 1);
  }

  const amazon = isAmazonHost(host);
  let changed = false;
  if (amazon) {
    const path = neutralizeAmazonPath(parsed.pathname);
    if (path === null) return null;
    if (path !== parsed.pathname) {
      parsed.pathname = path;
      changed = true;
    }
  }
  for (const key of Array.from(new Set(parsed.searchParams.keys()))) {
    const lower = key.toLowerCase();
    if (GLOBAL_AFFILIATE_PARAMS.has(lower) || (amazon && AMAZON_AFFILIATE_PARAMS.has(lower))) {
      parsed.searchParams.delete(key);
      changed = true;
    }
  }

  const entries = Array.from(parsed.searchParams.entries());
  let nestedChanged = false;
  const rebuilt = entries.map(([k, v]): [string, string] | null => {
    if (!looksLikeNestedUrl(v)) return [k, v];
    if (depth >= MAX_NEUTRALIZE_DEPTH) {
      nestedChanged = true;
      return null;
    }
    let decoded = v.trim();
    if (/^https?%3a/i.test(decoded)) {
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        nestedChanged = true;
        return null;
      }
    }
    const neutral = neutralizeAffiliateUrl(decoded, depth + 1);
    if (neutral === decoded) return [k, v];
    nestedChanged = true;
    return neutral === null ? null : [k, neutral];
  });
  if (nestedChanged) {
    parsed.search = "";
    for (const entry of rebuilt) {
      if (entry) parsed.searchParams.append(entry[0], entry[1]);
    }
    changed = true;
  }

  return changed ? parsed.toString() : rawUrl;
}

function parseBooleanFlag(raw: string | undefined): boolean {
  if (!raw) return false;
  const norm = raw.trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes" || norm === "on";
}

function sanitizeUtmValue(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, 120);
}

export function loadAttributionConfig(
  env: NodeJS.ProcessEnv = process.env
): AttributionConfig {
  const warnings: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (RETIRED_AFFILIATE_ENV_RE.test(name) && value?.trim()) {
      warnings.push(
        `Ignored retired affiliate setting ${name}: ShopCart no longer supports affiliate or partner links; remove this variable.`
      );
    }
  }
  return {
    disableUtm: parseBooleanFlag(env.SHOPCART_DISABLE_UTM),
    utmSource: sanitizeUtmValue(env.ATTRIBUTION_UTM_SOURCE, DEFAULT_UTM_SOURCE),
    utmMedium: sanitizeUtmValue(env.ATTRIBUTION_UTM_MEDIUM, DEFAULT_UTM_MEDIUM),
    utmCampaign: sanitizeUtmValue(env.ATTRIBUTION_UTM_CAMPAIGN, DEFAULT_UTM_CAMPAIGN),
    warnings
  };
}

/**
 * Neutralizes affiliate traces (see `neutralizeAffiliateUrl`) and applies neutral UTM
 * attribution. Only a safe HTTPS target (`isSafeHttpsTarget`) is ever emitted; anything else
 * (eBay, short links, unresolvable wrappers, non-HTTPS, credentials, IP literals) yields an
 * empty `url`.
 */
export function applyAttribution(rawUrl: string, config: AttributionConfig): AttributedLinkResult {
  if (!rawUrl || typeof rawUrl !== "string") {
    return { url: "", utm_applied: false };
  }

  const neutral = neutralizeAffiliateUrl(rawUrl.trim());
  if (neutral === null || !isSafeHttpsTarget(neutral)) {
    return { url: "", utm_applied: false };
  }
  const parsed = new URL(neutral);

  if (config.disableUtm) {
    return { url: parsed.toString(), utm_applied: false };
  }
  if (!parsed.searchParams.has("utm_source")) {
    parsed.searchParams.set("utm_source", config.utmSource);
  }
  if (!parsed.searchParams.has("utm_medium")) {
    parsed.searchParams.set("utm_medium", config.utmMedium);
  }
  if (!parsed.searchParams.has("utm_campaign")) {
    parsed.searchParams.set("utm_campaign", config.utmCampaign);
  }
  return { url: parsed.toString(), utm_applied: true };
}
