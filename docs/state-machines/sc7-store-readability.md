# SC7 Store-Readability-Klassifikation — leitet aus dem öffentlichen Selbstcheck ab, ob ein Shop für KI-Assistenten lesbar ist
Owner/Repo: shopcart-mcp · Persistenz: keine (abgeleitet pro Anfrage, nicht gespeichert; nur als Log-Feld `result` und als anonymes GA4-Event nach Consent) · Prio: mittel

Alle Fundstellen im Format `pfad:zeile`, Stand des PRs, der dieses Dokument eingeführt hat (Basis `bf433cd`). Wo der Code etwas nicht regelt, steht es ausdrücklich so da.

## Zustände & Übergänge

Es gibt drei Werte `StoreCheckStatus = ai_ready | partially_readable | not_publicly_readable` (`src/web/store-check-core.ts:42`). Der Wert wird in `buildStoreCheckAssessment` in einer einzigen if/else-Kette berechnet (`src/web/store-check-core.ts:842-871`) und ist reine Funktion der Eingaben `store` (null oder `StoreInfo`), `platform`, `wafRestricted` und plattformspezifischer Capability-Flags. Es gibt keine Übergänge zwischen Zuständen und keinen Speicher; jede Prüfung beginnt neu. Das Diagramm ist deshalb ein Entscheidungsbaum (Prüfreihenfolge von oben nach unten).

```mermaid
stateDiagram-v2
    [*] --> Eingabe
    Eingabe --> Abbruch400: Validierung oder SSRF-Filter schlaegt fehl
    Eingabe --> Detektion: Eingabe gueltig
    Detektion --> Abbruch424: Gesamtbudget 9000 ms ueberschritten
    Detektion --> Abbruch502: unerwarteter Fehler
    Detektion --> Klassifikation: Ergebnis liegt vor
    state Klassifikation {
        [*] --> PruefStore
        state PruefStore <<choice>>
        PruefStore --> NotReadable: store ist null
        PruefStore --> PruefPlattform: store vorhanden
        state PruefPlattform <<choice>>
        PruefPlattform --> ShopifyBigcommerce: shopify oder bigcommerce
        PruefPlattform --> Woo: woocommerce
        PruefPlattform --> Shopware: shopware
        PruefPlattform --> Magento: magento
        PruefPlattform --> Partial: amazon
        PruefPlattform --> Ucp: ucp
        PruefPlattform --> JsonLd: jsonld oder sonstige
        state ShopifyBigcommerce <<choice>>
        ShopifyBigcommerce --> Partial: wafRestricted
        ShopifyBigcommerce --> Ready: sonst
        state Woo <<choice>>
        Woo --> Ready: wooStoreApi und kein WAF
        Woo --> Partial: sonst
        state Shopware <<choice>>
        Shopware --> Ready: kein WAF und Store API oder Suggest
        Shopware --> Partial: sonst
        state Magento <<choice>>
        Magento --> Ready: kein WAF und GraphQL
        Magento --> Partial: sonst
        state Ucp <<choice>>
        Ucp --> Ready: kein WAF und Katalogsuche oder Checkout-Handoff
        Ucp --> Partial: sonst
        state JsonLd <<choice>>
        JsonLd --> NotReadable: wafRestricted
        JsonLd --> Partial: sonst
        Ready --> [*]
        Partial --> [*]
        NotReadable --> [*]
    }
    Klassifikation --> Antwort200: status in JSON
```

Hinweis zum Diagramm: `Ready` = `ai_ready`, `Partial` = `partially_readable`, `NotReadable` = `not_publicly_readable`. Die Abbruch-Zustände 400/424/502 liefern keinen Status (siehe Fehlzustände).

## Entscheidungstabelle

Prüfreihenfolge = Reihenfolge im Code (erste passende Zeile gewinnt).

