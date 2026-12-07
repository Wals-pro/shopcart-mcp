# SC1 Billing/Plan/Entitlement — welcher Tarif gebucht ist und welcher Zugriff daraus folgt

Owner/Repo: shopcart-mcp · Persistenz: Firestore `users/{userId}` (`plan`, `status`, `currentPeriodEnd`, `stripeSubscriptionId`, `lastStripeEventCreated`, `deletedStripeSubscriptionIds`) · Prio: hoch (umsatzkritisch)

Alle Fundstellen beziehen sich auf den Stand des PRs, der dieses Dokument eingeführt hat.

## Modell in zwei Ebenen

1. **Gespeicherter Zustand** `(plan, status)`: Spiegel des Stripe-Abos. `plan` ist der **gebuchte Tarif**, `status` der Stripe-Abostatus. Er wird ausschließlich durch Stripe-Webhooks geändert (`computeStripeWebhookUserTransition`, `src/store/types.ts:322`).
2. **Entitlement** `pro | pro_promo | free`: wird bei jedem Zugriff rein funktional abgeleitet (`isPaidProBillingState`, `src/billing/quota.ts:28`, und `getEffectiveEntitlement`, `src/billing/quota.ts:47`). Zugriffsentscheidungen (Tageslimit, Billing-Anzeige) lesen **nur** das Entitlement, nie `plan` direkt (`src/billing/quota.ts:81`, `src/web/billing.ts:352`).

Daraus folgt die zentrale Invariante zum **Grace-Ende**: Beim Ablauf von `currentPeriodEnd` wird nichts geschrieben. `pro + past_due + currentPeriodEnd ≤ jetzt` ist die eine kanonische Speicherform für „Mahnlauf, Grace vorbei“; das Entitlement ist dann `free`. Das ist kein Hybridzustand, sondern ein legaler, deterministischer Zustand. Es gibt keinen Schreibjob (Freigabe 06.12.2026).

## Zustände & Übergänge (gespeicherter Zustand)

```mermaid
stateDiagram-v2
  [*] --> free_active: Konto angelegt
  free_active --> pro_active: checkout.session.completed paid / async_payment_succeeded
  free_active --> free_past_due: async_payment_failed
  free_past_due --> pro_active: async_payment_succeeded / subscription.updated active
  pro_active --> pro_trialing: subscription.updated trialing
  pro_trialing --> pro_active: subscription.updated active
  pro_active --> pro_past_due: invoice.payment_failed / subscription.updated past_due
  pro_trialing --> pro_past_due: invoice.payment_failed / subscription.updated past_due
  pro_past_due --> pro_active: subscription.updated active (Resume)
  pro_active --> free_canceled: subscription.deleted / updated unpaid, canceled, incomplete, paused
  pro_trialing --> free_canceled: subscription.deleted / updated sonstiger Status
  pro_past_due --> free_canceled: subscription.deleted / updated unpaid, canceled
  free_canceled --> pro_active: neues Abo (neue subscriptionId)
  note right of pro_past_due
    Entitlement pro bis currentPeriodEnd (Grace),
    danach free ohne Schreibvorgang
  end note
```

Legale Kombinationen (`LEGAL_BILLING_STATES`, `src/store/types.ts:18`):

| status \ plan | free | pro |
|---|---|---|
| `active` | ✅ nie abonniert (Default) | ✅ bezahlt |
| `trialing` | ❌ → `free+canceled` | ✅ Testphase |
| `past_due` | ✅ erste Zahlung (SEPA o. ä.) gescheitert, nie Pro | ✅ Mahnlauf, Grace bis `currentPeriodEnd` |
| `canceled` | ✅ beendet | ❌ → `free+canceled` |

Illegale Paare und unbekannte Status-Strings werden **fail-closed** zu `free+canceled` normalisiert: beim Lesen aus Firestore (`normalizeBillingState`, `src/store/types.ts:42`, genutzt in `src/store/firestore.ts:100`) und als letzter Guard jeder Webhook-Transition (`src/store/types.ts:322`). Ein fehlendes `status`-Feld bleibt beim historischen Default `active` (alle Schreibpfade setzen einen Status: `src/auth/email-otp.ts:104` und die Transitionen); bei `plan=free` ist das Entitlement ohnehin `free`.

## Transitionstabelle (Webhook → gespeicherter Zustand)

Stripe-Status-Mapping (`STRIPE_SUBSCRIPTION_STATUS_MAP`, `src/store/types.ts:81`): Jeder von Stripe dokumentierte Abostatus hat einen eigenen, bewusst gewählten Eintrag; der Typ `Record<StripeSubscriptionStatus, …>` erzwingt das beim Kompilieren, ein Test prüft die vollständige Schlüsselliste. Das Mapping ist zeitunabhängig: dasselbe Event ergibt immer denselben Zustand.

