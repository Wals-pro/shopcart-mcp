/**
 * E2E validation of the state machines in docs/state-machines/ against the Firestore emulator.
 *
 * Runs the real Express app (createApp) with the real FirestoreStore. Stripe webhooks are signed
 * locally with a test secret (same mechanism as the Stripe CLI / test mode, no Stripe account
 * needed); OAuth refresh goes over HTTP to /oauth/token. OTP and quota exercise the Firestore
 * transactions directly. No production project, data, or key is ever touched:
 * - refuses to run without FIRESTORE_EMULATOR_HOST,
 * - uses the emulator-only project id "demo-shopcart-e2e" (the demo- prefix cannot reach GCP),
 * - every HTTP request carries User-Agent walspro-qa.
 *
 * Usage (see docs/state-machines/E2E-VALIDATION.md):
 *   gcloud emulators firestore start --host-port=127.0.0.1:8681 &
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8681 pnpm run qa:e2e:state-machines
 * Exit code 0 = every check passed; the log lines are the evidence.
 */
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { Firestore } from "@google-cloud/firestore";
import Stripe from "stripe";
import { createApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { sha256Hex } from "../../src/auth/crypto.js";
import { consumeUserToolQuota, getBerlinDayKey, getEffectiveEntitlement } from "../../src/billing/quota.js";
import { FirestoreStore } from "../../src/store/firestore.js";
import type { UserRecord } from "../../src/store/types.js";

const PROJECT_ID = "demo-shopcart-e2e";
const UA = "walspro-qa";
const WEBHOOK_SECRET = "whsec_e2e_local_only";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error("FIRESTORE_EMULATOR_HOST is not set; refusing to run (emulator only).");
  process.exit(2);
}

const runId = randomUUID().slice(0, 8);
let failures = 0;
let checks = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  checks++;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label} -> ${JSON.stringify(actual)}${ok ? "" : ` (expected ${JSON.stringify(expected)})`}`);
}

const config = loadConfig({
  STORAGE_BACKEND: "firestore",
  APP_ORIGIN: "http://localhost:8080",
  SESSION_SECRET: "e2e-session-secret-local-only-0123456789",
  STRIPE_SECRET_KEY: "sk_test_e2e_local_only",
  STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
  // Promo off, so the entitlement shows the pure billing state.
  PROMO_FREE_PRO_UNTIL: "2000-01-01T00:00:00Z",
  FREE_DAILY_LIMIT: "3",
  PRO_DAILY_LIMIT: "5"
});
const db = new Firestore({ projectId: PROJECT_ID, ignoreUndefinedProperties: true });
const store = new FirestoreStore(PROJECT_ID, db);
const app = createApp({ config, store });
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", () => resolve()));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const stripeHelper = new Stripe("sk_test_e2e_local_only");

async function post(path: string, body: string, headers: Record<string, string>) {
  const res = await fetch(`${base}${path}`, { method: "POST", body, headers: { "User-Agent": UA, ...headers } });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function sendWebhook(event: Record<string, unknown>) {
  const payload = JSON.stringify({ object: "event", ...event });
  const sig = stripeHelper.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
  return post("/webhooks/stripe", payload, { "Content-Type": "application/json", "Stripe-Signature": sig });
}

async function rawUser(userId: string) {
  const d = (await db.collection("users").doc(userId).get()).data() ?? {};
  const pe = d.currentPeriodEnd as { toDate(): Date } | null | undefined;
  return {
    plan: d.plan,
    status: d.status,
    stripeSubscriptionId: d.stripeSubscriptionId ?? null,
    currentPeriodEnd: pe ? pe.toDate().toISOString() : null,
    lastStripeEventCreated: d.lastStripeEventCreated ?? null
  };
}

async function entitlement(userId: string, now: Date) {
  const user = (await store.getUserById(userId)) as UserRecord;
  return getEffectiveEntitlement(user, config, now).effectivePlan;
}

function newUser(id: string, customerId: string | null): UserRecord {
  const now = new Date();
  return {
    id,
    email: `${id}@example.invalid`,
    passwordHash: "",
    passwordSalt: "",
    plan: "free",
    status: "active",
    stripeCustomerId: customerId,
    stripeSubscriptionId: null,
    currentPeriodEnd: null,
    createdAt: now,
    updatedAt: now
  };
}

function subEvent(id: string, created: number, type: string, userId: string, cus: string, sub: string, status: string, periodEndSec?: number) {
  return {
    id,
    created,
    type,
    data: {
      object: {
        id: sub,
        object: "subscription",
        customer: cus,
        status,
        metadata: { user_id: userId },
        ...(periodEndSec ? { items: { object: "list", data: [{ id: "si_1", current_period_end: periodEndSec }] } } : {})
      }
    }
  };
}

// ---------------------------------------------------------------------------------------------
console.log(`# E2E state machines, run ${runId}, emulator ${process.env.FIRESTORE_EMULATOR_HOST}, project ${PROJECT_ID}`);

