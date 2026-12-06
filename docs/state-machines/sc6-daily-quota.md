# SC6 Tages-Quota — begrenzt Tool-Aufrufe je Nutzer und Berliner Kalendertag

Owner/Repo: shopcart-mcp · Persistenz: Firestore `usage_daily/{userId}_{dayKey}` (`userId`, `dayKey`, `toolCalls`, `updatedAt`) · Prio: mittel

Alle Fundstellen beziehen sich auf den Stand des PRs, der dieses Dokument eingeführt hat. Laufzeitverhalten unverändert; dieser PR ergänzt Doku und Tests.

## Zustände & Übergänge

Je Schlüssel `(userId, dayKey)` ist der Zähler `n` mit Limit `L` aus dem Entitlement ([SC1](sc1-billing-entitlement.md)) zum Aufrufzeitpunkt.

```mermaid
stateDiagram-v2
  [*] --> unter_limit: erster Aufruf des Tages (Dokument fehlt, n = 0)
  unter_limit --> unter_limit: Aufruf, n + 1 < L, erlaubt
  unter_limit --> ausgeschoepft: Aufruf, n + 1 = L, erlaubt
  ausgeschoepft --> ausgeschoepft: Aufruf, abgelehnt, n bleibt
  ausgeschoepft --> unter_limit: L steigt (Upgrade oder Promo)
  unter_limit --> ausgeschoepft: L sinkt unter n (Grace-Ende, Kündigung)
  ausgeschoepft --> [*]: Berliner Mitternacht, neuer dayKey
  unter_limit --> [*]: Berliner Mitternacht, neuer dayKey
```

## Transitionstabelle

| Von | Nach | Trigger/Guard | Nebenwirkung | Fundstelle |
|---|---|---|---|---|
| `n < L` | `n + 1` | Tool-Aufruf | Zähler +1 in einer Firestore-Transaktion, Aufruf erlaubt | `src/store/firestore.ts:681` |
| `n ≥ L` | unverändert | Tool-Aufruf | abgelehnt, **kein** Inkrement; Tool liefert Limit-Fehler mit `upgradeUrl` | `src/store/firestore.ts:681`, `src/mcp/tools.ts:156` |
| beliebig | neuer Schlüssel (n = 0) | `getBerlinDayKey(jetzt)` wechselt (00:00 Europe/Berlin, inkl. Sommerzeit) | altes Dokument bleibt liegen | `src/billing/quota.ts:12` |

`L` wird bei jedem Aufruf neu aus dem Entitlement bestimmt (`consumeUserToolQuota`, `src/billing/quota.ts:81`). Endet die Grace mitten am Tag, gilt ab dann das Free-Limit gegen den bereits gezählten Tageswert.

## Invarianten

- I1: Nie mehr als `L` erlaubte Aufrufe je `(userId, dayKey)` (Firestore-Transaktion; Memory-Store synchron ohne `await` zwischen Lesen und Schreiben).
- I2: Abgelehnte Aufrufe zählen nicht.
- I3: Der Tag ist der Kalendertag Europe/Berlin (`sv-SE`-Format `YYYY-MM-DD`).

## Fehlzustände & Recovery

| Fall | Erkennen | Recovery |
|---|---|---|
| Firestore-Transaktion scheitert | Fehler im Tool-Aufruf | Aufruf wird nicht gezählt; Client wiederholt |
| Kunde braucht kurzfristig mehr | Support-Anfrage | Upgrade auf Pro (Limit steigt sofort); kein Admin-Reset-Befehl im Repo |
| Alte Zähler-Dokumente | `usage_daily` wächst | keine Löschlogik und keine TTL im Repo (offener Punkt, Datenhaltung) |

## Tests

- `tests/state-machines.test.ts`: Berliner Tagesgrenze (Winter, Sommer, beide Zeitumstellungen 2026), Limit-Grenze `L` (erlaubt bis `L`, `L+1` abgelehnt ohne Zählung), Reset nach Mitternacht, Grace-Ende mitten am Tag senkt das Limit, 20 parallele Aufrufe bei `L = 5`.

## Verweise

Code: `src/billing/quota.ts`, `src/store/firestore.ts`, `src/store/memory.ts`, `src/mcp/tools.ts` · [SC1](sc1-billing-entitlement.md)
