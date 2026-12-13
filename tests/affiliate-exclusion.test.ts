import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { resolveSecondhandMarketplace, SecondhandMarketplaceAdapter } from "../src/adapters/secondhand/index.js";
import { ShopifyAdapter } from "../src/adapters/shopify/adapter.js";
import { ShopifyClient } from "../src/adapters/shopify/client.js";
import {
  applyAttribution,
  isSafeHttpsTarget,
  loadAttributionConfig,
  neutralizeAffiliateUrl
} from "../src/attribution/links.js";
import { createShopcartMcpServer } from "../src/mcp/create-server.js";
import { isEbayHost, isExcludedHost } from "../src/security/excluded-hosts.js";
import { normalizeStoreOrigin, safeFetch, SsrfError, validateExternalUrl } from "../src/security/ssrf.js";

/** Attempts recorded by tests/setup/network-guard.ts (default-deny harness). */
function blockedAttempts(): string[] {
  return (globalThis as Record<string, unknown>).__shopcartBlockedNetworkAttempts as string[];
}

afterEach(() => {
  expect(blockedAttempts()).toEqual([]);
});

const cfg = loadAttributionConfig({});
const wrap = (target: string) => `https://www.awin1.com/cread.php?awinmid=1&awinaffid=2&ued=${encodeURIComponent(target)}`;

describe("Finding 1: every unwrapped and final target must be a safe HTTPS URL", () => {
  it("drops wrappers whose destination is not a safe HTTPS URL, at any depth", () => {
    for (const unsafe of [
      "http://shop.example/p/1",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "https://127.0.0.1/p",
      "https://[::1]/p",
      "https://user:pw@shop.example/p",
      "https://shop.example:8443/p",
      "https://localhost/p",
      "//shop.example/p",
      "ftp://shop.example/p"
    ]) {
      expect(neutralizeAffiliateUrl(wrap(unsafe)), unsafe).toBeNull();
      // nested: safe outer wrapper -> unsafe inner destination
      const nested = `https://redirect.viglink.com/?u=${encodeURIComponent(wrap(unsafe))}`;
      expect(neutralizeAffiliateUrl(nested), `nested ${unsafe}`).toBeNull();
      expect(applyAttribution(wrap(unsafe), cfg).url, unsafe).toBe("");
    }
    // A safe destination is still unwrapped.
    expect(neutralizeAffiliateUrl(wrap("https://shop.example/p/1"))).toBe("https://shop.example/p/1");
  });

  it("never emits an active non-HTTPS or otherwise unsafe final URL", () => {
    for (const unsafe of [
      "http://shop.example/p/1",
      "javascript:alert(1)",
      "https://127.0.0.1/cart",
      "https://user:pw@shop.example/cart",
      "https://metadata.google.internal/x",
      "not a url",
      ""
    ]) {
      expect(applyAttribution(unsafe, cfg), unsafe).toEqual({ url: "", utm_applied: false });
    }
    expect(isSafeHttpsTarget("https://shop.example/p")).toBe(true);
    expect(isSafeHttpsTarget("http://shop.example/p")).toBe(false);
  });

  it("drops nested URLs in parameters when they are eBay or unresolvable, keeps other params", () => {
    const out = neutralizeAffiliateUrl(
      `https://shop.example/r?a=1&to=${encodeURIComponent("https://www.ebay.de/itm/1")}&b=${encodeURIComponent("https://bit.ly/x")}`
    );
    expect(out).toBe("https://shop.example/r?a=1");
  });
});

