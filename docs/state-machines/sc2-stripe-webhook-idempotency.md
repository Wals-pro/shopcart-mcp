# SC2 Stripe-Webhook-Idempotenz — jedes Stripe-Event wird genau einmal wirksam verarbeitet

Owner/Repo: shopcart-mcp · Persistenz: Firestore `stripe_events/{eventId}` (`type`, `state`, `processedAt`, `leaseUntil`, `completedAt`, `expiresAt`) · Prio: hoch

Alle Fundstellen beziehen sich auf den Stand des PRs, der dieses Dokument eingeführt hat.

## Zustände & Übergänge

```mermaid
stateDiagram-v2
  [*] --> processing: claim (Dokument fehlt)
  processing --> done: Verarbeitung ok, completeStripeEvent
  processing --> [*]: Verarbeitungsfehler, releaseStripeEvent (HTTP 500, Stripe wiederholt)
  processing --> processing: Retry nach Lease-Ablauf (takeover)
  done --> [*]: Firestore-TTL nach 30 Tagen (expiresAt)
  note right of processing
    Doppelte Zustellung während Lease
    oder nach done gibt 200 duplicate
  end note
```

## Transitionstabelle

| Von | Nach | Trigger/Guard | Nebenwirkung | Fundstelle |
|---|---|---|---|---|
| fehlt | `processing` | Zustellung mit gültiger Signatur | `leaseUntil = jetzt + 10 min`, `expiresAt = jetzt + 30 d` (in einer Firestore-Transaktion) | `src/store/firestore.ts:708`, `src/store/types.ts:366` |
| `processing` (Lease läuft) | unverändert | erneute Zustellung | HTTP 200 `{ duplicate: true }` | `src/billing/stripe.ts:181` |
| `processing` (Lease abgelaufen) | `processing` (neuer Lease) | erneute Zustellung nach Absturz der Instanz | Event wird erneut verarbeitet (sicher, da SC1-Transitionen idempotent sind) | `src/store/types.ts:366` |
| `processing` | `done` | Verarbeitung ohne Fehler | `completedAt`; Fehler beim Markieren werden geschluckt (dann greift der Lease-Pfad) | `src/billing/stripe.ts:358`, `src/store/firestore.ts:730` |
| `processing` | fehlt | Ausnahme in der Verarbeitung | Claim gelöscht, HTTP 500, Stripe wiederholt | `src/billing/stripe.ts:351`, `src/store/firestore.ts:744` |
| `done` oder Altdokument ohne `state` | unverändert | erneute Zustellung | HTTP 200 `{ duplicate: true }` | `src/store/types.ts:366` |

Das „409“ der Inventur ist das Firestore-`ALREADY_EXISTS` des früheren `create()`. Seit diesem PR entscheidet eine Transaktion (Lesen + Schreiben); bei gleichzeitigen Zustellungen wiederholt Firestore die verlierende Transaktion, die dann `duplicate` sieht. Ungültige Event-IDs (kein sicherer Dokumentname) werden abgelehnt (HTTP 500, kein Claim).

## Geändertes Laufzeitverhalten in diesem PR

Vorher wurde ein Claim nur bei einer geworfenen Ausnahme freigegeben. Stürzte die Instanz zwischen Claim und Verarbeitung ab, galt jede Stripe-Wiederholung als Duplikat und das Event war verloren, zum Beispiel ein verpasstes `subscription.deleted`, wodurch Pro zu Unrecht bestehen blieb. Jetzt läuft ein solcher Claim nach 10 Minuten ab, und eine Wiederholung übernimmt ihn. Dokumente aus der Zeit vor diesem PR haben kein `state`-Feld und gelten als `done`, das alte Verhalten bleibt für sie also erhalten.

## Invarianten

- I1: Höchstens eine Zustellung verarbeitet ein Event gleichzeitig (Lease 10 min, länger als der Cloud-Run-Standard-Timeout von 5 min; ein abweichender Timeout ist im Repo nicht konfiguriert).
- I2: Ein fehlgeschlagenes Event wird nie als verarbeitet quittiert (Release, HTTP 500).
- I3: Doppelte Verarbeitung (Takeover nach Absturz oder fehlgeschlagenes `complete`) ist harmlos, weil SC1 per Wasserzeichen und Tombstones idempotent ist.
- I4: Duplikate bekommen HTTP 200, damit Stripe nicht endlos wiederholt.

## Fehlzustände & Recovery

| Fall | Erkennen | Recovery |
|---|---|---|
| Hängender Claim `processing` | `stripe_events` mit `state == "processing"` und `leaseUntil` in der Vergangenheit | löst sich beim nächsten Stripe-Retry selbst; sonst Event im Stripe-Dashboard erneut senden |
| Stripe hat die Wiederholungen eingestellt (nach ca. 3 Tagen) | Stripe-Dashboard → Webhooks → fehlgeschlagene Events | „Resend“ im Dashboard; ein vorhandener `processing`-Claim mit abgelaufenem Lease wird übernommen, ein `done`-Claim muss vorher gelöscht werden |
| Aufräumen | `expiresAt` | Firestore-TTL-Policy auf `stripe_events.expiresAt` ist **nicht im Repo belegt**, sie muss in GCP konfiguriert sein (offener Prüfpunkt) |

## Tests

- `tests/state-machines.test.ts`: Entscheidungstabelle `decideStripeEventClaim` (claim/duplicate/takeover, Altdokument, Firestore-Timestamp), Memory-Store Duplicate → Complete → Release → Takeover nach Lease.
- `tests/firestore-store.test.ts`: Lease-Felder, Duplicate während des Lease, Takeover nach Ablauf, `done`, Altdokument, unsichere IDs.
- `tests/stripe.test.ts`: transienter Speicherfehler → HTTP 500 ohne interne Details → Retry wendet Downgrade an → weitere Zustellung `duplicate`.

## Verweise

Code: `src/billing/stripe.ts`, `src/store/types.ts`, `src/store/firestore.ts`, `src/store/memory.ts` · [SC1](sc1-billing-entitlement.md) · [E2E-VALIDATION](E2E-VALIDATION.md)