| Stripe-Status | Bedeutung bei Stripe | Gespeichert | Entitlement |
|---|---|---|---|
| `active` | bezahlt | `pro+active` | `pro` |
| `trialing` | Testphase | `pro+trialing` | `pro` |
| `past_due` | Zahlung gescheitert, Mahnlauf läuft | `pro+past_due` | `pro` bis `currentPeriodEnd`, danach `free` |
| `canceled` | gekündigt, terminal | `free+canceled` | `free` |
| `incomplete` | erste Zahlung noch nicht abgeschlossen, Pro nie gewährt | `free+canceled` | `free` |
| `incomplete_expired` | erste Zahlung nicht binnen 23 h, terminal | `free+canceled` | `free` |
| `unpaid` | Mahnlauf erschöpft, Stripe zieht nicht mehr ein | `free+canceled` | `free` |
| `paused` | Testphase ohne Zahlungsmittel beendet, keine Rechnung bezahlt | `free+canceled` | `free` |
| künftiger, unbekannter Wert | — | `free+canceled` (fail-closed) | `free` |

Gegenüber dem Stand vor diesem PR ändert sich nur `past_due` außerhalb der Grace: vorher `free+past_due`, jetzt `pro+past_due`; das Entitlement ist in beiden Fällen `free`. Kein Status, in dem Stripe noch Geld einzieht oder eingezogen hat (`active`, `trialing`, `past_due`), führt zu `canceled`.

| Von | Nach | Trigger/Guard | Nebenwirkung | Fundstelle |
|---|---|---|---|---|
| beliebig | `pro+active` | `checkout.session.completed` mit `payment_status` `paid`/`no_payment_required`, Modus subscription | setzt `stripeSubscriptionId`, `stripeCustomerId`, Wasserzeichen | `src/billing/stripe.ts:193`, `src/store/types.ts:284` |
| beliebig | unverändert | `checkout.session.completed` `unpaid` | bindet nur `stripeCustomerId`, falls leer | `src/billing/stripe.ts:193`, `src/store/types.ts:272` |
| beliebig | `pro+active` | `checkout.session.async_payment_succeeded` paid | wie oben | `src/billing/stripe.ts:232` |
| nicht `canceled` | `free+past_due` | `checkout.session.async_payment_failed` | — | `src/billing/stripe.ts:265`, `src/store/types.ts:245` |
| beliebig | Mapping-Tabelle | `customer.subscription.updated` | `currentPeriodEnd` = Periodenende des Abos (basil+: Max über Items, sonst Legacy-Feld) | `src/billing/stripe.ts:291`, `src/store/types.ts:297` |
| beliebig | `free+canceled` | `customer.subscription.deleted` derselben (oder ohne) Abo-ID | `stripeSubscriptionId=null`, `currentPeriodEnd=null`, Tombstone | `src/billing/stripe.ts:315`, `src/store/types.ts:211` |
| beliebig | unverändert | `customer.subscription.deleted` einer **anderen** Abo-ID | nur Tombstone + Wasserzeichen (`different_active_subscription`) | `src/store/types.ts:211` |
| nicht `canceled` | `<plan>+past_due` | `invoice.payment_failed` | Plan bleibt; Grace läuft bis zum gespeicherten `currentPeriodEnd` | `src/billing/stripe.ts:333`, `src/store/types.ts:245` |
| `canceled` | unverändert | `invoice.payment_failed` / `async_payment_failed` | `already_canceled` (canceled ist für Zahlungsfehler terminal) | `src/store/types.ts:245` |

### Guards in fester Reihenfolge (`src/store/types.ts:160`)

1. **Tombstone:** `activate`/`subscription_update` für eine gelöschte Abo-ID wird immer verworfen (`subscription_deleted`), auch mit neuerem Zeitstempel.
2. **Monotones Wasserzeichen:** jedes Nicht-Delete-Event mit `event.created < lastStripeEventCreated` wird verworfen (`stale_event`). Ein älteres Event nach einem neueren löst also **nie** einen Rückschritt aus.
3. **Gleiche Sekunde nach Kündigung:** `activate`/`update` derselben oder gelöschten Abo-ID in derselben Sekunde wie das Cancel wird verworfen.
4. **Delete ist vom Wasserzeichen ausgenommen:** Stripe belebt ein gelöschtes Abo nie wieder; ein verspätetes Delete derselben Abo-ID beendet das Abo deshalb auch, wenn es älter ist.
5. **Legal-Target-Guard:** ergäbe eine Transition ein illegales Paar, wird `free+canceled` geschrieben (`normalized_illegal_target_state`), nicht der alte Zustand behalten.

