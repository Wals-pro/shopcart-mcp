import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { loadAttributionConfig } from "../src/attribution/links.js";
import {
  buildComparisonLinks,
  buildDealSearchLinks,
  normalizeEan,
  toToppreiseSlug
} from "../src/comparison/deep-links.js";
import { loadConfig } from "../src/config.js";
import { createShopcartMcpServer } from "../src/mcp/create-server.js";
import { findGeminiSchemaViolations } from "../src/mcp/schema-sanitize.js";
import { SHELL_SAFE_HTTPS_URL_RE } from "../src/security/identifiers.js";
import type { SafeFetchOptions, SafeFetchResponse } from "../src/security/ssrf.js";

function makeResponse(
  url: string,
  body: string | Buffer,
  status = 200,
  contentType = "application/json; charset=utf-8"
): SafeFetchResponse {
  const bodyBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  return {
    status,
    url,
    contentType,
    headers: { "content-type": contentType },
    bodyBuffer,
    bodyText: Buffer.isBuffer(body) ? body.toString("utf8") : body
  };
}

describe("Deterministic Deep-Link Module (src/comparison/deep-links.ts)", () => {
  it("normalizes and validates 8-14 digit EAN/GTIN barcodes", () => {
    expect(normalizeEan("4548736132580")).toBe("4548736132580");
    expect(normalizeEan("4548-7361 3258-0")).toBe("4548736132580");
    expect(normalizeEan(" 12345678 ")).toBe("12345678");
    expect(normalizeEan("12345678901234")).toBe("12345678901234");

    expect(normalizeEan("1234567")).toBeNull();
    expect(normalizeEan("123456789012345")).toBeNull();
    expect(normalizeEan("454873613258X")).toBeNull();
    expect(normalizeEan("")).toBeNull();
    expect(normalizeEan(undefined)).toBeNull();
  });

  it("builds deterministic Tier-B comparison links for all 6 countries with price bounds, sorting, and EAN preference", () => {
    // AT: Geizhals AT (hloc=at&hloc=de), idealo AT, Google Shopping AT
    const at = buildComparisonLinks({
      query: "Sony WH-1000XM5",
      ean: "4548-7361-32580",
      country: "AT",
      minPrice: 200,
      maxPrice: 350,
      sortBy: "price_asc"
    });
    expect(at.match_mode).toBe("ean_exact");
    expect(at.ean).toBe("4548736132580");
    expect(at).not.toHaveProperty("affiliate_disclosure");
    expect(at.disclosure_note).toBeUndefined();
    expect(at.links.map((l) => l.provider)).toEqual([
      "geizhals_at",
      "idealo_at",
      "google_shopping_at"
    ]);

    const ghAt = new URL(at.links[0]!.url);
    expect(ghAt.origin).toBe("https://geizhals.at");
    expect(ghAt.searchParams.get("fs")).toBe("4548736132580");
    expect(ghAt.searchParams.getAll("hloc")).toEqual(["at", "de"]);
    expect(ghAt.searchParams.get("bpmin")).toBe("200");
    expect(ghAt.searchParams.get("bpmax")).toBe("350");
    expect(ghAt.searchParams.get("sort")).toBe("p");
    expect(ghAt.searchParams.get("utm_source")).toBeNull();

    const idAt = new URL(at.links[1]!.url);
    expect(idAt.origin + idAt.pathname).toBe(
      "https://www.idealo.at/preisvergleich/MainSearchProductCategory.html"
    );
    expect(idAt.searchParams.get("q")).toBe("4548736132580");
    expect(idAt.searchParams.get("minPrice")).toBe("200");
    expect(idAt.searchParams.get("maxPrice")).toBe("350");
    expect(idAt.searchParams.get("sortKey")).toBe("minPrice");

    const gsAt = new URL(at.links[2]!.url);
    expect(gsAt.origin + gsAt.pathname).toBe("https://www.google.com/search");
    expect(gsAt.searchParams.get("q")).toBe("4548736132580");
    expect(gsAt.searchParams.get("udm")).toBe("28");
    expect(gsAt.searchParams.get("tbs")).toBe("p_ord:p");
    expect(gsAt.searchParams.get("gl")).toBe("at");
    expect(gsAt.searchParams.get("hl")).toBe("de");

    // DE: Geizhals DE, idealo DE, billiger.de, Google Shopping DE with sortBy="relevance"
    const de = buildComparisonLinks({
      query: "Garmin Fenix 8",
      country: "DE",
      sortBy: "relevance"
    });
    expect(de.match_mode).toBe("keyword");
    expect(de.ean).toBeNull();
    expect(de.links.map((l) => l.provider)).toEqual([
      "geizhals_de",
      "idealo_de",
      "billiger_de",
      "google_shopping_de"
    ]);
    const ghDe = new URL(de.links[0]!.url);
    expect(ghDe.origin).toBe("https://geizhals.de");
    expect(ghDe.searchParams.getAll("hloc")).toEqual(["de"]);
    expect(ghDe.searchParams.get("sort")).toBeNull();
    expect(new URL(de.links[1]!.url).searchParams.get("sortKey")).toBeNull();
    const billiger = new URL(de.links[2]!.url);
    expect(billiger.origin + billiger.pathname).toBe("https://www.billiger.de/s");
    expect(billiger.searchParams.get("q")).toBe("Garmin Fenix 8");
    const gsDe = new URL(de.links[3]!.url);
    expect(gsDe.searchParams.get("tbs")).toBeNull();
    expect(gsDe.searchParams.get("gl")).toBe("de");
    expect(gsDe.searchParams.get("hl")).toBe("de");

    // CH: Toppreise.ch slug, Geizhals EU, Google Shopping CH
    const ch = buildComparisonLinks({
      query: "Kärcher Dampfreiniger SC 3",
      country: "CH",
      sortBy: "price_asc"
    });
    expect(toToppreiseSlug("Kärcher Dampfreiniger SC 3")).toBe("kaercher-dampfreiniger-sc-3");
    expect(ch.links.map((l) => l.provider)).toEqual([
      "toppreise_ch",
      "geizhals_eu",
      "google_shopping_ch"
    ]);
    expect(ch.links[0]!.url).toBe(
      "https://www.toppreise.ch/preisvergleich/kaercher-dampfreiniger-sc-3"
    );
    expect(new URL(ch.links[1]!.url).origin).toBe("https://geizhals.eu");
    expect(new URL(ch.links[1]!.url).searchParams.getAll("hloc")).toEqual(["eu"]);
    expect(new URL(ch.links[2]!.url).searchParams.get("gl")).toBe("ch");
    expect(new URL(ch.links[2]!.url).searchParams.get("hl")).toBe("de");

    // UK, FR, US
    const uk = buildComparisonLinks({ query: "Dyson V15", country: "UK" });
    expect(uk.links).toHaveLength(1);
    expect(new URL(uk.links[0]!.url).searchParams.get("gl")).toBe("uk");
    expect(new URL(uk.links[0]!.url).searchParams.get("hl")).toBe("en");

    const fr = buildComparisonLinks({ query: "Dyson V15", country: "FR" });
    expect(fr.links).toHaveLength(1);
    expect(new URL(fr.links[0]!.url).searchParams.get("gl")).toBe("fr");
    expect(new URL(fr.links[0]!.url).searchParams.get("hl")).toBe("fr");

    const us = buildComparisonLinks({ query: "Dyson V15", country: "US" });
    expect(us.links).toHaveLength(1);
    expect(new URL(us.links[0]!.url).searchParams.get("gl")).toBe("us");
    expect(new URL(us.links[0]!.url).searchParams.get("hl")).toBe("en");
  });

  it("builds deterministic Tier-B deal search links for all 6 regions (with and without query)", () => {
    const cases: Array<{
      region: "AT" | "DE" | "CH" | "UK" | "FR" | "US";
      withQueryUrls: string[];
      homeUrls: string[];
    }> = [
      {
        region: "AT",
        withQueryUrls: ["https://www.preisjaeger.at/search?q=Sony+XM5"],
        homeUrls: ["https://www.preisjaeger.at/"]
      },
      {
        region: "DE",
        withQueryUrls: ["https://www.mydealz.de/search?q=Sony+XM5"],
        homeUrls: ["https://www.mydealz.de/"]
      },
      {
        region: "CH",
        withQueryUrls: [
          "https://www.preisjaeger.at/search?q=Sony+XM5",
          "https://www.mydealz.de/search?q=Sony+XM5"
        ],
        homeUrls: ["https://www.preisjaeger.at/", "https://www.mydealz.de/"]
      },
      {
        region: "UK",
        withQueryUrls: ["https://www.hotukdeals.com/search?q=Sony+XM5"],
        homeUrls: ["https://www.hotukdeals.com/"]
      },
      {
        region: "FR",
        withQueryUrls: ["https://www.dealabs.com/search?q=Sony+XM5"],
        homeUrls: ["https://www.dealabs.com/"]
      },
      {
        region: "US",
        withQueryUrls: ["https://slickdeals.net/newsearch.php?q=Sony+XM5"],
        homeUrls: ["https://slickdeals.net/"]
      }
    ];

    for (const c of cases) {
      const withQ = buildDealSearchLinks({ region: c.region, query: "Sony XM5" });
      expect(withQ.links.map((l) => l.url)).toEqual(c.withQueryUrls);
      expect(withQ).not.toHaveProperty("affiliate_disclosure");
      expect(withQ.disclosure_note).toBeUndefined();

      const home = buildDealSearchLinks({ region: c.region });
      expect(home.links.map((l) => l.url)).toEqual(c.homeUrls);
      expect(home).not.toHaveProperty("affiliate_disclosure");
    }

    const ch = buildDealSearchLinks({ region: "CH", query: "OLED" });
    expect(ch.links.every((l) => l.label.includes("DACH"))).toBe(true);
  });

  it("prevents URL/shell injection in query parameters and Toppreise slugs", () => {
    const hostileQuery = `Sony $(whoami) 'test' "; <script>alert(1)</script>\u0000\u200B`;
    const de = buildComparisonLinks({ query: hostileQuery, country: "DE" });
    const ch = buildComparisonLinks({ query: hostileQuery, country: "CH" });
    const deals = buildDealSearchLinks({ query: hostileQuery, region: "DE" });

    for (const link of [...de.links, ...ch.links, ...deals.links]) {
      expect(SHELL_SAFE_HTTPS_URL_RE.test(link.url)).toBe(true);
      expect(link.url).not.toContain("<script>");
      expect(link.url).not.toContain("$(");
      expect(link.url).not.toContain("'");
      expect(link.url).not.toContain('"');
    }
  });

  it("ignores legacy Sovrn/Kelkoo/affiliate settings: loadConfig() carries no comparison monetization config", () => {
    const cfg = loadConfig({
      SOVRN_COMMERCE_DEEPLINK_TEMPLATE: "https://sovrn.co/r?k=1&u={encoded_url}",
      KELKOO_API_TOKEN: "test-kelkoo-tok"
    });
    expect(cfg).not.toHaveProperty("comparison");
    expect(cfg).not.toHaveProperty("affiliateFeed");
    expect(cfg.attribution.warnings.join("\n")).toContain("SOVRN_COMMERCE_DEEPLINK_TEMPLATE");
    expect(cfg.attribution.warnings.join("\n")).toContain("KELKOO_API_TOKEN");
    expect(cfg.attribution.warnings.join("\n")).not.toContain("test-kelkoo-tok");
    const links = buildComparisonLinks({ query: "Sony WH-1000XM5", country: "DE" });
    for (const link of links.links) {
      expect(new URL(link.url).hostname).not.toMatch(/sovrn|viglink/);
    }
  });
});

