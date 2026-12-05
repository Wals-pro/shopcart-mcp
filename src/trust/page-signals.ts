import { decodeHtmlEntitiesBasic, extractTagBlocksLinear } from "../adapters/shared/html.js";
import { isSameStoreSiteOrSubdomain, stripHtmlToText } from "../security/sanitize.js";

/**
 * Pure, deterministic analysis of storefront HTML/text for `check_store_trust`.
 * No network access here; every function is unit-testable with fixtures.
 */

export type LegalLinkKind =
  | "imprint"
  | "terms"
  | "returns"
  | "privacy"
  | "payment"
  | "shipping"
  | "contact";

const LINK_PATTERNS: ReadonlyArray<[LegalLinkKind, RegExp]> = [
  ["imprint", /impressum|imprint|legal[\s_-]?notice|mentions[\s_-]?l[eé]gales|aviso[\s_-]?legal|note[\s_-]?legali|colofon|offenlegung|anbieterkennzeichnung/i],
  ["terms", /\bagb\b|\/agb|allgemeine[\s_-]?gesch|terms|conditions|\bcgv\b|nutzungsbedingungen/i],
  ["returns", /widerruf|r[üu]ckgabe|returns?\b|refund|retoure|retour|withdrawal|cancellation[\s_-]?policy/i],
  ["privacy", /datenschutz|privacy|dsgvo|gdpr/i],
  ["payment", /zahlungsarten|zahlungsweise|zahlung|payment[\s_-]?(methods|options)?|bezahl/i],
  ["shipping", /versand|lieferung|shipping|delivery/i],
  ["contact", /kontakt(?!linse)|contact(?![\s_-]?lens)/i]
];

export interface LegalLink {
  kind: LegalLinkKind;
  url: string;
  text: string;
}

const MAX_ANCHORS_PER_SEGMENT = 600;
const TAIL_BYTES = 250_000;

/**
 * Same-site links whose URL or anchor text points to imprint, terms, returns, privacy, etc.
 * Legal links live in the footer, which large shops render after hundreds of menu and product
 * links. So the footer and the end of the page are scanned first, then the whole page; for each
 * kind the first match wins, which gives footer links priority over menu links.
 */