// E1 Stripe: Checkout -> Active -> PaymentFailed -> PastDue (grace) -> Grace end -> Resume -> Canceled
{
  console.log("\n## E1 Stripe lifecycle (SC1 + SC2)");
  const uid = `e2e_${runId}_billing`;
  const cus = `cus_e2e_${runId}`;
  const sub = `sub_e2e_${runId}`;
  await store.createUser(newUser(uid, cus));
  const t0 = Math.floor(Date.now() / 1000);
  const periodEnd = t0 + 7 * 86400;

  const checkout = {
    id: `evt_${runId}_checkout`,
    created: t0,
    type: "checkout.session.completed",
    data: { object: { id: `cs_${runId}`, object: "checkout.session", mode: "subscription", payment_status: "paid", client_reference_id: uid, customer: cus, subscription: sub } }
  };
  check("E1.1 checkout.session.completed HTTP", (await sendWebhook(checkout)).status, 200);
  check("E1.1 users doc", (await rawUser(uid)).plan + "+" + (await rawUser(uid)).status, "pro+active");
  check("E1.1 stripe_events state", (await db.collection("stripe_events").doc(checkout.id).get()).data()?.state, "done");

  const dup = await sendWebhook(checkout);
  check("E1.2 duplicate delivery -> 200 duplicate", [dup.status, dup.json.duplicate], [200, true]);

  check("E1.3 subscription.updated active (period end) HTTP", (await sendWebhook(subEvent(`evt_${runId}_upd_active`, t0 + 1, "customer.subscription.updated", uid, cus, sub, "active", periodEnd))).status, 200);
  check("E1.3 currentPeriodEnd stored", (await rawUser(uid)).currentPeriodEnd, new Date(periodEnd * 1000).toISOString());

  const failed = { id: `evt_${runId}_inv_failed`, created: t0 + 2, type: "invoice.payment_failed", data: { object: { id: `in_${runId}`, object: "invoice", customer: cus } } };
  check("E1.4 invoice.payment_failed HTTP", (await sendWebhook(failed)).status, 200);
  check("E1.4 users doc", (await rawUser(uid)).plan + "+" + (await rawUser(uid)).status, "pro+past_due");
  check("E1.4 entitlement now (grace)", await entitlement(uid, new Date()), "pro");

  check("E1.5 subscription.updated past_due HTTP", (await sendWebhook(subEvent(`evt_${runId}_upd_pd`, t0 + 3, "customer.subscription.updated", uid, cus, sub, "past_due", periodEnd))).status, 200);
  const beforeGraceEnd = await rawUser(uid);
  check("E1.5 users doc (time-independent mapping)", beforeGraceEnd.plan + "+" + beforeGraceEnd.status, "pro+past_due");
  const afterGrace = new Date((periodEnd + 1) * 1000);
  check("E1.6 entitlement at currentPeriodEnd + 1 s (grace end)", await entitlement(uid, afterGrace), "free");
  check("E1.6 grace end wrote nothing (doc unchanged)", await rawUser(uid), beforeGraceEnd);

  const stale = await sendWebhook(subEvent(`evt_${runId}_upd_stale`, t0 + 1, "customer.subscription.updated", uid, cus, sub, "active", periodEnd));
  check("E1.7 out-of-order older 'active' event HTTP", stale.status, 200);
  check("E1.7 no regression (still past_due)", (await rawUser(uid)).status, "past_due");

  check("E1.8 resume: subscription.updated active HTTP", (await sendWebhook(subEvent(`evt_${runId}_upd_resume`, t0 + 4, "customer.subscription.updated", uid, cus, sub, "active", periodEnd + 30 * 86400))).status, 200);
  check("E1.8 users doc", (await rawUser(uid)).plan + "+" + (await rawUser(uid)).status, "pro+active");
  check("E1.8 entitlement after old grace end", await entitlement(uid, afterGrace), "pro");

  check("E1.9 subscription.deleted HTTP", (await sendWebhook(subEvent(`evt_${runId}_del`, t0 + 5, "customer.subscription.deleted", uid, cus, sub, "canceled"))).status, 200);
  const canceled = await rawUser(uid);
  check("E1.9 users doc", [canceled.plan, canceled.status, canceled.stripeSubscriptionId, canceled.currentPeriodEnd], ["free", "canceled", null, null]);
  check("E1.9 entitlement", await entitlement(uid, new Date()), "free");

  await sendWebhook(subEvent(`evt_${runId}_upd_zombie`, t0 + 6, "customer.subscription.updated", uid, cus, sub, "active", periodEnd));
  check("E1.10 late 'active' for deleted sub (tombstone)", (await rawUser(uid)).plan + "+" + (await rawUser(uid)).status, "free+canceled");

  for (const [i, status] of ["unpaid", "incomplete", "incomplete_expired", "paused"].entries()) {
    const u2 = `e2e_${runId}_map_${status}`;
    const c2 = `cus_e2e_${runId}_${i}`;
    await store.createUser({ ...newUser(u2, c2), plan: "pro", status: "active" });
    await sendWebhook(subEvent(`evt_${runId}_map_${status}`, t0 + 10, "customer.subscription.updated", u2, c2, `sub_e2e_${runId}_${i}`, status, periodEnd));
    const r = await rawUser(u2);
    check(`E1.11 Stripe status ${status} -> stored`, r.plan + "+" + r.status, "free+canceled");
  }

  // Fail-closed read path: an illegal pair written outside the app (e.g. console edit).
  await db.collection("users").doc(uid).update({ plan: "pro", status: "canceled", currentPeriodEnd: new Date(Date.now() + 86400000) });
  const normalized = (await store.getUserById(uid)) as UserRecord;
  check("E1.12 illegal pro+canceled read fail-closed", [normalized.plan, normalized.status, await entitlement(uid, new Date())], ["free", "canceled", "free"]);
}

