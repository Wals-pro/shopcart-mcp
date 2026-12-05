import { domainToASCII } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createTrustFixtureFetcher,
  FIXTURE_BORDERLINE_DOMAIN,
  FIXTURE_LISTED_FAKE_DOMAIN,
  FIXTURE_PHISHING_DOMAIN,
  fixtureResponse
} from "../qa/agentic/trust-fixtures.js";
import { createMcpTestSession, FixtureShopifyAdapter } from "../qa/agentic/fixtures.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type { SafeFetchOptions, SafeFetchResponse } from "../src/security/ssrf.js";
import type { StorePoliciesResult } from "../src/adapters/types.js";
import { SIGNAL_POINTS, StoreTrustChecker, type StoreTrustReport } from "../src/trust/check-store-trust.js";
import type { StoreDirectoryRegistry } from "../src/stores/directory.js";
import {
  analyzeImprint,
  detectPaymentMethods,
  detectTemplatePlaceholders,
  extractEmails,
  findLegalLinks,
  isFreemailAddress,
  isIspMailAddress,
  BUYER_PROTECTED_METHODS
} from "../src/trust/page-signals.js";
import { extractRegistrationDate, parseBootstrap, RdapClient, registrableDomain } from "../src/trust/rdap.js";
import {
  matchCandidates,
  normalizeCsvDomain,
  normalizeListDomain,
  parseExtraWarningLists,
  SortedDomainIndex,
  WarningListProvider,
  WARNING_LISTS
} from "../src/trust/warning-lists.js";

function makeChecker(
  opts: {
    now?: () => number;
    calls?: Map<string, number>;
    feedBehavior?: "ok" | "fail" | "hang";
    fetcher?: (url: string, init: SafeFetchOptions) => Promise<SafeFetchResponse>;
    warningListWaitMs?: number;
  } = {}
) {
  const now = opts.now ?? Date.now;
  const fetcher =
    opts.fetcher ?? createTrustFixtureFetcher({ now, calls: opts.calls, feedBehavior: opts.feedBehavior });
  return new StoreTrustChecker({
    fetcher,
    now,
    warningListWaitMs: opts.warningListWaitMs ?? 2000,
    warningLists: new WarningListProvider({ fetcher, now, downloadTimeoutMs: 1000 })
  });
}

const registry = new AdapterRegistry([new FixtureShopifyAdapter()]);
/** neuer-laden.de: domain younger than one year (8) + free-mail contact (10) + terms link missing (4). */
const BORDERLINE_SCORE = 22;

function signal(report: StoreTrustReport, id: string) {
  return report.signals.find((s) => s.id === id);
}

describe("warning-list index", () => {
  it("normalizes plain, hosts-file and adblock lines and skips comments", () => {
    expect(normalizeListDomain("Example-Shop.DE.")).toBe("example-shop.de");
    expect(normalizeListDomain("0.0.0.0 fake.shop")).toBe("fake.shop");
    expect(normalizeListDomain("||evil.example^")).toBe("evil.example");
    expect(normalizeListDomain("# comment")).toBeNull();
    expect(normalizeListDomain("localhost")).toBeNull();
    expect(normalizeListDomain("bad host.example")).toBe("host.example");
  });

  it("finds exact domains by binary search and matches only the host or its registrable domain", () => {
    const index = SortedDomainIndex.fromText("b.example\na.example\nfake.shop\nevil.github.io\na.example\n");
    expect(index.size).toBe(4);
    expect(index.has("fake.shop")).toBe(true);
    expect(index.has("a.example")).toBe(true);
    expect(index.has("c.example")).toBe(false);
    expect(matchCandidates("www.fake.shop")).toEqual(["www.fake.shop", "fake.shop"]);
    expect(matchCandidates("a.b.example.co.uk")).toEqual(["a.b.example.co.uk", "example.co.uk"]);
    // Platform domains are public suffixes (private PSL section) and never match.
    expect(matchCandidates("myshopify.com")).toEqual([]);
    expect(matchCandidates("github.io")).toEqual([]);
    expect(matchCandidates("my-shop.myshopify.com")).toEqual(["my-shop.myshopify.com"]);
    expect(matchCandidates("me.github.io").some((d) => index.has(d))).toBe(false);
  });

  it("documents the terms URL of every wired-in list", () => {
    for (const list of WARNING_LISTS) {
      expect(list.termsUrl).toMatch(/^https:\/\//);
      expect(list.feedUrl).toMatch(/^https:\/\//);
    }
    expect(WARNING_LISTS.map((l) => l.id)).toEqual(["cert_polska", "phishing_database"]);
  });
});

describe("RDAP helpers", () => {
  it("derives registrable domains including common two-label suffixes", () => {
    expect(registrableDomain("www.shop.example.co.uk")).toBe("example.co.uk");
    expect(registrableDomain("shop.example.de")).toBe("example.de");
    expect(registrableDomain("example.at")).toBe("example.at");
  });

  it("parses the IANA bootstrap and the registration event", () => {
    const map = parseBootstrap({ services: [[["com", "net"], ["http://x/", "https://rdap.example/"]]] });
    expect(map.get("com")).toBe("https://rdap.example/");
    expect(extractRegistrationDate({ events: [{ eventAction: "registration", eventDate: "2014-03-01T00:00:00Z" }] })).toBe(
      "2014-03-01T00:00:00.000Z"
    );
    expect(extractRegistrationDate({ events: [] })).toBeNull();
  });

  it("caches domain lookups and the bootstrap file", async () => {
    const calls = new Map<string, number>();
    const client = new RdapClient({ fetcher: createTrustFixtureFetcher({ calls }) });
    const first = await client.lookup("allbirds.com");
    const second = await client.lookup("allbirds.com");
    expect(first.status).toBe("ok");
    expect(second).toBe(first);
    const rdapCalls = [...calls.entries()].filter(([u]) => u.includes("/domain/allbirds.com"));
    expect(rdapCalls).toEqual([["https://rdap.fixture-registry.example/domain/allbirds.com", 1]]);
    expect((await client.lookup("example.xyz")).status).toBe("unsupported_tld");
  });

  it("does not cache thrown lookup errors such as a saturated concurrency limit", async () => {
    const calls = new Map<string, number>();
    const base = createTrustFixtureFetcher({ calls });
    let saturated = true;
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url.includes("/domain/allbirds.com") && saturated) {
        calls.set(url, (calls.get(url) ?? 0) + 1);
        throw new Error("CONCURRENCY_LIMIT");
      }
      return base(url, init);
    };
    const client = new RdapClient({ fetcher });
    expect((await client.lookup("allbirds.com")).status).toBe("error");
    saturated = false;
    expect((await client.lookup("allbirds.com")).status).toBe("ok");
  });

  it("does not cache HTTP errors from the registry either", async () => {
    let served = 0;
    const base = createTrustFixtureFetcher();
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url.includes("/domain/allbirds.com")) {
        served += 1;
        return fixtureResponse(url, "{}", 503, "application/rdap+json");
      }
      return base(url, init);
    };
    const client = new RdapClient({ fetcher });
    expect((await client.lookup("allbirds.com")).status).toBe("error");
    await client.lookup("allbirds.com");
    expect(served).toBe(2);
  });
});