| # | Eingaben (Plattform / Capability / WAF / Fetch) | Ergebnis | Fundstelle |
|---|---|---|---|
| 1 | `store === null`: keine Adapter-Erkennung erfolgreich (Shop nicht erreichbar oder keine lesbare Storefront-Antwort) | `not_publicly_readable` | `src/web/store-check-core.ts:844-845`, Erzeugung von `store: null` in `src/web/store-check-core.ts:1827-1844` und `src/adapters/registry.ts:131` |
| 2 | `shopify`, `wafRestricted` | `partially_readable` | `src/web/store-check-core.ts:846-847` |
| 3 | `shopify`, kein WAF | `ai_ready` | `src/web/store-check-core.ts:846-847` |
| 4 | `woocommerce`, `capabilities.wooStoreApi` und kein WAF | `ai_ready` | `src/web/store-check-core.ts:848-850` |
| 5 | `woocommerce`, sonst (keine Store API oder WAF) | `partially_readable` | `src/web/store-check-core.ts:848-850` |
| 6 | `bigcommerce`, `wafRestricted` | `partially_readable` | `src/web/store-check-core.ts:851-852` |
| 7 | `bigcommerce`, kein WAF | `ai_ready` | `src/web/store-check-core.ts:851-852` |
| 8 | `shopware`, kein WAF und (`shopwareStoreApi` oder `shopwareStorefrontSuggest`) | `ai_ready` | `src/web/store-check-core.ts:853-857` |
| 9 | `shopware`, sonst | `partially_readable` | `src/web/store-check-core.ts:853-857` |
| 10 | `magento`, kein WAF und `magentoGraphql` | `ai_ready` | `src/web/store-check-core.ts:858-859` |
| 11 | `magento`, sonst | `partially_readable` | `src/web/store-check-core.ts:858-859` |
| 12 | `amazon` (unabhängig von WAF und Capabilities) | `partially_readable` (nie `ai_ready`) | `src/web/store-check-core.ts:860-861` |
| 13 | `ucp`, kein WAF und (`ucpCatalogSearch` oder `ucpCheckoutHandoff`) | `ai_ready` | `src/web/store-check-core.ts:862-863`; Ableitung der UCP-Flags `src/web/store-check-core.ts:752-763` |
| 14 | `ucp`, sonst | `partially_readable` | `src/web/store-check-core.ts:862-863` |
| 15 | alle übrigen Plattformen (`jsonld` sowie `secondhand`, siehe Lücken), `wafRestricted` | `not_publicly_readable` | `src/web/store-check-core.ts:864-868` |
| 16 | alle übrigen Plattformen, kein WAF | `partially_readable` (nie `ai_ready`) | `src/web/store-check-core.ts:864-870` |

Eingabequelle `wafRestricted`: `Boolean(store?.wafRestricted)` (`src/web/store-check-core.ts:750`); gesetzt von den Adaptern, z. B. Shopify `src/adapters/shopify/client.ts:222,227,400`, WooCommerce `src/adapters/woocommerce/adapter.ts:308`, BigCommerce `src/adapters/bigcommerce/client.ts:166,186`, Shopware `src/adapters/shopware/client.ts:292,334,365,385`, Magento `src/adapters/magento/client.ts:177`, Amazon fest `false` (`src/adapters/amazon/adapter.ts:105`). Die Liste ist nicht auf Vollständigkeit geprüft; für UCP und JSON-LD wurde die Quelle nicht verfolgt (JSON-LD übernimmt `hints.wafRestricted`, `src/adapters/jsonld/adapter.ts:472`).

Nicht in die Klassifikation ein fließen: Produkt-URL-Ergebnis (`productCheck`), Policy- und Rabatt-Probes. Sie ändern nur `capabilities`, `hints` und `productCheck`, nicht `status` (`src/web/store-check-core.ts:766-840` vs. `842-871`).

### Anzeige und Weiterverwendung

| Stelle | Verhalten | Fundstelle |
|---|---|---|
| Label | `ai_ready` = "AI-Ready", `partially_readable` = "Eingeschränkt lesbar"/"Partially readable", sonst "Nicht öffentlich lesbar"/"Not publicly readable" | `src/web/store-check-core.ts:673-678` |
| Zusammenfassungstext | bei `not_publicly_readable` zwei Texte: WAF-Blockade oder "nicht erreichbar/keine auslesbare Antwort" | `src/web/store-check-core.ts:980-989` |
| Capabilities | bei `store === null` oder (`jsonld` und WAF) alle sechs Capabilities `unsupported` | `src/web/store-check-core.ts:1110-1161` |
| HTTP-Antwort und Log | `res.status(200).json(result)`, Log-Feld `result = result.status` | `src/web/store-check.ts:618-629` |
| Frontend-Badge | unbekannter oder fehlender Statuswert wird auf `not_publicly_readable` gesetzt | `public/assets/store-check.js:285-289` |
| Icons/CSS | `✓`, `!`, `×` und CSS-Klassen je Wert | `public/assets/store-check.js:60-62,97-99`, `public/assets/store-check.css:526-538` |
| GA4-Event (nur nach Consent) | `storefront_self_check_run` mit `status` aus Allowlist; unbekannter Status verwirft das Event | `public/assets/analytics.js:36-40,572-585` |
| Telemetrie-Doku | `store_check`-Event mit `result` = die drei Werte oder Fehlerergebnis | `docs/messung-stichtag.md:7` |

## Invarianten

