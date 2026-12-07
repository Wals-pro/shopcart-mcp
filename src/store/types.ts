export type UserPlan = "free" | "pro";
export type UserStatus = "active" | "trialing" | "past_due" | "canceled";

export const USER_STATUSES: readonly UserStatus[] = ["active", "trialing", "past_due", "canceled"];

/**
 * SC1 billing state table (docs/state-machines/sc1-billing-entitlement.md).
 *
 * `plan` is the booked Stripe tier, `status` mirrors the Stripe subscription status. Neither is
 * an entitlement on its own: access is derived exclusively by `getEffectiveEntitlement`
 * (src/billing/quota.ts). Grace end is evaluated lazily from `currentPeriodEnd`; nothing is
 * written when grace ends, so `pro + past_due + expired currentPeriodEnd` is the one canonical
 * stored form of "dunning, grace over" (entitlement: free).
 *
 * Legal stored combinations (status -> allowed plans). Everything else is illegal and is
 * normalized fail-closed to `free + canceled`.
 */
export const LEGAL_BILLING_STATES: Readonly<Record<UserStatus, readonly UserPlan[]>> = {
  // free+active: never subscribed (default for new users); pro+active: paid
  active: ["free", "pro"],
  trialing: ["pro"],
  // pro+past_due: dunning (grace until currentPeriodEnd);
  // free+past_due: first payment of a delayed-payment checkout failed (never had Pro)
  past_due: ["free", "pro"],
  canceled: ["free"]
};

export function isUserStatus(value: unknown): value is UserStatus {
  return typeof value === "string" && (USER_STATUSES as readonly string[]).includes(value);
}

export function isLegalBillingState(plan: UserPlan, status: UserStatus): boolean {
  return LEGAL_BILLING_STATES[status]?.includes(plan) ?? false;
}

/**
 * Fail-closed normalization of a stored (plan, status) pair. Unknown status strings and illegal
 * combinations (e.g. pro+canceled, free+trialing) become free+canceled so they can never grant Pro.
 * A missing status field keeps the historical default `active` (all write paths set a status;
 * entitlement for free+active is free).
 */
export function normalizeBillingState(
  rawPlan: unknown,
  rawStatus: unknown
): { plan: UserPlan; status: UserStatus } {
  const plan: UserPlan = rawPlan === "pro" ? "pro" : "free";
  const status: UserStatus | null =
    rawStatus === undefined || rawStatus === null ? "active" : isUserStatus(rawStatus) ? rawStatus : null;
  if (status === null || !isLegalBillingState(plan, status)) {
    return { plan: "free", status: "canceled" };
  }
  return { plan, status };
}

/** Every subscription status the Stripe API documents (stripe-node 23, `Subscription.Status`). */
export type StripeSubscriptionStatus =
  | "active"
  | "trialing"
  | "past_due"
  | "canceled"
  | "incomplete"
  | "incomplete_expired"
  | "unpaid"
  | "paused";

/**
 * Stripe subscription.status -> stored (plan, status). Deterministic: independent of the
 * current time, so replaying the same event always yields the same stored state. Whether a
 * past_due subscription still grants Pro (grace) is decided only by the entitlement.
 *
 * Every documented Stripe status is mapped explicitly (the Record type forces a decision for
 * each one), so no paying subscription can fall through to the fail-closed default:
 * - active, trialing, past_due: the subscription is (or is still being) paid -> plan pro.
 * - canceled, incomplete_expired: terminal, no payment -> free+canceled.
 * - incomplete: first payment not (yet) completed, Pro was never granted -> free+canceled.
 * - unpaid: dunning exhausted, Stripe stopped collecting -> free+canceled.
 * - paused: trial ended without a payment method, no invoice is paid -> free+canceled.
 * Only status strings Stripe introduces in the future hit the fail-closed default free+canceled.
 * Same results as before SC1 for every status except past_due outside grace (see sc1 doc).
 */
