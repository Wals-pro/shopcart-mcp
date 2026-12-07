import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  consumeUserToolQuota,
  getBerlinDayKey,
  getEffectiveEntitlement,
  isPaidProBillingState
} from "../src/billing/quota.js";
import { MemoryStore } from "../src/store/memory.js";
import {
  computeStripeWebhookUserTransition,
  decideStripeEventClaim,
  isLegalBillingState,
  LEGAL_BILLING_STATES,
  mapStripeSubscriptionStatus,
  STRIPE_SUBSCRIPTION_STATUS_MAP,
  normalizeBillingState,
  STRIPE_EVENT_LEASE_MS,
  USER_STATUSES,
  type EmailAuthChallengeRecord,
  type OAuthTokenRecord,
  type StripeWebhookUpdateParams,
  type UserPlan,
  type UserRecord,
  type UserStatus
} from "../src/store/types.js";

// State-machine tests for docs/state-machines/ (SC1 billing/entitlement, SC2 webhook idempotency,
// SC3 refresh rotation, SC4 email OTP/magic link, SC6 daily quota).

const NOW = new Date("2026-12-07T12:00:00+01:00");
const FUTURE = new Date(NOW.getTime() + 7 * 24 * 3600 * 1000);
const PAST = new Date(NOW.getTime() - 1000);
const PLANS: UserPlan[] = ["free", "pro"];

function makeUser(overrides: Partial<UserRecord> = {}): UserRecord {
  return {
    id: "user_sm_1",
    email: "sm@example.de",
    passwordHash: "",
    passwordSalt: "",
    plan: "free",
    status: "active",
    stripeCustomerId: "cus_sm_1",
    stripeSubscriptionId: null,
    currentPeriodEnd: null,
    lastStripeEventCreated: null,
    deletedStripeSubscriptionIds: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides
  };
}

function config(extra: Record<string, string> = {}) {
  return loadConfig({
    APP_ORIGIN: "https://shopcart.wals.pro",
    SESSION_SECRET: "s".repeat(40),
    FREE_DAILY_LIMIT: "3",
    PRO_DAILY_LIMIT: "500",
    PROMO_FREE_PRO_UNTIL: "2025-01-01T00:00:00Z",
    ...extra
  });
}

function apply(user: UserRecord, params: StripeWebhookUpdateParams): UserRecord {
  const { patch } = computeStripeWebhookUserTransition(user, params);
  return patch ? { ...user, ...patch } : user;
}