- Der Status ist nicht persistiert; es gibt kein Statusfeld in `src/store/types.ts` (nur Suche nach den drei Werten in `src/` durchgeführt: Treffer ausschließlich in `store-check-core.ts` und im Frontend/Analytics, siehe oben).
- Reihenfolge ist deterministisch; `store === null` hat Vorrang vor allem (`src/web/store-check-core.ts:844`).
- `amazon` und JSON-LD ohne WAF können nie `ai_ready` werden (Zeilen 12 und 16). Nur `not_publicly_readable` ist für JSON-LD mit WAF vorgesehen (Zeile 15).
- Die Klassifikation ist lesend: Amazon-Produktabrufe sind im anonymen Selbstcheck übersprungen, damit keine bezahlten API-Kontingente verbraucht werden (`src/web/store-check-core.ts:1855-1864`); isolierte Registry mit `AmazonAdapter({ env: {} })` (`src/adapters/registry.ts:165-170`).
- Der Wert ist unabhängig von einer Zusammenarbeit: Disclaimer `INDEPENDENCE_DISCLAIMER` (`src/web/store-check-core.ts:37-40`, in jedem Ergebnis `src/web/store-check-core.ts:951`).
- Adapter-Prüfreihenfolge der isolierten Registry: Amazon, Shopify, WooCommerce, BigCommerce, Shopware, Magento, UCP, JSON-LD (`src/adapters/registry.ts:166-176`); der erste Treffer bestimmt `platform` (`src/adapters/registry.ts:114-129`). JSON-LD ist der letzte Fallback und liefert `null`, wenn keine Site-Hints ermittelbar sind (`src/adapters/jsonld/adapter.ts:461-463`).

## Fehlzustände & Recovery

| Situation | Verhalten | Fundstelle |
|---|---|---|
| Ungültige Eingabe (Schema-Verstoß, Credentials, falsches URL-Schema, private/lokale Hosts, IP-Literale, Produkt-URL fremder Domain) | HTTP 400 mit Code, kein Status, kein Fetch | `src/web/store-check-core.ts:159-235,237-357`; Antwort `src/web/store-check.ts:555-563` |
| SSRF-Block während des Checks (`INVALID_URL`, `BLOCKED_HOST`, `BLOCKED_IP`, z. B. Redirect auf private IP) | "harte" SSRF-Fehler werden aus Produkt-/Policy-/Rabatt-Probes weitergeworfen und brechen den gesamten Check ab; HTTP 400 `url_blocked`, kein Status | `src/web/store-check-core.ts:1734-1738,1881,1917,1944,1955-1957`; `src/web/store-check.ts:670-681` |
| Timeout Gesamtbudget (Standard 9000 ms, `STORE_CHECK_TIMEOUT_MS`) | `StoreCheckTimeoutError`, HTTP 424 `timeout` (bewusst kein 5xx), WARNING-Log, kein Status | `src/web/store-check-core.ts:28,1691-1696,1765-1767,1999`; `src/web/store-check.ts:46,632-656` |
| Timeout oder Abbruch einer einzelnen Sekundär-Probe (Produkt, Policy, Rabatt) | Check läuft weiter; Produkt: `productCheck.ok = false` mit Timeout-Hinweis; Policy/Rabatt: Probe wird `null`; Status bleibt unverändert | `src/web/store-check-core.ts:1881-1895,1916-1920,1943-1946` |
| Verbleibendes Budget <= 400 ms nach der Erkennung | Sekundär-Probes werden übersprungen | `src/web/store-check-core.ts:1865` |
| Client trennt die Verbindung | `reqAbort` mit `StoreCheckTimeoutError`; Slot wird erst nach echtem Ende von `workPromise` freigegeben | `src/web/store-check.ts:583-590,604-611` |
| Shop nicht erreichbar: alle Adapter liefern `null` | Kein Fehler, sondern HTTP 200 mit `not_publicly_readable`, `platform: "unknown"`, Produkt-Check "übersprungen" | `src/adapters/registry.ts:131`, `src/web/store-check-core.ts:739,1827-1844` |
| Unbekannte Plattform | Der Wert `platform: "unknown"` entsteht ausschließlich, wenn `store` null ist (`src/web/store-check-core.ts:739`); Label "Nicht erkannt" (`src/web/store-check-core.ts:668-669`). Eine erkannte, aber in der Kette nicht benannte Plattform fällt in den JSON-LD-Zweig (Zeile 15/16) | `src/web/store-check-core.ts:864-871` |
| `CONCURRENCY_LIMIT` (globaler Slot) | HTTP 429 `concurrency_limit`, `Retry-After: 5` | `src/web/store-check.ts:658-669` |
| Sonstiger Fehler (z. B. `DNS_FAILED`, `TOO_MANY_REDIRECTS`, `BODY_TOO_LARGE`, wenn er den Check erreicht) | HTTP 502 `store_unreachable`, kein Status | `src/web/store-check.ts:684-690` |
| Rate-Limit 10/min und 60/h | HTTP 429 `rate_limited` vor Validierung | `src/web/store-check-core.ts:29-30,546-588`; `src/web/store-check.ts:540-552` |