export function findLegalLinks(html: string, origin: string): Map<LegalLinkKind, LegalLink> {
  const found = new Map<LegalLinkKind, LegalLink>();
  const segments = [
    ...extractTagBlocksLinear(html, "footer", { maxBlocks: 3, maxBodyLen: TAIL_BYTES }).map((b) => b.body),
    html.length > TAIL_BYTES ? html.slice(-TAIL_BYTES) : "",
    html
  ].filter((segment) => segment.length > 0);
  const anchors = segments.flatMap((segment) =>
    extractTagBlocksLinear(segment, "a", { maxBlocks: MAX_ANCHORS_PER_SEGMENT, maxBodyLen: 2000 })
  );
  for (const anchor of anchors) {
    const href = anchor.attrs.href;
    if (!href || /^(mailto:|tel:|javascript:|#)/i.test(href.trim())) continue;
    let url: URL;
    try {
      url = new URL(decodeHtmlEntitiesBasic(href.trim()), origin);
    } catch {
      continue;
    }
    if (url.protocol !== "https:") continue;
    if (!isSameStoreSiteOrSubdomain(origin, url.origin)) continue;
    url.hash = "";
    const text = stripHtmlToText(anchor.body, 120).replace(/\s+/g, " ").trim();
    const haystack = `${safePath(url)} ${text} ${anchor.attrs.title ?? ""}`;
    for (const [kind, pattern] of LINK_PATTERNS) {
      if (!found.has(kind) && pattern.test(haystack)) {
        found.set(kind, { kind, url: url.toString(), text });
      }
    }
  }
  // Fallback for storefronts that render their footer with JavaScript: quoted same-site paths
  // in inline scripts or JSON (e.g. "bottomLinkUrl":"\/impressum\/"). Only kinds not yet found.
  if (found.size < LINK_PATTERNS.length) {
    let scanned = 0;
    for (const match of html.matchAll(QUOTED_PATH_RE)) {
      if (++scanned > 2000) break;
      const path = match[1]!.replace(/\\\//g, "/");
      let url: URL;
      try {
        url = new URL(path, origin);
      } catch {
        continue;
      }
      if (url.origin !== new URL(origin).origin) continue;
      url.hash = "";
      const haystack = safePath(url);
      for (const [kind, pattern] of LINK_PATTERNS) {
        if (!found.has(kind) && pattern.test(haystack)) {
          found.set(kind, { kind, url: url.toString(), text: "" });
        }
      }
    }
  }
  return found;
}

/** Quoted root-relative paths (also JSON-escaped "\/path") that contain a legal-page keyword. */
const QUOTED_PATH_RE =
  /["'](\\?\/(?:[a-z0-9_.-]{1,40}\\?\/){0,3}(?:impressum|imprint|legal-notice|agb|terms|datenschutz|privacy|widerruf|returns?|kontakt|contact)[a-z0-9_.-]{0,40}(?:\\?\/)?)["']/gi;

function safePath(url: URL): string {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

const LEGAL_FORM_RE =
  /\b(GmbH(?:\s*&\s*Co\.?\s*KG)?|gGmbH|UG\s*\(haftungsbeschränkt\)|UG|AG|KG|OHG|GbR|e\.\s?K\.|e\.\s?Kfm\.|e\.\s?U\.|OG|KEG|SE|Ltd\.?|Limited|LLC|L\.L\.C\.|Inc\.?|Corp\.?|PLC|LLP|S\.?A\.?R\.?L\.?|SARL|SAS|S\.A\.|S\.L\.|S\.r\.l\.|SRL|S\.p\.A\.|B\.V\.|BV|N\.V\.|ApS|A\/S|AB|Oy|sp\.\s?z\s?o\.o\.|s\.r\.o\.|Kft\.?)(?=[\s,.;)]|$)/;
const POSTCODE_CITY_RE = /\b(?:[A-Z]{1,2}-)?\d{4,5}\s+[A-ZÄÖÜ][\p{L}.-]{2,60}/u;
const UK_POSTCODE_RE = /\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b/;
const STREET_RE =
  // The lookbehind anchors the street name at a word start and the quantifier is bounded,
  // so a long run of letters cannot trigger quadratic backtracking.
  /(?<![\p{L}.-])[\p{L}.-]{2,40}?(?:straße|strasse|str\.|gasse|weg|platz|allee|ring|damm|ufer|markt|steig|chaussee)\s*\d+|\b\d+[a-z]?\s+[\p{L}' .-]{2,40}\b(?:street|st\.|road|rd\.|avenue|ave\.|lane|drive|boulevard|way)\b|\b(?:rue|via|calle|avenida|straat)\s+[\p{L}' .-]{2,40}\d*/iu;
/**
 * DACH addresses without a street suffix ("Graben 14, 1010 Wien", "Zeil 42, 60313 Frankfurt",
 * "Am Bahnhof 3", "Im Gewerbepark 12"): one to four capitalised words and a house number directly
 * followed by postcode and town. Bounded quantifiers and a word-start lookbehind keep it linear.
 */
const STREET_BEFORE_POSTCODE_RE =
  /(?<![\p{L}\d.-])\p{Lu}[\p{L}.-]{1,30}(?: [\p{L}][\p{L}.-]{0,30}){0,3} \d{1,4}[a-zA-Z]?(?:[-/]\d{1,4}[a-zA-Z]?)?[ \t]*[,;|·\n]?\s{0,4}(?:[A-Z]{1,2}-)?\d{4,5} {1,3}\p{Lu}/u;

const VAT_RE =
  /\b(?:DE\s?\d{9}|ATU\s?\d{8}|CHE[-\s]?\d{3}\.?\d{3}\.?\d{3}|GB\s?\d{9}(?:\d{3})?|FR\s?[0-9A-Z]{2}\s?\d{9}|NL\s?\d{9}B\d{2}|IT\s?\d{11}|ES\s?[0-9A-Z]\d{7}[0-9A-Z]|PL\s?\d{10}|BE\s?0?\d{9})\b/;
const VAT_LABEL_RE = /USt[.-]?\s?Id(?:Nr|entifikationsnummer)?|UID[-\s]?(?:Nr|Nummer)?|VAT\s?(?:ID|No|number|reg)/i;
const REGISTER_RE =
  /\bHR[AB]\s?\d{2,7}\b|\bFN\s?\d{3,7}\s?[a-z]\b|Handelsregister|Firmenbuch|Registergericht|Company\s+(?:number|registration)|Companies\s+House|\bKvK\b|Registro\s+Mercantile|\bRCS\b|\bSIRE[NT]\b|Handelsregisteramt|CHE-\d{3}/i;
const PHONE_RE = /(?:tel(?:efon)?|phone|fon|mobil)\s*[.:]{0,2}\s*\+?[\d\s()/-]{6,}/i;

export interface ImprintAnalysis {
  company_name: string | null;
  has_legal_form: boolean;
  has_postal_address: boolean;
  has_vat_id: boolean;
  has_register_entry: boolean;
  has_phone: boolean;
  emails: string[];
}

/** Imprints are short; longer input is cut so regex work stays bounded. */
const MAX_IMPRINT_TEXT = 20_000;

export function analyzeImprint(rawText: string): ImprintAnalysis {
  const text = rawText.length > MAX_IMPRINT_TEXT ? rawText.slice(0, MAX_IMPRINT_TEXT) : rawText;
  const legal = LEGAL_FORM_RE.exec(text);
  let companyName: string | null = null;
  if (legal) {
    const lineStart = text.lastIndexOf("\n", legal.index) + 1;
    const candidate = text
      .slice(Math.max(lineStart, legal.index - 80), legal.index + legal[0].length)
      .replace(/\s+/g, " ")
      .trim();
    companyName = candidate.length >= 3 ? candidate.slice(-100) : null;
  }
  const hasPostcode = POSTCODE_CITY_RE.test(text) || UK_POSTCODE_RE.test(text);
  return {
    company_name: companyName,
    has_legal_form: legal !== null,
    has_postal_address: hasPostcode && (STREET_RE.test(text) || STREET_BEFORE_POSTCODE_RE.test(text)),
    has_vat_id: VAT_RE.test(text) || (VAT_LABEL_RE.test(text) && /\b[A-Z]{2,3}[\s-]?\d{8,12}\b/.test(text)),
    has_register_entry: REGISTER_RE.test(text),
    has_phone: PHONE_RE.test(text),
    emails: extractEmails(text)
  };
}

const EMAIL_RE = /[A-Z0-9._%+-]{1,64}@[A-Z0-9-]{1,63}(?:\.[A-Z0-9-]{1,63})+/gi;

export function extractEmails(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(EMAIL_RE)) {
    const email = match[0].toLowerCase().replace(/\.+$/, "");
    if (/\.(png|jpe?g|gif|webp|svg)$/.test(email)) continue;
    if (/(sentry|wixpress|example)\./.test(email)) continue;
    out.add(email);
    if (out.size >= 20) break;
  }
  return [...out];
}

/** Consumer mailbox providers (a shop operator using only these as business contact is a warning sign). */
const FREEMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "outlook.de", "hotmail.com", "hotmail.de",
  "live.com", "live.de", "msn.com", "yahoo.com", "yahoo.de", "ymail.com", "aol.com", "aol.de",
  "icloud.com", "me.com", "mac.com", "gmx.de", "gmx.net", "gmx.at", "gmx.ch", "gmx.com",
  "web.de", "freenet.de", "mail.de", "mail.com", "email.de", "posteo.de",
  "protonmail.com", "proton.me", "tutanota.com", "tuta.io", "yandex.com", "yandex.ru",
  "mail.ru", "qq.com", "163.com", "126.com", "sina.com", "foxmail.com", "zoho.com",
]);

/** Internet-provider mailboxes, which small DACH businesses also use as business address. */
const ISP_MAIL_DOMAINS = new Set(["t-online.de", "bluewin.ch", "aon.at", "chello.at", "a1.net", "magenta.at", "vodafone.de", "kabelmail.de"]);

export function isIspMailAddress(email: string): boolean {
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  return ISP_MAIL_DOMAINS.has(domain);
}

export function isFreemailAddress(email: string): boolean {
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
  return FREEMAIL_DOMAINS.has(domain);
}

export type PaymentMethodId =
  | "paypal"
  | "credit_card"
  | "klarna"
  | "invoice"
  | "direct_debit"
  | "apple_pay"
  | "google_pay"
  | "amazon_pay"
  | "prepayment"
  | "instant_bank_transfer"
  | "crypto"
  | "gift_card_or_voucher";

/** Methods with buyer protection or pay-after-delivery (chargeback, PayPal protection, invoice). */
export const BUYER_PROTECTED_METHODS: ReadonlySet<PaymentMethodId> = new Set([
  "paypal", "credit_card", "klarna", "invoice", "direct_debit", "apple_pay", "google_pay", "amazon_pay"
]);

const PAYMENT_PATTERNS: ReadonlyArray<[PaymentMethodId, RegExp]> = [
  ["paypal", /pay\s?pal/i],
  ["credit_card", /kreditkarte|credit\s?card|\bvisa\b|master\s?card|american\s?express|\bamex\b|maestro/i],
  ["klarna", /klarna(?![\s-]*sofort)/i],
  // Instant bank transfer (Sofort, giropay, eps) moves money before delivery without buyer protection.
  ["instant_bank_transfer", /sofort[üu]berweisung|klarna[\s-]*sofort|\bsofort\b(?=[^.\n]{0,20}(?:zahl|bank|[üu]berweis))|giropay|\beps[\s-]?(?:[üu]berweisung|zahlung)/i],
  ["invoice", /kauf\s+auf\s+rechnung|rechnungskauf|auf\s+rechnung|pay\s+(?:by|on)\s+invoice|pay\s+later|ratenkauf/i],
  ["direct_debit", /lastschrift|direct\s+debit|sepa[-\s]?mandat/i],
  ["apple_pay", /apple\s?pay/i],
  ["google_pay", /google\s?pay|g\s?pay\b/i],
  ["amazon_pay", /amazon\s?pay/i],
  // A bare "Überweisung" is not enough: terms often say "Erstattung per Überweisung".
  ["prepayment", /vorkasse|vorauskasse|vorauszahlung|bank[\s-]?[üu]berweisung|(?:zahlung|zahlen|bezahlen)\s+(?:per|mit|via)\s+[üu]berweisung|[üu]berweisung\s+(?:im\s+voraus|vorab)|bank\s+transfer|wire\s+transfer|prepayment|pay\s+in\s+advance/i],
  ["crypto", /bitcoin|krypto(?:w[äa]hrung)?|crypto(?:currency)?|\busdt\b|ethereum/i],
  ["gift_card_or_voucher", /paysafecard|gift\s?card\s+payment|steam\s?card|itunes[-\s]?karte/i]
];

export function detectPaymentMethods(text: string, html = ""): PaymentMethodId[] {
  const out: PaymentMethodId[] = [];
  // Payment icons usually carry alt/title/aria-label or file names; include them in the haystack.
  const iconHints = extractIconHints(html);
  const haystack = `${text}\n${iconHints}`;
  for (const [id, pattern] of PAYMENT_PATTERNS) {
    if (pattern.test(haystack)) out.push(id);
  }
  return out;
}

function extractIconHints(html: string): string {
  if (!html) return "";
  const hints: string[] = [];
  const re = /(?:alt|title|aria-label|data-payment|class)\s*=\s*"([^"]{1,160})"/gi;
  let count = 0;
  for (const match of html.matchAll(re)) {
    hints.push(match[1]!);
    if (++count > 3000) break;
  }
  const svgTitles = /<title[^>]{0,40}>([^<]{1,80})<\/title>/gi;
  for (const match of html.matchAll(svgTitles)) {
    hints.push(match[1]!);
    if (++count > 4000) break;
  }
  const iconFiles = /\/(?:payment[-_]?icons?|icons?)\/[^"'\s]{0,40}?(paypal|visa|master|klarna|amex|apple|google)[^"'\s]{0,40}/gi;
  for (const match of html.matchAll(iconFiles)) {
    hints.push(match[1]!);
    if (++count > 4500) break;
  }
  return hints.join(" ").replace(/[-_]/g, " ");
}

