# SC3 OAuth-Refresh-Rotation und Token-Familie — Lebenszyklus von Access-/Refresh-Tokens einer Familie inklusive Replay-Erkennung und Familien-Revocation

Owner/Repo: shopcart-mcp · Persistenz: Firestore `oauth_tokens`, `oauth_revoked_families` (Memory-Store im Test/Dev: `tokens` + `revokedFamilies`) · Prio: hoch

Alle Fundstellen beziehen sich auf den Stand des PRs, der dieses Dokument eingeführt hat (Basis `bf433cd` plus SC1/SC2-Härtung). „Nicht geregelt“ heißt: Der Code enthält dazu keine Logik.

## Zustände & Übergänge

Eine Token-Familie (`familyId`, Präfix `fam_`) entsteht beim Tausch eines Authorization-Codes (`src/auth/router.ts:966`) und enthält pro Rotation ein Access- und ein Refresh-Token (`src/store/types.ts:379-391`). Zustände eines einzelnen Refresh-Tokens ergeben sich aus `rotatedAt`, `revoked`, `expiresAt` und dem Familien-Marker.

```mermaid
stateDiagram-v2
    [*] --> RefreshAktiv: Code-Tausch (grant authorization_code)
    RefreshAktiv --> RefreshRotiert: refresh_token Grant ok (rotatedAt gesetzt)
    RefreshAktiv --> RefreshAbgelaufen: expiresAt erreicht (30 Tage)
    RefreshAktiv --> FamilieRevoked: Revocation-Endpunkt mit Refresh-Token
    RefreshAktiv --> FamilieRevoked: client_mismatch
    RefreshRotiert --> FamilieRevoked: Replay des rotierten Tokens
    RefreshRotiert --> RefreshAbgelaufen: expiresAt erreicht
    RefreshAktiv --> RefreshAktiv: resource_mismatch (keine Zustandsaenderung)
    RefreshRotiert --> [*]: Nachfolger ist neues RefreshAktiv
    FamilieRevoked --> [*]: terminal, nur Re-Login
    RefreshAbgelaufen --> [*]: terminal, nur Re-Login
```

Access-Tokens haben keinen eigenen Rotationszustand: aktiv bis `expiresAt` (1 h), danach ungültig, oder `revoked` (Einzel-Revoke bzw. Familie).

## Transitionstabelle

| Von | Nach | Trigger/Guard | Nebenwirkung | Fundstelle |
|---|---|---|---|---|
| (neu) | RefreshAktiv | `grant_type=authorization_code`, Code konsumiert, Client-/PKCE-/Resource-Prüfung ok | Neue `familyId`; Access (TTL 3600 s) und Refresh (TTL 30 d) werden parallel gespeichert (`Promise.all`, nicht transaktional) | `src/auth/router.ts:31-32`, `:966-998` |
| RefreshAktiv | RefreshRotiert | `grant_type=refresh_token`, Token existiert, `type=refresh`, nicht abgelaufen, nicht revoked, Familie nicht revoked, `rotatedAt===null`, Client passt, Resource passt oder nicht angegeben | `rotatedAt=now`; neues Access- und neues Refresh-Token gleicher Familie, gleiche Scopes/Resource, volle neue TTLs (Refresh wieder 30 d, gleitend) | `src/store/memory.ts:128-179`, `src/store/firestore.ts:356-443` (Transaktion), `src/auth/router.ts:1034-1081` |
| RefreshRotiert | FamilieRevoked | Rotiertes Token wird erneut eingelöst (`rotatedAt!==null`), Familie zu diesem Zeitpunkt noch nicht revoked | Familien-Marker + alle Token der Familie `revoked=true`; Ergebnis `replayed` → HTTP 400 `invalid_grant` („replay detected; token family revoked“) | `src/store/memory.ts:137-140`, `src/store/firestore.ts:381-389`, `:446-448`, `src/auth/router.ts:1046-1052` |
| RefreshAktiv | FamilieRevoked | Token gehört zu anderem Client als `expectedClientId` (Prüfung nach Replay-Check) | Wie oben; Ergebnis `client_mismatch` → HTTP 400 `invalid_grant` („client mismatch“) | `src/store/memory.ts:141-144`, `src/store/firestore.ts:391-399`, `src/auth/router.ts:1053-1059` |
| RefreshAktiv | RefreshAktiv (unverändert) | `resource` im Request ist gültig, aber ungleich `rec.resource` | **Keine** Revocation, keine Schreiboperation; Ergebnis `resource_mismatch` → HTTP 400 `invalid_target` | `src/store/memory.ts:145-147`, `src/store/firestore.ts:401-403`, `src/auth/router.ts:1060-1066` |
| beliebig | `invalid` (keine Änderung) | Token unbekannt, kein Refresh-Typ, abgelaufen, `revoked`, oder Familie bereits revoked | Keine Schreiboperation; HTTP 400 `invalid_grant` („invalid, revoked, or expired“) | `src/store/memory.ts:130-136`, `src/store/firestore.ts:357-379`, `src/auth/router.ts:1067-1072` |
| RefreshAktiv oder RefreshRotiert | FamilieRevoked | `POST /oauth/revoke` mit Refresh-Token | `revokeToken` → `revokeTokenFamily`; Antwort immer 200 `{revoked:true}`, auch bei unbekanntem Token | `src/auth/router.ts:1093-1106`, `src/store/memory.ts:181-189`, `src/store/firestore.ts:451-465` |
| Access aktiv | Access revoked | `POST /oauth/revoke` mit Access-Token | Nur dieses Token `revoked=true`, Familie bleibt | `src/store/memory.ts:186-188`, `src/store/firestore.ts:456-463` |
| Access aktiv | abgelehnt (401) | Bearer-Prüfung: Token fehlt, nicht `access`, `revoked`, abgelaufen, Resource ungleich `${appOrigin}/mcp`, oder User fehlt | `WWW-Authenticate … error="invalid_token"`; keine Revocation | `src/auth/bearer.ts:65-87` |

