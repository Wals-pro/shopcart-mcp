import type { AppConfig } from "../config.js";
import { escapeHtml, type Lang } from "../auth/pages.js";
import { renderCookieSettingsFooterLink } from "./analytics.js";
import { renderSparkCartSvg } from "./brand.js";
import { CLAUDE_DIRECTORY_URL } from "./content.js";
import { getTrademarkDisclaimer } from "./platforms.js";

/**
 * Shared ShopCart corporate design (Konzept B "Schaufenster", Item 965).
 *
 * SITE_CSS holds the design tokens, base styles, buttons and the shared
 * header/footer. It is served as /assets/site.css and inlined on pages whose
 * CSP only allows inline styles (billing, OAuth). The `--walspro-*` block is a
 * bridge: older page stylesheets were written against these token names and
 * pick up the light palette without per-rule rewrites.
 */
export const SITE_CSS_PATH = "/assets/site.css";

export const SITE_THEME_COLOR = "#f4fbf8";

export const SITE_CSS = `/* ShopCart shared design: tokens, base, buttons, header, footer. */
:root {
  --bg: #f4fbf8;
  --surface: #ffffff;
  --ink: #17302a;
  --muted: #4f625b;
  --line: #d6e7e0;
  --teal: #0b7a61;
  --teal-dark: #075c49;
  --teal-soft: #dff4ec;
  --tint: #eaf6f1;
  --peach: #ffe1cf;
  --lemon: #fff3b0;
  --lilac: #ece5ff;
  --sky: #dcedff;
  --pink: #ffe2eb;
  --mint: #d7f5e8;
  --deal: #c6283a;
  --brand-red: #d80f3d;
  --focus: #1d4ed8;
  --radius: 24px;
  --radius-sm: 16px;
  --shadow: 0 10px 30px rgba(23, 48, 42, 0.08);
  --font: system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;

  /* Bridge for page stylesheets that use the --walspro-* names. */
  --walspro-accent: var(--teal);
  --walspro-accent-rgb: 11, 122, 97;
  --walspro-accent-fg: var(--teal-dark);
  --walspro-accent-hover: var(--teal-dark);
  --walspro-on-accent: #ffffff;
  --walspro-accent-grad: linear-gradient(115deg, #075c49 0%, #0b7a61 55%, #0a6a55 100%);
  --walspro-bg: var(--bg);
  --walspro-bg-2: var(--tint);
  --walspro-bg-deep: var(--bg);
  --walspro-surface: var(--surface);
  --walspro-surface-2: var(--tint);
  --walspro-surface-raised: var(--surface);
  --walspro-border: var(--line);
  --walspro-divider: #e3efe9;
  --walspro-border-strong: #a9c7bb;
  --walspro-ink: var(--ink);
  --walspro-text: var(--ink);
  --walspro-muted: var(--muted);
  --walspro-hint: #566a63;
  --walspro-positive: #1e7d45;
  --walspro-tone-positive-fg: #136c3a;
  --walspro-tone-positive-bg: #e3f6ea;
  --walspro-tone-positive-border: #a9dcbc;
  --walspro-positive-fg: #136c3a;
  --walspro-positive-bg: #e3f6ea;
  --walspro-positive-border: #a9dcbc;
  --walspro-ok-text: #136c3a;
  --walspro-ok-bg: #e3f6ea;
  --walspro-ok-border: #a9dcbc;
  --walspro-warning: #a35a00;
  --walspro-tone-warning-fg: #8a4b00;
  --walspro-tone-warning-bg: #fff4e0;
  --walspro-tone-warning-border: #f3cf94;
  --walspro-warn-fg: #8a4b00;
  --walspro-warn-text: #8a4b00;
  --walspro-warn-bg: #fff4e0;
  --walspro-warn-border: #f3cf94;
  --walspro-info: #1565c0;
  --walspro-tone-info-fg: #1b4f8f;
  --walspro-tone-info-bg: #e5f0ff;
  --walspro-tone-info-border: #b6d0f5;
  --walspro-info-fg: #1b4f8f;
  --walspro-info-bg: #e5f0ff;
  --walspro-info-border: #b6d0f5;
  --walspro-tone-primary-fg: var(--teal-dark);
  --walspro-tone-primary-bg: var(--teal-soft);
  --walspro-tone-primary-border: #a6dcc8;
  --walspro-primary-fg: var(--teal-dark);
  --walspro-primary-bg: var(--teal-soft);
  --walspro-primary-border: #a6dcc8;
  --walspro-danger: #b3261e;
  --walspro-danger-bg: #fdecec;
  --walspro-danger-border: #f3b7b3;
  --walspro-err-text: #b3261e;
  --walspro-err-bg: #fdecec;
  --walspro-err-border: #f3b7b3;
  --walspro-font-display: var(--font);
  --walspro-font-body: var(--font);
  --walspro-sans: var(--font);
  --walspro-font-mono: var(--font-mono);
  --walspro-mono: var(--font-mono);
  --walspro-control-height: 44px;
  --walspro-control-radius: 14px;
  --walspro-radius-card: var(--radius-sm);
  --walspro-radius-md: 12px;
  --walspro-radius-pill: 999px;
  --walspro-card-shadow: var(--shadow);
  color-scheme: light;
}

*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: 16px/1.55 var(--font);
  overflow-x: hidden;
}
a { color: var(--teal-dark); }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; border-radius: 8px; }
.visually-hidden {
  position: absolute !important; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
.skip-link {
  position: absolute; left: 16px; top: -60px; z-index: 100;
  background: var(--ink); color: #fff; padding: 10px 16px; border-radius: 999px; text-decoration: none;
}
.skip-link:focus { top: 12px; }

/* Buttons */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 48px; padding: 12px 22px; border-radius: 999px;
  font-weight: 700; font-size: 1rem; text-decoration: none; border: 2px solid transparent;
  transition: transform .15s ease, background-color .15s ease;
}
.btn:hover { transform: translateY(-1px); }
.btn-primary { background: var(--teal); color: #fff; }
.btn-primary:hover { background: var(--teal-dark); }
.btn-ghost { background: var(--surface); color: var(--ink); border-color: var(--line); }
.btn-ghost:hover { border-color: var(--teal); }
.btn-light { background: #fff; color: var(--teal-dark); }
.btn-outline-light { color: #fff; border-color: rgba(255,255,255,.75); }
.btn-small { min-height: 40px; padding: 8px 16px; font-size: .95rem; }
.w-full { width: 100%; }

/* Shared header (one main navigation for all pages, language switch, CTA) */
.sh-wrap { width: min(1160px, 100% - 32px); margin-inline: auto; }
.sh-header {
  position: sticky; top: 0; z-index: 20;
  background: rgba(244, 251, 248, 0.94); backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--line);
  font: 16px/1.55 var(--font);
}
.sh-header ul, .sh-footer ul { margin: 0; padding: 0; list-style: none; }
.sh-header-row { display: flex; align-items: center; gap: 20px; min-height: 68px; }
.sh-logo {
  display: inline-flex; align-items: center; gap: 10px;
  font-weight: 800; font-size: 1.2rem; line-height: 1.55; color: var(--ink); text-decoration: none;
}
.sh-logo-mark { flex: none; }
.sh-header .brand-accent, .sh-footer .brand-accent { color: var(--brand-red); }
.sh-nav { margin-left: auto; }
.sh-nav ul { display: flex; gap: 6px; }
.sh-nav a {
  display: inline-block; padding: 8px 14px; border-radius: 999px;
  color: var(--ink); font-weight: 600; text-decoration: none;
}
.sh-nav a:hover { background: var(--teal-soft); }
.sh-nav a[aria-current] { background: var(--teal-soft); color: var(--teal-dark); }
.sh-nav .sh-nav-merchant { margin-left: 10px; padding-left: 16px; border-left: 1px solid var(--line); }
.sh-nav .sh-nav-merchant a { border: 1px solid var(--teal); color: var(--teal-dark); background: var(--surface); }
.sh-nav .sh-nav-merchant a:hover, .sh-nav .sh-nav-merchant a[aria-current] { background: var(--teal-soft); }
.sh-actions { display: flex; align-items: center; gap: 10px; }
.sh-lang {
  display: inline-flex; align-items: center; justify-content: center; min-width: 44px; min-height: 40px;
  border-radius: 999px; border: 1px solid var(--line); background: var(--surface);
  color: var(--ink); font-weight: 700; font-size: .9rem; text-decoration: none;
}
.sh-header .sh-cta {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 40px; padding: 8px 16px; border-radius: 999px; border: 2px solid transparent;
  background: var(--teal); color: #fff; font-weight: 700; font-size: .95rem; line-height: 1.55;
  text-decoration: none; transition: transform .15s ease, background-color .15s ease;
}
.sh-header .sh-cta:hover { background: var(--teal-dark); transform: translateY(-1px); }

/* Shared footer (B2B and legal links) */
.sh-footer {
  padding: 44px 0 28px; border-top: 1px solid var(--line); background: var(--surface);
  color: var(--ink); font: 16px/1.55 var(--font); text-align: left;
}
.sh-footer p { margin: 0; }
.sh-foot-grid { display: grid; grid-template-columns: 1.2fr 1fr 1fr; gap: 28px; }
.sh-foot-brand p { color: var(--muted); margin-top: 8px; }
.sh-foot-brand p a { color: var(--teal-dark); }
.sh-foot-col h2 { font-size: 1rem; line-height: 1.15; letter-spacing: -0.01em; margin: 0 0 10px; color: var(--ink); }
.sh-foot-col ul { display: flex; flex-direction: column; gap: 6px; }
.sh-foot-col a, .sh-footer .sc-cookie-settings-btn { color: var(--muted); text-decoration: none; }
.sh-foot-col a:hover, .sh-footer .sc-cookie-settings-btn:hover { color: var(--ink); text-decoration: underline; }
.sh-footer .sc-cookie-settings-btn { background: none; border: 0; padding: 0; font: inherit; cursor: pointer; }
.sh-footer .sh-disclaimer { color: var(--muted); font-size: .82rem; margin-top: 28px; }

@media (max-width: 760px) {
  .sh-header-row { flex-wrap: wrap; gap: 8px 12px; padding: 10px 0; }
  .sh-nav { order: 3; width: 100%; margin-left: 0; }
  .sh-nav ul { flex-wrap: wrap; justify-content: center; gap: 4px 2px; }
  .sh-nav a { padding: 6px 10px; font-size: .92rem; }
  .sh-nav .sh-nav-merchant { margin-left: 4px; padding-left: 0; border-left: 0; }
  .sh-actions { margin-left: auto; }
  .sh-foot-grid { grid-template-columns: 1fr; }
}
`;