describe("SC1 billing state table (UserStatus x UserPlan)", () => {
  it("accepts exactly the six legal stored combinations and rejects pro+canceled and free+trialing", () => {
    const legal: string[] = [];
    for (const status of USER_STATUSES) {
      for (const plan of PLANS) {
        if (isLegalBillingState(plan, status)) legal.push(`${plan}+${status}`);
      }
    }
    expect(legal.sort()).toEqual(
      ["free+active", "pro+active", "pro+trialing", "free+past_due", "pro+past_due", "free+canceled"].sort()
    );
    expect(Object.keys(LEGAL_BILLING_STATES).sort()).toEqual([...USER_STATUSES].sort());
  });

  it("normalizes stored values fail-closed: unknown status or illegal pair -> free+canceled, missing status -> active", () => {
    expect(normalizeBillingState("pro", "active")).toEqual({ plan: "pro", status: "active" });
    expect(normalizeBillingState("pro", "past_due")).toEqual({ plan: "pro", status: "past_due" });
    expect(normalizeBillingState("free", "past_due")).toEqual({ plan: "free", status: "past_due" });
    expect(normalizeBillingState("free", undefined)).toEqual({ plan: "free", status: "active" });
    expect(normalizeBillingState(undefined, undefined)).toEqual({ plan: "free", status: "active" });
    // Illegal / unknown values can never grant Pro
    expect(normalizeBillingState("pro", "canceled")).toEqual({ plan: "free", status: "canceled" });
    expect(normalizeBillingState("free", "trialing")).toEqual({ plan: "free", status: "canceled" });
    expect(normalizeBillingState("pro", "unpaid")).toEqual({ plan: "free", status: "canceled" });
    expect(normalizeBillingState("pro", "ACTIVE")).toEqual({ plan: "free", status: "canceled" });
    expect(normalizeBillingState("pro", 1)).toEqual({ plan: "free", status: "canceled" });
    expect(normalizeBillingState("enterprise", "active")).toEqual({ plan: "free", status: "active" });
  });

  it("maps every Stripe subscription status deterministically; unknown statuses fail closed", () => {
    // Every documented Stripe status has an explicit, deliberate entry (no silent fall-through).
    expect(Object.keys(STRIPE_SUBSCRIPTION_STATUS_MAP).sort()).toEqual(
      ["active", "canceled", "incomplete", "incomplete_expired", "past_due", "paused", "trialing", "unpaid"]
    );
    expect(mapStripeSubscriptionStatus("active")).toEqual({ plan: "pro", status: "active" });
    expect(mapStripeSubscriptionStatus("trialing")).toEqual({ plan: "pro", status: "trialing" });
    // past_due is time-independent: grace is decided only by the entitlement
    expect(mapStripeSubscriptionStatus("past_due")).toEqual({ plan: "pro", status: "past_due" });
    for (const s of [
      "canceled",
      "unpaid",
      "incomplete",
      "incomplete_expired",
      "paused",
      "something_new",
      "",
      "__proto__",
      "constructor",
      "toString"
    ]) {
      expect(mapStripeSubscriptionStatus(s)).toEqual({ plan: "free", status: "canceled" });
    }
  });
});

describe("SC1 entitlement derivation (pro | pro_promo | free) incl. grace end", () => {
  const cases: Array<[UserPlan, UserStatus, Date | null, boolean]> = [
    ["pro", "active", null, true],
    ["pro", "active", PAST, true],
    ["pro", "trialing", null, true],
    ["pro", "past_due", FUTURE, true], // grace
    ["pro", "past_due", PAST, false], // grace over
    ["pro", "past_due", null, false],
    ["pro", "canceled", FUTURE, false], // illegal pair never grants Pro
    ["free", "active", FUTURE, false],
    ["free", "past_due", FUTURE, false],
    ["free", "canceled", FUTURE, false],
    ["free", "trialing", FUTURE, false]
  ];
  for (const [plan, status, periodEnd, paid] of cases) {
    it(`${plan}+${status} periodEnd=${periodEnd === null ? "null" : periodEnd === PAST ? "past" : "future"} -> ${paid ? "pro" : "not paid"}`, () => {
      expect(isPaidProBillingState({ plan, status, currentPeriodEnd: periodEnd }, NOW)).toBe(paid);
      const ent = getEffectiveEntitlement(makeUser({ plan, status, currentPeriodEnd: periodEnd }), config(), NOW);
      expect(ent.effectivePlan).toBe(paid ? "pro" : "free");
      expect(ent.dailyLimit).toBe(paid ? 500 : 3);
    });
  }

  it("ends grace exactly at currentPeriodEnd (strictly greater than now) without any write", () => {
    const user = makeUser({ plan: "pro", status: "past_due", currentPeriodEnd: NOW });
    expect(isPaidProBillingState(user, new Date(NOW.getTime() - 1))).toBe(true);
    expect(isPaidProBillingState(user, NOW)).toBe(false);
    expect(isPaidProBillingState(user, new Date(NOW.getTime() + 1))).toBe(false);
  });

  it("grants pro_promo to non-paying users while the promo runs, and paid Pro wins over promo", () => {
    const promo = config({ PROMO_FREE_PRO_UNTIL: FUTURE.toISOString() });
    const expired = makeUser({ plan: "pro", status: "past_due", currentPeriodEnd: PAST });
    expect(getEffectiveEntitlement(expired, promo, NOW).effectivePlan).toBe("pro_promo");
    expect(getEffectiveEntitlement(expired, promo, NOW).isPaidPro).toBe(false);
    const paid = makeUser({ plan: "pro", status: "active" });
    expect(getEffectiveEntitlement(paid, promo, NOW)).toMatchObject({ effectivePlan: "pro", isPaidPro: true });
  });
});

