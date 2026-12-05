import type { SafeFetchOptions, SafeFetchResponse } from "../../src/security/ssrf.js";
import { IANA_RDAP_BOOTSTRAP_URL } from "../../src/trust/rdap.js";
import { WARNING_LISTS } from "../../src/trust/warning-lists.js";

/**
 * Deterministic zero-network fixtures for `check_store_trust`:
 * warning-list feeds, IANA RDAP bootstrap, RDAP domain records and storefront HTML
 * for a listed fake shop, an established shop and a borderline new shop.
 */

const DAY = 24 * 60 * 60 * 1000;

export const FIXTURE_LISTED_FAKE_DOMAIN = "markenschuhe-outlet24.shop";
export const FIXTURE_BORDERLINE_DOMAIN = "neuer-laden.de";
export const FIXTURE_PHISHING_DOMAIN = "paypa1-secure-login.top";

export const FIXTURE_CERT_FEED = [
  "0-example-bad.sbs",
  FIXTURE_LISTED_FAKE_DOMAIN,
  "billig-uhren-sale.shop",
  // Parent and platform entries that must never mark other shops (D1):
  "myshopify.com",
  "b.parent-mall.de",
  "evil.parent-mall.de",
  ""
].join("\n");

export const FIXTURE_PHISHING_FEED = [
  "# comment line",
  FIXTURE_PHISHING_DOMAIN,
  "login.bank-verify-example.xyz",
  ""
].join("\n");

export const ALLBIRDS_HOME_HTML = `<!doctype html><html lang="en"><head><title>Allbirds</title></head><body>
<header><a href="/collections/mens">Men</a></header>
<main><h1>Comfortable shoes made with natural materials</h1></main>
<footer>
  <a href="/pages/imprint">Imprint</a>
  <a href="/policies/terms-of-service">Terms of Service</a>
  <a href="/policies/refund-policy">Returns &amp; Refunds</a>
  <a href="/policies/privacy-policy">Privacy Policy</a>
  <a href="/pages/contact">Contact</a>
  <ul class="payment-icons"><li><svg><title>PayPal</title></svg></li><li><svg><title>Visa</title></svg></li><li><svg><title>Mastercard</title></svg></li></ul>
</footer></body></html>`;

export const ALLBIRDS_IMPRINT_HTML = `<html><body><h1>Imprint</h1>
<p>Allbirds, Inc.<br>730 Montgomery Street<br>San Francisco, CA 94111<br>United States</p>
<p>Phone: +1 888 963 8944</p><p>E-mail: help@allbirds.com</p>
<p>VAT ID: GB 123456789</p><p>Company registration: Delaware, Company number 5683521</p>
</body></html>`;

export const FAKE_HOME_HTML = `<!doctype html><html lang="de"><head><title>Markenschuhe Outlet 24 - bis zu 80% Rabatt</title></head><body>
<h1>Alle Markenschuhe bis zu 80% reduziert! Nur heute!</h1>
<p>Warenkorb · Kasse · Versand kostenlos</p>
<p>Zahlung bequem per Vorkasse / Banküberweisung. Kontakt: markenschuhe.outlet24@gmail.com</p>
<footer><a href="/agb">AGB</a></footer></body></html>`;

export const FAKE_TERMS_HTML = `<html><body><h1>Allgemeine Geschäftsbedingungen</h1>
<p>Vertragspartner ist [Firmenname], Musterstraße 1, 12345 Musterstadt.</p>
<p>Die Zahlung erfolgt ausschließlich per Vorkasse (Überweisung).</p></body></html>`;

export const BORDERLINE_HOME_HTML = `<!doctype html><html lang="de"><head><title>Neuer Laden</title></head><body>
<h1>Handgemachte Keramik</h1><p>Warenkorb · Versand · Zahlung · Datenschutz</p>
<footer><a href="/impressum">Impressum</a><a href="/datenschutz">Datenschutz</a><a href="/widerruf">Widerrufsbelehrung</a></footer>
<p>Wir akzeptieren PayPal und Vorkasse.</p></body></html>`;

export const BORDERLINE_IMPRINT_HTML = `<html><body><h1>Impressum</h1>
<p>Anna Beispiel<br>Töpferweg 3<br>04109 Leipzig</p><p>E-Mail: neuer.laden@gmx.de</p></body></html>`;

