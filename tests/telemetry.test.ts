import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHmac, pbkdf2Sync } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Count key-stretching calls without changing their results.
const kdf = vi.hoisted(() => ({ async: 0, sync: 0 }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    pbkdf2: ((...args: Parameters<typeof actual.pbkdf2>) => {
      kdf.async++;
      return actual.pbkdf2(...args);
    }) as typeof actual.pbkdf2,
    pbkdf2Sync: ((...args: Parameters<typeof actual.pbkdf2Sync>) => {
      kdf.sync++;
      return actual.pbkdf2Sync(...args);
    }) as typeof actual.pbkdf2Sync
  };
});
import { AmazonAdapter } from "../src/adapters/amazon/adapter.js";
import { AMAZON_DOMAINS, resolveAssociateTag } from "../src/adapters/amazon/marketplaces.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import type { StoreAdapter, StoreInfo } from "../src/adapters/types.js";
import {
  applyAttribution,
  ebayCustomIdForTool,
  loadAttributionConfig
} from "../src/attribution/links.js";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createShopcartMcpServer } from "../src/mcp/create-server.js";
import { setLogSink } from "../src/observability/log.js";
import {
  classifyUserAgent,
  extractTrafficSource,
  pseudonymizeAuthenticatedId,
  pseudonymizeClientIpKey,
  isInternalRequest,
  loadTelemetryConfig,
  runToolCallWithTelemetry,
  type McpRequestTelemetry
} from "../src/observability/telemetry.js";
import { sha256Hex } from "../src/auth/crypto.js";
import { MemoryStore } from "../src/store/memory.js";

let lines: string[] = [];
let restoreSink: () => void = () => undefined;

beforeEach(() => {
  lines = [];
  restoreSink = setLogSink((line) => lines.push(line));
});

afterEach(() => {
  restoreSink();
});

function events(name: string): Array<Record<string, unknown>> {
  return lines
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((e) => e.event === name);
}

const REQUEST_TELEMETRY: McpRequestTelemetry = {
  userHash: "u_hash_0123456789",
  clientHash: "c_hash_0123456789",
  uaClass: "human",
  internal: false
};

const EBAY_RULES = JSON.stringify([
  {
    network: "ebay_epn",
    domain: "*.ebay.de",
    params: {
      mkcid: "1",
      mkrid: "707-53477-19255-0",
      siteid: "77",
      campid: "5339000000",
      customid: "shopcart_mcp",
      toolid: "10001",
      mkevt: "1"
    }
  }
]);

