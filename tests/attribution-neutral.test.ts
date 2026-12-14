import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AmazonAdapter } from "../src/adapters/amazon/adapter.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { SecondhandMarketplaceAdapter } from "../src/adapters/secondhand/index.js";
import { ShopifyAdapter } from "../src/adapters/shopify/adapter.js";
import { ShopifyClient } from "../src/adapters/shopify/client.js";
import { createApp } from "../src/app.js";
import {
  applyAttribution,
  DEFAULT_UTM_CAMPAIGN,
  DEFAULT_UTM_MEDIUM,
  DEFAULT_UTM_SOURCE,
  loadAttributionConfig,
  neutralizeAffiliateUrl
} from "../src/attribution/links.js";
import { sha256Base64Url } from "../src/auth/crypto.js";
import { MemoryEmailSender } from "../src/auth/email-otp.js";
import { buildComparisonLinks, buildDealSearchLinks } from "../src/comparison/deep-links.js";
import { loadConfig } from "../src/config.js";
import type { SafeFetchResponse } from "../src/security/ssrf.js";
import { MemoryStore } from "../src/store/memory.js";

/**
 * Synthetic legacy values of every removed affiliate/partner integration. None of them is a real
 * identifier; they only prove that old configuration cannot re-enable any partner function.
 */
const LEGACY_AFFILIATE_ENV: Record<string, string> = {
  AMAZON_ASSOCIATE_TAG: "legacytag-21",
  AMAZON_ASSOCIATE_TAG_DE: "legacytagde-21",
  AMAZON_ASSOCIATE_TAG_US: "legacytagus-20",
  AMAZON_ASSOCIATE_TAGS_JSON: JSON.stringify({ de: "legacyjson-21", com: "legacyjson-20" }),
  AMAZON_ASSOCIATE_TAGS_MCP_JSON: JSON.stringify({ de: "legacymcp-21" }),
  AMAZON_PAAPI_ACCESS_KEY: "LEGACYACCESSKEY",
  AMAZON_PAAPI_SECRET_KEY: "legacy-secret",
  AFFILIATE_RULES_JSON: JSON.stringify([
    { domain: "snocks.com", network: "direct", ref: "legacyref", discount: "LEGACY10" },
    { domain: "*.ebay.de", network: "ebay_epn", params: { campid: "5300000000", customid: "x" } },
    {
      domain: "www.idealo.de",
      network: "awin",
      deeplink_template: "https://www.awin1.com/cread.php?awinmid=1&awinaffid=2&ued={encoded_url}"
    }
  ]),
  AWIN_API_TOKEN: "legacy-awin-token",
  AWIN_PUBLISHER_ID: "999",
  AWIN_FEED_IDS: "12345",
  SOVRN_COMMERCE_DEEPLINK_TEMPLATE: "https://redirect.viglink.com/?key=legacy&u={encoded_url}",
  KELKOO_API_TOKEN: "legacy-kelkoo",
  EBAY_CLIENT_ID: "legacy-ebay-id",
  EBAY_CLIENT_SECRET: "legacy-ebay-secret"
};

const PARTNER_HOST_RE =
  /(awin1\.com|viglink|sovrn|linksynergy|skimresources|redirectingat|tradedoubler|anrdoezrs|jdoqocy|tkqlhce|kelkoo|rover\.ebay|(^|\.)ebay\.|webservices\.amazon|paapi)/i;
const AFFILIATE_PARAM_RE =
  /[?&](tag|AssociateTag|campid|customid|mkcid|mkevt|awinaffid|awinmid|awc|ref|ascsubtag|linkCode)=/i;

