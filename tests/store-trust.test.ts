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
import { StoreTrustChecker, type StoreTrustReport } from "../src/trust/check-store-trust.js";
import type { StoreDirectoryRegistry } from "../src/stores/directory.js";
import {
  analyzeImprint,
  detectPaymentMethods,
  detectTemplatePlaceholders,
  extractEmails,
  findLegalLinks,
  isFreemailAddress
} from "../src/trust/page-signals.js";
import { extractRegistrationDate, parseBootstrap, RdapClient, registrableDomain } from "../src/trust/rdap.js";
import {
  matchCandidates,
  normalizeListDomain,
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
    expect(report.verdict).toBe("on_warning_list");
    expect(report.verdict_label).toBe("Listed on a public warning list");
    expect(report.summary).toBe(
      "Listed on the CERT Polska Warning List (dangerous websites such as fake shops, fake payment pages and phishing). We advise against paying at this shop."
    );
    const hit = signal(report, "warning_list:cert_polska");
    expect(hit).toMatchObject({ status: "warning", severity: "high" });
    expect(hit?.source).toContain("https://cert.pl/en/warning-list/");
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
    expect(report.verdict).toBe("no_warning_signs");
    expect(report.warning_score).toBe(0);
    expect(report.warning_lists.every((l) => l.status === "checked" && !l.listed)).toBe(true);
    expect(signal(report, "imprint")?.status).toBe("ok");
    expect(signal(report, "payment_methods")?.status).toBe("ok");
    expect(signal(report, "domain_age")).toMatchObject({ status: "ok" });
    expect(signal(report, "contact_email")?.status).toBe("ok");
    expect(report.summary).not.toMatch(/fake/i);
  });

  it("does not raise a warning verdict from minor gaps alone", async () => {
    const base = createTrustFixtureFetcher();
    const minimalHome = `<!doctype html><html lang="en"><body><h1>Shoes</h1>
<a href="/policies/refund-policy">Returns</a><p>We accept Visa and PayPal.</p>
<p>Contact: help@allbirds.com</p></body></html>`;
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url === "https://allbirds.com") return fixtureResponse(url, minimalHome);
      return base(url, init);
    };
    const report = await makeChecker({ fetcher }).check({ origin: "https://allbirds.com", registry });
    expect(signal(report, "imprint")).toMatchObject({ status: "warning", severity: "low" });
    expect(report.warning_score).toBeGreaterThanOrEqual(2);
    expect(report.verdict).toBe("no_warning_signs");
  });

  it("grades a young shop with freemail contact as caution, never as fake", async () => {
    const report = await makeChecker().check({ origin: `https://${FIXTURE_BORDERLINE_DOMAIN}`, registry });
    expect(report.verdict).toBe("caution");
    expect(signal(report, "domain_age")).toMatchObject({ status: "warning", severity: "low" });
    expect(signal(report, "contact_email")).toMatchObject({ status: "warning", severity: "medium" });
    expect(signal(report, "imprint")?.status).toBe("ok");
    expect(signal(report, "payment_methods")?.status).toBe("ok");
    expect(JSON.stringify(report.summary)).not.toMatch(/fake/i);
  });

  it("matches a host whose registrable domain is listed", async () => {
    const report = await makeChecker().check({ origin: `https://secure.${FIXTURE_PHISHING_DOMAIN}`, registry });
    expect(report.verdict).toBe("on_warning_list");
    expect(report.summary).toContain("(domains actively used for phishing)");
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
    expect(report.verdict).not.toBe("on_warning_list");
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
    expect(again.verdict).toBe("no_warning_signs");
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

  it("reports a 404 legal page as missing and recomputes the next report", async () => {
    const calls = new Map<string, number>();
    const base = createTrustFixtureFetcher({ calls });
    const fetcher = async (url: string, init: SafeFetchOptions) => {
      if (url === "https://allbirds.com/pages/imprint") return fixtureResponse(url, "<html>Not found</html>", 404);
      return base(url, init);
    };
    const checker = makeChecker({ fetcher });
    const first = await checker.check({ origin: "https://allbirds.com", registry });
    expect(signal(first, "imprint")).toMatchObject({ status: "unknown" });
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
    expect(report.verdict).toBe("insufficient_data");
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
    expect(first.verdict).toBe("insufficient_data");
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
    // Without a list hit the shop is graded on its own signals only — never "on_warning_list".
    expect(report.verdict).toBe("many_warning_signs");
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
    expect(signal(report, "tls")).toMatchObject({ status: "warning", severity: "high" });
    expect(report.verdict).toBe("caution");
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
    expect(signal(report, "discount")).toMatchObject({ status: "warning", severity: "medium" });
    expect(report.verdict).toBe("caution");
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

  it("never lets the curated-directory entry change the verdict or the score", async () => {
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
    expect(withEntry.verdict).toBe(without.verdict);
    expect(withEntry.warning_score).toBe(without.warning_score);
  });
});

describe("check_store_trust MCP tool", () => {
  it("is registered read-only and returns the graded report", async () => {
    const session = await createMcpTestSession();
    try {
      const tool = session.tools.find((t) => t.name === "check_store_trust");
      expect(tool?.description).toMatch(/seriös/);
      expect(tool?.description).toMatch(/Never call a shop a fake shop/);
      const listed = await session.client.listTools();
      const registered = listed.tools.find((t) => t.name === "check_store_trust");
      expect(registered?.annotations).toMatchObject({
        title: "Check Store Trust (Warning Signs)",
        readOnlyHint: true,
        destructiveHint: false
      });
      const res = await session.callTool("check_store_trust", { store_url: FIXTURE_LISTED_FAKE_DOMAIN });
      expect(res.isError).toBe(false);
      const payload = JSON.parse(res.text) as StoreTrustReport;
      expect(payload.verdict).toBe("on_warning_list");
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