const PLACEHOLDER_RE =
  /\[(?:firmenname|firma|name|adresse|anschrift|ihr\s+name|company(?:\s+name)?|your\s+company|address|shop\s?name|store\s?name)\]|\{\{\s*(?:shop|store|company)[._\s]?name\s*\}\}|musterstra(?:ß|ss)e|max\s+mustermann|musterfirma|lorem\s+ipsum|ihr\s+firmenname|your\s+company\s+name|\bXXXXX+\b|insert\s+(?:company|address)/i;

/** Template placeholders left in legal text (typical for copy-pasted imprint/terms). */
export function detectTemplatePlaceholders(text: string): string[] {
  const hits = new Set<string>();
  const global = new RegExp(PLACEHOLDER_RE.source, "gi");
  for (const match of text.matchAll(global)) {
    hits.add(match[0].slice(0, 60));
    if (hits.size >= 5) break;
  }
  return [...hits];
}

/** Rough language/market hint: German-language storefronts are bound by the Impressum duty. */
export function looksGermanLanguage(html: string, text: string): boolean {
  if (/<html[^>]{0,200}\blang\s*=\s*"de/i.test(html)) return true;
  const sample = text.slice(0, 20_000).toLowerCase();
  const hits = ["warenkorb", "versand", "kasse", "zahlung", "rückgabe", "datenschutz", "impressum"].filter(
    (word) => sample.includes(word)
  ).length;
  return hits >= 3;
}
