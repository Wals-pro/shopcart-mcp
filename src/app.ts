import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  createAffiliateFeedProvider,
  createAwinPromotionsProvider,
  type AffiliateFeedProvider,
  type AwinPromotionsProvider
} from "./adapters/affiliate-feed/index.js";
import { AdapterRegistry, createIsolatedStoreCheckRegistry } from "./adapters/registry.js";
import { createBearerAuthMiddleware } from "./auth/bearer.js";
import { CimdResolver } from "./auth/cimd.js";
import { EmailOtpService, type EmailSender } from "./auth/email-otp.js";
import { detectLang } from "./auth/pages.js";
import { createOAuthRouter } from "./auth/router.js";
import { consumeUserToolQuota } from "./billing/quota.js";
import {
  isStripeWebhookConfigured,
  processStripeWebhook,
  StripeWebhookSignatureError,
  type BillingStripeClient
} from "./billing/stripe.js";
import type { AppConfig } from "./config.js";
import { createShopcartMcpServer } from "./mcp/create-server.js";
import type { StorageBackend } from "./store/types.js";
import { createBillingRouter } from "./web/billing.js";
import { buildLandingCsp, buildLegalCsp } from "./web/analytics.js";
import { renderLlmsFullTxt, renderLlmsTxt, renderRobotsTxt, renderSitemapXml } from "./web/discovery.js";
import { createForMerchantsRouter } from "./web/for-merchants.js";
import { createGuidesRouter } from "./web/guides.js";
import { renderLandingPage } from "./web/landing.js";
import { renderNotFoundPage, renderPrivacyPage, renderSecurityTxt, renderTermsPage } from "./web/legal.js";
import { createStoresRouter } from "./web/stores.js";
import {
  classifyUserAgent,
  pseudonymizeAccountId,
  isInternalRequest
} from "./observability/telemetry.js";
import { createStoreCheckRouter } from "./web/store-check.js";
import { SITE_CSS, SITE_CSS_PATH } from "./web/site-chrome.js";
import { legacyLangRedirect } from "./web/lang-redirect.js";
import type { StoreCheckRateLimiter } from "./web/store-check-core.js";

export interface CreateAppDeps {
  config: AppConfig;
  store: StorageBackend;
  registry?: AdapterRegistry;
  storeCheckRegistry?: AdapterRegistry;
  affiliateFeed?: AffiliateFeedProvider;
  awinPromotions?: AwinPromotionsProvider;
  cimdResolver?: CimdResolver;
  emailSender?: EmailSender;
  otpService?: EmailOtpService;
  stripeClient?: BillingStripeClient;
  storeCheckRateLimiter?: StoreCheckRateLimiter;
  storeCheckTimeoutMs?: number;
  storeCheckMaxConcurrent?: number;
  storeCheckGlobalMaxConcurrency?: number;
}

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "public");
const SKILL_MD_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "skills",
  "shopcart-mcp",
  "SKILL.md"
);

const STATIC_ICONS: Array<{ route: string; file: string; contentType: string }> = [
  { route: "/favicon.ico", file: "favicon.ico", contentType: "image/x-icon" },
  { route: "/favicon.svg", file: "favicon.svg", contentType: "image/svg+xml; charset=utf-8" },
  { route: "/favicon.png", file: "favicon.png", contentType: "image/png" },
  { route: "/apple-touch-icon.png", file: "apple-touch-icon.png", contentType: "image/png" },
  { route: "/icon-192.png", file: "icon-192.png", contentType: "image/png" },
  { route: "/icon-512.png", file: "icon-512.png", contentType: "image/png" },
  { route: "/logo.svg", file: "logo.svg", contentType: "image/svg+xml; charset=utf-8" },
  {
    route: "/manifest.webmanifest",
    file: "manifest.webmanifest",
    contentType: "application/manifest+json; charset=utf-8"
  },
  {
    route: "/manifest.json",
    file: "manifest.webmanifest",
    contentType: "application/manifest+json; charset=utf-8"
  }
];

const STATIC_LANDING_ASSETS: Array<{ route: string; file: string; contentType: string }> = [
  { route: "/assets/landing.css", file: "assets/landing.css", contentType: "text/css; charset=utf-8" },
  { route: "/assets/home.css", file: "assets/home.css", contentType: "text/css; charset=utf-8" },
  {
    route: "/assets/hero-flow.js",
    file: "assets/hero-flow.js",
    contentType: "application/javascript; charset=utf-8"
  },
  {
    route: "/assets/analytics.js",
    file: "assets/analytics.js",
    contentType: "application/javascript; charset=utf-8"
  },
  {
    route: "/assets/analytics.css",
    file: "assets/analytics.css",
    contentType: "text/css; charset=utf-8"
  },
  {
    route: "/assets/legal.css",
    file: "assets/legal.css",
    contentType: "text/css; charset=utf-8"
  },
  {
    route: "/assets/stores.css",
    file: "assets/stores.css",
    contentType: "text/css; charset=utf-8"
  },
  {
    route: "/assets/stores.js",
    file: "assets/stores.js",
    contentType: "application/javascript; charset=utf-8"
  },
  {
    route: "/assets/store-check.css",
    file: "assets/store-check.css",
    contentType: "text/css; charset=utf-8"
  },
  {
    route: "/assets/store-check.js",
    file: "assets/store-check.js",
    contentType: "application/javascript; charset=utf-8"
  }
];

