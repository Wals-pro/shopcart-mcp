# Zustandsmaschinen in shopcart-mcp

Index der zustandsbehafteten Abläufe des gehosteten Servers. Jedes Dokument enthält ein Mermaid-`stateDiagram-v2`, eine Transitionstabelle mit Fundstellen, Invarianten sowie Fehlzustände und Recovery. Übergreifendes Format und die Maschinen der übrigen wals.pro-Produkte: `walspro.core/docs/architecture/state-machines/`.

| ID | Maschine | Persistenz | Kritikalität | Dokument |
|---|---|---|---|---|
| SC1 | Billing/Plan/Entitlement inkl. Grace-Ende | Firestore `users` | hoch (umsatzkritisch) | [sc1-billing-entitlement.md](sc1-billing-entitlement.md) |
| SC2 | Stripe-Webhook-Idempotenz (Claim, Lease, Release) | Firestore `stripe_events` | hoch | [sc2-stripe-webhook-idempotency.md](sc2-stripe-webhook-idempotency.md) |
| SC3 | OAuth-Refresh-Rotation und Token-Familie | Firestore `oauth_tokens`, `oauth_revoked_families` | hoch (Sicherheit) | [sc3-oauth-refresh-rotation.md](sc3-oauth-refresh-rotation.md) |
| SC4 | Email-OTP und Magic-Link | Firestore `auth_email_challenges`, Rate-Limiter in-memory | hoch (Sicherheit) | [sc4-email-otp-magic-link.md](sc4-email-otp-magic-link.md) |
| SC5 | OAuth-Code und DCR-Client-Lifecycle | Firestore `oauth_codes`, `oauth_clients` | mittel | [sc5-oauth-code-dcr-client.md](sc5-oauth-code-dcr-client.md) |
| SC6 | Tages-Quota je Nutzer und Berliner Tag | Firestore `usage_daily` | mittel | [sc6-daily-quota.md](sc6-daily-quota.md) |
| SC7 | Store-Readability (`ai_ready`, `partially_readable`, `not_publicly_readable`) | keine (pro Anfrage) | niedrig | [sc7-store-readability.md](sc7-store-readability.md) |
| SC8 | App-Readiness-Gate (`ok`, `not_ready`, `ready`) und Consent „zero-pre-consent“ (`public/assets/analytics.js`) | Browser-Speicher (Consent), keine (Readiness) | mittel (Datenschutz) | [sc8-app-readiness-consent.md](sc8-app-readiness-consent.md) |

Validierung: [E2E-VALIDATION.md](E2E-VALIDATION.md) (reproduzierbare Szenarien gegen den Firestore-Emulator, `pnpm run qa:e2e:state-machines`) und `tests/state-machines.test.ts` (Transitionstests).

## Pflege

- Wer eine Transition, einen Guard oder ein Firestore-Feld einer Maschine ändert, aktualisiert im selben PR das Dokument und die Tests.
- Zeilenangaben (`datei.ts:123`) beziehen sich auf den Stand des PRs, der das jeweilige Dokument zuletzt geändert hat; maßgeblich sind die Funktionsnamen.
- Consent (SC8): Vor einer Zustimmung lädt `analytics.js` weder `gtag.js` noch `dataLayer`, setzt keine `_ga*`-Cookies und sendet keine Anfrage an Google („zero-pre-consent“). Diese Zusage darf nicht aufgeweicht werden.
