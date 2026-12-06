# SC4 Email-OTP und Magic-Link-Challenge — passwortlose Anmeldung per 6-stelligem Code oder Ein-Klick-Link mit Versuchszähler, Einmalnutzung, Ablauf und Browser-Bindung

Owner/Repo: shopcart-mcp · Persistenz: Firestore `auth_email_challenges` (Memory-Store im Test/Dev: `emailChallenges`); Rate-Limiter nur im Prozessspeicher · Prio: hoch

Alle Fundstellen beziehen sich auf den Stand des PRs, der dieses Dokument eingeführt hat (Basis `bf433cd` plus SC1/SC2-Härtung). „Nicht geregelt“ heißt: Der Code enthält dazu keine Logik.

## Zustände & Übergänge

Eine Challenge (`chal_…`) gehört zu einer E-Mail-Adresse und einem Zweck (`oauth` oder `billing`) und trägt einen OTP-Hash, einen Magic-Token-Hash und einen Browser-Bind-Hash (`src/store/types.ts:411-427`). Beide Wege (OTP und Magic Link) teilen sich **denselben** Zähler `attempts` und dasselbe Flag `used`.

```mermaid
stateDiagram-v2
    [*] --> Offen: requestChallenge ok (attempts 0, used false)
    Offen --> Offen: falscher Code oder Token (attempts +1, Rest groesser 0)
    Offen --> Gesperrt: falscher Code oder Token (attempts erreicht 5)
    Offen --> Verbraucht: richtiger OTP oder Magic Link (used true)
    Offen --> Offen: Magic Link im falschen Browser (browser_mismatch, unverbraucht)
    Offen --> Abgelaufen: now erreicht expiresAt (10 Minuten)
    Gesperrt --> [*]: terminal, neuer Code noetig
    Verbraucht --> [*]: terminal
    Abgelaufen --> [*]: terminal, neuer Code noetig
```

„Gesperrt“, „Verbraucht“ und „Abgelaufen“ sind keine gespeicherten Zustände, sondern ergeben sich aus `attempts >= maxAttempts`, `used` und `expiresAt` (`src/store/memory.ts:240-243`). Es gibt kein Statusfeld und keinen `locked`-Marker im Datensatz.

## Transitionstabelle