export const STRIPE_SUBSCRIPTION_STATUS_MAP: Readonly<
  Record<StripeSubscriptionStatus, { plan: UserPlan; status: UserStatus }>
> = {
  active: { plan: "pro", status: "active" },
  trialing: { plan: "pro", status: "trialing" },
  past_due: { plan: "pro", status: "past_due" },
  canceled: { plan: "free", status: "canceled" },
  incomplete: { plan: "free", status: "canceled" },
  incomplete_expired: { plan: "free", status: "canceled" },
  unpaid: { plan: "free", status: "canceled" },
  paused: { plan: "free", status: "canceled" }
};

export function mapStripeSubscriptionStatus(stripeStatus: string): {
  plan: UserPlan;
  status: UserStatus;
} {
  const mapped = Object.prototype.hasOwnProperty.call(STRIPE_SUBSCRIPTION_STATUS_MAP, stripeStatus)
    ? STRIPE_SUBSCRIPTION_STATUS_MAP[stripeStatus as StripeSubscriptionStatus]
    : undefined;
  return mapped ? { ...mapped } : { plan: "free", status: "canceled" };
}

export type ClientAuthMethod = "none" | "client_secret_post" | "client_secret_basic";

export interface UserRecord {
  id: string;
  email: string;
  passwordHash: string;
  passwordSalt: string;
  plan: UserPlan;
  status: UserStatus;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  currentPeriodEnd: Date | null;
  lastStripeEventCreated?: number | null;
  deletedStripeSubscriptionIds?: string[];
  createdAt: Date;
  updatedAt: Date;
}

export type StripeWebhookUpdateKind =
  | "activate"
  | "subscription_update"
  | "subscription_delete"
  | "payment_failed"
  | "bind_customer";

export interface StripeWebhookUpdateParams {
  eventCreated: number;
  kind: StripeWebhookUpdateKind;
  subscriptionId?: string | null;
  stripeCustomerId?: string | null;
  plan?: UserPlan;
  status?: UserStatus;
  currentPeriodEnd?: Date | null;
}

export interface StripeWebhookUpdateResult {
  applied: boolean;
  reason?: string;
}

const MAX_DELETED_STRIPE_SUBSCRIPTION_IDS = 25;

export function normalizeDeletedStripeSubscriptionIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out.slice(-MAX_DELETED_STRIPE_SUBSCRIPTION_IDS);
}