describe("telemetry helpers", () => {
  it("pseudonymizes authenticated IDs with async PBKDF2-HMAC-SHA256 and the secret salt", async () => {
    const salt = "salt-one-0123456789";
    const before = { ...kdf };
    const a = await pseudonymizeAuthenticatedId("user", "abc-unit", salt);
    expect(kdf.async).toBe(before.async + 1);
    expect(kdf.sync).toBe(before.sync);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).toBe(pbkdf2Sync("user:abc-unit", salt, 4096, 8, "sha256").toString("hex"));
    // Memoized: the second call does not stretch again.
    expect(await pseudonymizeAuthenticatedId("user", "abc-unit", salt)).toBe(a);
    expect(kdf.async).toBe(before.async + 1);
    expect(await pseudonymizeAuthenticatedId("user", "abc-unit", "salt-two-0123456789")).not.toBe(a);
    expect(a).not.toContain("abc");
  });

  it("pseudonymizes anonymous IP keys with salted HMAC-SHA256 and never with PBKDF2", () => {
    const salt = "salt-one-0123456789";
    const before = { ...kdf };
    const ip = pseudonymizeClientIpKey("203.0.113.7", salt);
    expect(ip).toBe(createHmac("sha256", salt).update("ip:203.0.113.7").digest("hex").slice(0, 16));
    expect(pseudonymizeClientIpKey("203.0.113.7", "salt-two-0123456789")).not.toBe(ip);
    expect(ip).not.toContain("203.0.113");
    expect(kdf).toEqual(before);
  });

  it("separates identifier kinds, so a user, a client and an IP with the same ID never collide", async () => {
    const salt = "salt-one-0123456789";
    const user = await pseudonymizeAuthenticatedId("user", "same-id", salt);
    const client = await pseudonymizeAuthenticatedId("client", "same-id", salt);
    const ip = pseudonymizeClientIpKey("same-id", salt);
    expect(new Set([user, client, ip]).size).toBe(3);
  });

  it("derives a salt from the session secret unless TELEMETRY_HASH_SALT is set", () => {
    const derived = loadTelemetryConfig({}, "session-secret-0123456789abcdef");
    expect(derived.hashSalt).toMatch(/^[0-9a-f]{64}$/);
    expect(derived.hashSalt).not.toContain("session-secret");
    const explicit = loadTelemetryConfig(
      { TELEMETRY_HASH_SALT: "explicit-salt-0123456789" },
      "session-secret-0123456789abcdef"
    );
    expect(explicit.hashSalt).toBe("explicit-salt-0123456789");
  });

  it("classifies automation as bot and assistant/browser clients as human", () => {
    expect(classifyUserAgent("curl/8.7.1")).toBe("bot");
    expect(classifyUserAgent("python-httpx/0.28")).toBe("bot");
    expect(classifyUserAgent("Googlebot/2.1")).toBe("bot");
    expect(classifyUserAgent("Mozilla/5.0 HeadlessChrome/120")).toBe("bot");
    expect(classifyUserAgent(undefined)).toBe("bot");
    expect(classifyUserAgent("Claude-User")).toBe("human");
    expect(classifyUserAgent("openai-mcp/1.0.0")).toBe("human");
    expect(
      classifyUserAgent(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/158.0 Safari/537.36"
      )
    ).toBe("human");
  });

  it("flags internal traffic by header secret (timing-safe) or known internal User-Agent", () => {
    const cfg = loadTelemetryConfig(
      { SHOPCART_INTERNAL_TOKEN: "internal-token-0123456789" },
      "session-secret-0123456789abcdef"
    );
    expect(isInternalRequest({ "x-shopcart-internal": "internal-token-0123456789" }, cfg)).toBe(true);
    expect(isInternalRequest({ "x-shopcart-internal": "wrong-token-000000000000" }, cfg)).toBe(false);
    expect(isInternalRequest({ "user-agent": "shopcart-qa/1.0" }, cfg)).toBe(true);
    expect(isInternalRequest({ "user-agent": "Mozilla/5.0" }, cfg)).toBe(false);

    const noToken = loadTelemetryConfig({}, "session-secret-0123456789abcdef");
    expect(isInternalRequest({ "x-shopcart-internal": "anything-goes-here" }, noToken)).toBe(false);
  });

  it("reads src/UTM only from same-origin page URLs and drops free text", () => {
    const origin = "https://shopcart.wals.pro";
    expect(
      extractTrafficSource(
        "https://shopcart.wals.pro/check?src=linkedin&utm_source=Newsletter&utm_medium=email&utm_campaign=dez_2026",
        origin
      )
    ).toEqual({
      src: "linkedin",
      utm_source: "newsletter",
      utm_medium: "email",
      utm_campaign: "dez_2026"
    });
    expect(extractTrafficSource("https://evil.example/check?src=linkedin", origin)).toEqual({});
    expect(extractTrafficSource("https://shopcart.wals.pro/check?src=hello%20world%40x.de", origin)).toEqual({});
    expect(extractTrafficSource(undefined, origin)).toEqual({});
  });
});

