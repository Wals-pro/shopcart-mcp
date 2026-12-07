# SC8 App-Readiness-Gate und Consent-Maschine (zero-pre-consent) — beantwortet, ob die App Anfragen annehmen kann, und ob Analytics laden darf
Owner/Repo: shopcart-mcp · Persistenz: (a) keine; Readiness wird pro Aufruf aus dem Storage-Ping berechnet · (b) Browser-`localStorage` (`shopcart_consent_v1`), `sessionStorage` nur für Kauf-Deduplizierung · Prio: hoch (Betrieb und Datenschutz)

Alle Fundstellen im Format `pfad:zeile`, Stand des PRs, der dieses Dokument eingeführt hat (Basis `bf433cd`). Wo der Code etwas nicht regelt, steht es ausdrücklich so da.

---

# Teil A — App-Readiness-Gate (`ok` | `not_ready` | `ready`)

## Zustände & Übergänge

Es gibt zwei getrennte Endpunkte; es ist kein Zustandsspeicher im Prozess vorhanden. Jeder Aufruf berechnet die Antwort neu (`src/app.ts:202-225`).

- `GET /health` (Liveness-artig): antwortet immer `200 {status: "ok", service, version}`, ohne Abhängigkeiten zu prüfen (`src/app.ts:203-209`).
- `GET /ready` (Readiness): ruft `store.ping()` auf; `true` → `200 {status: "ready", storage}`, `false` → `503 {status: "not_ready", storage}` (`src/app.ts:211-225`).

```mermaid
stateDiagram-v2
    [*] --> Anfrage
    Anfrage --> HealthOk: GET health
    HealthOk --> [*]: 200 status ok
    Anfrage --> PingPruefung: GET ready
    state PingPruefung <<choice>>
    PingPruefung --> Ready: store.ping liefert true
    PingPruefung --> NotReady: store.ping liefert false
    PingPruefung --> Fehler500: store.ping wirft
    Ready --> [*]: 200 status ready
    NotReady --> [*]: 503 status not_ready
    Fehler500 --> [*]: Express-Fehlerbehandlung
```

`Fehler500` ist abgeleitet, nicht im Code geregelt (siehe Fehlzustände).

## Transitionstabelle

| Von | Nach | Trigger/Guard | Nebenwirkung | Fundstelle |
|---|---|---|---|---|
| Anfrage | `ok` | `GET /health` | keine Prüfung, kein Storage-Zugriff | `src/app.ts:203-209` |
| Anfrage | `ready` | `GET /ready` und `await store.ping() === true` | HTTP 200, Body enthält `storage` = `config.storageBackend` | `src/app.ts:211-212,220-224` |
| Anfrage | `not_ready` | `GET /ready` und `store.ping() === false` | HTTP 503, Body enthält `storage` | `src/app.ts:212-218` |
| Anfrage | Fehler | `store.ping()` wirft | nicht explizit behandelt (siehe unten) | `src/app.ts:212` |

Was `ping()` prüft (je Backend):

| Backend | Implementierung | Fundstelle |
|---|---|---|
| `memory` | gibt immer `true` zurück | `src/store/memory.ts:32-34` |
| `firestore` | liest `_health/ping`, jede Exception wird gefangen und ergibt `false`; ein nicht vorhandenes Dokument zählt als Erfolg (`get()` wirft nicht) | `src/store/firestore.ts:85-92` |
| Schnittstelle | `ping(): Promise<boolean>` | `src/store/types.ts:486` |

Backend-Wahl: `config.storageBackend` (`src/config.ts:22,117,154`); Instanziierung in `src/server.ts:7-17`.

## Invarianten

- `/health` hängt von nichts ab und kann deshalb nicht `not_ready` melden (`src/app.ts:203-209`).
- Nur `/ready` fragt den Storage; es wird nur das Backend geprüft, nicht Stripe, OAuth, Mail oder externe Shops (`src/app.ts:211-225`).
- Das `memory`-Backend ist per Definition immer ready (`src/store/memory.ts:32-34`).
- Die Antwort verrät nur Backend-Typ, Service-Name und Version, keine Fehlermeldungen (`src/app.ts:203-224`).
- Die Statuswerte `ok`, `not_ready`, `ready` sind die einzigen drei Strings; `not_ready` mit 503, `ready` mit 200.