| Von | Nach | Trigger/Guard | Nebenwirkung | Fundstelle |
|---|---|---|---|---|
| (neu) | Offen | `requestChallenge`: E-Mail gültig (≤ 254 Zeichen, Regex), Rate-Limits ok, SMTP vorhanden (oder Reviewer-Konto) | Challenge gespeichert, `attempts=0`, `maxAttempts=5`, `expiresAt=now+10 min`; Mail mit Code und Link; Browser-Bind-Cookie `sc_otp_bind` (Max-Age 900 s) wird vom Router gesetzt | `src/auth/email-otp.ts:14-15`, `:426-504`, `src/auth/router.ts:621-631` |
| (neu) | (abgelehnt) | `invalid_email` / `rate_limited` / `smtp_not_configured` / `send_failed` | Keine Challenge (bei `send_failed`: Challenge **ist** bereits gespeichert, siehe Fehlzustände) | `email-otp.ts:434-450`, `:490-494` |
| Offen | Offen | OTP: Format ok, Hash falsch, `attempts+1 < 5` | `attempts+1`; Ergebnis `invalid_code` mit `remainingAttempts`; Router 401 | `memory.ts:245-253`, `firestore.ts:620-629`, `router.ts:662-672` |
| Offen | Gesperrt | Falscher Code/Token, `attempts+1 >= 5` | `attempts` wird gespeichert; Ergebnis `locked`; Router 429 mit Rückfall auf E-Mail-Schritt | `memory.ts:247-249`, `firestore.ts:621-625`, `router.ts:674-683` |
| Offen | Verbraucht | OTP-Hash passt | `used=true` (Firestore zusätzlich `usedAt`); Ergebnis `ok` | `memory.ts:256-263`, `firestore.ts:632-633` |
| Offen | Verbraucht | Magic-Token-Hash passt und (Zweck ≠ `oauth` oder kein `browserBindHash` gespeichert oder Bind-Cookie passt) | wie oben; Router stellt Web-Session bzw. OAuth-Code aus | `memory.ts:278-308`, `firestore.ts:652-671`, `router.ts:795-844` |
| Offen | Offen | Magic-Token passt, Zweck `oauth`, Bind fehlt oder falsch → `browser_mismatch` | **Nichts** wird verändert (`used` bleibt false, `attempts` unverändert); Seite „Bitte Code in deinem KI-Client eingeben“ mit HTTP 200 | `memory.ts:289-299`, `firestore.ts:664-667`, `router.ts:762-772`, `src/auth/pages.ts:581-589` |
| Offen | Abgelaufen | `expiresAt <= now` | keine Schreiboperation; OTP: Router 410 + E-Mail-Schritt; Magic Link: 410 „expired“ | `memory.ts:242`, `firestore.ts:617`, `router.ts:685-694`, `:774-779` |
| Verbraucht | (abgewiesen) | OTP oder Link erneut | Ergebnis `used`; OTP-Router: 400 „bereits verwendet oder ungültig“; Link: 410 „used“ | `memory.ts:241`, `firestore.ts:616`, `router.ts:696-705`, `:781-786` |
| (unbekannt) | (abgewiesen) | Challenge-ID existiert nicht, ID/Token-Format ungültig | Ergebnis `not_found`; OTP-Router 400 (allgemeiner Fehler); Link: 400 „invalid“ | `memory.ts:240`, `firestore.ts:614`, `email-otp.ts:508-510`, `:523-526`, `router.ts:788-793` |
| beliebig | (abgewiesen) | OTP ohne 6 Ziffern nach Normalisierung (Leer-/Bindestriche entfernt) | `invalid_format`, **kein** Zähler-Inkrement (Prüfung vor dem Store) | `email-otp.ts:47-49`, `:511-514`, `router.ts:650-660` |

Prüfreihenfolge der Guards (Store, beide Backends identisch; OTP und Magic Link gleich bis auf den letzten Schritt):

1. `not_found` (Datensatz fehlt)
2. `used`
3. `expired`
4. `locked` (`attempts >= maxAttempts`, **vor** dem Hash-Vergleich, d. h. auch der richtige Code ist nach der Sperre wirkungslos)
5. Hash-Vergleich zeitkonstant (`timingSafeEqualStr`); bei Fehlschlag `attempts+1`, dann `locked` oder `invalid_code`
6. nur Magic Link: Browser-Bindung (`browser_mismatch`)
7. `used=true`, `ok`

Belege: `memory.ts:239-264` (OTP), `:269-307` (Link), `firestore.ts:606-635`, `:638-674`. Vor dem Store prüft der Service Format (`email-otp.ts:506-517`, `:523-526`); davor im Router: Honeypot, CSRF, IP-Limit für Verifikation (`router.ts:536-568`, `:636-646`).

Konsequenzen der Reihenfolge:
- Ein verbrauchter oder abgelaufener Code erhöht den Zähler nicht.
- `browser_mismatch` kommt erst **nach** dem Hash-Vergleich und verbraucht keinen Versuch; ein Angreifer ohne gültiges Token sieht ihn nie.
- Ein falscher Magic-Token-Versuch zählt auf dasselbe Budget (5) wie falsche OTPs (`memory.ts:278-287`).

## Invarianten

