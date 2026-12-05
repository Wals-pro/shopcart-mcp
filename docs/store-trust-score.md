# check_store_trust: Warnsignal-Score

`check_store_trust` liefert kein Urteil über einen Shop. Es gibt nur Messwerte aus:

- `warning_signal_score` (0–100 oder `null`): gedeckelte Summe gewichteter Warnsignale. 0 heißt „die automatische Prüfung fand keine Warnsignale“, nicht „seriös“. `null` heißt „zu wenig prüfbar“: ohne Listentreffer bei einer Datenabdeckung unter 0,4, etwa wenn die Startseite nicht lädt.
- `data_coverage` (0–1): Anteil der Kernprüfungen, die tatsächlich möglich waren. Kernprüfungen sind jede Warnliste, Domain-Alter, Erreichbarkeit/TLS, Impressum, Kontakt-E-Mail, Zahlungsarten und Rechtstexte, mit `product_url` zusätzlich der Preisvergleich. Bei `.de` und `.at` gibt es kein öffentliches RDAP, das Domain-Alter fehlt dann. Das senkt die Abdeckung und ist kein Warnsignal.
- `third_party_list_hits` und `signals[]`, je Signal mit `points`, `fact` und `source`.

Ein Listentreffer erscheint nur als Fakt (Herausgeber, Abdeckung, URL, `matched_domain`, `list_loaded_at`) und erhöht den Score. Die Formulierungsregeln für Agenten stehen in `wording_rules` (`src/trust/check-store-trust.ts`).

## Gewichte und Quellen

Die Punkte stehen in `SIGNAL_POINTS` (`src/trust/check-store-trust.ts`). Die Gewichte sind aus veröffentlichten Leitlinien von BSI, Watchlist Internet, Verbraucherzentralen, Europol und APWG abgeleitet (dazu EVZ, Polizei-Beratung, ICPEN, EU-CPC-Netzwerk; Zweitprüfung Gemini vom 05.12.2026, gegen den Code geprüft). Diese Stellen haben das Modell aber weder erstellt noch geprüft oder gebilligt.

Jedes Ergebnis enthält `score_explanation` und `score_explanation_de` mit festem Wortlaut: Der Score ist keine Betrugswahrscheinlichkeit und keine Bewertung des Shops und gilt nur zusammen mit der Datenabdeckung.

| Signal | Punkte | Quellen |
|---|---:|---|
| Eintrag auf einer Warnliste (erste Liste / jede weitere) | 55 / +20 | Watchlist Internet (Fake-Shops), Verbraucherzentrale, CERT Polska Warning List |
| Nur Zahlungsarten ohne Käuferschutz (Vorkasse, Sofortüberweisung, Krypto, Gutschein) | 25 | Watchlist Internet, BSI „Online-Shopping“, Polizei-Beratung „E-Commerce“, Europol „E-commerce tips“, ICPEN econsumer |
| Preis mehr als 50 % unter dem Median von mindestens 3 anderen Angeboten | 20 | Polizei-Beratung, Europol, EVZ |
| TLS-Zertifikatsfehler | 20 | BSI, APWG |
| Domain jünger als 90 Tage / jünger als 1 Jahr | 20 / 8 | BSI, Watchlist Internet, APWG |
| Kein (oder toter) Impressum-Link, deutschsprachiger bzw. DACH-Shop / sonst | 15 / 6 | Verbraucherzentrale, EVZ, EU-CPC-Netzwerk |
| Vorlagen-Platzhalter in Rechtstexten | 15 | Verbraucherzentrale, EVZ, ICPEN |
| Alle drei Rechtstexte (AGB, Widerruf, Datenschutz) / einzelne nicht verlinkt | 12 / 4 | EVZ, EU-CPC-Netzwerk |
| Impressum ohne Postanschrift (mit Rechtsform oder Registereintrag) | 10 (5) | Verbraucherzentrale, EVZ |
| Kontakt nur über Consumer-Freemail / nur über Provider-Mailbox (t-online.de, aon.at, a1.net …) | 10 / 4 | Verbraucherzentrale, EVZ, ICPEN; Provider-Mailboxen sind bei AT/DE-Kleinbetrieben üblich |
| Domain mischt lateinische mit kyrillischen oder griechischen Buchstaben (IDN-Homograph) | 10 | APWG |
| Streichpreis-Rabatt ab 70 % ohne Preisvergleich | 8 | Polizei-Beratung, EVZ; allein kein Hochrisiko (Sale, Outlet) |
| Weiterleitung auf eine andere registrierbare Domain | 5 | BSI (Adresszeile prüfen); geringes Gewicht, weil Marken oft zwischen Domains weiterleiten |
| Eintrag im kuratierten ShopCart-Verzeichnis | 0 | Neutralität: Kuratierte und Partnershops laufen unter denselben Regeln |

Quellen-URLs: watchlist-internet.at/bedrohungen/fakeshops, verbraucherzentrale.de („Fakeshops erkennen“), bsi.bund.de (Online-Shopping), polizei-beratung.de (E-Commerce), europol.europa.eu (E-commerce tips), icpen.org/econsumer, evz.de, apwg.org (Trends Reports), commission.europa.eu (CPC-Netzwerk).

## Warnlisten

Angebunden sind nur Listen mit belegt erlaubter kommerzieller Nutzung: CERT Polska Warning List (https://cert.pl/en/warning-list/) und Phishing.Database (MIT). Ein Treffer zählt nur auf dem exakten Host oder der registrierbaren Domain nach der Public Suffix List; Plattform-Domains zählen nie.

Die AT- und DE-Verzeichnisse erlauben keine kommerzielle automatische Nutzung ohne Vertrag und sind nicht angebunden:

- Watchlist Internet (ÖIAT): Nutzung über das Betrachten hinaus nur mit Zustimmung des ÖIAT.
- Fake-Shop Detector: nur nicht-kommerziell oder wissenschaftlich lizenziert.
- Fakeshop-Finder der Verbraucherzentrale: Verwertung und elektronische Verarbeitung nur mit Zustimmung.

Eine lizenzierte Liste kommt später nur per Konfiguration dazu (`STORE_TRUST_EXTRA_LISTS`, siehe `.env.example`; Standard: keine).
