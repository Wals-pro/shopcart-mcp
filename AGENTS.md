# AGENTS.md – shopcart-mcp

Read-only Shopping-/Warenkorb-MCP-Server von wals.pro: lokales stdio-CLI (npm) und gehosteter
Streamable-HTTP-Server mit OAuth 2.1 auf Cloud Run (`https://shopcart.wals.pro/mcp`).

## Lokal verifizieren (wie CI, `.github/workflows/ci.yml`)

```sh
pnpm install --frozen-lockfile
pnpm run typecheck          # tsc für src + qa/agentic
pnpm test                   # vitest, tests/**/*.test.ts
pnpm run build              # tsc -> dist/
pnpm run build:mcpb:check   # SHA-256 von public/downloads/shopcart-mcp.mcpb
```

Es gibt kein Lint-Skript. Schlägt `build:mcpb:check` fehl (z. B. nach geänderten Tool-Texten in
`scripts/build-mcpb.mjs`), `pnpm run build:mcpb` ausführen und das neue Archiv mitcommitten.

## Invarianten

- **Read-only:** Der Server liest nur öffentliche Shopdaten. Checkout und Bezahlung passieren immer
  im Shop selbst; keine schreibenden Shop-Aufrufe einbauen.
- **Neutralität, kein Pay-to-Rank:** Ranking nur nach Preis und Relevanz; keine bezahlten
  Platzierungen. Die Zusage steht in Server-Instructions (`src/mcp/create-server.ts`), auf
  `/for-merchants` und wird in `tests/agentic-qa.test.ts` geprüft.
- **Deploy (Cloud Run):** Nur mit `--image` bzw. `gcloud run services update … --update-env-vars`,
  nie `--set-env-vars` (überschreibt alle übrigen Env-Variablen).
- **Keine Secrets im Repo:** `.env*` bleibt ungetrackt (außer `.env.example`); Keys und Tokens nur
  per Env-Variable bzw. Cloud-Run-Konfiguration.
- **Agentic-QA (`qa/agentic/`, `pnpm run qa:agentic`):** Nur diese Suite nutzt einen Anthropic-API-Key
  (`ANTHROPIC_API_KEY` oder `--op-ref op://…`); offline mit `--dry-run`. Ein echter Key gehört nie in
  Server- oder Testcode.
- **Live-Tests gegen den gehosteten Server:** User-Agent `walspro-qa` setzen, damit die Telemetrie
  sie als intern ausfiltert (`src/observability/telemetry.ts`).
- **PRs:** klein und einzeln; Merge erst mit grüner CI und grünem CodeQL
  (`.github/workflows/codeql.yml`).

## Doku

- `docs/messung-stichtag.md`: Telemetrie-Events, Pseudonymisierung, Kanal-Attribution, Log-Abfragen.
- `docs/gemini-user-prompt.md`: Endnutzer-Anleitung, die die Gemini-CLI-Extension lädt
  (`gemini-extension.json` → `contextFileName`); kein Dev-Regelwerk.
- `qa/agentic/DIAGNOSIS.md`, `PRODUCT_GAPS.md`, `BENCHMARK_RESULTS.md`: Agentic-QA-Befunde.
- `SECURITY.md`: Meldeweg für Sicherheitslücken.