Reihenfolge der Guards in `rotateRefreshToken` (beide Stores identisch): unbekannt/Typ/abgelaufen → revoked/Familie revoked → Replay → Client → Resource (`memory.ts:130-147`, `firestore.ts:365-403`). Folge: Ein Replay oder Client-Mismatch gewinnt immer gegen einen gleichzeitigen Resource-Mismatch.

Vorgelagert im Token-Endpunkt: Client-Authentifizierung (Secret bei vertraulichen Clients) und Client-Auflösung laufen **vor** der Rotation (`src/auth/router.ts:866-903`). Ein falsches Client-Secret oder unbekannter Client liefert 401 `invalid_client` ohne Berührung der Familie.

## Invarianten

- Single-use pro Refresh-Token: nach Rotation ist `rotatedAt !== null`, jede weitere Einlösung endet in `replayed` oder (nach Familien-Revoke) `invalid` (`memory.ts:134-140`, `firestore.ts:377-389`).
- Rotation ist im Firestore-Store atomar (eine Transaktion liest Token und Familien-Marker und schreibt Rotation und neue Tokens) (`firestore.ts:363-443`). Der Memory-Store ist single-threaded und synchron ohne `await` zwischen Prüfung und Schreiben, daher faktisch atomar (`memory.ts:128-179`).
- Familien-Revocation ist „Marker zuerst“: erst `oauth_revoked_families/{familyId}` schreiben, dann einzelne Token per Batch (≤ 400) auf `revoked=true` ziehen (`firestore.ts:472-512`). Deshalb scheitert jede parallele Rotation oder Bearer-Prüfung sofort (fail-closed): `getOAuthToken` lädt bei nicht-revoked Token zusätzlich den Familien-Marker (`firestore.ts:342-354`); der Memory-Store prüft `revokedFamilies` (`memory.ts:121-126`).
- Marker-TTL: `expiresAt` des Familien-Markers = Revocation-Zeitpunkt + 95 Tage (`firestore.ts:26`), also länger als die Refresh-TTL von 30 Tagen (`router.ts:32`). Ob ein Firestore-TTL-Policy-Eintrag auf `expiresAt` konfiguriert ist, steht **nicht** im Repo (nur Hinweis im Test auf „TTL-deleted docs“, `tests/firestore-store.test.ts:262`).
- Scopes, Resource und Client einer Familie sind unveränderlich; Rotation kopiert sie vom Vorgänger (`memory.ts:150-175`, `firestore.ts:405-430`).
- Revocation-Endpunkt ist idempotent und verrät nicht, ob ein Token existiert (immer 200) (`router.ts:1100-1105`).
- Doc-IDs werden gegen unsichere Zeichen geprüft (`isSafeFirestoreDocId`), unsichere Hashes/Familien-IDs → `invalid` bzw. kein Revoke (`firestore.ts:38-44`, `:358`, `:371`, `:469`).

## False-Positive-Radius

Welche Ereignisse revoken die **gesamte** Familie (alle Access- und Refresh-Tokens, auch der gültige Nachfolger):