describe("SC1 webhook transitions (all kinds x all legal start states)", () => {
  const starts: Array<[UserPlan, UserStatus]> = [
    ["free", "active"],
    ["pro", "active"],
    ["pro", "trialing"],
    ["free", "past_due"],
    ["pro", "past_due"],
    ["free", "canceled"]
  ];
  const events: Array<[string, StripeWebhookUpdateParams]> = [
    ["activate", { eventCreated: 200, kind: "activate", plan: "pro", status: "active", subscriptionId: "sub_1" }],
    ["update:active", { eventCreated: 200, kind: "subscription_update", ...mapStripeSubscriptionStatus("active"), subscriptionId: "sub_1", currentPeriodEnd: FUTURE }],
    ["update:past_due", { eventCreated: 200, kind: "subscription_update", ...mapStripeSubscriptionStatus("past_due"), subscriptionId: "sub_1", currentPeriodEnd: FUTURE }],
    ["update:unpaid", { eventCreated: 200, kind: "subscription_update", ...mapStripeSubscriptionStatus("unpaid"), subscriptionId: "sub_1", currentPeriodEnd: FUTURE }],
    ["delete", { eventCreated: 200, kind: "subscription_delete", subscriptionId: "sub_1" }],
    ["invoice.payment_failed", { eventCreated: 200, kind: "payment_failed", status: "past_due" }],
    ["async_payment_failed", { eventCreated: 200, kind: "payment_failed", plan: "free", status: "past_due", subscriptionId: "sub_1" }],
    ["bind_customer", { eventCreated: 200, kind: "bind_customer", stripeCustomerId: "cus_new" }]
  ];

  const expected: Record<string, (from: [UserPlan, UserStatus]) => [UserPlan, UserStatus]> = {
    activate: () => ["pro", "active"],
    "update:active": () => ["pro", "active"],
    "update:past_due": () => ["pro", "past_due"],
    "update:unpaid": () => ["free", "canceled"],
    delete: () => ["free", "canceled"],
    // canceled is terminal for payment failures (already_canceled)
    "invoice.payment_failed": ([plan, status]) => (status === "canceled" ? [plan, status] : [plan, "past_due"]),
    async_payment_failed: ([plan, status]) => (status === "canceled" ? [plan, status] : ["free", "past_due"]),
    bind_customer: (from) => from
  };

  for (const from of starts) {
    for (const [name, params] of events) {
      it(`${from[0]}+${from[1]} --${name}--> ${expected[name]!(from).join("+")} (always a legal state)`, () => {
        const user = makeUser({
          plan: from[0],
          status: from[1],
          stripeSubscriptionId: from[0] === "pro" ? "sub_1" : null,
          lastStripeEventCreated: 100
        });
        const next = apply(user, params);
        expect([next.plan, next.status]).toEqual(expected[name]!(from));
        expect(isLegalBillingState(next.plan, next.status)).toBe(true);
      });
    }
  }

  it("normalizes a transition that would produce an illegal pair to free+canceled instead of writing it", () => {
    const user = makeUser({ plan: "pro", status: "active", stripeSubscriptionId: "sub_1", lastStripeEventCreated: 100 });
    const { result, patch } = computeStripeWebhookUserTransition(user, {
      eventCreated: 200,
      kind: "subscription_update",
      plan: "pro",
      status: "canceled",
      subscriptionId: "sub_1"
    });
    expect(result).toEqual({ applied: true, reason: "normalized_illegal_target_state" });
    expect(patch).toMatchObject({ plan: "free", status: "canceled", lastStripeEventCreated: 200 });
  });

  it("walks Checkout -> Active -> PaymentFailed -> PastDue(grace) -> grace end -> Resume / Canceled without hybrid states", () => {
    const cfg = config();
    let u = makeUser({ lastStripeEventCreated: null });
    u = apply(u, { eventCreated: 100, kind: "activate", plan: "pro", status: "active", subscriptionId: "sub_1", stripeCustomerId: "cus_sm_1" });
    expect([u.plan, u.status, u.stripeSubscriptionId]).toEqual(["pro", "active", "sub_1"]);
    // renewal advances the period, then the invoice fails
    u = apply(u, { eventCreated: 110, kind: "subscription_update", ...mapStripeSubscriptionStatus("active"), subscriptionId: "sub_1", currentPeriodEnd: FUTURE });
    u = apply(u, { eventCreated: 111, kind: "payment_failed", status: "past_due" });
    u = apply(u, { eventCreated: 112, kind: "subscription_update", ...mapStripeSubscriptionStatus("past_due"), subscriptionId: "sub_1", currentPeriodEnd: FUTURE });
    expect([u.plan, u.status]).toEqual(["pro", "past_due"]);
    expect(getEffectiveEntitlement(u, cfg, NOW).effectivePlan).toBe("pro"); // grace

    // grace end: nothing is written; the stored state is the canonical pro+past_due, entitlement is free
    const afterGrace = new Date(FUTURE.getTime() + 1);
    expect(getEffectiveEntitlement(u, cfg, afterGrace).effectivePlan).toBe("free");
    expect(isLegalBillingState(u.plan, u.status)).toBe(true);

    // a late past_due update after the period end yields the same stored state (deterministic)
    const late = apply(u, { eventCreated: 113, kind: "subscription_update", ...mapStripeSubscriptionStatus("past_due"), subscriptionId: "sub_1", currentPeriodEnd: FUTURE });
    expect([late.plan, late.status, late.currentPeriodEnd]).toEqual([u.plan, u.status, u.currentPeriodEnd]);

    // Resume: customer pays -> Stripe sends active with the next period
    const resumed = apply(u, { eventCreated: 120, kind: "subscription_update", ...mapStripeSubscriptionStatus("active"), subscriptionId: "sub_1", currentPeriodEnd: new Date(FUTURE.getTime() + 30 * 86400000) });
    expect(getEffectiveEntitlement(resumed, cfg, afterGrace)).toMatchObject({ effectivePlan: "pro", isPaidPro: true });

    // Canceled: dunning exhausted -> subscription deleted
    const canceled = apply(u, { eventCreated: 130, kind: "subscription_delete", subscriptionId: "sub_1" });
    expect([canceled.plan, canceled.status, canceled.stripeSubscriptionId, canceled.currentPeriodEnd]).toEqual(["free", "canceled", null, null]);
    expect(canceled.deletedStripeSubscriptionIds).toEqual(["sub_1"]);
  });

  it("never steps back on out-of-order webhooks (older event after newer one)", () => {
    const base = makeUser({ plan: "pro", status: "active", stripeSubscriptionId: "sub_1", currentPeriodEnd: FUTURE, lastStripeEventCreated: 200 });

    // older past_due / payment_failed after a newer active -> stale
    for (const params of [
      { eventCreated: 150, kind: "subscription_update", ...mapStripeSubscriptionStatus("past_due"), subscriptionId: "sub_1", currentPeriodEnd: PAST },
      { eventCreated: 150, kind: "payment_failed", status: "past_due" },
      { eventCreated: 150, kind: "payment_failed", plan: "free", status: "past_due", subscriptionId: "sub_1" },
      { eventCreated: 150, kind: "activate", plan: "pro", status: "active", subscriptionId: "sub_1" }
    ] as StripeWebhookUpdateParams[]) {
      const { result, patch } = computeStripeWebhookUserTransition(base, params);
      expect(result).toEqual({ applied: false, reason: "stale_event" });
      expect(patch).toBeNull();
    }

    // older active after a newer past_due -> stale (no resurrection of Pro)
    const pastDue = makeUser({ plan: "pro", status: "past_due", stripeSubscriptionId: "sub_1", currentPeriodEnd: PAST, lastStripeEventCreated: 200 });
    expect(
      computeStripeWebhookUserTransition(pastDue, { eventCreated: 199, kind: "subscription_update", ...mapStripeSubscriptionStatus("active"), subscriptionId: "sub_1", currentPeriodEnd: FUTURE }).result
    ).toEqual({ applied: false, reason: "stale_event" });

    // older activate after a newer delete -> tombstone wins, even with a newer timestamp
    const deleted = apply(base, { eventCreated: 300, kind: "subscription_delete", subscriptionId: "sub_1" });
    expect(computeStripeWebhookUserTransition(deleted, { eventCreated: 250, kind: "activate", plan: "pro", status: "active", subscriptionId: "sub_1" }).result).toEqual({ applied: false, reason: "subscription_deleted" });
    expect(computeStripeWebhookUserTransition(deleted, { eventCreated: 400, kind: "subscription_update", ...mapStripeSubscriptionStatus("active"), subscriptionId: "sub_1" }).result).toEqual({ applied: false, reason: "subscription_deleted" });

    // a delete is terminal for its subscription and applies even if older (Stripe never revives it)
    const olderDelete = computeStripeWebhookUserTransition(base, { eventCreated: 150, kind: "subscription_delete", subscriptionId: "sub_1" });
    expect(olderDelete.result).toEqual({ applied: true });
    expect(olderDelete.patch).toMatchObject({ plan: "free", status: "canceled", lastStripeEventCreated: 200 });

    // a delete of an old subscription never cancels a different active one
    const other = computeStripeWebhookUserTransition(base, { eventCreated: 260, kind: "subscription_delete", subscriptionId: "sub_old" });
    expect(other.result).toEqual({ applied: false, reason: "different_active_subscription" });
    expect(other.patch).toEqual({ deletedStripeSubscriptionIds: ["sub_old"], lastStripeEventCreated: 260 });
  });
});

