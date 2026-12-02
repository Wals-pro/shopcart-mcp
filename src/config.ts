import crypto from "node:crypto";
import {
  loadAffiliateFeedConfig,
  type AffiliateFeedConfig
} from "./adapters/affiliate-feed/index.js";
import {
  loadAttributionConfig,
  type AttributionConfig
} from "./attribution/links.js";
import {
  loadComparisonConfig,
  type ComparisonConfig
} from "./comparison/deep-links.js";
import { loadTelemetryConfig, type TelemetryConfig } from "./observability/telemetry.js";

export interface AppConfig {
  /** Usage telemetry: identifier hash salt and internal-traffic markers. */
  telemetry: TelemetryConfig;
  port: number;
  appOrigin: string;
  trustedProxyHops: number;
  storageBackend: "firestore" | "memory";
  gcpProject: string | undefined;
  freeDailyLimit: number;
  proDailyLimit: number;
  promoFreeProUntil: Date | null;
  promoTrialEnd: Date | null;
  stripeSecretKey: string | undefined;
  stripeWebhookSecret: string | undefined;
  stripeProPriceId: string | undefined;
  openaiAppsChallenge: string | undefined;
  mcpRegistryAuth: string | undefined;
  indexNowKey: string | undefined;
  ga4MeasurementId: string | undefined;
  demoVideoUrl: string | undefined;
  demoVideoUrlDe: string | undefined;
  demoVideoUrlEn: string | undefined;
  demoVideoPoster: string | undefined;
  demoVideoPosterDe: string | undefined;
  demoVideoPosterEn: string | undefined;
  smtpUrl: string | undefined;
  smtpSenderEmail: string;
  smtpSenderName: string;
  reviewerTestEmail: string | undefined;
  reviewerTestCode: string | undefined;
  attribution: AttributionConfig;
  affiliateFeed: AffiliateFeedConfig;
  comparison: ComparisonConfig;
  sessionSecret: string;
  appName: string;
  repoUrl: string;
  version: string;
}