| Ereignis | Familie revoked? | Beleg |
|---|---|---|
| Replay eines bereits rotierten Refresh-Tokens (`rotatedAt !== null`) | **Ja** | `memory.ts:137-140`, `firestore.ts:381-389` und `:446-448` |
| `client_mismatch` (Refresh-Token gehört zu anderem Client als der authentifizierte) | **Ja** | `memory.ts:141-144`, `firestore.ts:391-399` |
| `POST /oauth/revoke` mit einem Refresh-Token (ohne Client-Authentifizierung) | **Ja** | `router.ts:1093-1106`, `memory.ts:184-185`, `firestore.ts:454-455` |
| `resource_mismatch` | **Nein.** Es wird weder `revokeTokenFamily` aufgerufen noch irgendetwas geschrieben; das Token bleibt rotierbar. | `memory.ts:145-147`, `firestore.ts:401-403` (Rückgabe ohne Schreibzugriff), Router mappt auf 400 `invalid_target` (`router.ts:1060-1066`) |
| `invalid` (unbekannt, abgelaufen, bereits revoked) | Nein (nichts zu tun oder schon revoked) | `memory.ts:130-136`, `firestore.ts:365-379` |
| Falsches Client-Secret / unbekannter Client / `client_assertion` | Nein (Abbruch vor der Rotation, 401) | `router.ts:857-903` |
| Wiederverwendeter **Authorization-Code** | Nein: der Code-Tausch gibt nur 400 `invalid_grant` zurück; bereits aus dem Code ausgestellte Tokens werden **nicht** widerrufen | `router.ts:930-937`, `memory.ts:109-115`, `firestore.ts:292-317` |

Was ein legitimer Client im False-Positive-Fall erlebt:

- Typischer Fall: Der Client sendet `refresh_token`, der Server rotiert erfolgreich (`rotatedAt` gesetzt, neue Tokens gespeichert), die Antwort geht auf dem Weg verloren (Timeout, Verbindungsabbruch, mehrere Instanzen/Prozesse des Clients, Client-Absturz vor dem Speichern). Der Client wiederholt mit dem **alten** Refresh-Token. Der Server sieht `rotatedAt !== null` → `replayed` → Familie samt dem nie ausgelieferten Nachfolger und allen Access-Tokens revoked → HTTP 400 `invalid_grant` (`router.ts:1046-1052`). Jeder weitere Request (auch mit einem eventuell doch angekommenen neuen Token) scheitert: `/mcp` mit 401 `invalid_token` (`bearer.ts:67-75`), `/oauth/token` mit 400 `invalid_grant` („invalid, revoked, or expired“).
- Dasselbe passiert bei zwei parallelen Refresh-Requests desselben Clients (z. B. zwei Tabs/Threads): Der erste gewinnt, der zweite sieht ein rotiertes Token und löscht die Familie. Zweiter und erster Client verlieren die Sitzung.
- **Gnadenfrist: keine.** Der Code vergleicht `rotatedAt` nur gegen `null`; es gibt weder ein Zeitfenster, in dem das rotierte Token erneut akzeptiert oder idempotent beantwortet wird, noch eine Zwischenspeicherung der letzten Antwort (`memory.ts:137`, `firestore.ts:381`; `RotateRefreshTokenParams.now` dient nur der Zeitquelle, nicht einer Toleranz, `types.ts:438-447`). Das Feld `rotatedAt` wird zwar mit Zeitstempel gespeichert, aber nirgends zeitlich ausgewertet.
- Recovery-Pfad: Der Client muss einen neuen Authorization-Code-Flow starten (`/oauth/authorize` mit E-Mail-OTP oder Magic Link, siehe SC4, dann Code-Tausch), der eine **neue** Familie erzeugt (`router.ts:966`). Der Server hat dafür keinen Endpunkt zum „Entsperren“ der alten Familie; der Marker wird nur durch TTL-Ablauf (95 d, sofern eine TTL-Policy existiert) oder manuell gelöscht. Der OAuth-Client (DCR) bleibt dabei bestehen (siehe SC5). Das Nutzerkonto ist nicht betroffen.
- Radius: genau eine Familie, also eine Verbindung eines Clients für einen Nutzer. Andere Familien desselben Nutzers/Clients bleiben gültig. Der `client_mismatch`-Fall betrifft die Familie des **Opfer**-Tokens, nicht die des anfragenden Clients; wer ein fremdes Refresh-Token vorlegt, kann es damit gezielt invalidieren (Denial of Service auf diese Familie, nur mit Kenntnis des Tokenwerts).
- `POST /oauth/revoke` ist nicht an einen Client gebunden (keine Authentifizierung, keine Prüfung des `client_id`); wer den Tokenwert kennt, kann die Familie widerrufen (`router.ts:1093-1106`). RFC 7009 verlangt Client-Bindung; der Code regelt das nicht.

## Fehlzustände & Recovery

