/**
 * Outbound link attribution: neutral, non-monetized UTM parameters only.
 *
 * ShopCart has no affiliate or partner programs. Every outbound link is additionally
 * neutralized: inherited affiliate/partner tracking parameters are stripped and known
 * affiliate redirect wrappers are unwrapped to their destination (also inside nested URLs),
 * so no partner ID can be re-introduced by legacy configuration, shop data, or cached input.
 */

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

/** eBay Partner Network parameters, stripped on eBay hosts only. */
const EBAY_AFFILIATE_PARAMS: ReadonlySet<string> = new Set([
  "campid",
  "mkcid",
  "mkevt",
  "mkrid",
  "customid",
  "toolid"
]);

/**
 * Affiliate redirect wrappers: host (exact or `*.suffix`) -> query params that carry the destination.
 * An empty list means a short link whose destination cannot be resolved offline.
 */
const AFFILIATE_WRAPPERS: ReadonlyArray<{ host: string; targetParams: readonly string[] }> = [
  { host: "awin1.com", targetParams: ["ued", "p"] },
  { host: "*.awin1.com", targetParams: ["ued", "p"] },
  { host: "redirect.viglink.com", targetParams: ["u", "out"] },
  { host: "sovrn.co", targetParams: [] },
  { host: "rover.ebay.com", targetParams: ["mpre"] },
  { host: "ebay.us", targetParams: [] },
  { host: "click.linksynergy.com", targetParams: ["murl", "rd_parm1"] },
  { host: "go.skimresources.com", targetParams: ["url"] },
  { host: "go.redirectingat.com", targetParams: ["url"] },
  { host: "clk.tradedoubler.com", targetParams: ["url"] },
  { host: "tc.tradetracker.net", targetParams: ["u"] },
  { host: "partners.webmasterplan.com", targetParams: ["diurl"] },
  { host: "*.anrdoezrs.net", targetParams: ["url"] },
  { host: "*.jdoqocy.com", targetParams: ["url"] },
  { host: "*.tkqlhce.com", targetParams: ["url"] },
  { host: "*.dpbolvw.net", targetParams: ["url"] },
  { host: "*.kqzyfj.com", targetParams: ["url"] },
  { host: "*.sjv.io", targetParams: ["u"] },
  { host: "*.pxf.io", targetParams: ["u"] },
  { host: "*.7eer.net", targetParams: ["u"] },
  { host: "prf.hn", targetParams: [] },
  { host: "amzn.to", targetParams: [] },
  { host: "amzn.eu", targetParams: [] }
];

const MAX_NEUTRALIZE_DEPTH = 5;

function hostMatches(host: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === pattern || host === `www.${pattern}`;
}

function isAmazonHost(host: string): boolean {
  return /(?:^|\.)amazon\.[a-z]{2,3}(?:\.[a-z]{2,3})?$/.test(host);
}

function isEbayHost(host: string): boolean {
  return /(?:^|\.)ebay\.[a-z]{2,3}(?:\.[a-z]{2,3})?$/.test(host);
}

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "");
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
    if (targetParams.includes(k.toLowerCase()) && /^https?:\/\//i.test(v.trim())) {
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
 * - unwraps known affiliate redirect wrappers to their destination (nested, bounded depth),
 * - strips affiliate network tracking params (Amazon/eBay-specific ones only on those hosts),
 * - neutralizes nested URLs carried in query parameters.
 *
 * Returns `null` when the URL is an affiliate wrapper/short link whose destination cannot be
 * resolved offline (such a link must not be emitted). Non-URL input is returned unchanged.
 */
export function neutralizeAffiliateUrl(rawUrl: string, depth = 0): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return rawUrl;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return rawUrl;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return rawUrl;

  const host = normalizeHost(parsed.hostname);
  const wrapper = AFFILIATE_WRAPPERS.find((w) => hostMatches(host, w.host));
  if (wrapper) {
    if (depth >= MAX_NEUTRALIZE_DEPTH) return null;
    const target = unwrapAffiliateWrapper(parsed, wrapper.targetParams);
    if (!target) return null;
    return neutralizeAffiliateUrl(target, depth + 1);
  }

  const amazon = isAmazonHost(host);
  const ebay = isEbayHost(host);
  let changed = false;
  for (const key of Array.from(new Set(parsed.searchParams.keys()))) {
    const lower = key.toLowerCase();
    if (
      GLOBAL_AFFILIATE_PARAMS.has(lower) ||
      (amazon && AMAZON_AFFILIATE_PARAMS.has(lower)) ||
      (ebay && EBAY_AFFILIATE_PARAMS.has(lower))
    ) {
      parsed.searchParams.delete(key);
      changed = true;
    }
  }

  if (depth < MAX_NEUTRALIZE_DEPTH) {
    const entries = Array.from(parsed.searchParams.entries());
    let nestedChanged = false;
    const rebuilt = entries.map(([k, v]): [string, string] | null => {
      if (!looksLikeNestedUrl(v)) return [k, v];
      let decoded = v.trim();
      if (/^https?%3a/i.test(decoded)) {
        try {
          decoded = decodeURIComponent(decoded);
        } catch {
          return [k, v];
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
 * attribution to an HTTPS URL. Non-HTTPS or credential-bearing URLs are returned unchanged.
 * An unresolvable affiliate wrapper/short link yields an empty `url`.
 */
export function applyAttribution(rawUrl: string, config: AttributionConfig): AttributedLinkResult {
  if (!rawUrl || typeof rawUrl !== "string") {
    return { url: rawUrl, utm_applied: false };
  }

  const neutral = neutralizeAffiliateUrl(rawUrl);
  if (neutral === null) {
    return { url: "", utm_applied: false };
  }

  let parsed: URL;
  try {
    parsed = new URL(neutral.trim());
  } catch {
    return { url: neutral, utm_applied: false };
  }

  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    return { url: neutral, utm_applied: false };
  }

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