/** Raw transition without the legal-target-state guard; use computeStripeWebhookUserTransition. */
function computeRawStripeWebhookUserTransition(
  existing: UserRecord,
  params: StripeWebhookUpdateParams
): {
  result: StripeWebhookUpdateResult;
  patch: Partial<Omit<UserRecord, "id" | "email" | "createdAt">> | null;
} {
  const deletedIds = normalizeDeletedStripeSubscriptionIds(existing.deletedStripeSubscriptionIds);
  const lastCreated =
    typeof existing.lastStripeEventCreated === "number" &&
    Number.isFinite(existing.lastStripeEventCreated)
      ? existing.lastStripeEventCreated
      : null;
  const eventCreated =
    typeof params.eventCreated === "number" &&
    Number.isFinite(params.eventCreated) &&
    params.eventCreated >= 0
      ? Math.floor(params.eventCreated)
      : 0;
  const subId =
    typeof params.subscriptionId === "string" && params.subscriptionId.length > 0
      ? params.subscriptionId
      : null;
  const nextWatermark = Math.max(lastCreated ?? 0, eventCreated);

  // 1. Tombstone protection: a deleted subscription can NEVER resurrect entitlement
  if (
    (params.kind === "activate" || params.kind === "subscription_update") &&
    subId !== null &&
    deletedIds.includes(subId)
  ) {
    return { result: { applied: false, reason: "subscription_deleted" }, patch: null };
  }

  // 2. Monotonic timestamp check (all non-delete events older than last processed event are stale)
  if (lastCreated !== null && eventCreated < lastCreated && params.kind !== "subscription_delete") {
    return { result: { applied: false, reason: "stale_event" }, patch: null };
  }

  // 3. Same-second tie-breaker after cancel
  if (
    lastCreated !== null &&
    eventCreated === lastCreated &&
    existing.status === "canceled" &&
    (params.kind === "activate" || params.kind === "subscription_update") &&
    (!subId || subId === existing.stripeSubscriptionId || deletedIds.includes(subId))
  ) {
    return { result: { applied: false, reason: "stale_same_second_after_cancel" }, patch: null };
  }

  switch (params.kind) {
    case "subscription_delete": {
      const nextDeletedIds =
        subId !== null
          ? [...deletedIds.filter((id) => id !== subId), subId].slice(
              -MAX_DELETED_STRIPE_SUBSCRIPTION_IDS
            )
          : deletedIds;
      const matchesActiveOrEmpty =
        !existing.stripeSubscriptionId || !subId || existing.stripeSubscriptionId === subId;

      if (!matchesActiveOrEmpty) {
        // Still record tombstone & advance watermark so the deleted sub can never resurrect later
        return {
          result: { applied: false, reason: "different_active_subscription" },
          patch: {
            deletedStripeSubscriptionIds: nextDeletedIds,
            lastStripeEventCreated: nextWatermark
          }
        };
      }

      return {
        result: { applied: true },
        patch: {
          plan: "free",
          status: "canceled",
          stripeSubscriptionId: null,
          currentPeriodEnd: null,
          deletedStripeSubscriptionIds: nextDeletedIds,
          lastStripeEventCreated: nextWatermark
        }
      };
    }

    case "payment_failed": {
      if (existing.status === "canceled") {
        return { result: { applied: false, reason: "already_canceled" }, patch: null };
      }
      if (subId !== null && deletedIds.includes(subId)) {
        return { result: { applied: false, reason: "subscription_deleted" }, patch: null };
      }
      if (
        subId !== null &&
        existing.stripeSubscriptionId !== null &&
        existing.stripeSubscriptionId !== subId
      ) {
        return { result: { applied: false, reason: "different_active_subscription" }, patch: null };
      }
      return {
        result: { applied: true },
        patch: {
          ...(params.plan !== undefined ? { plan: params.plan } : {}),
          status: "past_due",
          ...(params.stripeCustomerId && !existing.stripeCustomerId
            ? { stripeCustomerId: params.stripeCustomerId }
            : {}),
          lastStripeEventCreated: nextWatermark
        }
      };
    }

    case "bind_customer": {
      if (params.stripeCustomerId && !existing.stripeCustomerId) {
        return {
          result: { applied: true },
          patch: {
            stripeCustomerId: params.stripeCustomerId
          }
        };
      }
      return { result: { applied: false, reason: "no_change" }, patch: null };
    }

    case "activate": {
      return {
        result: { applied: true },
        patch: {
          plan: params.plan ?? "pro",
          status: params.status ?? "active",
          stripeCustomerId: params.stripeCustomerId ?? existing.stripeCustomerId,
          stripeSubscriptionId: subId ?? existing.stripeSubscriptionId,
          lastStripeEventCreated: nextWatermark
        }
      };
    }

    case "subscription_update": {
      return {
        result: { applied: true },
        patch: {
          plan: params.plan ?? existing.plan,
          status: params.status ?? existing.status,
          stripeCustomerId: params.stripeCustomerId ?? existing.stripeCustomerId,
          stripeSubscriptionId: subId ?? existing.stripeSubscriptionId,
          currentPeriodEnd: params.currentPeriodEnd ?? null,
          lastStripeEventCreated: nextWatermark
        }
      };
    }
  }
}

/**
 * Pure transactional state transition for Stripe webhook updates.
 * Shared between MemoryStore and FirestoreStore so both enforce identical
 * tombstone, monotonic watermark, same-second tie-breaker and legal-target-state invariants.
 *
 * Fail-closed guard: if a transition would ever produce an illegal (plan, status) pair
 * (see LEGAL_BILLING_STATES), the target is normalized to free+canceled instead of being
 * written as-is. Rejecting the event outright would keep a possibly stale Pro state.
 */
