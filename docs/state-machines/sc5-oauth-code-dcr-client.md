# SC5 OAuth-Authorization-Code und DCR-Client — Einmal-Code für den Token-Tausch und Lebenszyklus dynamisch registrierter Clients (inklusive Abgrenzung zu CIMD-Clients)

Owner/Repo: shopcart-mcp · Persistenz: Firestore `oauth_codes`, `oauth_clients` (Memory-Store im Test/Dev: `codes`, `clients`); CIMD-Clients nur im Prozess-Cache · Prio: mittel

Alle Fundstellen beziehen sich auf den Stand des PRs, der dieses Dokument eingeführt hat (Basis `bf433cd` plus SC1/SC2-Härtung). „Nicht geregelt“ heißt: Der Code enthält dazu keine Logik.

## Zustände & Übergänge

### Authorization-Code (`OAuthCodeRecord`, `src/store/types.ts:389-377`)

```mermaid
stateDiagram-v2
    [*] --> CodeOffen: Login erfolgreich (used false, TTL 300 s)
    CodeOffen --> CodeVerbraucht: consumeOAuthCode (used true)
    CodeOffen --> CodeAbgelaufen: expiresAt erreicht
    CodeVerbraucht --> [*]: Tausch scheitert danach evtl. an Bindung oder PKCE, Code bleibt verbraucht
    CodeAbgelaufen --> [*]: terminal
```

### DCR-Client (`OAuthClientRecord`, `src/store/types.ts:377-363`)

```mermaid
stateDiagram-v2
    [*] --> Unaktiviert: POST oauth register (activated false, expiresAt plus 30 Tage)
    Unaktiviert --> Aktiviert: Login abgeschlossen (activated true, expiresAt jetzt plus 90 Tage)
    Aktiviert --> Aktiviert: weiterer Login abgeschlossen (expiresAt erneut jetzt plus 90 Tage)
    Unaktiviert --> Abgelaufen: expiresAt erreicht
    Aktiviert --> Abgelaufen: expiresAt erreicht
    Abgelaufen --> [*]: Client unbekannt, Neuregistrierung noetig
```

„Abgelaufen“ ist kein gespeicherter Zustand: `getOAuthClient` liefert `null`, sobald `expiresAt <= now` (`src/store/memory.ts:84-92`, `src/store/firestore.ts:189-196`).

## Transitionstabelle