describe("page signals", () => {
  it("finds same-site legal links by URL or anchor text and ignores foreign links", () => {
    const html = `<a href="/impressum">Impressum</a><a href="https://other.example/agb">AGB</a>
      <a href="/pages/x">Widerrufsbelehrung</a><a href="mailto:a@b.de">Mail</a>`;
    const links = findLegalLinks(html, "https://shop.example");
    expect(links.get("imprint")?.url).toBe("https://shop.example/impressum");
    expect(links.get("returns")?.url).toBe("https://shop.example/pages/x");
    expect(links.has("terms")).toBe(false);
  });

  it("survives malformed percent-encoding in legal links", () => {
    const html = `<a href="/%25E0%25A4%25A/impressum">Impressum</a><a href="/%E0%A4%A">AGB</a>`;
    const links = findLegalLinks(html, "https://shop.example");
    expect(links.get("imprint")?.url).toBe("https://shop.example/%25E0%25A4%25A/impressum");
    expect(links.get("terms")?.text).toBe("AGB");
  });

  it("analyzes long imprint text in linear time", () => {
    const hostile = `${"a".repeat(200_000)} 12345 Berlin`;
    const started = Date.now();
    const result = analyzeImprint(hostile);
    expect(Date.now() - started).toBeLessThan(500);
    expect(result.has_postal_address).toBe(false);
    const words = `${"ab".repeat(30)} `.repeat(5000);
    const started2 = Date.now();
    analyzeImprint(`${words}10115 Berlin`);
    expect(Date.now() - started2).toBeLessThan(500);
    expect(analyzeImprint("Anna Beispiel\nKarl-Marx-Straße 12\n04109 Leipzig").has_postal_address).toBe(true);
  });

  it("analyzes imprint details", () => {
    const result = analyzeImprint(
      "Muster Handels GmbH\nHauptstraße 12\n10115 Berlin\nTel.: +49 30 1234567\nUSt-IdNr.: DE123456789\nHRB 98765 B\nE-Mail: info@muster.de"
    );
    expect(result).toMatchObject({
      has_legal_form: true,
      has_postal_address: true,
      has_vat_id: true,
      has_register_entry: true,
      has_phone: true,
      emails: ["info@muster.de"]
    });
    expect(result.company_name).toContain("Muster Handels GmbH");
    expect(analyzeImprint("Kontakt per Mail").has_postal_address).toBe(false);
  });

  it("detects freemail, payment methods and template placeholders", () => {
    expect(isFreemailAddress("shop@gmx.de")).toBe(true);
    expect(isFreemailAddress("info@shop.de")).toBe(false);
    expect(extractEmails("x logo@2x.png info@shop.de")).toEqual(["info@shop.de"]);
    expect(detectPaymentMethods("Zahlung per Vorkasse")).toEqual(["prepayment"]);
    expect(detectPaymentMethods("", '<svg><title>PayPal</title></svg><img alt="Visa">')).toEqual([
      "paypal",
      "credit_card"
    ]);
    expect(detectTemplatePlaceholders("Betreiber: [Firmenname], Musterstraße 1")).toHaveLength(2);
    expect(detectTemplatePlaceholders("Betreiber: Muster GmbH, Hauptstraße 1")).toEqual([]);
  });
});