describe("channel attribution & affiliate link counter", () => {
  it("outside a hosted tool call: configured eBay customid, no telemetry output", () => {
    const attribution = loadAttributionConfig({ AFFILIATE_RULES_JSON: EBAY_RULES });
    const res = applyAttribution("https://www.ebay.de/itm/123", attribution, { kind: "product" });
    expect(new URL(res.url).searchParams.get("customid")).toBe("shopcart_mcp");
    expect(res.affiliate_disclosure).toBe(true);
    expect(lines).toEqual([]);
  });

  it("inside a hosted tool call: eBay customid names the tool and one affiliate_link_emitted event is logged", async () => {
    const attribution = loadAttributionConfig({ AFFILIATE_RULES_JSON: EBAY_RULES });
    const res = await runToolCallWithTelemetry(
      "search_secondhand_marketplaces",
      REQUEST_TELEMETRY,
      async () => applyAttribution("https://www.ebay.de/itm/123", attribution, { kind: "product" }),
      () => "ok"
    );
    const url = new URL(res.url);
    expect(url.searchParams.get("customid")).toBe("shopcart_mcp_search_secondhand_marketplaces");
    expect(url.searchParams.get("campid")).toBe("5339000000");

    expect(events("affiliate_link_emitted")).toEqual([
      {
        severity: "INFO",
        message: "affiliate link emitted",
        event: "affiliate_link_emitted",
        network: "ebay_epn",
        tool: "search_secondhand_marketplaces",
        host: "www.ebay.de",
        internal: false,
        ua_class: "human",
        user: "u_hash_0123456789"
      }
    ]);
    expect(events("mcp_tool_call")).toHaveLength(1);
  });

  it("does not count plain UTM links as affiliate links", async () => {
    const attribution = loadAttributionConfig({});
    await runToolCallWithTelemetry(
      "get_product",
      REQUEST_TELEMETRY,
      async () => applyAttribution("https://snocks.com/products/x", attribution, { kind: "product" }),
      () => "ok"
    );
    expect(events("affiliate_link_emitted")).toEqual([]);
  });

  it("uses the separate Amazon MCP tracking ID only inside hosted tool calls, regular tags stay fallback", async () => {
    const env = {
      AMAZON_ASSOCIATE_TAGS_JSON: JSON.stringify({ de: "regular-21", at: "regular-21" }),
      AMAZON_ASSOCIATE_TAGS_MCP_JSON: JSON.stringify({ de: "mcpchannel-21" })
    };
    const attribution = loadAttributionConfig(env);
    expect(attribution.warnings).toEqual([]);

    const outside = applyAttribution("https://www.amazon.de/dp/B08N5WRWNW", attribution);
    expect(new URL(outside.url).searchParams.get("tag")).toBe("regular-21");

    const [inDe, inAt] = await runToolCallWithTelemetry(
      "compare_prices",
      REQUEST_TELEMETRY,
      async () => [
        applyAttribution("https://www.amazon.de/dp/B08N5WRWNW", attribution),
        applyAttribution("https://www.amazon.at/dp/B08N5WRWNW", attribution)
      ],
      () => "ok"
    );
    expect(new URL(inDe!.url).searchParams.get("tag")).toBe("mcpchannel-21");
    // No MCP tag configured for .at -> regular tag remains the fallback
    expect(new URL(inAt!.url).searchParams.get("tag")).toBe("regular-21");
  });

  it("applies the Amazon MCP tracking ID to adapter cart links (resolveAssociateTag) only in hosted tool calls", async () => {
    const env = {
      AMAZON_ASSOCIATE_TAG_DE: "regular-21",
      AMAZON_ASSOCIATE_TAGS_MCP_JSON: JSON.stringify({ de: "mcpchannel-21" })
    };
    const de = AMAZON_DOMAINS["amazon.de"]!;
    expect(resolveAssociateTag(de, env)).toBe("regular-21");
    const inside = await runToolCallWithTelemetry(
      "create_cart_link",
      REQUEST_TELEMETRY,
      async () => resolveAssociateTag(de, env),
      () => "ok"
    );
    expect(inside).toBe("mcpchannel-21");
    expect(resolveAssociateTag(de, { ...env, AMAZON_ASSOCIATE_TAGS_MCP_JSON: "not json" })).toBe(
      "regular-21"
    );
  });

  it("builds EPN customids from tool names", () => {
    expect(ebayCustomIdForTool("compare_prices")).toBe("shopcart_mcp_compare_prices");
    expect(ebayCustomIdForTool("Weird-Tool.Name")).toBe("shopcart_mcp_weird_tool_name");
  });
});