/** Pages that have a main-navigation entry (marked with aria-current). */
export type SiteNavKey = "home" | "guides" | "check" | "merchants";

export interface SiteHeaderOptions {
  lang: Lang;
  /** Page the visitor is on; its nav entry gets aria-current. */
  current?: SiteNavKey;
  /** True on a sub-page of `current` (guide articles): aria-current="true" instead of "page". */
  currentIsSection?: boolean;
  /** URL of the same page in the other language. */
  switchHref: string;
  /** data-track-location of the header CTA (home keeps "hero"). */
  ctaLocation?: string;
}

/**
 * Language URL scheme (Item 1116): German without prefix, English under /en.
 * `localePath("/check", "en")` -> "/en/check", `localePath("/", "en")` -> "/en".
 */
export function localePath(dePath: string, lang: Lang): string {
  if (lang === "de") return dePath;
  return dePath === "/" ? "/en" : `/en${dePath}`;
}

export interface SiteNavItem {
  key: SiteNavKey | "deals" | "browse";
  href: string;
  label: string;
  /** Merchant area: rendered as a separate pill on the right. */
  merchant?: boolean;
}

/** One main navigation for every page; section anchors point to the home page. */
export function getSiteNavItems(lang: Lang): SiteNavItem[] {
  const de = lang === "de";
  const home = localePath("/", lang);
  return [
    { key: "browse", href: `${home}#kategorien`, label: de ? "Entdecken" : "Browse" },
    { key: "deals", href: `${home}#deals`, label: "Deals" },
    { key: "guides", href: localePath("/guides", lang), label: de ? "Ratgeber" : "Guides" },
    { key: "check", href: localePath("/check", lang), label: de ? "Shop prüfen" : "Check store" },
    { key: "merchants", href: localePath("/for-merchants", lang), label: de ? "Für Shops" : "For merchants", merchant: true }
  ];
}