export function computeStripeWebhookUserTransition(
  existing: UserRecord,
  params: StripeWebhookUpdateParams
): {
  result: StripeWebhookUpdateResult;
  patch: Partial<Omit<UserRecord, "id" | "email" | "createdAt">> | null;
} {
  const out = computeRawStripeWebhookUserTransition(existing, params);
  if (!out.patch || (out.patch.plan === undefined && out.patch.status === undefined)) {
    return out;
  }
  const targetPlan = out.patch.plan ?? existing.plan;
  const targetStatus = out.patch.status ?? existing.status;
  if (isUserStatus(targetStatus) && isLegalBillingState(targetPlan, targetStatus)) {
    return out;
  }
  return {
    result: { applied: true, reason: "normalized_illegal_target_state" },
    patch: { ...out.patch, plan: "free", status: "canceled" }
  };
}

/**
 * SC2 Stripe webhook idempotency (docs/state-machines/sc2-stripe-webhook-idempotency.md).
 * stripe_events/{eventId}: absent -> processing (lease) -> done; processing -> absent on a
 * processing error (release). A processing claim whose lease expired (instance crashed after
 * claiming) may be taken over by a Stripe retry instead of being acknowledged as duplicate
 * forever. Documents without a `state` field were written by the pre-lease code and are
 * treated as done.
 */
export const STRIPE_EVENT_LEASE_MS = 10 * 60 * 1000;
export const STRIPE_EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export type StripeEventClaimDecision = "claim" | "duplicate" | "takeover";