## Entitlement-Tabelle

| Gespeicherter Zustand | Bedingung | Entitlement | Tageslimit |
|---|---|---|---|
| `pro+active`, `pro+trialing` | — | `pro` (isPaidPro) | `PRO_DAILY_LIMIT` |
| `pro+past_due` | `currentPeriodEnd > jetzt` | `pro` (Grace) | `PRO_DAILY_LIMIT` |
| `pro+past_due` | `currentPeriodEnd ≤ jetzt` oder `null` | `free` bzw. `pro_promo` | Free- bzw. Promo-Limit |
| alle übrigen | Promo aktiv (`PROMO_FREE_PRO_UNTIL ≥ jetzt`) | `pro_promo` | `PRO_DAILY_LIMIT` |
| alle übrigen | sonst | `free` | `FREE_DAILY_LIMIT` |

Grace gilt **nur** für `past_due`. Vor diesem PR genügte bei `plan=pro` jeder Status mit künftigem `currentPeriodEnd` (über die Transitionen nicht erreichbar).

## Invarianten

- I1: Gespeichert werden nur die sechs legalen Paare; alles andere wird fail-closed zu `free+canceled`.
- I2: Zugriff hängt nur am abgeleiteten Entitlement; Grace-Ende schreibt nichts.
- I3: Das Stripe-Mapping ist deterministisch (zeitunabhängig); Replays ergeben denselben Zustand.
- I4: Ältere Events nach neueren ändern den Zustand nicht (Wasserzeichen), gelöschte Abos leben nie wieder auf (Tombstones, max. 25 IDs, `src/store/types.ts`).
- I5: `canceled` ist für Zahlungsfehler terminal; nur ein Abo-Event (`activate`/`update`) einer nicht gelöschten Abo-ID führt heraus.

## Fehlzustände & Recovery

| Fall | Erkennen | Recovery |
|---|---|---|
| Webhook-Verarbeitung scheitert | HTTP 500 an Stripe, Claim freigegeben (SC2) | Stripe wiederholt automatisch bis zu 3 Tage; manuell: Stripe-Dashboard → Event → „Resend“ |
| Webhook nie angekommen (z. B. Endpoint-Ausfall > 3 Tage) | Stripe-Dashboard zeigt fehlgeschlagene Zustellung; Firestore-Zustand weicht vom Stripe-Abo ab | Event im Dashboard erneut senden; Wasserzeichen verhindert Rückschritt, falls neuere Events bereits angekommen sind |
| Grace abgelaufen, Kunde zahlt danach | Stripe sendet `subscription.updated active` | automatisch `pro+active` (Resume) |
| Illegales Paar in Firestore (manuelle Änderung) | Lesepfad normalisiert auf `free+canceled` | Datensatz per Stripe-Event-Resend neu synchronisieren |
| Kunde nach Grace-Ende auf `/billing` | sieht `Free` und den Upgrade-Button, obwohl in Stripe noch ein `past_due`-Abo läuft | **offener Punkt** (nach Feature-Stopp): Portal-Link statt Upgrade-Button, um ein zweites Abo zu vermeiden. Ein zweites Abo wird technisch sauber behandelt (`different_active_subscription`), kann aber doppelt abbuchen. |

Restrisiko: Stripe-Zeitstempel sind sekundengenau. Zwei Nicht-Delete-Events derselben Sekunde werden in Ankunftsreihenfolge angewendet (Ausnahme: Guard 3).

## Tests

- `tests/state-machines.test.ts`: Tabelle legaler Paare, Normalisierung, Stripe-Mapping (inkl. `__proto__`), Entitlement je Zustand × `currentPeriodEnd`, Grace-Grenze (strikt `>`), alle Event-Arten × alle legalen Startzustände (48 Fälle), Checkout → Active → PaymentFailed → PastDue → Grace-Ende → Resume/Canceled, Out-of-Order.
- `tests/stripe.test.ts`: signierte Webhooks end-to-end über `/webhooks/stripe` (basil+ und Legacy, Grace und abgelaufene Grace), Same-Second-Tie-Breaker, unbezahlte Checkouts.
- `tests/firestore-store.test.ts`: transaktionales `applyStripeWebhookUpdate`, fail-closed-Lesepfad.

## Verweise

Code: `src/store/types.ts`, `src/billing/stripe.ts`, `src/billing/quota.ts`, `src/store/firestore.ts`, `src/store/memory.ts` · Idempotenz: [SC2](sc2-stripe-webhook-idempotency.md) · Quota: [SC6](sc6-daily-quota.md) · E2E: [E2E-VALIDATION](E2E-VALIDATION.md)