export function renderSiteHeader(opts: SiteHeaderOptions): string {
  const { lang } = opts;
  const de = lang === "de";
  const otherLang: Lang = de ? "en" : "de";
  const location = opts.ctaLocation ?? "nav";
  const currentValue = opts.currentIsSection ? "true" : "page";
  const items = getSiteNavItems(lang)
    .map((item) => {
      const current = item.key === opts.current ? ` aria-current="${currentValue}"` : "";
      const cls = item.merchant ? ` class="sh-nav-merchant"` : "";
      return `<li${cls}><a href="${item.href}"${current}>${item.label}</a></li>`;
    })
    .join("\n        ");
  const homeCurrent = opts.current === "home" ? ` aria-current="page"` : "";
  return `<header class="sh-header">
  <div class="sh-wrap sh-header-row">
    <a class="sh-logo" href="${localePath("/", lang)}"${homeCurrent} aria-label="ShopCart ${de ? "Startseite" : "home"}">
      ${renderSparkCartSvg({ size: 34, className: "sh-logo-mark" })}
      <span>Shop<span class="brand-accent">Cart</span></span>
    </a>
    <nav class="sh-nav" aria-label="${de ? "Hauptnavigation" : "Main navigation"}">
      <ul>
        ${items}
      </ul>
    </nav>
    <div class="sh-actions">
      <a class="sh-lang" href="${escapeHtml(opts.switchHref)}" hreflang="${otherLang}" lang="${otherLang}" aria-label="${de ? "Switch to English" : "Auf Deutsch wechseln"}">${otherLang.toUpperCase()}</a>
      <a class="sh-cta" href="${CLAUDE_DIRECTORY_URL}" target="_blank" rel="noopener noreferrer" data-track-event="connect_ai_click" data-track-client="claude" data-track-location="${escapeHtml(location)}">${de ? "Ausprobieren" : "Try it"} <span aria-hidden="true">↗</span></a>
    </div>
  </div>
</header>`;
}