describe("Finding 2: eBay (all country and short domains) is excluded before any network activity", () => {
  const ebayHosts = [
    "ebay.de",
    "www.ebay.de",
    "m.ebay.at",
    "www.ebay.ch",
    "www.ebay.co.uk",
    "www.ebay.com",
    "www.ebay.com.au",
    "befr.ebay.be",
    "ebay.to",
    "ebay.us",
    "rover.ebay.com",
    "i.ebayimg.com",
    "ir.ebaystatic.com",
    "ebay-kleinanzeigen.de",
    "www.ebay-kleinanzeigen.de"
  ];

  it("classifies eBay hosts and leaves neutral marketplaces alone", () => {
    for (const h of ebayHosts) expect(isEbayHost(h), h).toBe(true);
    for (const h of ["kleinanzeigen.de", "www.kleinanzeigen.de", "willhaben.at", "snocks.com", "www.amazon.de"]) {
      expect(isEbayHost(h), h).toBe(false);
      expect(isExcludedHost(h), h).toBe(false);
    }
  });

  it("rejects eBay, affiliate redirect and short-link hosts in store_url and in every fetch hop validation", async () => {
    for (const h of [...ebayHosts, "www.awin1.com", "redirect.viglink.com", "bit.ly", "amzn.to", "a.co"]) {
      expect(() => normalizeStoreOrigin(h), h).toThrow(SsrfError);
      expect(() => validateExternalUrl(`https://${h}/x`), h).toThrow(/Unsupported host/);
    }
    // safeFetch refuses before DNS or any socket (validateExternalUrl also guards each redirect hop).
    let lookups = 0;
    await expect(
      safeFetch("https://www.ebay.de/", {
        lookupFn: async () => {
          lookups += 1;
          return [{ address: "127.0.0.1", family: 4 }];
        }
      })
    ).rejects.toThrow(/Unsupported host/);
    expect(lookups).toBe(0);
    expect(normalizeStoreOrigin("kleinanzeigen.de")).toBe("https://kleinanzeigen.de");
  });

  it("keeps Kleinanzeigen working without the legacy ebay-kleinanzeigen alias", async () => {
    expect(resolveSecondhandMarketplace("kleinanzeigen.de")?.id).toBe("kleinanzeigen_de");
    expect(resolveSecondhandMarketplace("ebay-kleinanzeigen.de")).toBeNull();
    const adapter = new SecondhandMarketplaceAdapter();
    expect((await adapter.detect("https://www.kleinanzeigen.de"))?.origin).toBe("https://www.kleinanzeigen.de");
    expect(await adapter.detect("https://www.ebay-kleinanzeigen.de")).toBeNull();
  });

  it("MCP tools reject eBay store URLs with url_blocked and zero adapter fetches", async () => {
    const fetched: string[] = [];
    const shopify = new ShopifyAdapter(
      new ShopifyClient(async (url) => {
        fetched.push(url);
        throw new Error("no fetch expected");
      })
    );
    const server = createShopcartMcpServer({
      registry: new AdapterRegistry([new SecondhandMarketplaceAdapter(), shopify]),
      attribution: cfg
    });
    const client = new Client({ name: "exclusion-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const calls: Array<[string, Record<string, unknown>]> = [
        ["inspect_store", { store_url: "ebay.de" }],
        ["search_products", { store_url: "https://www.ebay.co.uk", query: "iphone" }],
        ["get_product", { store_url: "ebay.com", handle_or_url: "https://www.ebay.com/itm/1" }],
        ["get_store_policies", { store_url: "ebay.at" }],
        ["list_collections", { store_url: "ebay.ch" }],
        ["find_store_discounts", { store_url: "ebay.to" }],
        ["check_store_trust", { store_url: "ebay.us" }],
        ["create_cart_link", { store_url: "ebay-kleinanzeigen.de", items: [{ variant_id: "1", quantity: 1 }] }]
      ];
      for (const [name, args] of calls) {
        const res = await client.callTool({ name, arguments: args });
        expect(res.isError, name).toBe(true);
        const payload = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
        expect(payload.error, name).toBe("url_blocked");
      }
    } finally {
      await client.close();
      await server.close();
    }
    expect(fetched).toEqual([]);
  });
});

describe("Finding 3: amzn.com, obidos paths, a.co, ebay.to and bit.ly", () => {
  it("removes Amazon Associates IDs from amzn.com, obidos paths and ref=as_ segments", () => {
    expect(neutralizeAffiliateUrl("https://amzn.com/dp/B08N5WRWNW?tag=legacytag-20&psc=1")).toBe(
      "https://amzn.com/dp/B08N5WRWNW?psc=1"
    );
    expect(neutralizeAffiliateUrl("https://www.amazon.com/exec/obidos/ASIN/B08N5WRWNW/legacytag-20")).toBe(
      "https://www.amazon.com/dp/B08N5WRWNW"
    );
    expect(neutralizeAffiliateUrl("https://www.amazon.de/exec/obidos/tg/detail/-/B08N5WRWNW/legacytag-21")).toBe(
      "https://www.amazon.de/dp/B08N5WRWNW"
    );
    expect(neutralizeAffiliateUrl("https://www.amazon.com/o/ASIN/B08N5WRWNW/legacytag-20")).toBe(
      "https://www.amazon.com/dp/B08N5WRWNW"
    );
    expect(
      neutralizeAffiliateUrl("https://www.amazon.com/exec/obidos/redirect?tag=legacytag-20&path=tg/browse")
    ).toBeNull();
    expect(
      neutralizeAffiliateUrl("https://www.amazon.de/dp/B08N5WRWNW/ref=as_li_ss_tl?tag=legacytag-21&psc=1")
    ).toBe("https://www.amazon.de/dp/B08N5WRWNW?psc=1");
    const out = applyAttribution("https://www.amazon.com/exec/obidos/ASIN/B08N5WRWNW/legacytag-20", cfg).url;
    expect(out).not.toContain("legacytag");
    expect(new URL(out).pathname).toBe("/dp/B08N5WRWNW");
  });

  it("drops opaque short links (a.co, amzn.to, ebay.to, bit.ly, …)", () => {
    for (const u of [
      "https://a.co/d/abc123",
      "https://amzn.to/3legacy",
      "https://amzn.eu/d/abc",
      "https://ebay.to/3abc",
      "https://ebay.us/abc",
      "https://bit.ly/3abc",
      "https://www.bit.ly/3abc",
      "https://tinyurl.com/abc",
      "https://t.co/abc"
    ]) {
      expect(neutralizeAffiliateUrl(u), u).toBeNull();
      expect(applyAttribution(u, cfg).url, u).toBe("");
    }
  });

  it("does not damage normal product links", () => {
    for (const u of [
      "https://www.amazon.de/dp/B08N5WRWNW/ref=sr_1_1?keywords=kopfhoerer&psc=1",
      "https://www.amazon.de/Sony-Kopfhoerer/dp/B09XS7JWHH",
      "https://amzn.com/dp/B08N5WRWNW",
      "https://shop.example/o/ASIN/B08N5WRWNW/sale",
      "https://shop.example/exec/obidos/page?tag=sale",
      "https://snocks.com/products/sneaker-socken?variant=1&tag=x&ref=nav",
      "https://www.kleinanzeigen.de/s-anzeige/fahrrad/123",
      "https://shop.co/products/a"
    ]) {
      expect(neutralizeAffiliateUrl(u), u).toBe(u);
    }
  });
});