## Fehlzustände & Recovery

| Situation | Verhalten | Fundstelle |
|---|---|---|
| Firestore nicht erreichbar oder Berechtigung fehlt | `ping()` fängt und gibt `false`; `/ready` = 503 `not_ready`. Recovery: automatisch beim nächsten erfolgreichen Aufruf, kein Zustand wird gehalten | `src/store/firestore.ts:85-92`, `src/app.ts:213-218` |
| Firestore hängt (kein Timeout) | Im Code ist für `ping()` kein Timeout gesetzt; die Anfrage bleibt offen, bis der Client/Firestore-SDK-Timeout greift. Nicht im Code geregelt | `src/store/firestore.ts:85-92`, `src/app.ts:212` |
| `ping()` wirft trotz Absicherung (nur denkbar bei künftigen Backends) | Handler ist `async` ohne try/catch; Express 5 leitet abgelehnte Promises an den Fehler-Handler weiter (`"express": "^5.3.0"`, `package.json:57`); konkretes Verhalten (500) ist nicht im Code zugesichert | `src/app.ts:211-212`, `package.json:57` |
| Prozess fährt herunter (SIGTERM) | `server.close()` und Exit; `/ready` wird dabei nicht auf `not_ready` gesetzt. Nicht im Code geregelt | `src/server.ts:30-34` |

Wer nutzt das Gate: Im Repository ist kein Konsument festgelegt. `Dockerfile` enthält weder `HEALTHCHECK` noch Probe-Konfiguration (nur `EXPOSE 8080` und `CMD`, `Dockerfile` Ende), `.github/workflows/ci.yml` und `codeql.yml` rufen die Endpunkte nicht auf, im README und in `docs/` gibt es keine Erwähnung (Suche nach `health`, `ready`, `probe`). Ob Cloud Run Start-/Liveness-Probes auf `/health` oder `/ready` zeigen, ist im Repo nicht dokumentiert und liegt in der Cloud-Run-Service-Konfiguration außerhalb des Repos. Der Code-Kommentar nennt nur "Health & Readiness probes" (`src/app.ts:202`).

## Tests

- Es wurde kein Test für `/health` oder `/ready` gefunden (Suche in `tests/` nach `/health`, `/ready`, `ping`). Das ist eine Lücke: weder der 200-Pfad noch der 503-Pfad (`ping() === false`) ist getestet.
- Indirekt: `tests/firestore-store.test.ts` testet den Firestore-Store; ein Test von `ping()` wurde dort nicht gefunden.

Empfohlene Ergänzungen (nicht umgesetzt): ein Test mit `StorageBackend`-Stub, dessen `ping()` `false` bzw. eine Exception liefert, gegen `createApp`.

---

# Teil B — Consent-Maschine "zero-pre-consent" (`public/assets/analytics.js`)

## Zustände & Übergänge

Persistenter Zustand liegt im Browser: `localStorage["shopcart_consent_v1"]` mit JSON `{version: 1, analytics: boolean, updatedAt: ISO}` (`public/assets/analytics.js:8,154-167`). Gelesen wird nur das Feld `analytics`, und nur wenn es ein Boolean ist (`public/assets/analytics.js:140-152`). Daraus ergeben sich drei Zustände:

- `Unbekannt`: kein Eintrag, korrupter Eintrag oder `localStorage` nicht verfügbar (`readStoredConsent() === null`)
- `Akzeptiert`: `analytics === true`
- `Abgelehnt`: `analytics === false`

Es werden keine Cookies für die Einwilligung gesetzt. Die Seite lädt das Skript nur, wenn serverseitig eine gültige `GA4_MEASUREMENT_ID` konfiguriert ist (siehe Invarianten).