export interface SiteFooterOptions {
  /** Disclaimer paragraph as HTML; defaults to the escaped trademark notice. */
  disclaimerHtml?: string;
  /** Additional `<li>` entries for the "for stores & tech" column. */
  extraTechLinksHtml?: string;
}

export function renderSiteFooter(config: AppConfig, lang: Lang, opts: SiteFooterOptions = {}): string {
  const de = lang === "de";
  const cookieLink = renderCookieSettingsFooterLink(config, lang);
  const disclaimer = opts.disclaimerHtml ?? escapeHtml(getTrademarkDisclaimer(lang));
  return `<footer class="sh-footer">
  <div class="sh-wrap sh-foot-grid">
    <div class="sh-foot-brand">
      <a class="sh-logo" href="${localePath("/", lang)}">${renderSparkCartSvg({ size: 28, className: "sh-logo-mark" })}<span>Shop<span class="brand-accent">Cart</span></span></a>
      <p>${de ? "Ein Projekt von" : "A project by"} <a href="https://wals.pro" target="_blank" rel="noopener noreferrer">wals.pro</a></p>
    </div>
    <nav class="sh-foot-col" aria-label="${de ? "Für Shops und Technik" : "For stores and tech"}">
      <h2>${de ? "Für Shops &amp; Technik" : "For stores &amp; tech"}</h2>
      <ul>
        <li><a href="${localePath("/check", lang)}">${de ? "Shop prüfen" : "Check store"}</a></li>
        <li><a href="${localePath("/for-merchants", lang)}">${de ? "Für Shops" : "For merchants"}</a></li>
        <li><a href="${escapeHtml(config.repoUrl)}" target="_blank" rel="noopener noreferrer">${de ? "Für Entwickler (GitHub)" : "For developers (GitHub)"}</a></li>
        <li><a href="${localePath("/guides", lang)}">${de ? "Anleitungen &amp; Ratgeber" : "Guides"}</a></li>
        <li><a href="/llms.txt">llms.txt</a></li>${opts.extraTechLinksHtml ? `\n        ${opts.extraTechLinksHtml}` : ""}
      </ul>
    </nav>
    <nav class="sh-foot-col" aria-label="${de ? "Konto und Rechtliches" : "Account and legal"}">
      <h2>${de ? "Konto &amp; Rechtliches" : "Account &amp; legal"}</h2>
      <ul>
        <li><a href="/billing?lang=${lang}">${de ? "Konto &amp; Abo" : "Account &amp; billing"}</a></li>
        <li><a href="${localePath("/privacy", lang)}">${de ? "Datenschutz" : "Privacy"}</a></li>
        <li><a href="${localePath("/terms", lang)}">${de ? "Nutzungsbedingungen" : "Terms"}</a></li>
        <li><a href="https://wals.pro/policies/legal-notice" target="_blank" rel="noopener noreferrer">${de ? "Impressum" : "Legal notice"}</a></li>
        <li><a href="/.well-known/security.txt">security.txt</a></li>
        ${cookieLink ? `<li>${cookieLink}</li>` : ""}
      </ul>
    </nav>
  </div>
  <div class="sh-wrap">
    <p class="sh-disclaimer">${disclaimer}</p>
  </div>
</footer>`;
}

export function renderSiteStylesheetLink(config: AppConfig): string {
  return `<link rel="stylesheet" href="${SITE_CSS_PATH}?v=${encodeURIComponent(config.version)}">`;
}