describe("StoreTrustChecker with fixtures", () => {
  it("reports a domain on a warning list with the list, its coverage and load time as source", async () => {
    const report = await makeChecker().check({ origin: `https://${FIXTURE_LISTED_FAKE_DOMAIN}`, registry });
    expect(report).not.toHaveProperty("verdict");
    expect(report).not.toHaveProperty("verdict_label");
    expect(report.third_party_list_hits).toBe(1);
    expect(report.warning_signal_score).toBe(100);
    expect(report.summary).toContain(
      "Listed on the CERT Polska Warning List (publisher's description: dangerous websites such as fake shops, fake payment pages and phishing)."
    );
    expect(report.summary).not.toMatch(/advise against|do not pay/i);
    const hit = signal(report, "warning_list:cert_polska");
    expect(hit).toMatchObject({ status: "warning", severity: "high", points: 55 });
    expect(hit?.source).toContain("https://cert.pl/en/warning-list/");
    expect(hit?.fact).toContain(
      "is listed on the CERT Polska Warning List, which its publisher describes as covering dangerous websites such as fake shops, fake payment pages and phishing; published by CERT Polska"
    );
    expect(hit?.fact).toContain(`'${FIXTURE_LISTED_FAKE_DOMAIN}'`);
    expect(hit?.fact).toMatch(/list loaded \d{4}-\d{2}-\d{2}T/);
    expect(report.disclaimer_de).toMatch(/^Automatische Einschätzung ohne Gewähr\./);
    expect(report.correction_notice).toContain("support@wals.pro");
    expect(report.correction_notice_de).toContain("support@wals.pro");
    expect(report.warning_lists.find((l) => l.id === "cert_polska")).toMatchObject({
      listed: true,
      matched_domain: FIXTURE_LISTED_FAKE_DOMAIN,
      terms_url: "https://cert.pl/en/warning-list/"
    });
    // Own signals still explain why.
    expect(signal(report, "domain_age")).toMatchObject({ status: "warning", severity: "high" });
    expect(signal(report, "payment_methods")).toMatchObject({ status: "warning", severity: "high" });
    expect(signal(report, "contact_email")).toMatchObject({ status: "warning" });
    expect(signal(report, "imprint")).toMatchObject({ status: "warning", severity: "medium" });
    expect(signal(report, "template_text")?.fact).toMatch(/Firmenname/);
    expect(report.disclaimer).toMatch(/without warranty/);
  });

  it("finds no warning signs for an established shop", async () => {
    const report = await makeChecker().check({ origin: "https://allbirds.com", registry });
    expect(report.warning_signal_score).toBe(0);
    expect(report.data_coverage).toBe(1);
    expect(report.third_party_list_hits).toBe(0);
    expect(report.summary).toContain("The automatic check found no warning signs.");
    expect(report.summary).not.toMatch(/further|Not all checks/);
    expect(report.score_explanation).toBe(
      "The warning-signal score adds fixed points for each warning sign found by the automatic check, capped at 100. 0 means no warning signs were found, not that the shop is trustworthy. The score is not a probability of fraud and not a rating of the shop. Read it together with data coverage: with low coverage, many signals could not be checked."
    );
    expect(report.score_explanation_de).toBe(
      "Der Warnsignal-Score addiert feste Punkte für jedes Warnsignal, das die automatische Prüfung gefunden hat, höchstens 100. 0 heißt, dass keine Warnsignale gefunden wurden, nicht, dass der Shop seriös ist. Der Score ist keine Betrugswahrscheinlichkeit und keine Bewertung des Shops. Er gilt nur zusammen mit der Datenabdeckung: Bei niedriger Abdeckung konnten viele Merkmale nicht geprüft werden."
    );
    expect(report.wording_rules).toMatch(/always give score_explanation/);
    expect(report.wording_rules).toMatch(/For every shop, whatever the score, recommend buyer-protected payment/);
    expect(report.next_step).toMatch(/always give score_explanation/);
    expect(report.next_step).toMatch(/For any shop, whatever the score, recommend buyer-protected payment/);
    expect(report.warning_lists.every((l) => l.status === "checked" && !l.listed)).toBe(true);
    expect(signal(report, "imprint")?.status).toBe("ok");
    expect(signal(report, "payment_methods")?.status).toBe("ok");
    expect(signal(report, "domain_age")).toMatchObject({ status: "ok" });
    expect(signal(report, "contact_email")?.status).toBe("ok");
    expect(report.summary).not.toMatch(/fake/i);
  });

  it("gives minor gaps only a few points", async () => {
    const base = createTrustFixtureFetcher();
    const minimalHome = `<!doctype html><html lang="en"><body><h1>Shoes</h1>
<a href="/policies/refund-policy">Returns</a><p>We accept Visa and PayPal.</p>
<p>Contact: help@allbirds.com</p></body></html>`;
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url === "https://allbirds.com") return fixtureResponse(url, minimalHome);
      return base(url, init);
    };
    const report = await makeChecker({ fetcher }).check({ origin: "https://allbirds.com", registry });
    expect(signal(report, "imprint")).toMatchObject({ status: "warning", severity: "low", points: 6 });
    expect(report.warning_signal_score).toBe(10);
  });

  it("scores a young shop with freemail contact moderately, never with a verdict", async () => {
    const report = await makeChecker().check({ origin: `https://${FIXTURE_BORDERLINE_DOMAIN}`, registry });
    expect(report.warning_signal_score).toBe(BORDERLINE_SCORE);
    expect(signal(report, "domain_age")).toMatchObject({ status: "warning", severity: "low", points: 8 });
    expect(signal(report, "contact_email")).toMatchObject({ status: "warning", severity: "medium", points: 10 });
    expect(signal(report, "imprint")?.status).toBe("ok");
    expect(signal(report, "payment_methods")?.status).toBe("ok");
    expect(JSON.stringify(report.summary)).not.toMatch(/fake/i);
  });

  it("matches a host whose registrable domain is listed", async () => {
    const report = await makeChecker().check({ origin: `https://secure.${FIXTURE_PHISHING_DOMAIN}`, registry });
    expect(report.third_party_list_hits).toBe(1);
    expect(report.summary).toContain("(publisher's description: domains actively used for phishing)");
    expect(report.summary).not.toMatch(/no (further )?warning signs/);
    expect(report.summary).not.toMatch(/fake/i);
    expect(report.warning_lists.find((l) => l.id === "phishing_database")?.matched_domain).toBe(
      FIXTURE_PHISHING_DOMAIN
    );
  });

  it.each([
    ["a platform domain (myshopify.com) is listed", "https://my-shop.myshopify.com"],
    ["only an intermediate parent (b.parent-mall.de) is listed", "https://a.b.parent-mall.de"],
    ["only another subdomain (evil.parent-mall.de) is listed", "https://shop.parent-mall.de"]
  ])("Treffer nur auf Parent- oder Plattform-Domain: no list hit when %s", async (_label, origin) => {
    const report = await makeChecker().check({ origin, registry });
    expect(report.third_party_list_hits).toBe(0);
    expect(report.warning_lists.every((l) => !l.listed)).toBe(true);
  });

  it("downloads each feed once and recomputes every report (no shared report cache)", async () => {
    const calls = new Map<string, number>();
    const checker = makeChecker({ calls });
    await checker.check({ origin: "https://allbirds.com", registry });
    await checker.check({ origin: `https://${FIXTURE_BORDERLINE_DOMAIN}`, registry });
    const again = await checker.check({ origin: "https://allbirds.com", registry });
    for (const list of WARNING_LISTS) expect(calls.get(list.feedUrl)).toBe(1);
    expect(calls.get("https://allbirds.com")).toBe(2);
    const rdapCalls = [...calls.entries()].filter(([u]) => u.includes("/domain/allbirds.com"));
    expect(rdapCalls.map(([, n]) => n)).toEqual([1]);
    expect(again.warning_signal_score).toBe(0);
  });

  it("never hands a report degraded by fetch failures to a later caller", async () => {
    let t = Date.parse("2026-12-05T10:00:00Z");
    const now = () => t;
    const calls = new Map<string, number>();
    const base = createTrustFixtureFetcher({ now, calls });
    let failImprint = true;
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url === "https://allbirds.com/pages/imprint" && failImprint) throw new Error("timeout");
      return base(url, init);
    };
    const checker = makeChecker({ now, fetcher });
    const first = await checker.check({ origin: "https://allbirds.com", registry });
    expect(signal(first, "imprint")).toMatchObject({ status: "unknown", severity: null });
    failImprint = false;
    const second = await checker.check({ origin: "https://allbirds.com", registry });
    expect(calls.get("https://allbirds.com")).toBe(2);
    expect(signal(second, "imprint")?.status).toBe("ok");
  });

  it.each([
    ["an HTTP 403 block", (url: string) => fixtureResponse(url, "<html><body>Forbidden</body></html>", 403)],
    ["an HTTP 429 rate limit", (url: string) => fixtureResponse(url, "<html><body>Slow down</body></html>", 429)],
    [
      "a bot-challenge page with status 200",
      (url: string) =>
        fixtureResponse(url, "<html><head><title>Just a moment...</title></head><body>cf-chl-widget</body></html>")
    ]
  ])("treats %s on a legal page as degraded, not as a missing page", async (_label, respond) => {
    const calls = new Map<string, number>();
    const base = createTrustFixtureFetcher({ calls });
    let blocked = true;
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url === "https://allbirds.com/pages/imprint" && blocked) return respond(url);
      return base(url, init);
    };
    const checker = makeChecker({ fetcher });
    const first = await checker.check({ origin: "https://allbirds.com", registry });
    expect(signal(first, "imprint")).toMatchObject({ status: "unknown", severity: null });
    blocked = false;
    const second = await checker.check({ origin: "https://allbirds.com", registry });
    expect(calls.get("https://allbirds.com")).toBe(2);
    expect(signal(second, "imprint")?.status).toBe("ok");
  });

  it("reports a dead (404) imprint link as a warning sign and recomputes the next report", async () => {
    const calls = new Map<string, number>();
    const base = createTrustFixtureFetcher({ calls });
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url === "https://allbirds.com/pages/imprint") return fixtureResponse(url, "<html>Not found</html>", 404);
      return base(url, init);
    };
    const checker = makeChecker({ fetcher });
    const first = await checker.check({ origin: "https://allbirds.com", registry });
    expect(signal(first, "imprint")).toMatchObject({
      status: "warning",
      label: "Imprint link leads to a missing page",
      points: 6
    });
    await checker.check({ origin: "https://allbirds.com", registry });
    expect(calls.get("https://allbirds.com")).toBe(2);
  });

  it("never reuses a report when the policy reader swallowed its errors", async () => {
    class EmptyPolicyAdapter extends FixtureShopifyAdapter {
      override async getStorePolicies(origin: string) {
        const full = await super.getStorePolicies(origin, { topic: "all" });
        return { ...full, shipping_policy_excerpt: null, return_policy_excerpt: null };
      }
    }
    const calls = new Map<string, number>();
    const checker = makeChecker({ calls });
    const emptyRegistry = new AdapterRegistry([new EmptyPolicyAdapter()]);
    await checker.check({ origin: "https://allbirds.com", registry: emptyRegistry });
    await checker.check({ origin: "https://allbirds.com", registry: emptyRegistry });
    expect(calls.get("https://allbirds.com")).toBe(2);
  });

  it.each([
    ["a partial policy answer", (full: StorePoliciesResult) => ({ ...full, return_policy_excerpt: null })],
    ["a null policy answer", () => null]
  ])("never reuses a report on %s", async (_label, shape) => {
    class ShapedPolicyAdapter extends FixtureShopifyAdapter {
      override async getStorePolicies(origin: string) {
        const full = await super.getStorePolicies(origin, { topic: "all" });
        return shape(full) as StorePoliciesResult;
      }
    }
    const calls = new Map<string, number>();
    const checker = makeChecker({ calls });
    const shapedRegistry = new AdapterRegistry([new ShapedPolicyAdapter()]);
    await checker.check({ origin: "https://allbirds.com", registry: shapedRegistry });
    await checker.check({ origin: "https://allbirds.com", registry: shapedRegistry });
    expect(calls.get("https://allbirds.com")).toBe(2);
  });

  it("never shares a report computed while the policy reader timed out", async () => {
    let hang = true;
    class SlowPolicyAdapter extends FixtureShopifyAdapter {
      override async getStorePolicies(origin: string) {
        if (hang) return new Promise<StorePoliciesResult>(() => undefined);
        return super.getStorePolicies(origin, { topic: "all" });
      }
    }
    const calls = new Map<string, number>();
    const fetcher = createTrustFixtureFetcher({ calls });
    const checker = new StoreTrustChecker({
      fetcher,
      pageTimeoutMs: 50,
      warningLists: new WarningListProvider({ fetcher, downloadTimeoutMs: 1000 })
    });
    const slowRegistry = new AdapterRegistry([new SlowPolicyAdapter()]);
    await checker.check({ origin: "https://allbirds.com", registry: slowRegistry });
    hang = false;
    await checker.check({ origin: "https://allbirds.com", registry: slowRegistry });
    expect(calls.get("https://allbirds.com")).toBe(2);
  });

  it("never reuses a report when the platform has no policy reader", async () => {
    class NoPolicyAdapter extends FixtureShopifyAdapter {
      override getStorePolicies = undefined as unknown as FixtureShopifyAdapter["getStorePolicies"];
    }
    const calls = new Map<string, number>();
    const checker = makeChecker({ calls });
    const noPolicyRegistry = new AdapterRegistry([new NoPolicyAdapter()]);
    await checker.check({ origin: "https://allbirds.com", registry: noPolicyRegistry });
    await checker.check({ origin: "https://allbirds.com", registry: noPolicyRegistry });
    expect(calls.get("https://allbirds.com")).toBe(2);
  });

  it("never reuses a report when the market feed answers only with notices", async () => {
    const calls = new Map<string, number>();
    const checker = makeChecker({ calls });
    const noticeFeed = {
      isConfigured: () => true,
      search: async () => ({
        provider: "awin",
        configured: true,
        currency: "EUR",
        merchants_searched: [],
        products: [],
        notices: ["Feed download failed: HTTP 503"],
        affiliate_disclosure: false
      })
    } as unknown as Parameters<StoreTrustChecker["check"]>[0]["affiliateFeed"];
    const input = {
      origin: "https://allbirds.com",
      productUrl: "https://allbirds.com/products/mens-wool-runner",
      registry,
      affiliateFeed: noticeFeed
    };
    await checker.check(input);
    await checker.check(input);
    expect(calls.get("https://allbirds.com")).toBe(2);
  });

  it("never reuses a report when the market feed fails", async () => {
    const calls = new Map<string, number>();
    const fetcher = createTrustFixtureFetcher({ calls });
    const checker = makeChecker({ fetcher });
    const failingFeed = {
      isConfigured: () => true,
      search: async () => {
        throw new Error("feed timeout");
      }
    } as unknown as Parameters<StoreTrustChecker["check"]>[0]["affiliateFeed"];
    const productUrl = "https://allbirds.com/products/mens-wool-runner";
    const input = { origin: "https://allbirds.com", productUrl, registry, affiliateFeed: failingFeed };
    await checker.check(input);
    await checker.check(input);
    expect(calls.get("https://allbirds.com")).toBe(2);
  });

  it("treats a challenge page on the homepage as insufficient data", async () => {
    const base = createTrustFixtureFetcher();
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url === "https://allbirds.com") {
        return fixtureResponse(url, "<html><head><title>Attention Required!</title></head><body></body></html>");
      }
      return base(url, init);
    };
    const report = await makeChecker({ fetcher }).check({ origin: "https://allbirds.com", registry });
    expect(report.warning_signal_score).toBeNull();
  });

  it("does not cache a report without storefront data", async () => {
    const calls = new Map<string, number>();
    const base = createTrustFixtureFetcher({ calls });
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url === "https://allbirds.com") {
        calls.set(url, (calls.get(url) ?? 0) + 1);
        throw new Error("ECONNRESET");
      }
      return base(url, init);
    };
    const checker = makeChecker({ fetcher });
    const first = await checker.check({ origin: "https://allbirds.com", registry });
    expect(first.warning_signal_score).toBeNull();
    await checker.check({ origin: "https://allbirds.com", registry });
    expect(calls.get("https://allbirds.com")).toBe(2);
  });

  it("refreshes a feed after its refresh interval and drops data older than maxStale", async () => {
    let t = Date.parse("2026-12-01T00:00:00Z");
    const calls = new Map<string, number>();
    let failFeeds = false;
    const ok = createTrustFixtureFetcher({ now: () => t, calls });
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (failFeeds && WARNING_LISTS.some((l) => l.feedUrl === url)) throw new Error("ECONNRESET");
      return ok(url, init);
    };
    const provider = new WarningListProvider({ fetcher, now: () => t, retryBackoffMs: 0 });
    expect((await provider.lookup(FIXTURE_LISTED_FAKE_DOMAIN, 1000))[0]?.listed).toBe(true);
    t += 31 * 60 * 1000;
    await provider.lookup("x.example", 1000);
    await new Promise((resolve) => setTimeout(resolve, 20)); // let the background refresh settle
    const certUrl = WARNING_LISTS[0]!.feedUrl;
    expect(calls.get(certUrl)).toBe(2);
    failFeeds = true;
    t += 7 * 60 * 60 * 1000; // beyond the 6h maxStale of CERT Polska
    const stale = await provider.lookup(FIXTURE_LISTED_FAKE_DOMAIN, 1000);
    expect(stale[0]).toMatchObject({ status: "unavailable", listed: false });
    expect(stale[0]?.error).toMatch(/ECONNRESET/);
  });

  it("answers within the wait budget when a feed hangs and re-checks soon", async () => {
    const started = Date.now();
    const checker = makeChecker({ feedBehavior: "hang", warningListWaitMs: 150 });
    const report = await checker.check({ origin: `https://${FIXTURE_LISTED_FAKE_DOMAIN}`, registry });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(report.warning_lists.every((l) => l.status === "unavailable")).toBe(true);
    expect(report.summary).toContain(
      "Not all checks could be completed: the CERT Polska Warning List and the Phishing.Database (active phishing domains) could not be checked."
    );
    // Without a list hit the shop is scored on its own signals only.
    expect(report.third_party_list_hits).toBe(0);
    expect(report.warning_signal_score).toBeGreaterThanOrEqual(50);
  });

  it("backs off after a failed feed download instead of hammering the source", async () => {
    const calls = new Map<string, number>();
    const fetcher = createTrustFixtureFetcher({ calls, feedBehavior: "fail" });
    const provider = new WarningListProvider({ fetcher });
    await provider.lookup("a.example", 500);
    await provider.lookup("b.example", 500);
    expect(calls.get(WARNING_LISTS[0]!.feedUrl)).toBe(1);
  });

  it("flags TLS certificate failures", async () => {
    const base = createTrustFixtureFetcher();
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url === "https://allbirds.com") {
        throw Object.assign(new TypeError("fetch failed"), { cause: { code: "CERT_HAS_EXPIRED" } });
      }
      return base(url, init);
    };
    const report = await makeChecker({ fetcher }).check({ origin: "https://allbirds.com", registry });
    expect(signal(report, "tls")).toMatchObject({ status: "warning", severity: "high", points: 20 });
    expect(report.warning_signal_score).toBe(20);
  });

  it("flags extreme discounts on a product page", async () => {
    const stubRegistry = {
      resolveAdapter: async () => ({
        platform: "jsonld",
        getProduct: async () => ({
          store_origin: "https://allbirds.com",
          currency: "EUR",
          product: {
            title: "Sneaker",
            ean: null,
            gtin: null,
            variants: [
              {
                price: { amount: 29, currency: "EUR", formatted: "29 EUR" },
                compare_at_price: { amount: 149, currency: "EUR", formatted: "149 EUR" },
                discount_percent: 80
              }
            ]
          }
        })
      })
    } as unknown as AdapterRegistry;
    const report = await makeChecker().check({
      origin: "https://allbirds.com",
      productUrl: "https://allbirds.com/products/sneaker",
      registry: stubRegistry
    });
    expect(signal(report, "discount")).toMatchObject({ status: "warning", severity: "medium", points: 8 });
    expect(report.warning_signal_score).toBe(8);
  });
});