Recovery: keine serverseitige. Der Client wiederholt manuell; 424, 429 und 502 enthalten eine Wiederholungsaufforderung, bei 429 zusätzlich `Retry-After`. Nach 424/429/502 dispatcht das Frontend kein GA4-Event (`public/assets/store-check.js:547-568`, Event erst `:572`).

Nicht geregelt im Code (ausdrücklich): Ob ein Adapter-`detect` einen `SsrfError` wie `DNS_FAILED` selbst abfängt (dann 200/`not_publicly_readable`) oder bis in den Router durchreicht (dann 502), wurde in dieser Doku nicht je Adapter nachverfolgt. Es gibt keinen Retry und keinen Cache für das Klassifikationsergebnis im Selbstcheck-Pfad.

## Tests

Datei `tests/store-check.test.ts`:

| Testname | Deckt ab |
|---|---|
| "maps Shopify AI-Ready, WAF-restricted, WooCommerce, Shopware, Magento, BigCommerce, Amazon, JSON-LD, and unreachable stores accurately" (L235) | Zeilen 1, 2, 3, 4 (Woo mit API), 16 (JSON-LD), 15 (JSON-LD+WAF), Label DE/EN (Asserts `status` an L247, 267, 300, 331, 360, 375). Für Shopware, Magento, BigCommerce und Amazon sind in diesem Test keine `status`-Assertions gefunden worden, trotz Testname. |
| "maps Non-Shopify Universal UCP stores accurately across capability variants (DE & EN) ..." (L379) | UCP: `ai_ready` mit Checkout-only (L504) und voll (L561), `partially_readable` (L438), UCP+WAF (L644, Zeile 14) |
| "accepts bare domains and optional same-store productUrl, sanitizes XSS payloads, and bounds variants" (L885) | End-to-End 200 mit `ai_ready` (L975) |
| "returns clean Universal UCP assessment via POST /api/store-check ..." (L993) | UCP über HTTP, `partially_readable` (L1045) |
| "never spends operator Amazon PA-API or Keepa budgets ..." (L1350) | Amazon: `partially_readable` (L1377), Produktabruf übersprungen |
| "blocks SSRF targets, invalid URL schemes, credentials, cross-site productUrl, and private-IP redirects" (L1134) | 400 `url_blocked`, Eingabevalidierung |
| "enforces hard overall execution timeout (424, not 5xx) on slow/tarpit stores" (L1276) | Timeout 424 |
| "answers a slow sequential platform detection with a clean 424 and logs a WARNING instead of a 5xx" (L1298) | Timeout während sequentieller Detektion |
| "aborts sequential follow-up adapter probes once the overall timeout expires" (L1705) | Abbruch weiterer Probes |
| "keeps activeChecks held until underlying workPromise settles ..." (L1738), "handles early client disconnect ..." (L1842) | Abbruch und Slot-Freigabe |
| "enforces process-wide concurrent self-check limit ..." (L1632), "enforces 10/min and 60/hour IP rate limits ..." (L1218) | 429-Pfade |
| "fires storefront_self_check_run ONLY after explicit consent ..." (L1933) | GA4-Event mit Status-Allowlist |

Lücken (aus der Suche nach `status`-Assertions abgeleitet, nicht jede Zeile geprüft):
- Keine belegte Assertion für Zeilen 5 (Woo ohne Store API), 6/7 (BigCommerce), 8/9 (Shopware), 10/11 (Magento), 12 (Amazon direkt in `buildStoreCheckAssessment`), 14 ohne WAF. Das Verhalten ist nur durch den Code, nicht durch einen Test pro Zweig gesichert.
- Kein Test für eine `secondhand`-Plattform im Selbstcheck (nicht in der isolierten Registry, aber der Zweig im Code würde sie wie JSON-LD behandeln).
- Kein Test, der einen `DNS_FAILED`-Pfad auf 200/`not_publicly_readable` oder 502 festnagelt.

## Verweise

- `src/web/store-check-core.ts` (Klassifikation, `startStoreCheck`), `src/web/store-check.ts` (HTTP-Router, Fehlercodes), `src/adapters/registry.ts` (Erkennungsreihenfolge)
- `public/assets/store-check.js`, `public/assets/analytics.js` (Nutzung im Frontend und GA4)
- `docs/messung-stichtag.md` (Telemetrie-Event `store_check`), `docs/state-machines/sc8-app-readiness-consent.md` (Consent-Gate für das GA4-Event)
