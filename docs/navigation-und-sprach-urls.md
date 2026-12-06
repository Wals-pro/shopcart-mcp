# Navigation und Sprach-URLs der Website (Item 1116)

Stand: 06.12.2026. Gemeinsamer Baustein: `src/web/site-chrome.ts` (`renderSiteHeader`,
`renderSiteFooter`, `localePath`, `getSiteNavItems`) plus `/assets/site.css` (`SITE_CSS`).

## Hauptnavigation (alle Website-Seiten gleich)

| Punkt (DE / EN) | Ziel DE | Ziel EN | aria-current auf |
| --- | --- | --- | --- |
| Entdecken / Browse | `/#kategorien` | `/en#kategorien` | – (Abschnitt der Startseite) |
| Deals | `/#deals` | `/en#deals` | – |
| Ratgeber / Guides | `/guides` | `/en/guides` | Übersicht `page`, Artikel `true` |
| Shop prüfen / Check store | `/check` | `/en/check` | `page` |
| Für Shops / For merchants | `/for-merchants` | `/en/for-merchants` | `page`; als Händler-Pill rechts abgesetzt |

Startseite: das Logo trägt `aria-current="page"`. Mobil (≤ 760 px) bricht die Navigation in eine
zweite Zeile unter Logo, Sprachlink und CTA um; alle 5 Punkte sind ohne Menü-Öffnen sichtbar,
„Shop prüfen“ ist von `/` mit einem Tipp erreichbar (`e2e/site-design.spec.mjs`).

## Sprach-URLs

Ein Schema: Deutsch ohne Präfix, Englisch unter `/en`. `/` ist immer Deutsch (kein Umschalten
per Accept-Language am selben URL, kein `Vary: Accept-Language` mehr).

| Seite | DE | EN | Canonical / hreflang |
| --- | --- | --- | --- |
| Startseite | `/` | `/en` | pfadbasiert, x-default `/` |
| Ratgeber-Übersicht | `/guides` | `/en/guides` | pfadbasiert (vorher EN-Canonical auf `/guides`), x-default `/guides` |
| Ratgeber-Artikel | `/guides/<slug>` | `/en/guides/<slug>` | unverändert (eigene Slugs je Sprache) |
| Shop-Check | `/check` | `/en/check` | unverändert |
| Für Shops | `/for-merchants` | `/en/for-merchants` | unverändert (x-default EN) |
| Shop-Verzeichnis | `/stores` | `/en/stores` | unverändert |
| Datenschutz | `/privacy` | `/en/privacy` (neu) | neu: canonical + hreflang |
| Nutzungsbedingungen | `/terms` | `/en/terms` (neu) | neu: canonical + hreflang |

**301-Weiterleitungen** (`src/web/lang-redirect.ts`): `?lang=` auf einer der Seiten oben (DE- oder
EN-Pfad) leitet auf den Pfad der gewünschten Sprache; übrige Query-Parameter bleiben erhalten,
z. B. `/?lang=en&utm_source=x` → `/en?utm_source=x`, `/guides?lang=de` → `/guides`,
`/check?lang=en` → `/en/check`. Ungültiger Wert → Sprache des Pfads.

**Bewusst nicht umgestellt:** `/billing*`, `/oauth/*`, `/auth/*` und MCP-Endpunkte behalten
`?lang=`. Login-Links, Magic-Link-Mails, Stripe-Rücksprung-URLs (`/billing?checkout=…&lang=`) und
Formular-Posts hängen daran; sie sind `noindex`-Bereiche ohne Canonical-Problem. Die
OAuth-Zustimmungs- und Magic-Link-Seite bleiben fokussierte Auth-Karten ohne Hauptnavigation,
damit niemand einen laufenden Login über das Menü verlässt. 404-Seiten unter `/en/…` sind Englisch.

## Inventar (vor der Änderung)

| Seite | Header | Footer | Sprachlink vorher | Seiten-CSS | Abweichung |
| --- | --- | --- | --- | --- | --- |
| `/`, `/en` | gemeinsam (`onHome`) | gemeinsam | `/?lang=en` | `home.css` | Menü nur Sprungmarken; DE/EN per Accept-Language |
| `/check`, `/en/check` | gemeinsam | gemeinsam | `/en/check` | `store-check.css` | Menü führte auf Startseiten-Abschnitte (`/?lang=de#…`) |
| `/for-merchants` (+EN) | gemeinsam | gemeinsam | `/en/for-merchants` | `for-merchants.css` (inline-Konstante) | eigener Body-Hintergrund (Verläufe) |
| `/stores` (+EN) | gemeinsam | gemeinsam | `/en/stores?…` | `stores.css` | eigener Body-Hintergrund (Verlauf) |
| `/guides` (+EN), Artikel | gemeinsam | gemeinsam | `/guides?lang=en` bzw. Artikel-Pendant | `guides.css` | EN-Übersicht mit DE-Canonical |
| `/privacy`, `/terms`, 404 | gemeinsam | gemeinsam | `?lang=` | `legal.css` | eigener Body-Hintergrund (Verlauf); kein Canonical |
| `/billing*` | gemeinsam (inline CSS) | gemeinsam | `?lang=` | inline | – (Auth-Bereich, s. o.) |
| `/oauth/authorize`, `/auth/magic` | eigene Auth-Karte | – | – | inline | gewollt (Auth-Fluss) |

Entfernt: die seitenweiten Body-Verläufe in `for-merchants.css`, `stores.css`, `legal.css`, damit
alle Seiten den gleichen Grund aus `site.css` zeigen. Hero-Abschnitte der Seiten (eigene
Abschnittsgestaltung, kein Header) bleiben unverändert. `/assets/landing.css` (alter dunkler Stil)
wird von keiner Seite mehr geladen, ist aber noch ausgeliefert und getestet; Entfernen ist ein
eigener Aufräum-PR.