describe("StoreTrustChecker fairness and price comparison", () => {
  const productRegistry = (price: number) =>
    ({
      resolveAdapter: async () => ({
        platform: "jsonld",
        getProduct: async () => ({
          store_origin: "https://allbirds.com",
          currency: "EUR",
          product: {
            title: "Sneaker",
            ean: "4006381333931",
            gtin: null,
            variants: [{ price: { amount: price, currency: "EUR", formatted: `${price} EUR` }, discount_percent: 0 }]
          }
        })
      })
    }) as unknown as AdapterRegistry;
  const feedWith = (prices: number[]) =>
    ({
      isConfigured: () => true,
      search: async () => ({
        provider: "awin",
        configured: true,
        currency: "EUR",
        merchants_searched: [],
        products: prices.map((amount, i) => ({
          price: { amount, currency: "EUR" },
          product_url: `https://other-${i}.example/p`,
          merchant_url: `https://other-${i}.example`
        })),
        notices: [],
        affiliate_disclosure: false
      })
    }) as unknown as Parameters<StoreTrustChecker["check"]>[0]["affiliateFeed"];

  it("compares the price only with at least three other offers", async () => {
    const input = (prices: number[]) => ({
      origin: "https://allbirds.com",
      productUrl: "https://allbirds.com/products/sneaker",
      registry: productRegistry(20),
      affiliateFeed: feedWith(prices)
    });
    const two = await makeChecker().check(input([100, 110]));
    expect(signal(two, "market_price")).toMatchObject({ status: "unknown", label: "Price not compared with other offers" });
    const three = await makeChecker().check(input([100, 110, 120]));
    expect(signal(three, "market_price")).toMatchObject({
      status: "warning",
      severity: "high",
      label: "Price far below other offers"
    });
  });

  it("never lets the curated-directory entry change the score", async () => {
    const lookups: string[] = [];
    const curated = { getByDomain: (d: string) => (lookups.push(d), { name: "Neuer Laden" }) };
    const none = { getByDomain: () => null };
    const origin = `https://${FIXTURE_BORDERLINE_DOMAIN}`;
    const withEntry = await new StoreTrustChecker({
      fetcher: createTrustFixtureFetcher(),
      directory: curated as unknown as StoreDirectoryRegistry
    }).check({ origin, registry });
    const without = await new StoreTrustChecker({
      fetcher: createTrustFixtureFetcher(),
      directory: none as unknown as StoreDirectoryRegistry
    }).check({ origin, registry });
    expect(lookups.length).toBe(1);
    expect(signal(withEntry, "curated_directory")).toMatchObject({ status: "info", severity: null });
    expect(signal(withEntry, "curated_directory")?.points).toBe(0);
    expect(withEntry.warning_signal_score).toBe(without.warning_signal_score);
    expect(withEntry.data_coverage).toBe(without.data_coverage);
  });
});

