/**
 * Hosts ShopCart never contacts and never emits links to: eBay (all country, short and asset
 * domains), affiliate/partner redirect services and opaque URL shorteners. Checked before any
 * network activity (`validateExternalUrl`) and on every outbound link (`neutralizeAffiliateUrl`).
 */

/** eBay domain labels: `ebay` itself plus eBay-owned asset/legacy labels such as `ebay-kleinanzeigen`. */
const EBAY_LABEL_RE = /^ebay(?:-[a-z0-9-]+|static|img|desc|rtm|cdn|inc)?$/;

/** Affiliate redirect services (host or `*.suffix`) -> query params that carry the destination. */
export const AFFILIATE_REDIRECT_HOSTS: ReadonlyArray<{ host: string; targetParams: readonly string[] }> = [
  { host: "*.awin1.com", targetParams: ["ued", "p"] },
  { host: "redirect.viglink.com", targetParams: ["u", "out"] },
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
  { host: "*.prf.hn", targetParams: [] },
  { host: "*.sovrn.co", targetParams: [] }
];

/** Opaque short-link services whose destination cannot be known without contacting them. */
const SHORTLINK_HOSTS: readonly string[] = [
  "*.amzn.to",
  "*.amzn.eu",
  "*.amzn.asia",
  "*.a.co",
  "*.bit.ly",
  "*.bitly.com",
  "*.tinyurl.com",
  "*.t.co",
  "*.goo.gl",
  "*.ow.ly",
  "*.buff.ly",
  "*.rebrand.ly",
  "*.is.gd",
  "*.cutt.ly",
  "*.shorturl.at",
  "*.tiny.cc",
  "*.rb.gy",
  "*.s.id"
];

export function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, "");
}

export function hostMatchesPattern(host: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === pattern;
}

/** True for eBay hosts, including country domains (ebay.de, ebay.co.uk), short domains (ebay.to, ebay.us) and subdomains. */
export function isEbayHost(hostname: string): boolean {
  return normalizeHostname(hostname)
    .split(".")
    .some((label) => EBAY_LABEL_RE.test(label));
}

export function findAffiliateRedirect(
  hostname: string
): { host: string; targetParams: readonly string[] } | undefined {
  const host = normalizeHostname(hostname);
  return AFFILIATE_REDIRECT_HOSTS.find((w) => hostMatchesPattern(host, w.host));
}

export function isShortlinkHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  return SHORTLINK_HOSTS.some((p) => hostMatchesPattern(host, p));
}

/** Hosts that must never be contacted: eBay, affiliate redirect services and opaque short links. */
export function isExcludedHost(hostname: string): boolean {
  return isEbayHost(hostname) || Boolean(findAffiliateRedirect(hostname)) || isShortlinkHost(hostname);
}