| Von | Nach | Trigger/Guard | Nebenwirkung | Fundstelle |
|---|---|---|---|---|
| (neu) | CodeOffen | OTP- oder Magic-Link-Login erfolgreich (siehe SC4) und Client aufgelöst | Code `sc_code_…` (32 Bytes Zufall) wird gehasht (SHA-256) gespeichert mit `clientId`, `redirectUri`, `codeChallenge` (S256), `resource`, `scopes`, `used=false`, `expiresAt=now+300 s` | `src/auth/router.ts:33`, `:312-326` |
| CodeOffen | CodeVerbraucht | `POST /oauth/token` `grant_type=authorization_code`, `code`, `redirect_uri`, `code_verifier` vorhanden; Code existiert, `used=false`, nicht abgelaufen | `used=true` **vor** den weiteren Prüfungen (Firestore: Transaktion; Memory: synchron) | `router.ts:916-937`, `memory.ts:109-115`, `firestore.ts:292-317` |
| CodeOffen | CodeAbgelaufen | `expiresAt <= now` bei Einlösung | `consumeOAuthCode` → `null`; HTTP 400 `invalid_grant` („invalid, expired, or already used“) | `memory.ts:112`, `firestore.ts:299-301`, `router.ts:931-937` |
| CodeVerbraucht | (abgewiesen) | erneute Einlösung | `null` → HTTP 400 `invalid_grant`; **keine** Revocation der bereits ausgestellten Tokens | `memory.ts:112`, `firestore.ts:299`, `router.ts:931-937` |
| CodeVerbraucht | (abgewiesen) | Client-ID oder `redirect_uri` weichen vom Code ab | HTTP 400 `invalid_grant` („binding mismatch“); Code bleibt verbraucht | `router.ts:939-945` |
| CodeVerbraucht | (abgewiesen) | PKCE-`code_verifier` passt nicht | HTTP 400 `invalid_grant`; Code bleibt verbraucht (der Client muss neu autorisieren) | `router.ts:947-953` |
| CodeVerbraucht | (abgewiesen) | `resource` im Request ≠ Code-Resource | HTTP 400 `invalid_target`; Code bleibt verbraucht | `router.ts:955-964` |
| CodeVerbraucht | Token-Familie | alle Prüfungen ok | neue Familie, Access + Refresh gespeichert (siehe SC3) | `router.ts:966-1006` |
| (neu) | Unaktiviert | `POST /oauth/register`: mindestens eine gültige https- oder Loopback-`redirect_uri`; Auth-Methode gültig; IP-Limit nicht überschritten | Datensatz `dcr_…`, `activated=false`, `expiresAt=now+30 d`; Secret (falls nicht `none`) nur gehasht gespeichert | `router.ts:34`, `:206-278` |
| Unaktiviert / Aktiviert | Aktiviert | `completeOAuthAuthorization` für einen Nicht-CIMD-Client (nach erfolgreichem OTP oder Magic Link) | `activateOAuthClient(clientId, now+90 d)`: `activated=true`, `expiresAt` auf jetzt+90 d **gesetzt** (nicht addiert) | `router.ts:35`, `:305-310`, `memory.ts:98-103`, `firestore.ts:256-272` |
| Unaktiviert / Aktiviert | Abgelaufen | `expiresAt <= now` | Client wird unbekannt: `/oauth/authorize` 400 „Unknown or invalid client_id“, `/oauth/token` 401 `invalid_client` | `router.ts:166-187`, `:372-376`, `:878-885` |
| Aktiviert | Aktiviert (keine Änderung) | Token-Endpunkt (Code-Tausch oder Refresh), Bearer-Zugriff auf `/mcp` | **Keine** Verlängerung: `activateOAuthClient` wird nur aus `completeOAuthAuthorization` aufgerufen | `router.ts:305-310` (einzige Aufrufstelle im Quellbaum, Suche über `src/`) |

Guard-Reihenfolge am Token-Endpunkt für den Code-Tausch: `client_assertion` abweisen → Client-ID vorhanden → Client auflösen → Client-Secret → Resource-Typ → `grant_type` → Parameter vollständig → Code konsumieren → Bindung (Client/Redirect) → PKCE → Resource (`router.ts:857-964`). Wichtig: Der Code wird verbraucht, **bevor** Bindung, PKCE und Resource geprüft werden.

## Invarianten

- Single-use des Codes: `used` wird im selben Schritt gesetzt, in dem der Code gelesen wird; im Firestore-Store in einer Transaktion (`firestore.ts:294-302`), im Memory-Store ohne `await` dazwischen (`memory.ts:109-115`).
- Code-TTL 300 s (`router.ts:33`), Code-Hash statt Klartext gespeichert (`router.ts:315`), Code ist an Client, Redirect-URI, PKCE-Challenge und Resource gebunden (`router.ts:314-326`).
- `activateOAuthClient` legt keinen Stub an: Memory: `if (!existing) return` (`memory.ts:99`); Firestore: `update()` und NOT_FOUND wird ignoriert (`firestore.ts:258-271`). Test: `tests/oauth.test.ts:1098`, `tests/firestore-store.test.ts:199`.
- Firestore-Lesen ist fail-closed: unvollständige oder manipulierte Client-Dokumente (keine Redirect-URIs, unbekannte Auth-Methode, vertraulich ohne Secret-Hash, unsichere Doc-ID) → `null` statt Downgrade auf `none` (`firestore.ts:189-225`).
- Aktivierung verlängert **nur** beim Abschluss eines Logins (OTP oder Magic Link), und setzt immer `now + 90 d` (`router.ts:305-310`).
- DCR-Clients bekommen immer `grant_types` Code und Refresh (`router.ts:183`, `:286`); Loopback-Clients werden auf Auth-Methode `none` erzwungen (`router.ts:232-248`).
- Registrierung ist IP-limitiert: 30 pro 15 min, `SimpleRateLimiter` im Prozessspeicher (`router.ts:209`, `:40-59`); gilt pro Instanz (siehe SC4 zur Einschränkung).