export function normalizeOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Invalid APP_ORIGIN protocol: ${parsed.protocol}`);
  }
  return parsed.origin;
}

function parseOptionalDate(raw: string | undefined, fallback?: string): Date | null {
  const val = raw !== undefined ? raw.trim() : fallback;
  if (!val) return null;
  const d = new Date(val);
  if (Number.isNaN(d.getTime())) return null;
  return d;
}

function parseOptionalMediaUrl(raw: string | undefined): string | undefined {
  const val = raw?.trim();
  if (!val) return undefined;
  if (val.startsWith("/") && !val.startsWith("//")) return val;
  try {
    const parsed = new URL(val);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

const INDEXNOW_KEY_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{6,126}[A-Za-z0-9])$/;
const GA4_MEASUREMENT_ID_RE = /^G-[A-Z0-9]{4,20}$/;

export function parseIndexNowKey(raw: string | undefined): string | undefined {
  const val = raw?.trim();
  if (!val) return undefined;
  return INDEXNOW_KEY_RE.test(val) ? val : undefined;
}

export function parseGa4MeasurementId(raw: string | undefined): string | undefined {
  const val = raw?.trim();
  if (!val) return undefined;
  return GA4_MEASUREMENT_ID_RE.test(val) ? val : undefined;
}

export function parseTrustedProxyHops(raw: string | undefined, defaultHops = 1): number {
  const val = raw?.trim();
  if (!val) return defaultHops;
  if (!/^\d+$/.test(val)) return defaultHops;
  const parsed = Number.parseInt(val, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 10) {
    return defaultHops;
  }
  return parsed;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const port = Number.parseInt(env.PORT ?? "8080", 10) || 8080;
  const appOrigin = normalizeOrigin(env.APP_ORIGIN ?? `http://localhost:${port}`);
  const explicitBackend = env.STORAGE_BACKEND?.trim().toLowerCase();
  const storageBackend: "firestore" | "memory" =
    explicitBackend === "memory"
      ? "memory"
      : explicitBackend === "firestore"
        ? "firestore"
        : env.NODE_ENV === "production" || env.K_SERVICE || env.GOOGLE_CLOUD_PROJECT
          ? "firestore"
          : "memory";

  const freeDailyLimit = Math.max(1, Number.parseInt(env.FREE_DAILY_LIMIT ?? "20", 10) || 20);
  const proDailyLimit = Math.max(freeDailyLimit, Number.parseInt(env.PRO_DAILY_LIMIT ?? "500", 10) || 500);

  const promoFreeProUntil = parseOptionalDate(
    env.PROMO_FREE_PRO_UNTIL,
    "2026-12-06T23:59:59+01:00"
  );
  const promoTrialEnd = parseOptionalDate(
    env.PROMO_TRIAL_END,
    "2026-12-07T00:00:00+01:00"
  );

  const sessionSecret =
    env.SESSION_SECRET && env.SESSION_SECRET.trim().length >= 16
      ? env.SESSION_SECRET.trim()
      : crypto.randomBytes(32).toString("hex");

  const rawReviewerEmail = env.REVIEWER_TEST_EMAIL?.trim().toLowerCase() || undefined;
  const rawReviewerCode = env.REVIEWER_TEST_CODE?.replace(/[\s\-]/g, "").trim() || undefined;
  const reviewerEnabled = Boolean(
    rawReviewerEmail && rawReviewerCode && /^\d{6}$/.test(rawReviewerCode)
  );

  return {
    telemetry: loadTelemetryConfig(env, sessionSecret),
    port,
    appOrigin,
    trustedProxyHops: parseTrustedProxyHops(env.TRUSTED_PROXY_HOPS, 1),
    storageBackend,
    gcpProject: env.GOOGLE_CLOUD_PROJECT?.trim() || undefined,
    freeDailyLimit,
    proDailyLimit,
    promoFreeProUntil,
    promoTrialEnd,
    stripeSecretKey: env.STRIPE_SECRET_KEY?.trim() || undefined,
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET?.trim() || undefined,
    stripeProPriceId: env.STRIPE_PRO_PRICE_ID?.trim() || undefined,
    openaiAppsChallenge: env.OPENAI_APPS_CHALLENGE?.trim() || undefined,
    mcpRegistryAuth: env.MCP_REGISTRY_AUTH?.trim() || undefined,
    indexNowKey: parseIndexNowKey(env.INDEXNOW_KEY),
    ga4MeasurementId: parseGa4MeasurementId(env.GA4_MEASUREMENT_ID),
    demoVideoUrl: parseOptionalMediaUrl(env.DEMO_VIDEO_URL),
    demoVideoUrlDe: parseOptionalMediaUrl(env.DEMO_VIDEO_URL_DE),
    demoVideoUrlEn: parseOptionalMediaUrl(env.DEMO_VIDEO_URL_EN),
    demoVideoPoster: parseOptionalMediaUrl(env.DEMO_VIDEO_POSTER),
    demoVideoPosterDe: parseOptionalMediaUrl(env.DEMO_VIDEO_POSTER_DE),
    demoVideoPosterEn: parseOptionalMediaUrl(env.DEMO_VIDEO_POSTER_EN),
    smtpUrl: env.SMTP_URL?.trim() || undefined,
    smtpSenderEmail: env.SMTP_SENDER_EMAIL?.trim() || "support@notify.wals.pro",
    smtpSenderName: env.SMTP_SENDER_NAME?.trim() || "ShopCart by wals.pro",
    reviewerTestEmail: reviewerEnabled ? rawReviewerEmail : undefined,
    reviewerTestCode: reviewerEnabled ? rawReviewerCode : undefined,
    attribution: loadAttributionConfig(env),
    affiliateFeed: loadAffiliateFeedConfig(env),
    comparison: loadComparisonConfig(env),
    sessionSecret,
    appName: "shopcart-mcp",
    repoUrl: "https://github.com/Wals-pro/shopcart-mcp",
    version: "0.6.0"
  };
}