- Einmalnutzung: `used` wird im Firestore-Store innerhalb einer Transaktion gesetzt (`firestore.ts:612-634`), also kein Doppelverbrauch bei parallelen Requests. Der Memory-Store ist ohne `await` zwischen Prüfung und Schreiben faktisch atomar.
- TTL: `OTP_TTL_MS = 10 min` (`email-otp.ts:14`); gilt für Code und Link gleichermaßen. Es gibt keine Verlängerung.
- `maxAttempts = 5` (`email-otp.ts:15`, `:468`). Firestore-Lesepfad nutzt Default 5, falls das Feld fehlt (`firestore.ts:573`).
- Nur Hashes werden gespeichert (HMAC-SHA256 mit `sessionSecret`, gebunden an `challengeId`): `email-otp.ts:59-69`, `:463-465`. Test: `tests/email-otp.test.ts:116`.
- Browser-Bindung gilt nur für Magic Link und nur bei Zweck `oauth` (`memory.ts:289`, `firestore.ts:664`). Der OTP-Weg prüft **keine** Browser-Bindung (gewollt, damit der Code in anderem Gerät/Client eingegeben werden kann, Text in `pages.ts:587`). Für `billing` entfällt die Bindung auch beim Link.
- `HEAD /auth/magic` verbraucht nichts (Schutz vor Mail-Scannern) (`router.ts:740-744`).
- Beim Abschluss prüft der OAuth-OTP-Pfad, dass `purpose`, `clientId`, `redirectUri`, `codeChallenge` und `resource` der Challenge zum Request passen (`router.ts:707-724`), der Magic-Link-Pfad nutzt die gespeicherten `oauthParams` und löst den Client erneut auf (`router.ts:817-832`).
- Gleiche `EmailOtpService`-Instanz bedient OAuth- und Billing-Login (`src/app.ts:163-165`, `:342`, `:535`; Billing-Verifikation `src/web/billing.ts:630`), das IP-/E-Mail-Fenster wird also geteilt.

## Rate-Limiter

| Limiter | Schlüssel | Limit | Fenster | Implementierung | Fundstelle |
|---|---|---|---|---|---|
| Code-Anforderung pro E-Mail | `otp:email:<normalisierte Adresse>` | 3 (Reviewer-Konto: 20) | 10 min (`OTP_RATE_WINDOW_MS`) | `TimedRateLimiter`, `Map` im Prozess der `EmailOtpService`-Instanz | `email-otp.ts:16-19`, `:355-376`, `:438-446` |
| Code-Anforderung pro IP | `otp:ip:<IP>` | 15 | 10 min | wie oben | `email-otp.ts:18`, `:442` |
| OTP-Verifikation pro IP | `otp-verify:ip:<IP>` | 30 | 10 min | `SimpleRateLimiter` im Router, `Map` im Prozess | `router.ts:40-59`, `:636` |
| Magic-Link-Verifikation | – | **kein Limit** (nur 5-Versuche-Zähler der Challenge) | – | – | `router.ts:746-844` |

Eigenschaften (aus dem Code, nicht aus Betriebswissen):
- Beide Limiter sind **rein in-memory pro Prozess/Instanz**; es gibt keine geteilte Persistenz. Bei mehreren Cloud-Run-Instanzen oder nach Neustart addieren sich die effektiven Limits bzw. werden zurückgesetzt. Die Skalierungskonfiguration steht nicht im Repo, daher ist das Ausmaß nicht ableitbar.
- Feste Fenster ab erster Anfrage (Fixed Window, kein Sliding): `resetAt = now + windowMs`, Zähler wird nach Ablauf auf 1 gesetzt (`email-otp.ts:362-370`). Aufräumen der Map nur, wenn > 5000 Einträge (`:365-369`).
- Reihenfolge: Das IP-Limit wird zuerst, das E-Mail-Limit danach geprüft; wegen `||` mit Kurzschluss zählt bei IP-Ablehnung das E-Mail-Limit nicht hoch, bei E-Mail-Ablehnung wurde das IP-Limit aber bereits hochgezählt (`email-otp.ts:441-446`). Das Limit wird **vor** Prüfung auf SMTP-Verfügbarkeit verbraucht (`:448`).
- Das 3er-Limit pro E-Mail ist auch ein Angreifer-Hebel: Wer die Adresse eines Opfers kennt, kann ihr Anmeldefenster für 10 min blockieren (3 Anforderungen), jeweils verbunden mit Mailversand an das Opfer. Der Code regelt keine Gegenmaßnahme außer dem IP-Limit.
- IP-Schlüssel kommt aus `extractTrustedClientKey(req, config.trustedProxyHops)` (`router.ts:570`; Test gegen XFF-Spoofing: `tests/oauth.test.ts:926`).
- Die 5-Versuche-Sperre wird dagegen persistent im Challenge-Datensatz geführt und ist instanzübergreifend wirksam (`firestore.ts:620-625`). Aber: Ein Angreifer kann beliebig viele neue Challenges anfordern (begrenzt durch die obigen In-Memory-Limits); pro Challenge gilt Raten von 1 aus 10^6 mit 5 Versuchen.