// E2 OAuth refresh rotation and replay revoke (SC3), over HTTP /oauth/token
{
  console.log("\n## E2 OAuth refresh rotation + replay (SC3)");
  const uid = `e2e_${runId}_oauth`;
  await store.createUser(newUser(uid, null));
  const clientId = `e2e_client_${runId}`;
  const now = new Date();
  await store.saveOAuthClient({ clientId, clientName: "E2E", redirectUris: ["http://127.0.0.1/cb"], tokenEndpointAuthMethod: "none", clientSecretHash: null, scope: "mcp", activated: true, createdAt: now, expiresAt: new Date(now.getTime() + 90 * 86400000) });
  const rt0 = `sc_rt_e2e_${runId}`;
  const familyId = `fam_${runId}`;
  await store.saveOAuthToken({ tokenHash: sha256Hex(rt0), type: "refresh", familyId, userId: uid, clientId, resource: `${config.appOrigin}/mcp`, scopes: ["mcp"], rotatedAt: null, revoked: false, createdAt: now, expiresAt: new Date(now.getTime() + 30 * 86400000) });
  const refresh = (rt: string) => post("/oauth/token", new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, client_id: clientId }).toString(), { "Content-Type": "application/x-www-form-urlencoded" });

  const r1 = await refresh(rt0);
  check("E2.1 normal rotation HTTP", r1.status, 200);
  const rt1 = String(r1.json.refresh_token);
  check("E2.1 old refresh token rotatedAt set", Boolean((await db.collection("oauth_tokens").doc(sha256Hex(rt0)).get()).data()?.rotatedAt), true);

  const replay = await refresh(rt0);
  check("E2.2 replay of rotated token", [replay.status, replay.json.error], [400, "invalid_grant"]);
  check("E2.2 family revoked marker", (await db.collection("oauth_revoked_families").doc(familyId).get()).exists, true);
  const r2 = await refresh(rt1);
  check("E2.3 newest refresh token of revoked family rejected", [r2.status, r2.json.error], [400, "invalid_grant"]);
  check("E2.3 access token of revoked family marked revoked", (await store.getOAuthToken(sha256Hex(String(r1.json.access_token))))?.revoked, true);
  const mcp = await post("/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${String(r1.json.access_token)}` });
  check("E2.3 /mcp with that access token", mcp.status, 401);
}