describe("SC2 Stripe webhook idempotency (claim / lease / complete / release)", () => {
  it("decides claim, duplicate and takeover from the stored claim document", () => {
    expect(decideStripeEventClaim(undefined, NOW)).toBe("claim");
    expect(decideStripeEventClaim({ state: "done" }, NOW)).toBe("duplicate");
    // pre-lease documents (no state field) were only left behind by the old code -> treated as done
    expect(decideStripeEventClaim({ type: "x", processedAt: NOW }, NOW)).toBe("duplicate");
    expect(decideStripeEventClaim({ state: "processing", leaseUntil: new Date(NOW.getTime() + 1) }, NOW)).toBe("duplicate");
    expect(decideStripeEventClaim({ state: "processing", leaseUntil: NOW }, NOW)).toBe("takeover");
    expect(decideStripeEventClaim({ state: "processing" }, NOW)).toBe("takeover");
    expect(
      decideStripeEventClaim({ state: "processing", leaseUntil: { toMillis: () => NOW.getTime() + 5000 } }, NOW)
    ).toBe("duplicate");
  });

  it("acknowledges duplicates, releases on error and lets a retry take over a crashed claim after the lease", async () => {
    const store = new MemoryStore();
    expect(await store.claimStripeEvent("evt_1", "t", NOW)).toBe(true);
    // in-flight duplicate delivery
    expect(await store.claimStripeEvent("evt_1", "t", NOW)).toBe(false);
    await store.completeStripeEvent("evt_1");
    // processed: duplicate forever (also after the lease)
    expect(await store.claimStripeEvent("evt_1", "t", new Date(NOW.getTime() + STRIPE_EVENT_LEASE_MS * 10))).toBe(false);

    // processing error -> release -> retry claims again
    expect(await store.claimStripeEvent("evt_2", "t", NOW)).toBe(true);
    await store.releaseStripeEvent("evt_2");
    expect(await store.claimStripeEvent("evt_2", "t", NOW)).toBe(true);

    // crash after claim (neither complete nor release): duplicate within the lease, takeover after it
    expect(await store.claimStripeEvent("evt_3", "t", NOW)).toBe(true);
    expect(await store.claimStripeEvent("evt_3", "t", new Date(NOW.getTime() + STRIPE_EVENT_LEASE_MS - 1))).toBe(false);
    expect(await store.claimStripeEvent("evt_3", "t", new Date(NOW.getTime() + STRIPE_EVENT_LEASE_MS))).toBe(true);
  });
});