describe("MCP Tools Integration — compare_prices & find_hot_deals (Gemini schema + handlers)", () => {
  it("registers compare_prices & find_hot_deals unconditionally with 0 Gemini schema violations and handles unconfigured mode cleanly", async () => {
    const server = createShopcartMcpServer({
      attribution: loadAttributionConfig({}),
      env: { KELKOO_API_TOKEN: "secret-kelkoo-never-leak" }
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "price-comparison-test", version: "1.0.0" });
    await Promise.all([server.connect(st), client.connect(ct)]);

    // 1. Both tools present and 100% Gemini schema compliant
    const { tools } = await client.listTools();
    const compareTool = tools.find((t) => t.name === "compare_prices");
    const dealsTool = tools.find((t) => t.name === "find_hot_deals");
    expect(compareTool).toBeDefined();
    expect(dealsTool).toBeDefined();
    expect(findGeminiSchemaViolations(compareTool!.inputSchema, "compare_prices")).toEqual([]);
    expect(findGeminiSchemaViolations(dealsTool!.inputSchema, "find_hot_deals")).toEqual([]);

    // 2. compare_prices validation: rejects missing query & ean
    const missingBoth = await client.callTool({
      name: "compare_prices",
      arguments: { country: "AT" }
    });
    expect(missingBoth.isError).toBe(true);

    // 3. compare_prices validation: rejects invalid EAN and inverted price bounds
    const badEan = await client.callTool({
      name: "compare_prices",
      arguments: { ean: "not-a-valid-ean" }
    });
    expect(badEan.isError).toBe(true);

    const badBounds = await client.callTool({
      name: "compare_prices",
      arguments: { query: "Sony XM5", min_price: 500, max_price: 200 }
    });
    expect(badBounds.isError).toBe(true);

    // 4. compare_prices returns neutral Tier-B links only and never leaks a legacy KELKOO_API_TOKEN
    const cmpCall = await client.callTool({
      name: "compare_prices",
      arguments: {
        query: "Sony WH-1000XM5",
        ean: "4548736132580",
        country: "AT",
        min_price: 200,
        max_price: 400
      }
    });
    expect(cmpCall.isError).toBeFalsy();
    const cmpText = (cmpCall.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(cmpText).not.toContain("secret-kelkoo-never-leak");
    const cmp = JSON.parse(cmpText);
    expect(cmp.country).toBe("AT");
    expect(cmp.ean).toBe("4548736132580");
    expect(cmp.match_mode).toBe("ean_exact");
    expect(cmp).not.toHaveProperty("live_offers");
    expect(cmp.comparison_links).toHaveLength(3);
    expect(cmp.providers).toEqual({
      tier_b_deeplinks: cmp.comparison_links.map((l: { provider: string }) => l.provider)
    });
    expect(cmp).not.toHaveProperty("affiliate_disclosure");
    expect(cmp).not.toHaveProperty("disclosure_note");
    expect(cmp.agent_guidance).toContain("EAN");
    expect(cmp.agent_guidance).toContain("create_cart_link");

    // 5. find_hot_deals returns neutral Tier-B deal links only
    const dealCall = await client.callTool({
      name: "find_hot_deals",
      arguments: {
        query: "MacBook Air",
        region: "CH"
      }
    });
    expect(dealCall.isError).toBeFalsy();
    const dealData = JSON.parse(
      (dealCall.content as Array<{ type: string; text: string }>)[0]!.text
    );
    expect(dealData.region).toBe("CH");
    expect(dealData).not.toHaveProperty("live_vouchers");
    expect(dealData).not.toHaveProperty("live_deals");
    expect(dealData.deal_search_links).toHaveLength(2);
    expect(dealData.providers).toEqual({
      tier_b_deeplinks: dealData.deal_search_links.map((l: { provider: string }) => l.provider)
    });
    expect(dealData).not.toHaveProperty("affiliate_disclosure");
    expect(dealData.agent_guidance).toContain("inspect_store");
    expect(dealData.agent_guidance).toContain("create_cart_link");

    await client.close();
    await server.close();
  });
});