- Festhänger-Erkennung: Es gibt keinen Zustand, in dem Rotation „hängt“. Mögliche Teilzustände sind (a) Code-Tausch schreibt Access und Refresh per `Promise.all` ohne Transaktion (`router.ts:971-998`): scheitert eine Hälfte, bleibt ein verwaister Token-Datensatz, der Client erhält aber eine Fehlerantwort und startet neu; (b) `revokeTokenFamily` kann nach dem Marker beim Batch-Sweep fehlschlagen – der Marker greift trotzdem (`firestore.ts:472-512`, fail-closed); (c) im Firestore-Pfad `replayed`/`client_mismatch` wird der Marker zweimal geschrieben (in der Transaktion `:383`/`:393`, danach erneut in `revokeTokenFamily` `:446-448`); das ist redundant, aber harmlos.
- Aufräumen: Der Code löscht keine Token-Datensätze. Memory-Store hält alles bis Prozessende (`memory.ts:25-26`). Für Firestore wird in `tests/firestore-store.test.ts:262` von TTL-gelöschten Dokumenten ausgegangen; die TTL-Policies selbst sind nicht im Repo definiert (nicht geprüfbar).
- Terminale Zustände: FamilieRevoked und RefreshAbgelaufen sind bewusst terminal. Manueller Ausweg: Client macht Re-Login (neuer Code-Flow), Betrieb könnte `oauth_revoked_families/{familyId}` löschen (im Code nicht vorgesehen, nur Firestore-Konsole).
- Refresh-TTL ist gleitend (jede Rotation 30 d neu), ein Client, der länger als 30 Tage nicht refresht, landet in `invalid` (kein Replay, keine Revocation).
- Wichtige Wechselwirkung mit DCR: Der Token-Endpunkt löst den Client bei jedem Refresh neu auf (`router.ts:878`); ein abgelaufener DCR-Client führt zu 401 `invalid_client`, obwohl das Refresh-Token noch gültig wäre (siehe SC5, „Lücken“).

## Tests

| Übergang | Test | Datei |
|---|---|---|
| Rotation ok, neues Paar, Replay → 400, Familie inkl. neuem Access-Token → 401 | „drops cursor:// in DCR, … refresh rotation + replay revocation + /mcp tools/list“ (Schritte 7-8) | `tests/oauth.test.ts:157`, `:381-411` |
| Rotation, dann `revokeTokenFamily` → Access 401, Refresh 400 | „enforces atomic refresh rotation against family revocation …“ | `tests/oauth.test.ts:1098` |
| Firestore: atomare Rotation, Familien-Marker in Transaktion, Replay → `replayed`, Marker gesetzt, Nachfolger-Tokens revoked, Waisen-Token revoked | „rotateRefreshToken atomically issues next pair, …“ | `tests/firestore-store.test.ts:317` |
| Firestore: Marker zuerst, Batches 400/150, TTL-gelöschte Docs tolerant | „revokeTokenFamily writes oauth_revoked_families marker first, …“ | `tests/firestore-store.test.ts:262` |
| Bearer: 401-Varianten ohne/mit `error="invalid_token"` | „enforces RFC 6750 §3.1 split WWW-Authenticate on /mcp“ | `tests/oauth.test.ts:69` |
| Doppelte/nicht-String-`resource` am Token-Endpunkt (Request-Validierung) | „rejects duplicate or non-string RFC 8707 resource parameters …“ | `tests/oauth.test.ts:993` |

Lücken (kein Test gefunden, per `grep` nach `client_mismatch`, `resource_mismatch`, `/oauth/revoke` in `tests/*.ts`):
- `client_mismatch` (Store und Router) ungetestet.
- `resource_mismatch` ungetestet, insbesondere die Eigenschaft „Familie bleibt intakt“.
- `POST /oauth/revoke` (Refresh- und Access-Variante) ungetestet.
- Kein Test für parallele Doppel-Rotation (Race) und keinen für den Netzwerk-Retry-Fall (Replay nach verlorener Antwort).
- Kein Test für abgelaufenes Refresh-Token oder Refresh mit abgelaufenem DCR-Client.
- Kein Vergleichstest Memory- vs. Firestore-Store (Verhalten ist per Lesen identisch, aber nicht per Test abgesichert).

## Verweise

- `src/store/types.ts:379-391` (OAuthTokenRecord), `:301-322` (Rotations-Parameter/-Ergebnis), `:346-348` (StorageBackend-Methoden)
- `src/store/memory.ts:117-198`, `src/store/firestore.ts:319-513`
- `src/auth/router.ts:846-1106` (Token- und Revocation-Endpunkt), `src/auth/bearer.ts`
- Folgedokumente: `docs/state-machines/sc4-email-otp-magic-link.md`, `docs/state-machines/sc5-oauth-code-dcr-client.md`