```mermaid
stateDiagram-v2
    [*] --> Start
    state Start <<choice>>
    Start --> Inaktiv: keine gueltige GA4-ID im Skript
    Start --> Unbekannt: gespeichert null
    Start --> Akzeptiert: gespeichert true
    Start --> Abgelehnt: gespeichert false
    Unbekannt: Banner offen, nichts geladen, nichts gesendet
    Akzeptiert: GA4 aktiv, Events erlaubt
    Abgelehnt: kein Banner, nichts geladen
    Unbekannt --> Akzeptiert: Klick Alle akzeptieren
    Unbekannt --> Abgelehnt: Klick Nur notwendige
    Abgelehnt --> Akzeptiert: Cookie-Einstellungen, Alle akzeptieren
    Akzeptiert --> Abgelehnt: Cookie-Einstellungen, Nur notwendige
    Akzeptiert --> Akzeptiert: Banner schliessen ohne Wahl
    Abgelehnt --> Abgelehnt: Banner schliessen ohne Wahl
    Inaktiv --> [*]
```

## Transitionstabelle

| Von | Nach | Trigger/Guard | Nebenwirkung | Fundstelle |
|---|---|---|---|---|
| Start | Inaktiv | `readConfig()` liefert `null`: `data-ga4-id` bzw. Meta `shopcart-ga4` fehlt oder passt nicht auf `^G-[A-Z0-9]{4,20}$` | Skript beendet sich sofort, keine Listener | `public/assets/analytics.js:10,70-81,212-213` |
| Start | Unbekannt | `readStoredConsent() === null` | Banner wird ohne Schließen-Button geöffnet (`openBanner(false, false)`); kein `dataLayer`, kein `gtag`, kein Skript | `public/assets/analytics.js:590-595,372-383` |
| Start | Akzeptiert | `readStoredConsent() === true` | `enableGa4()` | `public/assets/analytics.js:591-592` |
| Start | Abgelehnt | `readStoredConsent() === false` | keine Aktion: kein Banner, kein Laden (und kein Cookie-Aufräumen beim Laden) | `public/assets/analytics.js:590-595` |
| Unbekannt oder Abgelehnt | Akzeptiert | Klick auf `[data-consent-action="accept"]` | `writeStoredConsent(true)`, Banner schließen, `enableGa4()` | `public/assets/analytics.js:394-402,412-419` |
| Unbekannt oder Akzeptiert | Abgelehnt | Klick auf `[data-consent-action="essential"]` | `writeStoredConsent(false)`, Banner schließen, `revokeGa4()`: `analyticsEnabled = false`, `window["ga-disable-<ID>"] = true`, `gtag("consent","update", alles denied)` falls `gtag` existiert, `deleteGaCookies()` | `public/assets/analytics.js:352-364,394-402,417-418` |
| beliebig (mit Eintrag) | unverändert | Klick auf `[data-consent-close]` | nur Banner schließen, kein Schreiben | `public/assets/analytics.js:423-426` |
| beliebig | unverändert | Klick auf `[data-open-consent-settings]` (Footer "Cookie-Einstellungen"/"Cookie settings") | Banner öffnet fokussiert; Schließen-Button nur sichtbar, wenn ein Eintrag existiert | `public/assets/analytics.js:429-433`, Footer-Link `src/web/analytics.ts` (`renderCookieSettingsFooterLink`) |

### Was `enableGa4()` tut (Reihenfolge)

`public/assets/analytics.js:294-350`:
1. `window["ga-disable-<ID>"] = false`, `analyticsEnabled = true`
2. `dataLayer` und `gtag` anlegen
3. einmalig `consent default` mit allen vier Kategorien `denied`
4. `consent update` mit `analytics_storage: granted` (Ads-Kategorien bleiben `denied`)
5. einmalig `js` und `config` mit `anonymize_ip`, `allow_google_signals: false`, `allow_ad_personalization_signals: false`, `send_page_view: false`, `cookie_flags` (`Secure` bei HTTPS), bereinigter `page_location` und `page_referrer`
6. einmalig dynamisches Einfügen von `https://www.googletagmanager.com/gtag/js?id=<ID>`
7. einmalig `page_view`
8. `maybeTrackPurchase()` (nur Seitentyp `billing` und Element `[data-checkout-success="true"]`; Dedupe per `sessionStorage`)

Vor Consent geladen oder gesendet: nichts. Alle Tracking-Pfade prüfen `analyticsEnabled`: `trackEvent` (`:239`), Klick-Tracking (`:436`), `play` (`:519`), `submit` (`:531`), Selbstcheck-Event (`:573`), Kauf (`:248`). `dataLayer`/`gtag` werden erst in `enableGa4` angelegt (`:228-236,298`).