describe("check_store_trust MCP tool", () => {
  it("is registered read-only and returns the graded report", async () => {
    const session = await createMcpTestSession();
    try {
      const tool = session.tools.find((t) => t.name === "check_store_trust");
      expect(tool?.description).toMatch(/seriös/);
      expect(tool?.description).toMatch(/never call a shop a fake shop/);
      expect(tool?.description).toMatch(/Returns no verdict, only a warning_signal_score/);
      expect(tool?.description).not.toMatch(/on_warning_list|many_warning_signs/);
      const listed = await session.client.listTools();
      const registered = listed.tools.find((t) => t.name === "check_store_trust");
      expect(registered?.annotations).toMatchObject({
        title: "Check Store Warning Signs",
        readOnlyHint: true,
        destructiveHint: false
      });
      const res = await session.callTool("check_store_trust", { store_url: FIXTURE_LISTED_FAKE_DOMAIN });
      expect(res.isError).toBe(false);
      const payload = JSON.parse(res.text) as StoreTrustReport;
      expect(payload.third_party_list_hits).toBe(1);
      expect(payload.warning_signal_score).toBe(100);
      expect(payload.wording_rules).toMatch(/^Never call a shop a fake shop, scam, fraud or dubious/);

      const foreign = await session.callTool("check_store_trust", {
        store_url: "allbirds.com",
        product_url: "https://evil.example/products/x"
      });
      expect(foreign.isError).toBe(true);
      expect(foreign.text).toMatch(/same store/);
    } finally {
      await session.close();
    }
  });
});