function token(overrides: Partial<OAuthTokenRecord>): OAuthTokenRecord {
  return {
    tokenHash: "rt_0",
    type: "refresh",
    familyId: "fam_1",
    userId: "user_sm_1",
    clientId: "client_a",
    resource: "https://shopcart.wals.pro/mcp",
    scopes: ["mcp"],
    rotatedAt: null,
    revoked: false,
    createdAt: NOW,
    expiresAt: new Date(NOW.getTime() + 30 * 86400000),
    ...overrides
  };
}

function rotate(store: MemoryStore, tokenHash: string, n: number, extra: Partial<Parameters<MemoryStore["rotateRefreshToken"]>[0]> = {}) {
  return store.rotateRefreshToken({
    tokenHash,
    expectedClientId: "client_a",
    nextAccessTokenHash: `at_${n}`,
    nextRefreshTokenHash: `rt_${n}`,
    accessTtlSeconds: 3600,
    refreshTtlSeconds: 30 * 86400,
    now: NOW,
    ...extra
  });
}

describe("SC3 OAuth refresh rotation / token family", () => {
  it("rotates normally: old refresh token marked rotated, new pair in the same family", async () => {
    const store = new MemoryStore();
    await store.saveOAuthToken(token({}));
    const res = await rotate(store, "rt_0", 1);
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;
    expect(res.refreshToken.familyId).toBe("fam_1");
    expect((await store.getOAuthToken("rt_0"))!.rotatedAt).toEqual(NOW);
    expect((await store.getOAuthToken("rt_1"))!.revoked).toBe(false);
    expect((await rotate(store, "rt_1", 2)).status).toBe("ok");
  });

  it("revokes the whole family when a rotated refresh token is replayed", async () => {
    const store = new MemoryStore();
    await store.saveOAuthToken(token({}));
    await rotate(store, "rt_0", 1);
    const replay = await rotate(store, "rt_0", 99);
    expect(replay).toEqual({ status: "replayed", familyId: "fam_1" });
    for (const h of ["rt_0", "rt_1", "at_1"]) {
      expect((await store.getOAuthToken(h))!.revoked).toBe(true);
    }
    // the legitimate successor is dead too (fail-closed) -> recovery is a new authorization code flow
    expect((await rotate(store, "rt_1", 2)).status).toBe("invalid");
  });

  it("revokes the family on client_mismatch but not on resource_mismatch", async () => {
    const store = new MemoryStore();
    await store.saveOAuthToken(token({}));
    const rm = await rotate(store, "rt_0", 1, { requestedResource: "https://evil.example/mcp" });
    expect(rm).toEqual({ status: "resource_mismatch" });
    expect((await store.getOAuthToken("rt_0"))!.revoked).toBe(false);
    expect((await rotate(store, "rt_0", 2)).status).toBe("ok");

    await store.saveOAuthToken(token({ tokenHash: "rt_b", familyId: "fam_2" }));
    const cm = await rotate(store, "rt_b", 3, { expectedClientId: "client_other" });
    expect(cm).toEqual({ status: "client_mismatch", familyId: "fam_2" });
    expect((await store.getOAuthToken("rt_b"))!.revoked).toBe(true);
  });

  it("rejects expired and access tokens as invalid without touching the family", async () => {
    const store = new MemoryStore();
    await store.saveOAuthToken(token({ expiresAt: NOW }));
    expect((await rotate(store, "rt_0", 1)).status).toBe("invalid");
    await store.saveOAuthToken(token({ tokenHash: "at_x", type: "access", familyId: "fam_3" }));
    expect((await rotate(store, "at_x", 2)).status).toBe("invalid");
    expect((await store.getOAuthToken("at_x"))!.revoked).toBe(false);
  });
});

