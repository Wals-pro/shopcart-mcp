# E2E-Validierung der Zustandsmaschinen

Reproduzierbare Szenarien für SC1, SC2, SC3, SC4 und SC6 mit erwarteten Firestore-Zuständen und Recovery. Ausführbar ohne Produktivdaten und ohne Stripe-Konto: Das Skript `qa/e2e/state-machines.ts` startet die echte Express-App (`createApp`) mit dem echten `FirestoreStore` gegen den lokalen Firestore-Emulator, signiert Stripe-Webhooks lokal mit einem Test-Secret (dasselbe Verfahren wie `stripe trigger` im Testmodus) und ruft `/webhooks/stripe`, `/oauth/token` und `/mcp` per HTTP auf.

## Ausführen

```sh
gcloud components install cloud-firestore-emulator   # einmalig
gcloud emulators firestore start --host-port=127.0.0.1:8681 &
FIRESTORE_EMULATOR_HOST=127.0.0.1:8681 pnpm run qa:e2e:state-machines
```

Schutzgeländer: Ohne `FIRESTORE_EMULATOR_HOST` bricht das Skript mit Exit 2 ab; die Projekt-ID `demo-shopcart-e2e` ist eine reine Emulator-ID (Präfix `demo-` erreicht kein GCP-Projekt); jede HTTP-Anfrage trägt den User-Agent `walspro-qa`. Exit 0 heißt: alle Prüfungen bestanden; jede Zeile `PASS …` ist ein Beleg mit Ist-Wert.

Gegen den echten Stripe-Testmodus (optional, braucht einen Test-Key und die Stripe CLI): `stripe listen --forward-to localhost:8080/webhooks/stripe` und dieselbe Abfolge mit `stripe trigger`/Test-Uhren (`test_clocks`) ausführen; die erwarteten Zustände unten gelten unverändert.

## E1 Stripe-Lebenszyklus (SC1, SC2)

| Schritt | Aktion | Erwarteter Zustand `users/{id}` | Erwartetes Entitlement |
|---|---|---|---|
| E1.1 | `checkout.session.completed` (paid) | `plan=pro, status=active`, `stripe_events/{evt}.state=done` | `pro` |
| E1.2 | dasselbe Event erneut | unverändert, HTTP 200 `{ duplicate: true }` | `pro` |
| E1.3 | `customer.subscription.updated` active mit Periodenende | `currentPeriodEnd` = Periodenende | `pro` |
| E1.4 | `invoice.payment_failed` | `pro+past_due` | `pro` (Grace) |
| E1.5 | `customer.subscription.updated` past_due | `pro+past_due` (zeitunabhängig) | `pro` (Grace) |
| E1.6 | Zeit `currentPeriodEnd + 1 s` (Grace-Ende) | **unverändert**, kein Schreibvorgang | `free` |
| E1.7 | älteres `updated active` kommt verspätet an | unverändert `past_due` (Wasserzeichen) | — |
| E1.8 | `updated active` (Kunde zahlt, Resume) | `pro+active`, neues Periodenende | `pro` |
| E1.9 | `customer.subscription.deleted` | `free+canceled`, `stripeSubscriptionId=null`, `currentPeriodEnd=null`, Tombstone | `free` |
| E1.10 | verspätetes `updated active` der gelöschten Abo-ID | unverändert `free+canceled` (Tombstone) | `free` |
| E1.11 | `updated` mit `unpaid`, `incomplete`, `incomplete_expired`, `paused` | je `free+canceled` | `free` |
| E1.12 | illegales Paar `pro+canceled` direkt in Firestore geschrieben | Lesepfad liefert `free+canceled` | `free` |

Recovery: Scheitert die Verarbeitung, antwortet der Server 500 und gibt den Claim frei; Stripe wiederholt bis zu 3 Tage, manuell über Stripe-Dashboard → Event → „Resend“. Ein hängender Claim (`state=processing`) wird nach Ablauf des Leases (10 min) von der nächsten Zustellung übernommen. Abweichung Firestore ↔ Stripe: jüngstes Abo-Event erneut senden; das Wasserzeichen verhindert Rückschritte. Der Fall „Fehler → Release → erneute Zustellung“ ist in `tests/stripe.test.ts` und `tests/firestore-store.test.ts` abgedeckt (braucht einen injizierten Fehler).

## E2 OAuth-Refresh-Rotation und Replay-Revoke (SC3)

| Schritt | Aktion | Erwartet |
|---|---|---|
| E2.1 | `POST /oauth/token grant_type=refresh_token` mit gültigem Token | HTTP 200, neues Paar; altes Token `rotatedAt` gesetzt |
| E2.2 | dasselbe (rotierte) Token erneut | HTTP 400 `invalid_grant`, `oauth_revoked_families/{familyId}` existiert |
| E2.3 | neuestes Refresh-Token der Familie | HTTP 400 `invalid_grant`; Access-Token `revoked=true`, `/mcp` antwortet 401 |

Recovery: Der Nutzer verbindet den Client neu (neuer OAuth-Flow, neue Familie). Ein Netzwerk-Retry des Clients mit dem alten Refresh-Token löst denselben Familien-Revoke aus (keine Gnadenfrist, offener Punkt in SC3).

## E3 Email-OTP-Lockout und Ablauf (SC4)

| Schritt | Aktion | Erwartet |
|---|---|---|
| E3.1 | fünf falsche Codes | `invalid_code` mit 4, 3, 2, 1 Restversuchen, dann `locked` |
| E3.2 | richtiger Code nach Lockout | `locked`; `auth_email_challenges/{id}.attempts=5` |
| E3.3 | richtiger Code, dann erneut | `ok`, danach `used` |
| E3.4 | Challenge abgelaufen | `expired` |

Recovery: neuen Code anfordern (neue Challenge); gesperrte Challenges verfallen über `expiresAt`.

## E4 Tages-Quota und Tageswechsel Berlin (SC6)

| Schritt | Aktion | Erwartet |
|---|---|---|
| E4.1 | vier Aufrufe um 23:59:59 Berlin, Free-Limit 3 | erlaubt, erlaubt, erlaubt, abgelehnt; `usage_daily/{userId}_{Tag}.toolCalls=3` |
| E4.2 | Aufruf um 00:00:00 Berlin | neuer Tag `2026-12-08`, erlaubt, `used=1` |
| E4.3 | sechs parallele Aufrufe, Limit 3 | genau 3 erlaubt (Transaktion) |

Recovery: keine nötig; der Zähler beginnt je Berliner Tag neu.

## Beleg

Lauf `2046aec5` am 07.12.2026, 01:19 MEZ, lokal gegen Firestore-Emulator (`gcloud` 574.0.0, `cloud-firestore-emulator`), Projekt `demo-shopcart-e2e`, Branch `MWals/sc1-billing-grace-docs`: **44/44 Prüfungen bestanden, Exit 0**. Das vollständige Protokoll steht im PR.

Nicht abgedeckt (bewusst): echter Stripe-Testmodus (kein Test-Key lokal), Magic-Link mit Browser-Bindung und HTTP-Rate-Limiter (Unit-Tests in `tests/email-otp.test.ts`, `tests/state-machines.test.ts`), SC5, SC7 und SC8 (zustandslos bzw. Browser; Unit-Tests je Dokument).