## Reviewer-Testzugang (kurz)

`REVIEWER_TEST_EMAIL` + `REVIEWER_TEST_CODE` (6 Ziffern) aktivieren zusammen einen Sonderfall (`src/config.ts:143-146`, `:176-177`; nur wenn beide gesetzt und der Code `^\d{6}$` ist). Für genau diese E-Mail: fester Code statt Zufallscode, kein Mailversand, kein SMTP nötig, E-Mail-Limit 20 statt 3 (`email-otp.ts:418-424`, `:438-454`, `:476`). Alle übrigen Guards (TTL, 5 Versuche, Einmalnutzung) gelten unverändert. Magic Link wird für das Reviewer-Konto nicht versendet. Standardmäßig aus (Test `tests/email-otp.test.ts:498`).

## Fehlzustände & Recovery

- Festhänger-Erkennung: Es gibt keinen Zustand ohne Ausgang. Jede Challenge endet spätestens nach 10 Minuten (`expired`). Die UI führt bei `locked`, `expired` und `used` zurück in den E-Mail-Schritt (`router.ts:674-705`); ein neuer Code erzeugt eine **neue** Challenge, die alte bleibt unberührt.
- `browser_mismatch`: Der Magic Link bleibt unverbraucht. Der Nutzer sieht eine Info-Seite (HTTP 200) mit dem Hinweis, den 6-stelligen Code aus derselben E-Mail im Anmeldefenster des KI-Clients einzugeben (`pages.ts:581-589`). Das funktioniert, solange Challenge offen (< 10 min, < 5 Fehlversuche). Der Link selbst kann danach nur im ursprünglichen Browser (Cookie `sc_otp_bind`, 900 s) funktionieren. Die Seite verrät den Zustand nur nach gültigem Token.
- `send_failed`: Die Challenge wird **vor** dem Mailversand gespeichert (`email-otp.ts:474`); schlägt der Versand fehl (`:490-494`), bleibt ein ungenutzter Datensatz bis zum Ablauf. Der Nutzer kann neu anfordern, das Rate-Limit-Budget (3/10 min) ist aber schon belastet.
- Aufräumen: Kein Code löscht Challenge-Dokumente (weder verbrauchte noch abgelaufene). Memory-Store: bis Prozessende. Firestore: nur über eine TTL-Policy auf `expiresAt`, die im Repo nicht definiert ist (nicht geprüft). Hinweis: Challenge-Dokumente enthalten die E-Mail-Adresse im Klartext (`firestore.ts:585`) und `oauthParams`.
- Terminale Zustände mit manuellem Ausweg: `Gesperrt` ist bewusst terminal (richtiger Code hilft nicht mehr, Test `tests/email-otp.test.ts:320`); Ausweg ist nur ein neuer Code (nach Rate-Limit-Fenster).
- Unterschiede Memory- vs. Firestore-Store: (1) Memory gibt bei `ok`/`browser_mismatch` eine Kopie nach dem Setzen von `used` zurück (`memory.ts:256-263`), Firestore gibt `{...rec, used:true}` zurück (`firestore.ts:633`), gleiches Ergebnis. (2) Firestore speichert `usedAt`, Memory nicht. (3) Firestore liest `maxAttempts` mit Default 5, Memory vertraut dem Datensatz. (4) Firestore-`browser_mismatch` liefert die ungeänderte Challenge (`:667`), Memory eine Kopie – inhaltlich gleich.
- Prüfreihenfolge mit Zähler und Sperre: Im Firestore-Pfad wird `attempts` in derselben Transaktion erhöht (`:623`), Rückgabe `locked` bzw. `invalid_code` steht nach dem Schreiben im selben Pfad; bei Transaktions-Retry wird der Zähler nicht doppelt erhöht (Firestore wiederholt die ganze Funktion mit frischem Read).