function challenge(overrides: Partial<EmailAuthChallengeRecord> = {}): EmailAuthChallengeRecord {
  return {
    challengeId: "ch_1",
    email: "sm@example.de",
    purpose: "oauth",
    lang: "de",
    otpHash: "otp_ok",
    magicTokenHash: "magic_ok",
    browserBindHash: "bind_ok",
    oauthParams: null,
    attempts: 0,
    maxAttempts: 5,
    used: false,
    createdAt: NOW,
    expiresAt: new Date(NOW.getTime() + 10 * 60 * 1000),
    ...overrides
  };
}

describe("SC4 email OTP / magic link challenge", () => {
  it("locks after 5 wrong attempts; afterwards even the correct code and magic link fail", async () => {
    const store = new MemoryStore();
    await store.saveEmailAuthChallenge(challenge());
    for (let i = 1; i <= 4; i++) {
      expect(await store.verifyAndConsumeEmailOtp("ch_1", "wrong", NOW)).toEqual({ status: "invalid_code", remainingAttempts: 5 - i });
    }
    expect(await store.verifyAndConsumeEmailOtp("ch_1", "wrong", NOW)).toEqual({ status: "locked" });
    expect(await store.verifyAndConsumeEmailOtp("ch_1", "otp_ok", NOW)).toEqual({ status: "locked" });
    expect((await store.verifyAndConsumeEmailMagicLink("ch_1", "magic_ok", "bind_ok", NOW)).status).toBe("locked");
  });

  it("shares the attempt budget between OTP and magic link", async () => {
    const store = new MemoryStore();
    await store.saveEmailAuthChallenge(challenge({ maxAttempts: 2 }));
    expect((await store.verifyAndConsumeEmailMagicLink("ch_1", "bad", "bind_ok", NOW)).status).toBe("invalid_code");
    expect((await store.verifyAndConsumeEmailOtp("ch_1", "bad", NOW)).status).toBe("locked");
  });

  it("expires at expiresAt (inclusive) and reports used after a successful consume", async () => {
    const store = new MemoryStore();
    await store.saveEmailAuthChallenge(challenge());
    const exp = new Date(NOW.getTime() + 10 * 60 * 1000);
    expect((await store.verifyAndConsumeEmailOtp("ch_1", "otp_ok", exp)).status).toBe("expired");
    expect((await store.verifyAndConsumeEmailOtp("ch_1", "otp_ok", new Date(exp.getTime() - 1))).status).toBe("ok");
    expect((await store.verifyAndConsumeEmailOtp("ch_1", "otp_ok", NOW)).status).toBe("used");
    expect((await store.verifyAndConsumeEmailMagicLink("ch_1", "magic_ok", "bind_ok", NOW)).status).toBe("used");
    expect((await store.verifyAndConsumeEmailOtp("missing", "otp_ok", NOW)).status).toBe("not_found");
  });

  it("browser_mismatch neither consumes the challenge nor counts an attempt; same browser or OTP still succeeds", async () => {
    const store = new MemoryStore();
    await store.saveEmailAuthChallenge(challenge());
    expect((await store.verifyAndConsumeEmailMagicLink("ch_1", "magic_ok", "bind_other", NOW)).status).toBe("browser_mismatch");
    expect((await store.verifyAndConsumeEmailMagicLink("ch_1", "magic_ok", null, NOW)).status).toBe("browser_mismatch");
    const rec = (await store.getEmailAuthChallenge("ch_1"))!;
    expect([rec.used, rec.attempts]).toEqual([false, 0]);
    expect((await store.verifyAndConsumeEmailMagicLink("ch_1", "magic_ok", "bind_ok", NOW)).status).toBe("ok");

    // billing challenges are not browser-bound
    await store.saveEmailAuthChallenge(challenge({ challengeId: "ch_b", purpose: "billing" }));
    expect((await store.verifyAndConsumeEmailMagicLink("ch_b", "magic_ok", null, NOW)).status).toBe("ok");
  });
});