describe("mcp_tool_call events end-to-end", () => {
  async function connect(requestTelemetry?: McpRequestTelemetry) {
    const amazon = new AmazonAdapter({
      env: {
        AMAZON_ASSOCIATE_TAG_DE: "regular-21",
        AMAZON_ASSOCIATE_TAGS_MCP_JSON: JSON.stringify({ de: "mcpchannel-21" })
      }
    });
    const server = createShopcartMcpServer({
      registry: new AdapterRegistry([amazon]),
      attribution: loadAttributionConfig({}),
      requestTelemetry
    });
    const client = new Client({ name: "telemetry-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    return { client, server };
  }

  it("logs one event per hosted tool call with tool, outcome, hashed ids and UA class", async () => {
    const { client, server } = await connect(REQUEST_TELEMETRY);
    try {
      const cart = await client.callTool({
        name: "create_cart_link",
        arguments: { store_url: "amazon.de", items: [{ variant_id: "B08N5WRWNW", quantity: 1 }] }
      });
      expect(cart.isError).toBe(false);
      const cartData = JSON.parse((cart.content as Array<{ text: string }>)[0]!.text);
      expect(new URL(cartData.cart_url).searchParams.get("AssociateTag")).toBe("mcpchannel-21");

      await client.callTool({ name: "discover_stores", arguments: { query: "kaffee", limit: 1 } });
    } finally {
      await client.close();
      await server.close();
    }

    const calls = events("mcp_tool_call");
    expect(calls.map((c) => [c.tool, c.outcome])).toEqual([
      ["create_cart_link", "ok"],
      ["discover_stores", "ok"]
    ]);
    expect(calls[0]).toMatchObject({
      severity: "INFO",
      user: "u_hash_0123456789",
      client: "c_hash_0123456789",
      ua_class: "human",
      internal: false
    });
    expect(typeof calls[0]!.duration_ms).toBe("number");
    expect(events("affiliate_link_emitted")).toMatchObject([
      { network: "amazon_associates", tool: "create_cart_link", host: "www.amazon.de" }
    ]);
  });

  it("logs nothing without request telemetry (local stdio server / CLI keep stdout clean)", async () => {
    const { client, server } = await connect(undefined);
    try {
      const cart = await client.callTool({
        name: "create_cart_link",
        arguments: { store_url: "amazon.de", items: [{ variant_id: "B08N5WRWNW", quantity: 1 }] }
      });
      const cartData = JSON.parse((cart.content as Array<{ text: string }>)[0]!.text);
      expect(new URL(cartData.cart_url).searchParams.get("AssociateTag")).toBe("regular-21");
    } finally {
      await client.close();
      await server.close();
    }
    expect(lines).toEqual([]);
  });
});

describe("store_check events", () => {
  function makeStore(): StoreInfo {
    return {
      platform: "shopify",
      origin: "https://snocks.com",
      name: "SNOCKS",
      currency: "EUR",
      country: "DE",
      myshopifyDomain: "snocks.myshopify.com",
      wafRestricted: false,
      capabilities: {
        predictiveSearch: true,
        productCatalogJson: true,
        cartPermalinks: true,
        storefrontApi: false
      }
    } as StoreInfo;
  }

  function makeApp(extraEnv: Record<string, string> = {}) {
    const adapter: StoreAdapter = {
      platform: "shopify",
      async detect() {
        return makeStore();
      },
      async searchProducts(origin) {
        return { store_origin: origin, currency: "EUR", products: [], notices: [] };
      },
      async getProduct() {
        throw new Error("not used");
      },
      async buildCartLink(origin) {
        return { store_origin: origin, cart_url: `${origin}/cart`, mode: "cart", items: [], warnings: [], next_step: "" };
      }
    };
    const config = loadConfig({
      APP_ORIGIN: "https://shopcart.wals.pro",
      STORAGE_BACKEND: "memory",
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      ...extraEnv
    });
    return createApp({
      config,
      store: new MemoryStore(),
      storeCheckRegistry: new AdapterRegistry([adapter])
    });
  }

  it("logs domain, result, src/UTM from the check page URL, internal flag and a salted IP hash (no raw IP)", async () => {
    const app = makeApp({ SHOPCART_INTERNAL_TOKEN: "internal-token-0123456789" });
    await request(app)
      .post("/api/store-check")
      .set("Origin", "https://shopcart.wals.pro")
      .set("Referer", "https://shopcart.wals.pro/check?src=linkedin&utm_campaign=dez_2026")
      .set("User-Agent", "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/158.0 Safari/537.36")
      .set("X-Forwarded-For", "198.51.100.77")
      .set("Content-Type", "application/json")
      .send({ storeUrl: "snocks.com", lang: "de" })
      .expect(200);

    await request(app)
      .post("/api/store-check")
      .set("Origin", "https://shopcart.wals.pro")
      .set("X-ShopCart-Internal", "internal-token-0123456789")
      .set("User-Agent", "curl/8.7.1")
      .set("X-Forwarded-For", "198.51.100.78")
      .set("Content-Type", "application/json")
      .send({ storeUrl: "snocks.com", lang: "en" })
      .expect(200);

    const checks = events("store_check");
    expect(checks).toHaveLength(2);
    expect(checks[0]).toMatchObject({
      severity: "INFO",
      domain: "snocks.com",
      http_status: 200,
      platform: "shopify",
      lang: "de",
      src: "linkedin",
      utm_campaign: "dez_2026",
      internal: false,
      ua_class: "human"
    });
    expect(String(checks[0]!.result)).toMatch(/^(ai_ready|partially_readable|not_publicly_readable)$/);
    expect(checks[0]!.ip_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(checks[1]).toMatchObject({ internal: true, ua_class: "bot", lang: "en" });
    expect(checks[1]!.src).toBeUndefined();
    expect(checks[0]!.ip_hash).not.toBe(checks[1]!.ip_hash);
    expect(lines.join("\n")).not.toContain("198.51.100.");
  });

  it("never runs PBKDF2 for anonymous store checks, even from many rotating client keys", async () => {
    const app = makeApp();
    const before = { ...kdf };
    for (let i = 0; i < 5; i++) {
      await request(app)
        .post("/api/store-check")
        .set("Origin", "https://shopcart.wals.pro")
        .set("X-Forwarded-For", `198.51.100.${100 + i}`)
        .set("Content-Type", "application/json")
        .send({ storeUrl: "http://localhost" });
    }
    expect(events("store_check").length).toBeGreaterThanOrEqual(5);
    expect(kdf).toEqual(before);
  });

  it("logs invalid input and does not log non-check rejections (cross-origin)", async () => {
    const app = makeApp();
    await request(app)
      .post("/api/store-check")
      .set("Origin", "https://evil.example")
      .set("Content-Type", "application/json")
      .send({ storeUrl: "snocks.com" })
      .expect(403);
    expect(events("store_check")).toEqual([]);

    await request(app)
      .post("/api/store-check")
      .set("Origin", "https://shopcart.wals.pro")
      .set("Content-Type", "application/json")
      .send({ storeUrl: "http://localhost" })
      .expect(400);
    expect(events("store_check")).toMatchObject([{ result: "invalid_input", http_status: 400 }]);
  });
});

describe("hosted /mcp pseudonyms", () => {
  it("logs PBKDF2 pseudonyms of user and client ID, never the raw IDs", async () => {
    const config = loadConfig({
      APP_ORIGIN: "https://shopcart.wals.pro",
      STORAGE_BACKEND: "memory",
      SESSION_SECRET: "test-session-secret-0123456789abcdef",
      TELEMETRY_HASH_SALT: "telemetry-salt-0123456789"
    });
    const store = new MemoryStore();
    const now = new Date();
    await store.createUser({
      id: "user-raw-id-42",
      email: "pseudonym-test@example.com",
      passwordHash: "",
      passwordSalt: "",
      plan: "pro",
      status: "active",
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      currentPeriodEnd: null,
      createdAt: now,
      updatedAt: now
    });
    const accessToken = "sc_at_pseudonym_test_token_0123456789";
    await store.saveOAuthToken({
      tokenHash: sha256Hex(accessToken),
      type: "access",
      familyId: "family-1",
      userId: "user-raw-id-42",
      clientId: "client-raw-id-7",
      resource: "https://shopcart.wals.pro/mcp",
      scopes: ["mcp:read"],
      rotatedAt: null,
      revoked: false,
      createdAt: now,
      expiresAt: new Date(now.getTime() + 3_600_000)
    });
    const app = createApp({ config, store });

    const beforeRejected = { ...kdf };
    await request(app)
      .post("/mcp")
      .set("Authorization", "Bearer sc_at_not_a_valid_token_0123456789")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
      .expect(401);
    expect(kdf).toEqual(beforeRejected);

    const beforeAuthenticated = { ...kdf };
    await request(app)
      .post("/mcp")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Accept", "application/json, text/event-stream")
      .send({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_product", arguments: { store_url: "not a url", handle_or_url: "x" } }
      })
      .expect(200);

    expect(kdf.async).toBe(beforeAuthenticated.async + 2);
    expect(kdf.sync).toBe(beforeAuthenticated.sync);
    const calls = events("mcp_tool_call");
    expect(calls).toHaveLength(1);
    const salt = "telemetry-salt-0123456789";
    expect(calls[0]!.user).toBe(pbkdf2Sync("user:user-raw-id-42", salt, 4096, 8, "sha256").toString("hex"));
    expect(calls[0]!.client).toBe(
      pbkdf2Sync("client:client-raw-id-7", salt, 4096, 8, "sha256").toString("hex")
    );
    const raw = lines.join("\n");
    expect(raw).not.toContain("user-raw-id-42");
    expect(raw).not.toContain("client-raw-id-7");
  });
});