## CIMD-Clients: gehören sie in diesen Lifecycle?

**Nein.** Clients mit einer `https://…/pfad`-Client-ID (`isCimdClientId`, `src/auth/cimd.ts:66-78`) werden nicht im Store gespeichert, haben weder `activated` noch `expiresAt`, und `activateOAuthClient` wird für sie übersprungen (`router.ts:305`). Sie werden bei jedem Request über den `CimdResolver` aufgelöst (`router.ts:166-174`):

- Frische-Cache im Prozessspeicher: 60 bis 300 s je nach `Cache-Control: max-age`, Untergrenze 60 s (`cimd.ts:22-23`, `:80-85`, `:188-190`).
- Fehlerfall: Stale-Fallback bis 12 h nach dem letzten Erfolg (`cimd.ts:24`, `:224-227`), danach feste Pins für `claude.ai`, Claude Code und ChatGPT (`cimd.ts:33-64`, `:229-237`), sonst Fehler → `resolveClient` liefert `null` (`router.ts:169-173`).
- Konsequenz: Fällt der Abruf des CIMD-Dokuments dauerhaft aus (und es ist kein Pin hinterlegt), schlägt `POST /oauth/token` auch für den Refresh mit 401 `invalid_client` fehl, obwohl Tokens noch gültig sind (`router.ts:878-885`). Der Cache ist pro Prozess.
- Der Lifecycle der Tokens (SC3) und Codes (oben) gilt für CIMD-Clients unverändert; nur der Client-Datensatz fehlt.

## Fehlzustände & Recovery

- Festhänger-Erkennung: Codes haben 300 s Lebensdauer, Verbrauch geschieht atomar; es gibt keine Zwischenzustände, die hängen bleiben. Ein Code, der nach `consume` an PKCE/Binding/Resource scheitert, bleibt verbraucht und der Client muss den Authorize-Flow erneut durchlaufen (Recovery = neuer Login nach SC4).
- Verwaiste Daten: Codes und abgelaufene Clients werden nicht gelöscht. Memory-Store löscht abgelaufene Clients nur lazy beim Lesen (`memory.ts:87-90`), Codes nie. Firestore: nur über TTL-Policies auf `expiresAt`, die im Repo nicht definiert sind (nicht geprüft; abgelaufene Clients werden beim Lesen ignoriert, `firestore.ts:196`).
- Terminal: `Abgelaufen` ist bewusst terminal; der Client muss `POST /oauth/register` erneut aufrufen (neue `client_id`). Bestehende Token-Familien des alten DCR-Clients bleiben im Store, sind aber nicht mehr refreshbar, weil der Client am Token-Endpunkt nicht mehr aufgelöst wird (`router.ts:878`).
- Fehlzustand durch Race: `activateOAuthClient` prüft `expiresAt` nicht. Läuft ein Client zwischen Auflösung (`router.ts:372`) und Aktivierung (`:306`) ab, setzt der Firestore-`update()` ihn wieder auf `now+90 d`, solange das Dokument noch existiert (`firestore.ts:260-265`); der Memory-Store ebenso, solange er den Eintrag noch nicht lazy gelöscht hat (`memory.ts:99-102`). Zeitfenster minimal, Folge harmlos (Client wird legitim genutzt).
- Memory vs. Firestore: Memory-`consumeOAuthCode` markiert `used` direkt am gespeicherten Objekt; Firestore in Transaktion. Memory-`activateOAuthClient` mutiert das Objekt direkt (`memory.ts:98-103`), Firestore schreibt `update`. Verhalten gleich, keine abweichende Semantik gefunden.

### Lücke: 90-Tage-Aktivierung vs. 30-Tage-gleitende Refresh-Tokens