Datenminimierung (vor und nach Consent): `page_location` ohne Query und Hash (`:107-114`), `page_referrer` ohne Query/Hash (`:129-138`), Allowlists für alle Eventparameter (`:12-65`).

## Invarianten

- Ohne Einwilligung keine Google-Anfrage, keine `_ga*`-Cookies, kein `dataLayer`: `Unbekannt` und `Abgelehnt` rufen `enableGa4` nie auf (`public/assets/analytics.js:590-595`); die Datenschutzerklärung sichert dasselbe zu (`src/web/legal.ts:102,153`).
- Server-Seite: Ohne gültige `GA4_MEASUREMENT_ID` rendert der Server weder Skript, Meta, Banner noch Footer-Link und setzt keine Google-Einträge in die CSP (`src/web/analytics.ts:170-184` und `buildLandingCsp` `src/web/analytics.ts:54-72`, `src/config.ts:88-99,166`). `/auth/magic` bleibt skriptfrei (Test siehe unten).
- Einwilligung ist widerruflich und Widerruf löscht `_ga`, `_ga_*`, `_gid`, `_gat*`-Cookies über Host- und Parent-Domain-Varianten (`public/assets/analytics.js:172-210`); der Session-Cookie `sc_session` bleibt erhalten (Test).
- `consent default denied` wird erst in `enableGa4` gesendet, also nach der Einwilligung und unmittelbar vor `update granted`. Vor der Einwilligung existiert kein Consent-Signal, weil überhaupt nichts geladen ist.
- Einmaligkeit: `page_view`, `config`, `gtag/js`-Skript und Default-Consent werden pro Seitenlebensdauer nur einmal gesendet (`public/assets/analytics.js:219-225,300-347`).
- Kein PII: URLs und Referrer ohne Query, nur Allowlist-Werte, kein E-Mail-, Zahlungs- oder Warenkorbbezug (Kommentar und Allowlists `:1-4,12-65`).

## Fehlzustände & Recovery

| Situation | Verhalten | Fundstelle |
|---|---|---|
| `localStorage` nicht verfügbar (Private Mode, Quota) oder JSON korrupt | Lesen ergibt `null` = `Unbekannt`; Schreiben schlägt still fehl. Folge: Die Wahl gilt nur für die aktuelle Seite (Akzeptieren aktiviert GA4 bis zum Seitenwechsel), beim nächsten Seitenaufruf erscheint das Banner erneut | `public/assets/analytics.js:140-167` |
| Eintrag hat `analytics` kein Boolean | wie `Unbekannt` (Banner erneut) | `public/assets/analytics.js:145-150` |
| Banner-Element fehlt im DOM | `openBanner`/`closeBanner` tun nichts; ohne Banner gibt es keinen Weg zur Zustimmung, also bleibt GA4 aus (fail-closed) | `public/assets/analytics.js:369-392` |
| `sessionStorage` nicht verfügbar | Kauf-Deduplizierung nur über `purchaseSent` im Seitenspeicher | `public/assets/analytics.js:253-262` |
| Widerruf nach bereits geladenem `gtag.js` | Das Skript bleibt im Dokument; Wirkung über `ga-disable-<ID>`, `consent update denied` und `analyticsEnabled = false`; Cookies werden gelöscht. Erneutes Akzeptieren auf derselben Seite lädt nichts doppelt und sendet kein zweites `page_view` | `public/assets/analytics.js:332-347,352-364` |
| Änderung in einem anderen Tab | Es gibt keinen `storage`-Listener (Suche nach `"storage"` in der Datei ohne Treffer). Ein bereits offener Tab mit aktivem GA4 sendet nach Widerruf in einem anderen Tab weiter, bis er neu geladen wird. Nicht im Code geregelt | `public/assets/analytics.js` (gesamte Datei) |
| Versionswechsel der Einwilligung | Das Feld `version` wird geschrieben (`:159`), aber nie gelesen. Ein späterer Neu-Consent bei geänderter Verarbeitung ist nicht implementiert | `public/assets/analytics.js:145,157-161` |
| Nach Widerruf mit Reload | `Abgelehnt` führt beim Laden keinen Cookie-Cleanup aus; bereits gelöschte Cookies werden nur im Widerrufs-Moment entfernt | `public/assets/analytics.js:590-595` |