describe("SC6 daily quota (userId, Berlin dayKey)", () => {
  it("derives the Berlin day key across midnight and both DST switches", () => {
    expect(getBerlinDayKey(new Date("2026-12-07T22:59:59Z"))).toBe("2026-12-07");
    expect(getBerlinDayKey(new Date("2026-12-07T23:00:00Z"))).toBe("2026-12-08");
    // CEST (UTC+2): Berlin midnight is 22:00Z
    expect(getBerlinDayKey(new Date("2026-07-01T21:59:59Z"))).toBe("2026-07-01");
    expect(getBerlinDayKey(new Date("2026-07-01T22:00:00Z"))).toBe("2026-07-02");
    // DST start 29.03.2026 and end 25.10.2026
    expect(getBerlinDayKey(new Date("2026-03-28T23:00:00Z"))).toBe("2026-03-29");
    expect(getBerlinDayKey(new Date("2026-03-29T21:59:59Z"))).toBe("2026-03-29");
    expect(getBerlinDayKey(new Date("2026-03-29T22:00:00Z"))).toBe("2026-03-30");
    expect(getBerlinDayKey(new Date("2026-10-25T22:59:59Z"))).toBe("2026-10-25");
    expect(getBerlinDayKey(new Date("2026-10-25T23:00:00Z"))).toBe("2026-10-26");
  });

  it("allows exactly `limit` calls per day, denies the next without counting it, and resets on the next Berlin day", async () => {
    const store = new MemoryStore();
    const cfg = config();
    const user = makeUser();
    const beforeMidnight = new Date("2026-12-07T22:59:00Z");
    const results = [];
    for (let i = 0; i < 4; i++) results.push(await consumeUserToolQuota(user, cfg, store, beforeMidnight));
    expect(results.map((r) => [r.allowed, r.used])).toEqual([
      [true, 1],
      [true, 2],
      [true, 3],
      [false, 3]
    ]);
    expect(results[3]).toMatchObject({ limit: 3, dayKey: "2026-12-07", plan: "free" });
    expect(await store.getDailyUsage(user.id, "2026-12-07")).toBe(3);

    const afterMidnight = new Date("2026-12-07T23:00:00Z");
    expect(await consumeUserToolQuota(user, cfg, store, afterMidnight)).toMatchObject({ allowed: true, used: 1, dayKey: "2026-12-08" });
  });

  it("applies the limit of the current entitlement: grace end mid-day drops a pro user to the free limit", async () => {
    const store = new MemoryStore();
    const cfg = config();
    const user = makeUser({ plan: "pro", status: "past_due", currentPeriodEnd: new Date("2026-12-07T15:00:00Z") });
    for (let i = 0; i < 5; i++) {
      expect((await consumeUserToolQuota(user, cfg, store, new Date("2026-12-07T14:00:00Z"))).allowed).toBe(true);
    }
    const after = await consumeUserToolQuota(user, cfg, store, new Date("2026-12-07T15:00:01Z"));
    expect(after).toMatchObject({ allowed: false, used: 5, limit: 3, plan: "free" });
  });

  it("is atomic under concurrent calls: never more than `limit` allowed", async () => {
    const store = new MemoryStore();
    const results = await Promise.all(Array.from({ length: 20 }, () => store.consumeDailyQuota("u", "2026-12-07", 5)));
    expect(results.filter((r) => r.allowed)).toHaveLength(5);
    expect(await store.getDailyUsage("u", "2026-12-07")).toBe(5);
  });
});