// E3 Email OTP lockout and expiry (SC4), Firestore transaction
{
  console.log("\n## E3 Email OTP lockout + expiry (SC4)");
  const mk = (challengeId: string, expiresAt: Date) => ({ challengeId, email: `otp_${runId}@example.invalid`, purpose: "billing" as const, lang: "de" as const, otpHash: "right", magicTokenHash: "magic", browserBindHash: null, oauthParams: null, attempts: 0, maxAttempts: 5, used: false, createdAt: new Date(), expiresAt });
  const cid = `ch_${runId}_lock`;
  await store.saveEmailAuthChallenge(mk(cid, new Date(Date.now() + 10 * 60000)));
  const results: string[] = [];
  for (let i = 0; i < 5; i++) {
    const r = await store.verifyAndConsumeEmailOtp(cid, "wrong");
    results.push(r.status === "invalid_code" ? `invalid_code(${r.remainingAttempts})` : r.status);
  }
  check("E3.1 five wrong codes", results, ["invalid_code(4)", "invalid_code(3)", "invalid_code(2)", "invalid_code(1)", "locked"]);
  check("E3.2 correct code after lockout", (await store.verifyAndConsumeEmailOtp(cid, "right")).status, "locked");
  check("E3.2 stored attempts", (await db.collection("auth_email_challenges").doc(cid).get()).data()?.attempts, 5);

  const cidOk = `ch_${runId}_ok`;
  await store.saveEmailAuthChallenge(mk(cidOk, new Date(Date.now() + 10 * 60000)));
  check("E3.3 correct code", (await store.verifyAndConsumeEmailOtp(cidOk, "right")).status, "ok");
  check("E3.3 reuse after success", (await store.verifyAndConsumeEmailOtp(cidOk, "right")).status, "used");

  const cidExp = `ch_${runId}_exp`;
  await store.saveEmailAuthChallenge(mk(cidExp, new Date(Date.now() - 1000)));
  check("E3.4 expired challenge", (await store.verifyAndConsumeEmailOtp(cidExp, "right")).status, "expired");
}

// E4 Daily quota limit and Berlin day reset (SC6)
{
  console.log("\n## E4 Daily quota + Berlin day reset (SC6)");
  const uid = `e2e_${runId}_quota`;
  const user = newUser(uid, null);
  await store.createUser(user);
  const late = new Date("2026-12-07T22:59:59Z"); // 23:59:59 Berlin
  const next = new Date("2026-12-07T23:00:00Z"); // 00:00:00 Berlin, next day
  const allowed: boolean[] = [];
  for (let i = 0; i < 4; i++) allowed.push((await consumeUserToolQuota(user, config, store, late)).allowed);
  check("E4.1 free limit 3 at 23:59:59 Berlin", allowed, [true, true, true, false]);
  check("E4.1 usage_daily counter", await store.getDailyUsage(uid, getBerlinDayKey(late)), 3);
  const after = await consumeUserToolQuota(user, config, store, next);
  check("E4.2 00:00:00 Berlin starts a new day", [getBerlinDayKey(next), after.allowed, after.used], ["2026-12-08", true, 1]);
  const parallel = await Promise.all(Array.from({ length: 6 }, () => store.consumeDailyQuota(`${uid}_par`, "2026-12-08", 3)));
  check("E4.3 6 parallel consumes, limit 3 -> exactly 3 allowed", parallel.filter((r) => r.allowed).length, 3);
}

server.close();
await db.terminate();
console.log(`\n# ${checks - failures}/${checks} checks passed`);
process.exit(failures === 0 ? 0 : 1);
