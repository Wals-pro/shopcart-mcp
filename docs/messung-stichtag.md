# Messung für die Stichtag-Abrechnung

Der gehostete Dienst (`shopcart-mcp`, Projekt `walspro-shopcart-mcp`, `europe-west1`) schreibt drei strukturierte Log-Events nach Cloud Logging (`jsonPayload`). Links, Routen und Antworten bleiben unverändert. Der lokale stdio-Server und die CLI loggen nichts.

| Event | Wann | Felder |
|---|---|---|
| `store_check` | jede Prüfung über `POST /api/store-check` (ab der Rate-Limit-Stufe; Cross-Origin-, Content-Type- und Body-Abweisungen zählen nicht) | `domain`, `result` (`ai_ready`, `partially_readable`, `not_publicly_readable`, `timeout`, `store_unreachable`, `url_blocked`, `rate_limited`, `concurrency_limit`, `invalid_input`), `http_status`, `platform`, `lang`, `src`, `utm_source`, `utm_medium`, `utm_campaign`, `internal`, `ua_class`, `ip_hash` |
| `mcp_tool_call` | jeder Tool-Call über `POST /mcp` | `tool`, `outcome` (`ok`, `error`, `quota_exceeded`), `user`, `client`, `ua_class`, `internal`, `duration_ms` |
| `affiliate_link_emitted` | jeder monetarisierte Link in einer Tool-Antwort | `network` (`amazon_associates`, `ebay_epn`, …), `tool`, `host`, `internal`, `ua_class`, `user` |

Datenschutz: `user` und `client` sind PBKDF2-HMAC-SHA256-Pseudonyme (4096 Iterationen, erst nach erfolgreicher Bearer-Anmeldung, je Prozess gecacht), `ip_hash` ist ein HMAC-SHA256-Hash; alle mit geheimem Server-Salz, 16 Hex-Zeichen, nie Klartext. `src`/UTM kommen aus der URL der Prüfseite (Referer, nur gleiche Origin, nur kurze Slugs).

## Kennzeichnung interner Läufe

- Header `X-ShopCart-Internal: <SHOPCART_INTERNAL_TOKEN>` (Secret aus Env, mindestens 16 Zeichen; ohne Env wird der Header ignoriert),
- oder User-Agent mit `shopcart-qa`, `shopcart-internal`, `shopcart-smoke` oder `walspro-qa`,
- oder MCP-Konto in `SHOPCART_INTERNAL_USER_IDS` (kommagetrennte Konto-IDs).

`ua_class=bot` erfasst Automatisierung (curl, HTTP-Bibliotheken, Crawler, Headless-Browser, Monitoring, leerer User-Agent). Assistenz-Clients (Claude, ChatGPT, Gemini, IDEs) und Browser zählen als `human`.

## Kanal-Attribution

- **eBay EPN:** Enthält eine `AFFILIATE_RULES_JSON`-Regel `customid`, setzt ein gehosteter Tool-Call `customid=shopcart_mcp_<tool>` (z. B. `shopcart_mcp_search_secondhand_marketplaces`). Außerhalb davon gilt der konfigurierte Wert.
- **Amazon:** `AMAZON_ASSOCIATE_TAGS_MCP_JSON` (z. B. `{"de":"<tracking-id>","at":"<tracking-id>"}`) gilt nur in gehosteten Tool-Calls, für Produkt- und Warenkorb-Links und den PA-API-Partner-Tag. Fehlt ein Marktplatz, gelten die bisherigen Tags (`AMAZON_ASSOCIATE_TAGS_JSON`, `AMAZON_ASSOCIATE_TAG_<LAND>`).

Env-Variablen nur mit `gcloud run services update … --update-env-vars` setzen, nie mit `--set-env-vars`.

## Abfragen

Zeitraum mit `--freshness` oder `timestamp>=…` setzen. Die Standard-Aufbewahrung von Cloud Logging (`_Default`-Bucket) beträgt 30 Tage. Für längere Zeiträume vorher zählen oder eine Log-Senke einrichten.

```bash
P=walspro-shopcart-mcp
BASE='resource.type="cloud_run_revision" AND resource.labels.service_name="shopcart-mcp"'
SINCE='timestamp>="2026-12-01T00:00:00Z" AND timestamp<"2026-12-08T00:00:00Z"'

# Externe Shop-Prüfungen (ohne interne Läufe und Bots), nach Ergebnis
gcloud logging read "$BASE AND $SINCE AND jsonPayload.event=\"store_check\" AND jsonPayload.internal=false AND jsonPayload.ua_class=\"human\"" \
  --project $P --limit 100000 --format='value(jsonPayload.result)' | sort | uniq -c

# Eindeutige externe Prüfer (gehashte IP) und geprüfte Domains
gcloud logging read "$BASE AND $SINCE AND jsonPayload.event=\"store_check\" AND jsonPayload.internal=false AND jsonPayload.ua_class=\"human\"" \
  --project $P --limit 100000 --format='value(jsonPayload.ip_hash)' | sort -u | wc -l
gcloud logging read "$BASE AND $SINCE AND jsonPayload.event=\"store_check\" AND jsonPayload.internal=false" \
  --project $P --limit 100000 --format='value(jsonPayload.domain)' | sort | uniq -c | sort -rn | head -50

# Herkunft der Prüfungen (src / UTM)
gcloud logging read "$BASE AND $SINCE AND jsonPayload.event=\"store_check\" AND jsonPayload.internal=false" \
  --project $P --limit 100000 --format='csv[no-heading](jsonPayload.src,jsonPayload.utm_source,jsonPayload.utm_campaign)' | sort | uniq -c | sort -rn

# Externe wöchentlich aktive Nutzer (WAU) des MCP: eindeutige gehashte Konten, ohne Bots und intern
gcloud logging read "$BASE AND $SINCE AND jsonPayload.event=\"mcp_tool_call\" AND jsonPayload.internal=false AND jsonPayload.ua_class=\"human\"" \
  --project $P --limit 100000 --format='value(jsonPayload.user)' | sort -u | wc -l

# Tool-Calls je Tool und Ergebnis
gcloud logging read "$BASE AND $SINCE AND jsonPayload.event=\"mcp_tool_call\" AND jsonPayload.internal=false" \
  --project $P --limit 100000 --format='csv[no-heading](jsonPayload.tool,jsonPayload.outcome)' | sort | uniq -c | sort -rn

# Ausgegebene Affiliate-Links je Netzwerk und Tool
gcloud logging read "$BASE AND $SINCE AND jsonPayload.event=\"affiliate_link_emitted\" AND jsonPayload.internal=false" \
  --project $P --limit 100000 --format='csv[no-heading](jsonPayload.network,jsonPayload.tool)' | sort | uniq -c | sort -rn

# Zeitüberschreitungen beim Shop-Scan (WARNING aus dem 504-Fix)
gcloud logging read "$BASE AND $SINCE AND jsonPayload.event=\"store_check_timeout\"" \
  --project $P --limit 1000 --format='csv[no-heading](timestamp,jsonPayload.domain,jsonPayload.elapsedMs)'
```

Die Partnerprogramme (EPN-Berichte nach `customid`, Amazon-Berichte nach Tracking-ID) zählen Klicks und Umsätze. Die Log-Zähler oben zählen nur ausgegebene Links.