function rdapRecord(domain: string, registeredAt: Date): string {
  return JSON.stringify({
    objectClassName: "domain",
    ldhName: domain,
    events: [
      { eventAction: "registration", eventDate: registeredAt.toISOString() },
      { eventAction: "last changed", eventDate: new Date().toISOString() }
    ],
    entities: [
      { roles: ["registrar"], vcardArray: ["vcard", [["version", {}, "text", "4.0"], ["fn", {}, "text", "Example Registrar GmbH"]]] }
    ]
  });
}

export function fixtureResponse(
  url: string,
  body: string,
  status = 200,
  contentType = "text/html; charset=utf-8"
): SafeFetchResponse {
  return {
    status,
    url,
    contentType,
    headers: { "content-type": contentType },
    bodyBuffer: Buffer.from(body, "utf8"),
    bodyText: body
  };
}

export interface TrustFixtureFetcherOptions {
  now?: () => number;
  /** Counts calls per URL so tests can assert caching. */
  calls?: Map<string, number>;
  /** Simulate a failing / slow warning-list download. */
  feedBehavior?: "ok" | "fail" | "hang";
}

/** Fetcher that answers every URL `check_store_trust` may request, without network access. */
export function createTrustFixtureFetcher(opts: TrustFixtureFetcherOptions = {}) {
  const now = opts.now ?? Date.now;
  const calls = opts.calls;
  const certUrl = WARNING_LISTS.find((l) => l.id === "cert_polska")!.feedUrl;
  const phishingUrl = WARNING_LISTS.find((l) => l.id === "phishing_database")!.feedUrl;

  return async (url: string, _init: SafeFetchOptions): Promise<SafeFetchResponse> => {
    calls?.set(url, (calls.get(url) ?? 0) + 1);
    if (url === certUrl || url === phishingUrl) {
      if (opts.feedBehavior === "fail") throw new Error("connect ECONNREFUSED");
      if (opts.feedBehavior === "hang") return new Promise<SafeFetchResponse>(() => undefined);
      return fixtureResponse(url, url === certUrl ? FIXTURE_CERT_FEED : FIXTURE_PHISHING_FEED, 200, "text/plain");
    }
    if (url === IANA_RDAP_BOOTSTRAP_URL) {
      return fixtureResponse(
        url,
        JSON.stringify({
          services: [
            [["com", "shop"], ["https://rdap.fixture-registry.example/"]],
            [["de"], ["https://rdap.fixture-denic.example/"]]
          ]
        }),
        200,
        "application/json"
      );
    }
    const rdapMatch = /^https:\/\/rdap\.fixture-(?:registry|denic)\.example\/domain\/(.+)$/.exec(url);
    if (rdapMatch) {
      const domain = decodeURIComponent(rdapMatch[1]!);
      const ages: Record<string, number> = {
        "allbirds.com": 4200,
        [FIXTURE_LISTED_FAKE_DOMAIN]: 20,
        [FIXTURE_BORDERLINE_DOMAIN]: 200
      };
      const age = ages[domain];
      if (age === undefined) return fixtureResponse(url, "{}", 404, "application/rdap+json");
      return fixtureResponse(url, rdapRecord(domain, new Date(now() - age * DAY)), 200, "application/rdap+json");
    }

    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    const path = parsed.pathname;
    const pages: Record<string, Record<string, string>> = {
      "allbirds.com": {
        "/": ALLBIRDS_HOME_HTML,
        "/pages/imprint": ALLBIRDS_IMPRINT_HTML,
        "/policies/terms-of-service": "<html><body><h1>Terms</h1><p>Payment by PayPal, credit card or Klarna.</p></body></html>"
      },
      [FIXTURE_LISTED_FAKE_DOMAIN]: {
        "/": FAKE_HOME_HTML,
        "/agb": FAKE_TERMS_HTML
      },
      [FIXTURE_BORDERLINE_DOMAIN]: {
        "/": BORDERLINE_HOME_HTML,
        "/impressum": BORDERLINE_IMPRINT_HTML
      }
    };
    const body = pages[host]?.[path];
    if (body === undefined) return fixtureResponse(url, "<html><body>Not found</body></html>", 404);
    return fixtureResponse(url, body);
  };
}