Ein aktiver DCR-Client läuft 90 Tage nach dem **letzten abgeschlossenen Login** ab, unabhängig davon, wie oft sein Refresh-Token rotiert (`router.ts:305-310` ist die einzige Verlängerung; Token-Endpunkt und Bearer-Prüfung rufen sie nicht auf). Da das Refresh-Token bei jeder Rotation 30 Tage neu beginnt (SC3), bleibt das Refresh-Token zwar gültig, die Verbindung scheitert aber spätestens 90 Tage nach dem letzten Login mit 401 `invalid_client` am Token-Endpunkt scheitern (der Access-Token bleibt bis zu 1 h gültig, danach ist ein Re-Login samt Neuregistrierung nötig). Ob die Clients damit sauber umgehen (neue Registrierung statt Fehlerschleife), regelt der Server nicht (der Fehler heißt `invalid_client`, nicht `invalid_grant`).

## Tests

| Übergang | Test | Datei |
|---|---|---|
| Registrierung, Unaktiviert-TTL ≥ 30 Tage | „serves directory-readiness icons, … and >=30d DCR TTL“ | `tests/oauth.test.ts:444`, `:495-503` |
| Aktivierung ohne Stub für gelöschten Client (Memory) | „enforces atomic refresh rotation against family revocation and refuses to stub deleted clients on activateOAuthClient“ | `tests/oauth.test.ts:1098` |
| Firestore: Aktivierung per `update()`, NOT_FOUND ignoriert, fail-closed Lesen, unsichere IDs | „activateOAuthClient uses update(), …“ | `tests/firestore-store.test.ts:199` |
| Code-Tausch Happy Path (PKCE, Redirect, Resource) | „drops cursor:// in DCR, … runs full PKCE S256 + passwordless OTP + refresh rotation …“ | `tests/oauth.test.ts:157` |
| Vertraulicher Client, fremde Resource am Authorize | „supports confidential web DCR clients …“ | `tests/oauth.test.ts:414` |
| CIMD-Auflösung, 60-s-Cache-Untergrenze, ChatGPT/VS-Code-Projektion | „projects CIMD documents for Claude.ai, ChatGPT SEP-3149, VS Code, and enforces 60s cache floor“ | `tests/oauth.test.ts:89` |
| CIMD-Popup-Flow bis Code-Redirect | „completes OpenAI/ChatGPT CIMD popup flow …“ | `tests/oauth.test.ts:660` |
| Registrierungs-Rate-Limit (30/15 min) | „prevents leftmost X-Forwarded-For spoofing …“ | `tests/oauth.test.ts:926` |

Lücken (per `grep` auf `consumeOAuthCode`, `invalid_grant`, `activated` in `tests/*.ts` kein Treffer außer oben):
- Single-use und Ablauf des Authorization-Codes (zweite Einlösung, Einlösung nach 300 s) sind nicht direkt getestet.
- Binding-Mismatch (Client/Redirect) und falscher PKCE-Verifier am Token-Endpunkt ungetestet.
- Aktivierung auf 90 Tage durch den Login-Abschluss (Router) ist nicht getestet (nur Store-Ebene Firestore: Aktivierung allgemein, `tests/firestore-store.test.ts:199`).
- Abgelaufener DCR-Client (Authorize 400, Token 401) ungetestet; ebenso „keine Verlängerung durch Token-Nutzung“.
- CIMD-Fehlerpfade am Router (Fetch-Ausfall, `invalid_client` beim Refresh) und der 12-h-Stale-Fallback sind nicht im Router-Test abgedeckt (Resolver-Teil siehe `tests/oauth.test.ts:89`).

## Verweise

- `src/store/types.ts:377-377`, `:335-341`; `src/store/memory.ts:84-115`; `src/store/firestore.ts:189-317`
- `src/auth/router.ts:31-36` (TTL-Konstanten), `:166-187` (Client-Auflösung), `:206-291` (Registrierung), `:293-353` (Abschluss der Autorisierung), `:846-1008` (Code-Tausch)
- `src/auth/cimd.ts`
- Vorgänger und Folge: `docs/state-machines/sc4-email-otp-magic-link.md`, `docs/state-machines/sc3-oauth-refresh-rotation.md`