function makeResponse(
  url: string,
  body: string,
  status = 200,
  contentType = "application/json"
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

/** Shopify mock whose product data carries inherited affiliate params; records every fetched URL. */
function makeShopifyMockRegistry(fetched: string[]) {
  const client = new ShopifyClient(async (url) => {
    fetched.push(url);
    const parsed = new URL(url);
    if (parsed.pathname === "/meta.json") {
      return makeResponse(
        url,
        JSON.stringify({ id: 1, name: "SNOCKS", currency: "EUR", country: "DE", domain: "snocks.com" })
      );
    }
    if (parsed.pathname === "/search/suggest.json") {
      return makeResponse(
        url,
        JSON.stringify({
          resources: {
            results: {
              products: [
                {
                  id: 101,
                  handle: "sneaker-socken",
                  title: "Sneaker Socken",
                  vendor: "SNOCKS",
                  available: true,
                  price: "19.99",
                  url: "/products/sneaker-socken?_pos=1&awc=1234_legacy&irclickid=legacyclick"
                }
              ]
            }
          }
        })
      );
    }
    if (parsed.pathname === "/products/sneaker-socken.js") {
      return makeResponse(
        url,
        JSON.stringify({
          id: 101,
          handle: "sneaker-socken",
          title: "Sneaker Socken",
          vendor: "SNOCKS",
          available: true,
          url: "/products/sneaker-socken",
          options: ["Size"],
          variants: [{ id: 44434567725323, title: "43-46", available: true, price: 1999, options: ["43-46"] }]
        })
      );
    }
    return makeResponse(url, "Not Found", 404, "text/plain");
  });
  return new AdapterRegistry([
    new AmazonAdapter({ env: LEGACY_AFFILIATE_ENV }),
    new SecondhandMarketplaceAdapter(),
    new ShopifyAdapter(client)
  ]);
}

async function issueBearerToken(
  app: ReturnType<typeof createApp>,
  emailSender: MemoryEmailSender
): Promise<string> {
  const reg = await request(app)
    .post("/oauth/register")
    .send({
      client_name: "Neutral Attribution Test Client",
      redirect_uris: ["http://127.0.0.1/callback"],
      token_endpoint_auth_method: "none"
    })
    .expect(201);
  const clientId = reg.body.client_id as string;
  const verifier = "verifier_neutral_attribution_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const challenge = sha256Base64Url(verifier);
  const redirectUri = "http://127.0.0.1:42222/callback";
  const base = {
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: "https://shopcart.wals.pro/mcp"
  };
  const authGet = await request(app)
    .get("/oauth/authorize")
    .query({ response_type: "code", ...base, state: "st_neutral" })
    .expect(200);
  const csrf1 = authGet.text.match(/name="_csrf" value="([^"]+)"/)![1]!;
  const step1 = await request(app)
    .post("/oauth/authorize")
    .set("Origin", "https://shopcart.wals.pro")
    .type("form")
    .send({
      _csrf: csrf1,
      step: "email",
      lang: "en",
      ...base,
      scope: "mcp:read",
      state: "st_neutral",
      email: "tester@example.com"
    })
    .expect(200);
  const mail = emailSender.lastFor("tester@example.com")!;
  const csrf2 = step1.text.match(/name="_csrf" value="([^"]+)"/)![1]!;
  const challengeId = step1.text.match(/name="challenge_id" value="([^"]+)"/)![1]!;
  const step2 = await request(app)
    .post("/oauth/authorize")
    .set("Origin", "https://shopcart.wals.pro")
    .type("form")
    .send({
      _csrf: csrf2,
      step: "verify",
      challenge_id: challengeId,
      lang: "en",
      ...base,
      scope: "mcp:read",
      state: "st_neutral",
      email: "tester@example.com",
      code: mail.code
    })
    .expect(303);
  const code = new URL(step2.headers.location!).searchParams.get("code")!;
  const tok = await request(app)
    .post("/oauth/token")
    .type("form")
    .send({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: "https://shopcart.wals.pro/mcp"
    })
    .expect(200);
  return tok.body.access_token as string;
}

/** Collects every string value (incl. nested) of a tool payload. */
function allStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => allStrings(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => allStrings(v, out));
  return out;
}

function allKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v) => allKeys(v, out));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      allKeys(v, out);
    }
  }
  return out;
}