Recovery: Nutzer kann jederzeit über den Footer-Link die Wahl ändern (`:429-433`). Löschen des Browser-Speichers setzt auf `Unbekannt` zurück.

## Tests

Datei `tests/ga4-analytics.test.ts` (Harness mit Fake-DOM, `initialConsent` setzt `localStorage`, `:66-74`):

| Testname (Zeile) | Deckt ab |
|---|---|
| "strictly validates GA4_MEASUREMENT_ID against /^G-[A-Z0-9]{4,20}$/" (`:301`) | ID-Validierung (Konfiguration) |
| "stays completely inactive with zero GA4 CSP entries, scripts, or banner when GA4_MEASUREMENT_ID is unset or invalid" (`:328`) | Zustand `Inaktiv` serverseitig inkl. OAuth-Seite |
| "sets strict GA4 CSP without unsafe-inline on scripts, serves static analytics assets, and renders DE/EN banner + footer trigger on all pages" (`:346`) | CSP, Banner und Footer-Link DE/EN |
| "documents Google Analytics 4 transparently on /privacy in DE and EN ..." (`:458`) | Datenschutztext nennt `shopcart_consent_v1` (`:470,481`) |
| "enforces zero-pre-consent, exact Consent Mode v2 order, URL & referrer sanitization, revocation & cookie deletion in analytics.js" (`:484`) | `Unbekannt` (Banner offen, kein `dataLayer`/`gtag`/Skript, Klicks ohne Wirkung), Akzeptieren (exakte Aufrufreihenfolge, Speicherung), erneutes Akzeptieren ohne Doppel-`page_view`, Widerruf (ga-disable, Cookies gelöscht, `sc_session` bleibt, danach keine Events) |
| "tracks all funnel events without PII and deduplicates purchase via sessionStorage" (`:601`) | Zustand `Akzeptiert` beim Laden (`initialConsent` true), Funnel-Events, Kauf-Dedupe |
| "keeps /auth/magic strictly zero-script even when GA4_MEASUREMENT_ID is configured" (`:711`) | `/auth/magic` ohne Skript |
| `tests/store-check.test.ts`: "fires storefront_self_check_run ONLY after explicit consent and ONLY with allowlisted categorical fields" (`:1933`) | Selbstcheck-Event nur nach Consent, nur Allowlist-Felder |

Lücken (aus Testnamen und Stichproben der Assertions abgeleitet):
- Ladezustand `Abgelehnt` (gespeichert `analytics:false`) ohne Banner und ohne Laden: kein Test gefunden.
- Korrupter Eintrag, `localStorage`-Ausnahme und nicht boolesches `analytics`: keine Tests gefunden.
- Erneutes Akzeptieren nach einem Widerruf (Reaktivierung, `ga-disable` zurück auf `false`): im oben genannten Test nur "Akzeptieren, erneut Akzeptieren, Widerruf" beschrieben; Wiederaufnahme nach Widerruf nicht gefunden.
- Mehrere Tabs/`storage`-Event: nicht implementiert und nicht getestet.
- `version`-Feld und Re-Consent: nicht implementiert und nicht getestet.
- Echter Browser-Test (Cookies tatsächlich nicht gesetzt, Netzwerkaufrufe): nur Fake-DOM-Harness; E2E-Verzeichnis `e2e/` wurde nicht auf Consent-Fälle geprüft.

## Verweise

- `src/app.ts:202-225` (Endpunkte), `src/store/memory.ts`, `src/store/firestore.ts` (`ping`), `src/server.ts`, `Dockerfile`
- `public/assets/analytics.js`, `src/web/analytics.ts` (Skript-/Banner-/CSP-Rendering), `src/config.ts:88-99` (ID-Validierung), `src/web/legal.ts:102,153` (Datenschutztext)
- `public/assets/store-check.js:570-580` (Selbstcheck-Event), `docs/state-machines/sc7-store-readability.md`
- `tests/ga4-analytics.test.ts`, `tests/store-check.test.ts`