function corsMiddleware(req: Request, res: Response, next: NextFunction): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID"
  );
  res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id, MCP-Protocol-Version");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
}

export function createApp(deps: CreateAppDeps): Express {
  const { config, store } = deps;
  const registry = deps.registry ?? new AdapterRegistry();
  // Always isolate the anonymous public self-check from the shared MCP AdapterRegistry
  // (separate caches and AmazonAdapter initialized with empty env so paid quotas cannot be spent).
  const storeCheckRegistry = deps.storeCheckRegistry ?? createIsolatedStoreCheckRegistry();
  const affiliateFeed = deps.affiliateFeed ?? createAffiliateFeedProvider(config.affiliateFeed);
  const awinPromotions =
    deps.awinPromotions ?? createAwinPromotionsProvider(config.affiliateFeed);
  const cimdResolver = deps.cimdResolver ?? new CimdResolver();
  const otpService =
    deps.otpService ??
    new EmailOtpService({ config, store, emailSender: deps.emailSender });

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);

  // 1. Stripe Webhook MUST be mounted before express.json() so raw body HMAC verifies cleanly
  app.post(
    "/webhooks/stripe",
    express.raw({ type: "application/json", limit: "1mb" }),
    async (req, res) => {
      if (!isStripeWebhookConfigured(config)) {
        res.status(503).json({ error: "stripe_webhook_not_configured" });
        return;
      }
      try {
        const sig = req.headers["stripe-signature"];
        const signature = Array.isArray(sig) ? sig[0] : sig;
        const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ?? "");
        const result = await processStripeWebhook(rawBody, signature, config, store);
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof StripeWebhookSignatureError) {
          res.status(400).json({
            error: "webhook_error",
            message: "Invalid webhook signature or payload"
          });
          return;
        }
        res.status(500).json({
          error: "webhook_processing_error",
          message: "Temporary webhook processing error"
        });
      }
    }
  );

  // 2. Health & Readiness probes
  app.get("/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: config.appName,
      version: config.version
    });
  });

  app.get("/ready", async (_req, res) => {
    const ok = await store.ping();
    if (!ok) {
      res.status(503).json({
        status: "not_ready",
        storage: config.storageBackend
      });
      return;
    }
    res.status(200).json({
      status: "ready",
      storage: config.storageBackend
    });
  });

  // 3. Static Icons & Landing Assets (same-origin, strict CSP friendly)
  for (const icon of STATIC_ICONS) {
    const filePath = path.join(PUBLIC_DIR, icon.file);
    const cachedBuffer = fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
    app.get(icon.route, (_req, res) => {
      if (!cachedBuffer) {
        res.status(404).end();
        return;
      }
      res.setHeader("Content-Type", icon.contentType);
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.status(200).send(cachedBuffer);
    });
  }

  app.get(SITE_CSS_PATH, (_req, res) => {
    res.setHeader("Content-Type", "text/css; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).send(SITE_CSS);
  });

  for (const asset of STATIC_LANDING_ASSETS) {
    const filePath = path.join(PUBLIC_DIR, asset.file);
    const cachedBuffer = fs.existsSync(filePath) ? fs.readFileSync(filePath) : null;
    app.get(asset.route, (_req, res) => {
      if (!cachedBuffer) {
        res.status(404).end();
        return;
      }
      res.setHeader("Content-Type", asset.contentType);
      res.setHeader("Cache-Control", "public, max-age=300");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.status(200).send(cachedBuffer);
    });
  }

  // Claude Desktop 1-click Extension (.mcpb) download
  const mcpbFilePath = path.join(PUBLIC_DIR, "downloads", "shopcart-mcp.mcpb");
  const cachedMcpbBuffer = fs.existsSync(mcpbFilePath) ? fs.readFileSync(mcpbFilePath) : null;
  app.get("/downloads/shopcart-mcp.mcpb", (_req, res) => {
    if (!cachedMcpbBuffer) {
      res.status(404).end();
      return;
    }
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", 'attachment; filename="shopcart-mcp.mcpb"');
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).send(cachedMcpbBuffer);
  });

  // 4. CORS on discovery, OAuth JSON endpoints, and /mcp
  app.use("/.well-known", corsMiddleware);
  app.use("/oauth/token", corsMiddleware);
  app.use("/oauth/register", corsMiddleware);
  app.use("/oauth/revoke", corsMiddleware);
  app.use("/mcp", corsMiddleware);

  // 5. Well-known Directory Verification, Security & MCP Server Card
  app.get("/.well-known/openai-apps-challenge", (_req, res) => {
    if (!config.openaiAppsChallenge) {
      res.status(404).type("text/plain; charset=utf-8").send("Not configured");
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).type("text/plain; charset=utf-8").send(config.openaiAppsChallenge);
  });

  app.get("/.well-known/mcp-registry-auth", (_req, res) => {
    if (!config.mcpRegistryAuth) {
      res.status(404).type("text/plain; charset=utf-8").send("Not configured");
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).type("text/plain; charset=utf-8").send(config.mcpRegistryAuth);
  });

  app.get("/.well-known/security.txt", (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).type("text/plain; charset=utf-8").send(renderSecurityTxt(config));
  });

  app.get("/.well-known/mcp.json", (_req, res) => {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).json({
      name: "io.github.Wals-pro/shopcart-mcp",
      title: "ShopCart MCP",
      description:
        "Read-only agentic shopping MCP: compare prices across regional portals, search 16 second-hand & refurbished marketplaces, hunt deals & promo codes, discover verified online stores, inspect live variants & policies, and build browser cart links.",
      version: config.version,
      websiteUrl: config.appOrigin,
      endpoint: `${config.appOrigin}/mcp`,
      transport: "streamable-http",
      authentication: {
        type: "oauth2",
        protected_resource_metadata: `${config.appOrigin}/.well-known/oauth-protected-resource/mcp`,
        authorization_server_metadata: `${config.appOrigin}/.well-known/oauth-authorization-server`
      },
      icons: [
        { src: `${config.appOrigin}/apple-touch-icon.png`, mimeType: "image/png", sizes: ["180x180"] },
        { src: `${config.appOrigin}/icon-192.png`, mimeType: "image/png", sizes: ["192x192"] },
        { src: `${config.appOrigin}/icon-512.png`, mimeType: "image/png", sizes: ["512x512"] }
      ],
      privacy_policy_url: `${config.appOrigin}/privacy`,
      terms_of_service_url: `${config.appOrigin}/terms`,
      support_email: "support@wals.pro"
    });
  });

  // 6. OAuth 2.1 Discovery + Authorize + Register + Token + Revoke + Magic Link
  app.use(createOAuthRouter(config, store, cimdResolver, otpService));

  // 7. Stateless Streamable HTTP MCP endpoint (/mcp) with RFC 6750 §3.1 Bearer Guard
  const requireBearer = createBearerAuthMiddleware(config, store);

  app.post("/mcp", requireBearer, express.json({ limit: "256kb" }), async (req, res) => {
    const auth = req.mcpAuth!;
    // Bearer auth has succeeded at this point; only now pay for PBKDF2 (off the event loop).
    const [userHash, clientHash] = await Promise.all([
      pseudonymizeAccountId("user", auth.userId, config.telemetry.hashSalt),
      pseudonymizeAccountId("client", auth.clientId, config.telemetry.hashSalt)
    ]);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    const server = createShopcartMcpServer({
      version: config.version,
      registry,
      attribution: config.attribution,
      affiliateFeed,
      awinPromotions,
      comparison: config.comparison,
      concurrencyKey: `user:${auth.userId}`,
      consumeQuota: () => consumeUserToolQuota(auth.user, config, store),
      requestTelemetry: {
        userHash,
        clientHash,
        uaClass: classifyUserAgent(req.get("user-agent")),
        internal:
          config.telemetry.internalUserIds.has(auth.userId) ||
          isInternalRequest(req.headers, config.telemetry)
      }
    });

    res.on("close", () => {
      void transport.close().catch(() => undefined);
      void server.close().catch(() => undefined);
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal MCP server error"
          },
          id: null
        });
      }
    }
  });

  app.get("/mcp", requireBearer, (_req, res) => {
    res.setHeader("Allow", "POST, OPTIONS");
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed in stateless Streamable HTTP mode; use POST /mcp"
      },
      id: null
    });
  });

  app.delete("/mcp", requireBearer, (_req, res) => {
    res.setHeader("Allow", "POST, OPTIONS");
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Sessions are stateless; DELETE /mcp is not required"
      },
      id: null
    });
  });

  // 8. Landing Page (DE/EN), Product-specific Legal Routes, & Account/Billing Portal
  // Website language scheme (Item 1116): German without prefix, English under /en;
  // legacy ?lang= links on website pages answer with a 301.
  app.use(legacyLangRedirect);
  const landingCsp = buildLandingCsp(config.ga4MeasurementId);
  const legalCsp = buildLegalCsp(config.ga4MeasurementId);

  const sendLanding = (res: Response, lang: "de" | "en"): void => {
    res.setHeader("Content-Security-Policy", landingCsp);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Cache-Control", "public, max-age=60");
    res.setHeader("Content-Language", lang);
    // Agent discovery (GEO/AEO): point AI agents and crawlers at the machine-readable summaries.
    res.setHeader(
      "Link",
      [
        `<${config.appOrigin}/llms.txt>; rel="alternate"; type="text/plain"`,
        `<${config.appOrigin}/llms-full.txt>; rel="alternate"; type="text/plain"; title="llms-full.txt"`
      ].join(", ")
    );
    res.status(200).type("html").send(renderLandingPage(config, lang));
  };

  // "/" is always German (one language per URL, so canonical/hreflang stay correct).
  app.get("/", (_req, res) => {
    sendLanding(res, "de");
  });

  app.get("/en", (_req, res) => {
    sendLanding(res, "en");
  });

  // 8b. Agent discovery files: llms.txt, llms-full.txt, robots.txt, sitemap.xml
  const sendDiscoveryText = (res: Response, body: string): void => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.status(200).setHeader("Content-Type", "text/plain; charset=utf-8").send(body);
  };

  app.get("/llms.txt", (_req, res) => {
    sendDiscoveryText(res, renderLlmsTxt(config));
  });

  app.get("/llms-full.txt", (_req, res) => {
    sendDiscoveryText(res, renderLlmsFullTxt(config));
  });

  const cachedSkillMd = fs.existsSync(SKILL_MD_PATH) ? fs.readFileSync(SKILL_MD_PATH, "utf8") : null;
  const sendSkillMd = (_req: Request, res: Response): void => {
    if (!cachedSkillMd) {
      res.status(404).end();
      return;
    }
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.status(200).setHeader("Content-Type", "text/markdown; charset=utf-8").send(cachedSkillMd);
  };
  app.get("/SKILL.md", sendSkillMd);
  app.get("/skill.md", sendSkillMd);

  app.get("/robots.txt", (_req, res) => {
    sendDiscoveryText(res, renderRobotsTxt(config));
  });

  app.get("/sitemap.xml", (_req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.status(200).setHeader("Content-Type", "application/xml; charset=utf-8").send(renderSitemapXml(config));
  });

  if (config.indexNowKey) {
    const indexNowKey = config.indexNowKey;
    app.get(`/${indexNowKey}.txt`, (_req, res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.status(200).setHeader("Content-Type", "text/plain; charset=utf-8").send(indexNowKey);
    });
  }

  const sendLegal = (res: Response, html: string): void => {
    res.setHeader("Content-Security-Policy", legalCsp);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.status(200).type("html").send(html);
  };

  app.get("/privacy", (_req, res) => sendLegal(res, renderPrivacyPage(config, "de")));
  app.get("/en/privacy", (_req, res) => sendLegal(res, renderPrivacyPage(config, "en")));
  app.get("/terms", (_req, res) => sendLegal(res, renderTermsPage(config, "de")));
  app.get("/en/terms", (_req, res) => sendLegal(res, renderTermsPage(config, "en")));

  app.use(createForMerchantsRouter(config));
  app.use(createStoresRouter(config));
  app.use(
    createStoreCheckRouter({
      config,
      registry: storeCheckRegistry,
      rateLimiter: deps.storeCheckRateLimiter,
      timeoutMs: deps.storeCheckTimeoutMs,
      trustedProxyHops: config.trustedProxyHops,
      maxConcurrentChecks: deps.storeCheckMaxConcurrent,
      globalMaxConcurrency: deps.storeCheckGlobalMaxConcurrency
    })
  );
  app.use(createGuidesRouter(config));
  app.use(createBillingRouter(config, store, otpService, deps.stripeClient));

  // 404 fallback (HTML for browser navigations, JSON for API/non-HTML clients)
  app.use((req, res) => {
    const accept = String(req.headers.accept ?? "");
    if (req.method === "GET" && accept.includes("text/html") && !accept.includes("application/json")) {
      const lang = req.path === "/en" || req.path.startsWith("/en/") ? "en" : detectLang(req.query.lang, req.headers["accept-language"]);
      res.setHeader("Content-Security-Policy", legalCsp);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
      res.setHeader("Cache-Control", "no-store");
      res.status(404).type("html").send(renderNotFoundPage(lang, config));
      return;
    }
    res.status(404).json({ error: "not_found" });
  });

  return app;
}