describe("review findings (Gemini review, item 966)", () => {
  it("does not count instant bank transfer (Sofortüberweisung) as buyer-protected", () => {
    const methods = detectPaymentMethods("Zahlung per Sofortüberweisung oder Vorkasse");
    expect(methods).toContain("instant_bank_transfer");
    expect(methods).not.toContain("klarna");
    expect(methods.some((m) => BUYER_PROTECTED_METHODS.has(m))).toBe(false);
    expect(detectPaymentMethods("Wir akzeptieren Klarna Rechnung")).toContain("klarna");
  });

  it("does not read a refund by bank transfer as prepayment", () => {
    expect(detectPaymentMethods("Die Rückerstattung erfolgt per Überweisung auf dein Konto.")).not.toContain("prepayment");
    expect(detectPaymentMethods("Zahlung per Überweisung im Voraus")).toContain("prepayment");
  });

  it.each([
    "Muster Handels GmbH\nGraben 14\n1010 Wien",
    "Muster GmbH, Zeil 42, 60313 Frankfurt am Main",
    "Anna Beispiel\nAm Bahnhof 3\n04109 Leipzig",
    "Beispiel KG\nIm Gewerbepark 12\nA-4020 Linz"
  ])("recognises a DACH street address without suffix: %s", (text) => {
    expect(analyzeImprint(text).has_postal_address).toBe(true);
  });

  it("stays linear on long word runs before a postcode", () => {
    const hostile = `${"Ab ".repeat(6000)}1 12345 Berlin`;
    const started = Date.now();
    analyzeImprint(hostile);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("finds footer legal links behind more than 600 menu links and prefers them", () => {
    const menu = Array.from({ length: 900 }, (_, i) => `<a href="/products/p${i}">Product ${i}</a>`).join("");
    const html = `<nav><a href="/kontaktlinsen">Kontaktlinsen</a>${menu}</nav><footer><a href="/pages/impressum">Impressum</a><a href="/pages/kontakt">Kontakt</a><a href="/agb">AGB</a></footer>`;
    const links = findLegalLinks(html, "https://shop.example");
    expect(links.get("imprint")?.url).toBe("https://shop.example/pages/impressum");
    expect(links.get("contact")?.url).toBe("https://shop.example/pages/kontakt");
    expect(links.get("terms")?.url).toBe("https://shop.example/agb");
  });

  it("finds legal links that a JavaScript footer keeps in inline JSON", () => {
    const html = `<footer id="f"></footer><script>window.cfg={'bottomLinkUrl.1':'\\/agb\\/','bottomLinkUrl.4':'\\/impressum\\/',"privacy":"/datenschutz/","ext":"https://other.example/impressum"};</script>`;
    const links = findLegalLinks(html, "https://www.shop.example");
    expect(links.get("imprint")?.url).toBe("https://www.shop.example/impressum/");
    expect(links.get("terms")?.url).toBe("https://www.shop.example/agb/");
    expect(links.get("privacy")?.url).toBe("https://www.shop.example/datenschutz/");
    const started = Date.now();
    findLegalLinks(`"/${"ab/".repeat(300_000)}`, "https://x.example");
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("splits ISP mailboxes from consumer free-mail", () => {
    expect(isIspMailAddress("office@aon.at")).toBe(true);
    expect(isFreemailAddress("office@aon.at")).toBe(false);
    expect(isFreemailAddress("shop@gmail.com")).toBe(true);
  });

  it("does not let a third-party address in the imprint hide a free-mail-only contact", async () => {
    const base = createTrustFixtureFetcher();
    const imprint = `<html><body><h1>Impressum</h1><p>Anna Beispiel<br>Töpferweg 3<br>04109 Leipzig</p>
<p>E-Mail: neuer.laden@gmx.de</p><p>Datenschutzbeauftragter: dsb@datenschutz-kanzlei.de</p></body></html>`;
    const fetcher = async (url: string, init: SafeFetchOptions) =>
      url === `https://${FIXTURE_BORDERLINE_DOMAIN}/impressum` ? fixtureResponse(url, imprint) : base(url, init);
    const report = await makeChecker({ fetcher }).check({ origin: `https://${FIXTURE_BORDERLINE_DOMAIN}`, registry });
    expect(signal(report, "contact_email")).toMatchObject({ status: "warning", points: SIGNAL_POINTS.freemail_only });
  });

  it("resolves legal links against the redirect target and reports a redirect to another domain", async () => {
    const base = createTrustFixtureFetcher();
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url === "https://old-brand.example") {
        const res = await base("https://allbirds.com", init);
        return { ...res, url: "https://allbirds.com/" };
      }
      return base(url, init);
    };
    const report = await makeChecker({ fetcher }).check({ origin: "https://old-brand.example", registry });
    expect(signal(report, "redirect")).toMatchObject({ status: "warning", points: SIGNAL_POINTS.redirect_other_domain });
    expect(signal(report, "imprint")).toMatchObject({ status: "ok", source: "https://allbirds.com/pages/imprint" });
  });

  it("flags a domain that mixes Latin and Cyrillic letters, but not an umlaut domain", async () => {
    const homograph = domainToASCII("pаypal-shop.com"); // Cyrillic "а"
    const mixed = await makeChecker().check({ origin: `https://${homograph}`, registry });
    expect(signal(mixed, "domain_name")).toMatchObject({ status: "warning", points: SIGNAL_POINTS.mixed_script_domain });
    const umlaut = await makeChecker().check({ origin: `https://${domainToASCII("schöner-laden.de")}`, registry });
    expect(signal(umlaut, "domain_name")).toMatchObject({ status: "info", points: 0 });
  });

  it("treats a missing domain age for .at as lower coverage, not as a warning sign", async () => {
    const base = createTrustFixtureFetcher();
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      const parsed = new URL(url);
      if (parsed.hostname === "fixture-laden.at") {
        const target = new URL(parsed.pathname + parsed.search, "https://allbirds.com").toString();
        return base(target, init).then((r) => ({
          ...r,
          url: new URL(new URL(r.url).pathname, "https://fixture-laden.at").toString()
        }));
      }
      return base(url, init);
    };
    const report = await makeChecker({ fetcher }).check({ origin: "https://fixture-laden.at", registry });
    expect(signal(report, "domain_age")).toMatchObject({ status: "unknown", points: 0 });
    expect(signal(report, "domain_age")?.fact).toMatch(/\.de and \.at registries offer no public RDAP service/);
    expect(report.summary).toContain("Not all checks could be completed: the domain age could not be checked.");
    expect(report.data_coverage).toBeLessThan(1);
    expect(report.warning_signal_score).not.toBeNull();
  });

  it("says 'no further warning signs' only after a list entry, otherwise 'no warning signs'", async () => {
    const base = createTrustFixtureFetcher();
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      const parsed = new URL(url);
      if (parsed.hostname === FIXTURE_PHISHING_DOMAIN) {
        const res = await base(new URL(parsed.pathname, "https://allbirds.com").toString(), init);
        return { ...res, url: new URL(new URL(res.url).pathname, `https://${FIXTURE_PHISHING_DOMAIN}`).toString() };
      }
      return base(url, init);
    };
    const report = await makeChecker({ fetcher }).check({ origin: `https://${FIXTURE_PHISHING_DOMAIN}`, registry });
    expect(report.third_party_list_hits).toBe(1);
    expect(report.summary).toContain("The automatic check found no further warning signs.");
  });

  it("caps the score at 100 and adds 20 per further list", () => {
    expect(SIGNAL_POINTS.list_hit_first + SIGNAL_POINTS.list_hit_extra).toBe(75);
  });

  it("compares prices against other hosts only, with a true median", async () => {
    const productRegistry = {
      resolveAdapter: async () => ({
        platform: "jsonld",
        getProduct: async () => ({
          store_origin: "https://shop.de",
          currency: "EUR",
          product: {
            title: "Sneaker",
            ean: "4006381333931",
            gtin: null,
            variants: [{ price: { amount: 45, currency: "EUR", formatted: "45 EUR" }, discount_percent: 0 }]
          }
        })
      })
    } as unknown as AdapterRegistry;
    const feed = {
      isConfigured: () => true,
      search: async () => ({
        provider: "awin",
        configured: true,
        currency: "EUR",
        merchants_searched: [],
        products: [
          { price: { amount: 80, currency: "EUR" }, product_url: "https://myshop.de/p", merchant_url: "https://myshop.de" },
          { price: { amount: 100, currency: "EUR" }, product_url: "https://a.example/p", merchant_url: "https://a.example" },
          { price: { amount: 120, currency: "EUR" }, product_url: "https://b.example/p", merchant_url: "https://b.example" },
          { price: { amount: 90, currency: "EUR" }, product_url: "https://www.shop.de/p", merchant_url: "https://www.shop.de" }
        ],
        notices: [],
        affiliate_disclosure: false
      })
    } as unknown as Parameters<StoreTrustChecker["check"]>[0]["affiliateFeed"];
    const report = await makeChecker().check({
      origin: "https://shop.de",
      productUrl: "https://shop.de/products/sneaker",
      registry: productRegistry,
      affiliateFeed: feed
    });
    // Offers: myshop.de 80 (other merchant, kept), 100, 120; shop.de's own offer is dropped. Median 100.
    expect(signal(report, "market_price")?.fact).toContain("median of 3 other offers (100)");
  });

  it("reads configured extra lists, including CSV feeds, and is off by default", () => {
    expect(parseExtraWarningLists(undefined)).toEqual([]);
    const lists = parseExtraWarningLists(
      JSON.stringify([
        {
          id: "licensed_at",
          name: "Licensed AT list",
          publisher: "Example publisher",
          coverage: "fake shops reported in Austria",
          feedUrl: "https://lists.example/at.csv",
          infoUrl: "https://lists.example/",
          termsUrl: "https://lists.example/contract",
          format: "csv",
          csvColumn: 1
        },
        { id: "cert_polska", name: "dup", publisher: "x", coverage: "x", feedUrl: "https://x", infoUrl: "https://x", termsUrl: "https://x" },
        { id: "no_terms", name: "x", publisher: "x", coverage: "x", feedUrl: "https://x", infoUrl: "https://x" }
      ])
    );
    expect(lists.map((l) => l.id)).toEqual(["licensed_at"]);
    expect(normalizeCsvDomain('2026-12-01,"https://fake-laden.example/shop",AT', 1)).toBe("fake-laden.example");
    expect(normalizeCsvDomain("2026-12-01\tfake-laden.example", 1)).toBe("fake-laden.example");
  });
});