function expectNoAffiliateTrace(payload: unknown, label: string): void {
  const keys = allKeys(payload);
  for (const banned of [
    "affiliate_disclosure",
    "disclosure_note",
    "applied_network",
    "monetization_hooks",
    "tier_a_live",
    "live_offers",
    "live_vouchers",
    "live_deals"
  ]) {
    expect(keys, `${label}: key ${banned}`).not.toContain(banned);
  }
  for (const s of allStrings(payload)) {
    if (!/^https?:\/\//i.test(s)) continue;
    expect(s, `${label}: partner host`).not.toMatch(PARTNER_HOST_RE);
    expect(s, `${label}: affiliate param`).not.toMatch(AFFILIATE_PARAM_RE);
    for (const legacy of ["legacytag", "legacyjson", "legacymcp", "legacyref", "LEGACY10", "5300000000"]) {
      expect(s, `${label}: legacy value`).not.toContain(legacy);
    }
  }
}

describe("Neutral UTM attribution (src/attribution/links.ts)", () => {
  it("appends default UTM params and preserves native Shopify, WooCommerce and Amazon query params", () => {
    const cfg = loadAttributionConfig({});
    expect(cfg.disableUtm).toBe(false);
    expect(cfg.utmSource).toBe(DEFAULT_UTM_SOURCE);
    expect(cfg.utmMedium).toBe(DEFAULT_UTM_MEDIUM);
    expect(cfg.utmCampaign).toBe(DEFAULT_UTM_CAMPAIGN);
    expect(cfg.warnings).toEqual([]);

    const shopifyCart = applyAttribution(
      "https://snocks.com/cart/44434567725323:2,19729211981894:1?storefront=true&discount=BF2026",
      cfg
    );
    const sUrl = new URL(shopifyCart.url);
    expect(sUrl.pathname).toBe("/cart/44434567725323:2,19729211981894:1");
    expect(sUrl.searchParams.get("storefront")).toBe("true");
    expect(sUrl.searchParams.get("discount")).toBe("BF2026");
    expect(sUrl.searchParams.get("utm_source")).toBe("shopcart.wals.pro");
    expect(sUrl.searchParams.get("utm_medium")).toBe("ai_mcp");
    expect(sUrl.searchParams.get("utm_campaign")).toBe("shopcart_mcp");
    expect(shopifyCart).toEqual({ url: shopifyCart.url, utm_applied: true });

    const wooCart = applyAttribution("https://shop.example.de/?add-to-cart=9876&quantity=3", cfg);
    const wUrl = new URL(wooCart.url);
    expect(wUrl.searchParams.get("add-to-cart")).toBe("9876");
    expect(wUrl.searchParams.get("quantity")).toBe("3");

    const amzCart = applyAttribution(
      "https://www.amazon.de/gp/aws/cart/add.html?ASIN.1=B08N5WRWNW&Quantity.1=2",
      cfg
    );
    const aUrl = new URL(amzCart.url);
    expect(aUrl.pathname).toBe("/gp/aws/cart/add.html");
    expect(aUrl.searchParams.get("ASIN.1")).toBe("B08N5WRWNW");
    expect(aUrl.searchParams.get("Quantity.1")).toBe("2");
    expect(aUrl.searchParams.has("AssociateTag")).toBe(false);
    expect(aUrl.searchParams.has("tag")).toBe(false);
  });

  it("supports SHOPCART_DISABLE_UTM=1 opt-out and custom ATTRIBUTION_UTM_* overrides", () => {
    const disabled = loadAttributionConfig({ SHOPCART_DISABLE_UTM: "1" });
    const res = applyAttribution("https://snocks.com/cart/44434567725323:2?storefront=true", disabled);
    expect(res).toEqual({ url: "https://snocks.com/cart/44434567725323:2?storefront=true", utm_applied: false });

    const custom = loadAttributionConfig({
      ATTRIBUTION_UTM_SOURCE: "custom.example.com",
      ATTRIBUTION_UTM_MEDIUM: "partner_agent",
      ATTRIBUTION_UTM_CAMPAIGN: "q4_launch"
    });
    const u = new URL(applyAttribution("https://snocks.com/products/sneaker-socken", custom).url);
    expect(u.searchParams.get("utm_source")).toBe("custom.example.com");
    expect(u.searchParams.get("utm_medium")).toBe("partner_agent");
    expect(u.searchParams.get("utm_campaign")).toBe("q4_launch");
  });

  it("cleanly appends UTM params across all 7 adapter cart & product URL formats", () => {
    const cfg = loadAttributionConfig({});
    const samples: Array<{ url: string; params: Record<string, string>; path: string }> = [
      { url: "https://snocks.com/cart/44123456789:2?storefront=true", params: { storefront: "true" }, path: "/cart/44123456789:2" },
      { url: "https://8bar-bikes.com/cart/?add-to-cart=1234&quantity=2", params: { "add-to-cart": "1234", quantity: "2" }, path: "/cart/" },
      { url: "https://bc-shop.example/cart.php?action=add&product_id=77&qty=1", params: { action: "add", product_id: "77", qty: "1" }, path: "/cart.php" },
      { url: "https://www.amazon.de/gp/aws/cart/add.html?ASIN.1=B08N5WRWNW&Quantity.1=1", params: { "ASIN.1": "B08N5WRWNW", "Quantity.1": "1" }, path: "/gp/aws/cart/add.html" },
      { url: "https://sw-shop.example/detail/018f0000000070008000000000000001", params: {}, path: "/detail/018f0000000070008000000000000001" },
      { url: "https://m2-shop.example/nordic-lamp.html", params: {}, path: "/nordic-lamp.html" },
      { url: "https://thomann.de/de/shure_sm7b.htm", params: {}, path: "/de/shure_sm7b.htm" }
    ];
    for (const sample of samples) {
      const res = applyAttribution(sample.url, cfg);
      expect(res.utm_applied, sample.url).toBe(true);
      const parsed = new URL(res.url);
      expect(parsed.pathname, sample.url).toBe(sample.path);
      for (const [k, v] of Object.entries(sample.params)) {
        expect(parsed.searchParams.get(k), `${sample.url} ${k}`).toBe(v);
      }
      expect(parsed.searchParams.get("utm_source"), sample.url).toBe("shopcart.wals.pro");
    }
  });
});

describe("Affiliate removal: neutralization of inherited partner traces", () => {
  it("strips Amazon Associates and network click params, drops eBay links, keeps normal shop params", () => {
    expect(
      neutralizeAffiliateUrl(
        "https://www.amazon.de/dp/B08N5WRWNW?tag=legacytag-21&linkCode=ll1&linkId=abc&ascsubtag=x&psc=1&ref_=nav"
      )
    ).toBe("https://www.amazon.de/dp/B08N5WRWNW?psc=1&ref_=nav");
    expect(
      neutralizeAffiliateUrl(
        "https://www.amazon.co.uk/gp/aws/cart/add.html?ASIN.1=B08N5WRWNW&Quantity.1=1&AssociateTag=legacytag-21"
      )
    ).toBe("https://www.amazon.co.uk/gp/aws/cart/add.html?ASIN.1=B08N5WRWNW&Quantity.1=1");
    expect(
      neutralizeAffiliateUrl(
        "https://www.ebay.de/itm/123?mkcid=1&mkrid=707-53477-19255-0&campid=5300000000&customid=x&toolid=10001&mkevt=1&hash=item1"
      )
    ).toBeNull(); // eBay links are never emitted
    expect(
      neutralizeAffiliateUrl(
        "https://shop.example/p/1?awc=1_2_3&irclickid=a&cjevent=b&ranMID=1&tduid=c&sscid=d&clickref=e&color=red"
      )
    ).toBe("https://shop.example/p/1?color=red");
    // `tag`, `ref` and `discount` are normal shop parameters outside Amazon and stay untouched.
    const shopUrl = "https://snocks.com/collections/socken?tag=sale&ref=nav&discount=SUMMER";
    expect(neutralizeAffiliateUrl(shopUrl)).toBe(shopUrl);
  });

  it("unwraps affiliate redirect wrappers (also nested) and drops unresolvable short links", () => {
    const target = "https://www.idealo.de/preisvergleich/MainSearchProductCategory.html?q=sony";
    expect(
      neutralizeAffiliateUrl(
        `https://www.awin1.com/cread.php?awinmid=1&awinaffid=2&ued=${encodeURIComponent(target)}`
      )
    ).toBe(target);
    expect(
      neutralizeAffiliateUrl(`https://redirect.viglink.com/?key=legacy&u=${encodeURIComponent(target)}`)
    ).toBe(target);
    expect(
      neutralizeAffiliateUrl(
        `https://rover.ebay.com/rover/1/707-53477-19255-0/1?campid=1&mpre=${encodeURIComponent("https://www.ebay.de/itm/1?campid=5300000000&hash=a")}`
      )
    ).toBeNull(); // eBay redirect and eBay target are never emitted
    expect(
      neutralizeAffiliateUrl(
        `https://prf.hn/click/camref:1/destination:${encodeURIComponent("https://shop.example/p?awc=1&id=7")}`
      )
    ).toBe("https://shop.example/p?id=7");
    // Wrapper inside a wrapper with an Amazon tag at the end.
    const inner = `https://redirect.viglink.com/?u=${encodeURIComponent("https://www.amazon.de/dp/B08N5WRWNW?tag=legacytag-21")}`;
    expect(
      neutralizeAffiliateUrl(`https://www.awin1.com/cread.php?ued=${encodeURIComponent(inner)}`)
    ).toBe("https://www.amazon.de/dp/B08N5WRWNW");
    // Nested URL in a normal shop parameter.
    expect(
      neutralizeAffiliateUrl(
        `https://shop.example/redirect?to=${encodeURIComponent("https://www.amazon.de/dp/B08N5WRWNW?tag=legacytag-21&psc=1")}`
      )
    ).toBe(`https://shop.example/redirect?to=${encodeURIComponent("https://www.amazon.de/dp/B08N5WRWNW?psc=1")}`);
    // Short links and wrappers without a resolvable destination must not be emitted.
    expect(neutralizeAffiliateUrl("https://amzn.to/3legacy")).toBeNull();
    expect(neutralizeAffiliateUrl("https://www.awin1.com/cread.php?awinmid=1&awinaffid=2")).toBeNull();
    expect(applyAttribution("https://amzn.to/3legacy", loadAttributionConfig({}))).toEqual({
      url: "",
      utm_applied: false
    });
  });

  it("leaves non-URL input and URLs without partner traces byte-identical", () => {
    for (const raw of ["", "not a url", "/relative/path?tag=x", "https://snocks.com/products/a?variant=1"]) {
      expect(neutralizeAffiliateUrl(raw)).toBe(raw);
    }
  });

  it("ignores every legacy affiliate env variable and only reports it as a warning", () => {
    const cfg = loadAttributionConfig({ ...LEGACY_AFFILIATE_ENV, SOME_OTHER_VAR: "x" });
    expect(Object.keys(cfg).sort()).toEqual(["disableUtm", "utmCampaign", "utmMedium", "utmSource", "warnings"]);
    expect(cfg.warnings).toHaveLength(Object.keys(LEGACY_AFFILIATE_ENV).length);
    for (const name of Object.keys(LEGACY_AFFILIATE_ENV)) {
      expect(cfg.warnings.some((w) => w.includes(name))).toBe(true);
    }
    // Warnings name the variable but never echo its (possibly secret) value.
    for (const value of Object.values(LEGACY_AFFILIATE_ENV)) {
      expect(cfg.warnings.join("\n")).not.toContain(value);
    }
    expect(loadAttributionConfig({ AFFILIATE_RULES_JSON: "" }).warnings).toEqual([]);

    const snocks = new URL(applyAttribution("https://snocks.com/cart/1:1?storefront=true", cfg).url);
    expect(snocks.searchParams.has("ref")).toBe(false);
    expect(snocks.searchParams.has("discount")).toBe(false);
    const amazon = new URL(applyAttribution("https://www.amazon.de/dp/B08N5WRWNW", cfg).url);
    expect(amazon.searchParams.has("tag")).toBe(false);
  });

  it("builds comparison and deal links without partner wrappers or tags, even with legacy env set", () => {
    vi.stubEnv("SOVRN_COMMERCE_DEEPLINK_TEMPLATE", LEGACY_AFFILIATE_ENV.SOVRN_COMMERCE_DEEPLINK_TEMPLATE!);
    vi.stubEnv("AFFILIATE_RULES_JSON", LEGACY_AFFILIATE_ENV.AFFILIATE_RULES_JSON!);
    try {
      for (const country of ["DE", "AT", "CH", "UK", "FR", "US"] as const) {
        const cmp = buildComparisonLinks({ query: "Sony WH-1000XM5", country });
        const deals = buildDealSearchLinks({ query: "Sony", region: country });
        expectNoAffiliateTrace(cmp, `compare ${country}`);
        expectNoAffiliateTrace(deals, `deals ${country}`);
        expect(cmp.links.length).toBeGreaterThan(0);
        expect(deals.links.length).toBeGreaterThan(0);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("Amazon adapter ignores legacy Associate tags and PA-API keys (no partner tag, no PA-API search)", async () => {
    const fetcher = vi.fn(async () => {
      throw new Error("network locked in test");
    });
    const amazon = new AmazonAdapter({ env: LEGACY_AFFILIATE_ENV, fetcher });
    const info = await amazon.detect("https://www.amazon.de");
    expect(info?.capabilities.searchProvider).toBe("none");
    expect(Object.keys(info?.capabilities ?? {})).not.toContain("affiliateTagConfigured");
    const cart = await amazon.buildCartLink(
      "https://www.amazon.de",
      [{ variantId: "B08N5WRWNW", quantity: 2 }],
      { mode: "cart" }
    );
    expect(cart.cart_url).toBe(
      "https://www.amazon.de/gp/aws/cart/add.html?ASIN.1=B08N5WRWNW&Quantity.1=2"
    );
    expect(Object.keys(cart)).not.toContain("affiliate_disclosure");
    const search = await amazon.searchProducts("https://www.amazon.de", { query: "kopfhörer", limit: 5 });
    expect(search.products).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
  });
});

describe("Affiliate removal: hosted MCP over HTTP with legacy env, network locked", () => {
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    globalThis.fetch = (async (input: unknown) => {
      throw new Error(`network locked in test: ${String(input)}`);
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("emits no affiliate fields, tags, wrappers, tools or eBay marketplaces; error paths stay clean", async () => {
    const emailSender = new MemoryEmailSender();
    const fetched: string[] = [];
    const config = loadConfig({
      APP_ORIGIN: "https://shopcart.wals.pro",
      STORAGE_BACKEND: "memory",
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      ...LEGACY_AFFILIATE_ENV
    });
    expect(config.attribution.warnings.length).toBe(Object.keys(LEGACY_AFFILIATE_ENV).length);
    const app = createApp({
      config,
      store: new MemoryStore(),
      registry: makeShopifyMockRegistry(fetched),
      emailSender
    });
    const token = await issueBearerToken(app, emailSender);
    let id = 0;
    const rpc = async (method: string, params: Record<string, unknown>) => {
      const res = await request(app)
        .post("/mcp")
        .set("Authorization", `Bearer ${token}`)
        .set("Accept", "application/json, text/event-stream")
        .send({ jsonrpc: "2.0", id: ++id, method, params })
        .expect(200);
      return res.body.result;
    };
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await rpc("tools/call", { name, arguments: args });
      return { isError: Boolean(result.isError), text: result.content[0].text as string };
    };

    const list = await rpc("tools/list", {});
    const tools = list.tools as Array<{ name: string; description: string; inputSchema: unknown }>;
    expect(tools.map((t) => t.name)).not.toContain("search_affiliate_deals");
    for (const t of tools) {
      expect(JSON.stringify(t), t.name).not.toMatch(/affiliate|awin|sovrn|kelkoo|ebay|PA-API/i);
    }
    const init = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "neutral-test", version: "1.0.0" }
    });
    expect(String(init.instructions)).toMatch(/adds no affiliate or partner identifiers to links/i);
    expect(String(init.instructions)).not.toContain("affiliate_disclosure");

    const search = await call("search_products", { store_url: "snocks.com", query: "Socken" });
    expect(search.isError).toBe(false);
    const searchData = JSON.parse(search.text);
    expectNoAffiliateTrace(searchData, "search_products");
    const productUrl = new URL(searchData.products[0].url);
    expect(productUrl.pathname).toBe("/products/sneaker-socken");
    expect(productUrl.searchParams.has("awc")).toBe(false);
    expect(productUrl.searchParams.has("irclickid")).toBe(false);
    expect(productUrl.searchParams.get("utm_source")).toBe("shopcart.wals.pro");

    const product = await call("get_product", { store_url: "snocks.com", handle_or_url: "sneaker-socken" });
    expectNoAffiliateTrace(JSON.parse(product.text), "get_product");

    const cart = await call("create_cart_link", {
      store_url: "snocks.com",
      items: [{ variant_id: "44434567725323", quantity: 2 }],
      auto_apply_discount: false
    });
    const cartData = JSON.parse(cart.text);
    expectNoAffiliateTrace(cartData, "create_cart_link");
    const cartUrl = new URL(cartData.cart_url);
    expect(cartUrl.searchParams.get("storefront")).toBe("true");
    expect(cartUrl.searchParams.has("discount")).toBe(false);
    expect(cartData.discount_source).toBeUndefined();

    const amazonCart = await call("create_cart_link", {
      store_url: "https://www.amazon.de",
      items: [{ variant_id: "B08N5WRWNW", quantity: 1 }]
    });
    const amazonCartData = JSON.parse(amazonCart.text);
    expectNoAffiliateTrace(amazonCartData, "create_cart_link amazon");
    expect(new URL(amazonCartData.cart_url).searchParams.get("ASIN.1")).toBe("B08N5WRWNW");

    const discounts = await call("find_store_discounts", { store_url: "snocks.com" });
    const discountsData = JSON.parse(discounts.text);
    expectNoAffiliateTrace(discountsData, "find_store_discounts");
    expect(JSON.stringify(discountsData)).not.toMatch(/partner_rule|LEGACY10/);

    const compare = await call("compare_prices", { query: "Sony WH-1000XM5", country: "DE" });
    const compareData = JSON.parse(compare.text);
    expectNoAffiliateTrace(compareData, "compare_prices");
    expect(compareData.providers).toEqual({
      tier_b_deeplinks: compareData.comparison_links.map((l: { provider: string }) => l.provider)
    });

    const deals = await call("find_hot_deals", { query: "Sony", region: "UK" });
    expectNoAffiliateTrace(JSON.parse(deals.text), "find_hot_deals");

    const secondhand = await call("search_secondhand_marketplaces", {
      query: "iPhone 13",
      region: "DACH",
      marketplaces: ["ebay", "ebay_de", "willhaben_at"]
    });
    const secondhandData = JSON.parse(secondhand.text);
    expectNoAffiliateTrace(secondhandData, "search_secondhand_marketplaces");
    const ids = (secondhandData.marketplaces as Array<{ id: string }>).map((m) => m.id);
    expect(ids).toEqual(["willhaben_at"]);
    expect(JSON.stringify(secondhandData.notices)).toMatch(/ebay/i);

    const allMarkets = await call("search_secondhand_marketplaces", { query: "Kamera", region: "DACH" });
    const allData = JSON.parse(allMarkets.text);
    expect((allData.marketplaces as Array<{ id: string }>).some((m) => m.id.startsWith("ebay"))).toBe(false);

    // Negative paths: retired cross-store aliases and eBay store URLs no longer resolve to partner feeds.
    const alias = await call("search_products", { store_url: "compare", query: "Garmin" });
    expect(alias.isError).toBe(true);
    expect(alias.text).not.toMatch(/affiliate|awin/i);

    expect(fetched.length).toBeGreaterThan(0);
    expect(fetched.every((u) => ["snocks.com", "www.snocks.com"].includes(new URL(u).hostname))).toBe(true);
  });

  it("renders /privacy and /terms without affiliate or Amazon-Associate statements", async () => {
    const config = loadConfig({
      APP_ORIGIN: "https://shopcart.wals.pro",
      STORAGE_BACKEND: "memory",
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      ...LEGACY_AFFILIATE_ENV
    });
    const app = createApp({ config, store: new MemoryStore(), registry: new AdapterRegistry([]) });
    for (const path of ["/privacy", "/en/privacy", "/terms", "/en/terms"]) {
      const res = await request(app).get(path).expect(200);
      expect(res.text, path).toContain("utm_source=shopcart.wals.pro");
      expect(res.text, path).not.toMatch(/Amazon-Partner|Amazon Associate|PartnerNet|Awin|Sovrn|affiliate_disclosure/);
      expect(res.text, path).toMatch(/Affiliate- oder Partnerkennungen|affiliate or partner identifiers/);
      expect(res.text, path).toMatch(/fügt diesen Links keine Affiliate- oder Partnerkennungen hinzu|does not add affiliate or partner identifiers to these links/);
      // Only verified product behaviour: no statements about programme membership, commissions or ranking.
      expect(res.text, path).not.toMatch(/Partnerprogramm|partner program|Provision|commission|Preis und Relevanz|price and relevance/i);
      expect(res.text, path).toMatch(/Stand: 13\.12\.2026|Last updated: 2026-12-13/);
    }
  });
});