## Tests

| Übergang | Test | Datei |
|---|---|---|
| Offen → Verbraucht (OTP), nur Hashes gespeichert | „completes OAuth 6-digit OTP happy path, stores only HMAC hashes, …“ | `tests/email-otp.test.ts:116` |
| Offen → Verbraucht (Magic Link), HEAD verbraucht nicht, `browser_mismatch`, danach Link mit Bind → Verbraucht, erneut → 410 | „completes OAuth Magic Link happy path in same browser, protects HEAD prefetchers, and handles cross-browser safely“ | `tests/email-otp.test.ts:202` |
| Billing-Zweck per OTP und Link | „completes /billing/login via both 6-digit OTP and 1-click Magic Link“ | `tests/email-otp.test.ts:253` |
| Offen → Gesperrt nach 5 Fehlversuchen, danach richtiger Code und Link wirkungslos, Rest-Versuche 4..1 | „locks challenge after 5 failed OTP attempts so even the correct code and magic link fail“ | `tests/email-otp.test.ts:320` |
| Verbraucht → `used` bei Wiederholung | „enforces single-use replay protection on OTP“ | `tests/email-otp.test.ts:355` |
| Abgelaufen (10 min) für OTP und Link | „expires both OTP and Magic Link after 10 minutes TTL“ | `tests/email-otp.test.ts:375` |
| Rate-Limits 3 pro E-Mail, 15 pro IP, Reset nach Fenster | „enforces per-email (3/10min) and per-IP (15/10min) rate limits and resets after window“ | `tests/email-otp.test.ts:403` |
| Reviewer-Zugang, Standard aus, falscher Code scheitert auch hier | „supports env-gated REVIEWER_TEST_EMAIL + REVIEWER_TEST_CODE …“ | `tests/email-otp.test.ts:498` |
| Sichtbare Fehler bei ungültigem/wiederverwendetem OTP im Browser-Flow | „completes OpenAI/ChatGPT CIMD popup flow …“ | `tests/oauth.test.ts:660` |
| IP-Schlüssel gegen XFF-Spoofing (nur Registrierung und Billing-Login) | „prevents leftmost X-Forwarded-For spoofing …“ | `tests/oauth.test.ts:926` |

Lücken:
- Kein Test für den Firestore-Pfad von `verifyAndConsumeEmailOtp`/`MagicLink` (`tests/firestore-store.test.ts` enthält nur Client-, Token- und Stripe-Tests laut Testnamen).
- Kein Test für `not_found` mit falsch formatierter ID, `invalid_format`, `send_failed`.
- Kein Test für das Router-Limit `otp-verify:ip` (30 pro 10 min).
- Kein Test für Magic-Link-Fehlversuche (falscher Token zählt auf das 5er-Budget).
- Kein Test, dass `browser_mismatch` den Versuchszähler nicht erhöht und die Challenge danach per OTP abschließbar bleibt (der Magic-Link-Test prüft nur den Link nach Bind).
- Kein Mehrinstanz-Test der In-Memory-Limiter (nicht abbildbar im Unit-Test).

## Verweise

- `src/auth/email-otp.ts` (ganz), `src/store/types.ts:411-436`, `src/store/memory.ts:218-309`, `src/store/firestore.ts:544-673`
- `src/auth/router.ts:442-844` (Authorize-POST, Magic-Link-GET), `src/web/billing.ts:497`, `:630`
- `src/auth/pages.ts:575-600` (Magic-Link-Ergebnisseiten), `src/config.ts:143-177`
- Folgedokument: `docs/state-machines/sc5-oauth-code-dcr-client.md` (was nach erfolgreicher Challenge passiert)