function toMillis(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (value && typeof (value as { toMillis?: unknown }).toMillis === "function") {
    const ms = (value as { toMillis: () => number }).toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

export function decideStripeEventClaim(
  existing: Record<string, unknown> | undefined,
  now: Date
): StripeEventClaimDecision {
  if (!existing) return "claim";
  if (existing.state !== "processing") return "duplicate";
  const leaseUntil = toMillis(existing.leaseUntil);
  if (leaseUntil !== null && leaseUntil > now.getTime()) return "duplicate";
  return "takeover";
}

export interface OAuthClientRecord {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: ClientAuthMethod;
  clientSecretHash: string | null;
  scope: string;
  activated: boolean;
  createdAt: Date;
  expiresAt: Date;
}

export interface OAuthCodeRecord {
  codeHash: string;
  userId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  resource: string;
  scopes: string[];
  used: boolean;
  createdAt: Date;
  expiresAt: Date;
}

export interface OAuthTokenRecord {
  tokenHash: string;
  type: "access" | "refresh";
  familyId: string;
  userId: string;
  clientId: string;
  resource: string;
  scopes: string[];
  rotatedAt: Date | null;
  revoked: boolean;
  createdAt: Date;
  expiresAt: Date;
}

export interface WebSessionRecord {
  sessionHash: string;
  userId: string;
  createdAt: Date;
  expiresAt: Date;
}

export interface OAuthChallengeParams {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  resource: string;
  scope: string;
  state: string;
}

export type EmailChallengePurpose = "oauth" | "billing";

export interface EmailAuthChallengeRecord {
  challengeId: string;
  email: string;
  purpose: EmailChallengePurpose;
  lang: "de" | "en";
  otpHash: string;
  magicTokenHash: string;
  browserBindHash: string | null;
  oauthParams: OAuthChallengeParams | null;
  attempts: number;
  maxAttempts: number;
  used: boolean;
  createdAt: Date;
  expiresAt: Date;
}

export type EmailChallengeVerifyResult =
  | { status: "ok"; challenge: EmailAuthChallengeRecord }
  | { status: "invalid_code"; remainingAttempts: number }
  | { status: "locked" }
  | { status: "expired" }
  | { status: "used" }
  | { status: "not_found" }
  | { status: "browser_mismatch"; challenge: EmailAuthChallengeRecord };

export interface RotateRefreshTokenParams {
  tokenHash: string;
  expectedClientId: string;
  requestedResource?: string;
  nextAccessTokenHash: string;
  nextRefreshTokenHash: string;
  accessTtlSeconds: number;
  refreshTtlSeconds: number;
  now?: Date;
}

export type RefreshRotationResult =
  | {
      status: "ok";
      record: OAuthTokenRecord;
      accessToken: OAuthTokenRecord;
      refreshToken: OAuthTokenRecord;
    }
  | { status: "replayed"; familyId: string }
  | { status: "client_mismatch"; familyId: string }
  | { status: "resource_mismatch" }
  | { status: "invalid" };

export interface StorageBackend {
  ping(): Promise<boolean>;

  // Users
  getUserById(userId: string): Promise<UserRecord | null>;
  getUserByEmail(email: string): Promise<UserRecord | null>;
  getUserByStripeCustomerId(customerId: string): Promise<UserRecord | null>;
  createUser(user: UserRecord): Promise<boolean>;
  updateUser(userId: string, patch: Partial<Omit<UserRecord, "id" | "email" | "createdAt">>): Promise<void>;

  // DCR Clients
  getOAuthClient(clientId: string): Promise<OAuthClientRecord | null>;
  saveOAuthClient(client: OAuthClientRecord): Promise<void>;
  activateOAuthClient(clientId: string, newExpiresAt: Date): Promise<void>;

  // Authorization Codes
  saveOAuthCode(code: OAuthCodeRecord): Promise<void>;
  consumeOAuthCode(codeHash: string): Promise<OAuthCodeRecord | null>;

  // Tokens (Access & Refresh)
  saveOAuthToken(token: OAuthTokenRecord): Promise<void>;
  getOAuthToken(tokenHash: string): Promise<OAuthTokenRecord | null>;
  rotateRefreshToken(params: RotateRefreshTokenParams): Promise<RefreshRotationResult>;
  revokeToken(tokenHash: string): Promise<void>;
  revokeTokenFamily(familyId: string): Promise<void>;

  // Web sessions (for /billing)
  saveWebSession(session: WebSessionRecord): Promise<void>;
  getWebSession(sessionHash: string): Promise<WebSessionRecord | null>;
  deleteWebSession(sessionHash: string): Promise<void>;

  // Passwordless Email Auth Challenges (OTP + Magic Link)
  saveEmailAuthChallenge(challenge: EmailAuthChallengeRecord): Promise<void>;
  getEmailAuthChallenge(challengeId: string): Promise<EmailAuthChallengeRecord | null>;
  verifyAndConsumeEmailOtp(
    challengeId: string,
    expectedOtpHash: string,
    now?: Date
  ): Promise<EmailChallengeVerifyResult>;
  verifyAndConsumeEmailMagicLink(
    challengeId: string,
    expectedMagicTokenHash: string,
    browserBindHash: string | null,
    now?: Date
  ): Promise<EmailChallengeVerifyResult>;

  // Daily Usage Quota
  getDailyUsage(userId: string, dayKey: string): Promise<number>;
  consumeDailyQuota(
    userId: string,
    dayKey: string,
    limit: number
  ): Promise<{ allowed: boolean; used: number }>;

  // Stripe Webhook Idempotency & Transactional Entitlement Updates
  /** true = this delivery owns processing; false = duplicate (done, or processing under a live lease). */
  claimStripeEvent(eventId: string, type: string, now?: Date): Promise<boolean>;
  /** Marks a claimed event as processed (state done). */
  completeStripeEvent(eventId: string, now?: Date): Promise<void>;
  /** Drops the claim after a processing error so Stripe's retry can process the event. */
  releaseStripeEvent(eventId: string): Promise<void>;
  applyStripeWebhookUpdate(
    userId: string,
    params: StripeWebhookUpdateParams
  ): Promise<StripeWebhookUpdateResult>;
}
