import type { AppConfig } from "../config.js";
import { escapeHtml, type Lang } from "../auth/pages.js";
import { isPromoFreeProActive } from "../billing/quota.js";
import {
  renderAnalyticsHead,
  renderConsentBanner,
  renderCookieSettingsFooterLink
} from "./analytics.js";
import { renderFaviconHeadLinks, renderShopCartWordmark, renderSparkCartSvg } from "./brand.js";
import {
  CLAUDE_DIRECTORY_URL,
  CONNECT_SETTINGS_URLS,
  EXAMPLE_PRICES_VERIFIED_DE,
  EXAMPLE_PRICES_VERIFIED_EN,
  buildAiLinks,
  buildInstallLinks,
  buildJsonLd,
  formatPromoEnd,
  getFaq,
  getHowTo,
  getUseCases,
  serializeJsonLd,
  startPromptHead,
  taskTail
} from "./content.js";
import {
  getComfortFeatures,
  getMatrixHeaders,
  getPlatformRows,
  getTrademarkDisclaimer,
  PLATFORM_NAMES
} from "./platforms.js";

const GCS_HERO_VIDEO_BASE = "https://storage.googleapis.com/walspro-shopcart-media/videos";

export const HERO_VIDEO_ASSETS = {
  de: {
    legacySrc: `${GCS_HERO_VIDEO_BASE}/01-snocks-hero-16x9-de.mp4`,
    src: `${GCS_HERO_VIDEO_BASE}/01-snocks-hero-16x9-de-v2.mp4`,
    poster: `${GCS_HERO_VIDEO_BASE}/01-snocks-hero-16x9-de-poster.jpg`,
    width: 1920,
    height: 1080
  },
  en: {
    legacySrc: `${GCS_HERO_VIDEO_BASE}/04-allbirds-hero-16x9-en.mp4`,
    src: `${GCS_HERO_VIDEO_BASE}/04-allbirds-hero-16x9-en-v2.mp4`,
    poster: `${GCS_HERO_VIDEO_BASE}/04-allbirds-hero-16x9-en-poster.jpg`,
    width: 1920,
    height: 1080
  }
} as const;

export type ResolvedDemoMedia =
  | { kind: "simulation" }
  | {
      kind: "video";
      src: string;
      poster?: string;
      width?: number;
      height?: number;
      mimeType?: string;
      defaultAspect: "16:9" | "9:16";
    }
  | { kind: "iframe"; src: string; title: string; defaultAspect: "16:9" | "9:16" };

function matchHostedHeroAsset(rawUrl: string) {
  const cleanUrl = rawUrl.split(/[?#]/)[0] ?? "";
  for (const asset of Object.values(HERO_VIDEO_ASSETS)) {
    if (cleanUrl === asset.legacySrc || cleanUrl === asset.src) {
      return asset;
    }
  }
  return undefined;
}

export function resolveDemoMedia(config: AppConfig, lang: Lang): ResolvedDemoMedia {
  const rawUrl =
    (lang === "de" ? config.demoVideoUrlDe : config.demoVideoUrlEn) ?? config.demoVideoUrl;
  if (!rawUrl) return { kind: "simulation" };

  // Direct self-hosted or external video file (.mp4 / .webm / .mov)
  const cleanPath = rawUrl.split(/[?#]/)[0]?.toLowerCase() ?? "";
  if (cleanPath.endsWith(".mp4") || cleanPath.endsWith(".webm") || cleanPath.endsWith(".mov")) {
    const explicitPoster =
      (lang === "de" ? config.demoVideoPosterDe : config.demoVideoPosterEn) ??
      config.demoVideoPoster;
    const hostedAsset = matchHostedHeroAsset(rawUrl);
    const cleanUrl = rawUrl.split(/[?#]/)[0] ?? "";
    const resolvedSrc =
      hostedAsset && cleanUrl === hostedAsset.legacySrc ? hostedAsset.src : rawUrl;
    const resolvedPoster = explicitPoster ?? hostedAsset?.poster;
    const mimeType = cleanPath.endsWith(".mp4")
      ? "video/mp4"
      : cleanPath.endsWith(".webm")
        ? "video/webm"
        : "video/quicktime";

    return {
      kind: "video",
      src: resolvedSrc,
      ...(resolvedPoster ? { poster: resolvedPoster } : {}),
      ...(hostedAsset ? { width: hostedAsset.width, height: hostedAsset.height } : {}),
      mimeType,
      defaultAspect: "16:9"
    };
  }

  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();

    // YouTube (watch, youtu.be, shorts, embed)
    if (
      host === "youtu.be" ||
      host === "youtube.com" ||
      host === "www.youtube.com" ||
      host === "m.youtube.com" ||
      host === "www.youtube-nocookie.com"
    ) {
      let videoId: string | null = null;
      let isShort = false;
      if (host === "youtu.be") {
        videoId = parsed.pathname.split("/").filter(Boolean)[0] ?? null;
      } else if (parsed.pathname.startsWith("/shorts/")) {
        videoId = parsed.pathname.split("/")[2] ?? null;
        isShort = true;
      } else if (parsed.pathname.startsWith("/embed/")) {
        videoId = parsed.pathname.split("/")[2] ?? null;
      } else {
        videoId = parsed.searchParams.get("v");
      }
      if (videoId && /^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) {
        return {
          kind: "iframe",
          src: `https://www.youtube-nocookie.com/embed/${videoId}?rel=0&modestbranding=1`,
          title: lang === "de" ? "shopcart-mcp Demo-Video" : "shopcart-mcp demo video",
          defaultAspect: isShort ? "9:16" : "16:9"
        };
      }
    }

    // Vimeo
    if (host === "vimeo.com" || host === "www.vimeo.com" || host === "player.vimeo.com") {
      const match = parsed.pathname.match(/\/(?:video\/)?(\d{5,15})/);
      if (match?.[1]) {
        return {
          kind: "iframe",
          src: `https://player.vimeo.com/video/${match[1]}?dnt=1`,
          title: lang === "de" ? "shopcart-mcp Demo-Video" : "shopcart-mcp demo video",
          defaultAspect: "16:9"
        };
      }
    }

    // TikTok
    if (host === "tiktok.com" || host === "www.tiktok.com" || host === "m.tiktok.com") {
      const match = parsed.pathname.match(/\/(?:video|embed\/v2)\/(\d{8,25})/);
      if (match?.[1]) {
        return {
          kind: "iframe",
          src: `https://www.tiktok.com/embed/v2/${match[1]}`,
          title: lang === "de" ? "shopcart-mcp TikTok Demo" : "shopcart-mcp TikTok demo",
          defaultAspect: "9:16"
        };
      }
    }
  } catch {
    return { kind: "simulation" };
  }

  return { kind: "simulation" };
}


// ---------------------------------------------------------------------------
// Consumer-friendly live shopping simulation (fallback when no demo video is set)
// ---------------------------------------------------------------------------

export interface SimScenario {
  id: string;
  tab: string;
  user: string;
  steps: Array<{ label: string; meta: string }>;
  answer: string;
  shop: string;
  items: Array<{ qty: string; name: string; variant: string; price: string }>;
  total: string;
  cartUrl: string;
  cta: string;
}

/**
 * Real example carts. Every cartUrl below was opened live in a browser and resolves to a filled
 * merchant cart (see EXAMPLE_PRICES_VERIFIED_*). Never add generated domains or guessed variant IDs.
 */
export function getSimScenarios(lang: Lang): SimScenario[] {
  const de = lang === "de";

  const snocks: SimScenario = {
    id: "snocks",
    tab: "SNOCKS",
    user: de
      ? "Ich brauche Sneaker-Socken von SNOCKS in 43–46: 2× weiß und 1× schwarz."
      : "I need SNOCKS sneaker socks in size 43–46: 2× white and 1× black.",
    steps: de
      ? [
          { label: "Shop gefunden", meta: "snocks.com · Preise in €" },
          { label: "Sortiment durchsucht", meta: "Sneaker Socken in Weiß & Schwarz" },
          { label: "Größe & Preis geprüft", meta: "43–46 verfügbar · je 22,49 €" },
          { label: "Warenkorb-Link gebaut", meta: "3 Artikel · geprüft" }
        ]
      : [
          { label: "Store found", meta: "snocks.com · prices in €" },
          { label: "Catalog searched", meta: "Sneaker socks in white & black" },
          { label: "Size & price checked", meta: "43–46 in stock · €22.49 each" },
          { label: "Cart link built", meta: "3 items · verified" }
        ],
    answer: de
      ? "Fertig! Drei Sets in 43–46 liegen in deinem Warenkorb. Schau kurz drüber und bezahl direkt bei SNOCKS."
      : "Done! Three packs in 43–46 are in your cart. Take a quick look and pay directly at SNOCKS.",
    shop: "SNOCKS · snocks.com",
    items: [
      {
        qty: "2×",
        name: "Sneaker Socken | White",
        variant: de ? "43–46 · 6 Paar" : "43–46 · 6 pairs",
        price: de ? "44,98 €" : "€44.98"
      },
      {
        qty: "1×",
        name: "Sneaker Socken | Black",
        variant: de ? "43–46 · 6 Paar" : "43–46 · 6 pairs",
        price: de ? "22,49 €" : "€22.49"
      }
    ],
    total: de ? "67,47 €" : "€67.47",
    cartUrl: "https://snocks.com/cart/44434567725323:2,19729211981894:1?storefront=true",
    cta: de ? "Beispiel-Warenkorb bei SNOCKS öffnen" : "Open example cart at SNOCKS"
  };

  const kernenergie: SimScenario = {
    id: "kernenergie",
    tab: "KERNenergie",
    user: de
      ? "Ich suche bei KERNenergie zwei kleine Weihnachtsgeschenke, zusammen unter 40 €."
      : "I'm looking for two small Christmas gifts at KERNenergie, under €40 in total.",
    steps: de
      ? [
          { label: "Shop gefunden", meta: "kern-energie.com · Preise in €" },
          { label: "Sortiment durchsucht", meta: "Weihnachtsgeschenke unter 40 €" },
          { label: "Preis & Verfügbarkeit geprüft", meta: "24,95 € + 12,95 € · lieferbar" },
          { label: "Warenkorb-Link gebaut", meta: "2 Artikel · geprüft" }
        ]
      : [
          { label: "Store found", meta: "kern-energie.com · prices in €" },
          { label: "Catalog searched", meta: "Christmas gifts under €40" },
          { label: "Price & stock checked", meta: "€24.95 + €12.95 · in stock" },
          { label: "Cart link built", meta: "2 items · verified" }
        ],
    answer: de
      ? "Beide Geschenke sind lieferbar und bleiben zusammen unter 40 €. Dein Warenkorb ist bereit."
      : "Both gifts are in stock and stay under €40 together. Your cart is ready.",
    shop: "KERNenergie · kern-energie.com",
    items: [
      {
        qty: "1×",
        name: "Weihnachtsgeschenk MandelgeNUSS",
        variant: de ? "Schokolierte & gebrannte Mandeln" : "Chocolate-coated & roasted almonds",
        price: de ? "24,95 €" : "€24.95"
      },
      {
        qty: "1×",
        name: "Mini Weihnachtsgeschenk",
        variant: de ? "Nussmischung & gebrannte Nüsse" : "Nut mix & roasted nuts",
        price: de ? "12,95 €" : "€12.95"
      }
    ],
    total: de ? "37,90 €" : "€37.90",
    cartUrl: "https://kern-energie.com/cart/49277053370627:1,49277057696003:1?storefront=true",
    cta: de ? "Beispiel-Warenkorb bei KERNenergie öffnen" : "Open example cart at KERNenergie"
  };

  if (!de) {
    const allbirds: SimScenario = {
      id: "allbirds",
      tab: "Allbirds",
      user: "I'd like the Allbirds Men's Wool Runner NZ in dark grey, size 10.",
      steps: [
        { label: "Store found", meta: "allbirds.com · prices in $" },
        { label: "Catalog searched", meta: "Men's Wool Runner NZ" },
        { label: "Size & price checked", meta: "Size 10 in stock · $110.00" },
        { label: "Cart link built", meta: "1 item · verified" }
      ],
      answer:
        "Done! The Wool Runner NZ in dark grey, size 10, is in your cart. Take a quick look and pay directly at Allbirds.",
      shop: "Allbirds · allbirds.com",
      items: [
        {
          qty: "1×",
          name: "Men's Wool Runner NZ",
          variant: "Dark Grey (Light Grey Sole) · Size 10",
          price: "$110.00"
        }
      ],
      total: "$110.00",
      cartUrl: "https://www.allbirds.com/cart/41243558707280:1?storefront=true",
      cta: "Open example cart at Allbirds"
    };
    return [allbirds, snocks, kernenergie];
  }

  const purelei: SimScenario = {
    id: "purelei",
    tab: "PURELEI",
    user: "Ich möchte bei PURELEI den Adventskalender in Gold und dazu die Bold Charm Kette in Gold.",
    steps: [
      { label: "Shop gefunden", meta: "purelei.com · Preise in €" },
      { label: "Sortiment durchsucht", meta: "Adventskalender & Ketten" },
      { label: "Variante & Preis geprüft", meta: "Gold · 139,90 € + 27,93 €" },
      { label: "Warenkorb-Link gebaut", meta: "2 Artikel · geprüft" }
    ],
    answer:
      "Adventskalender und Kette liegen in Gold in deinem Warenkorb. Prüf alles in Ruhe und bezahl direkt bei PURELEI.",
    shop: "PURELEI · purelei.com",
    items: [
      { qty: "1×", name: "PURELEI Adventskalender", variant: "Gold", price: "139,90 €" },
      { qty: "1×", name: "Bold Charm Kette", variant: "Gold", price: "27,93 €" }
    ],
    total: "167,83 €",
    cartUrl: "https://purelei.com/cart/57560981766409:1,55956947566857:1?storefront=true",
    cta: "Beispiel-Warenkorb bei PURELEI öffnen"
  };

  return [snocks, kernenergie, purelei];
}

/** Shopping moments that drift along the hero wave (rendered on canvas by hero-flow.js). */
function getHeroChips(lang: Lang): Array<{ t: string; k: "item" | "price" | "ready" | "link" }> {
  return lang === "de"
    ? [
        { t: "2× SNOCKS Gr. 43–46", k: "item" },
        { t: "Sneaker Socken · 22,49 €", k: "price" },
        { t: "Größe verfügbar ✓", k: "ready" },
        { t: "KERNenergie Geschenkset · 24,95 €", k: "price" },
        { t: "Geschenk unter 50 €", k: "item" },
        { t: "Warenkorb bereit ✓", k: "ready" },
        { t: "PURELEI Kette · Gold", k: "item" },
        { t: "Checkout-Link", k: "link" },
        { t: "Black-Friday-Preis geprüft ✓", k: "ready" }
      ]
    : [
        { t: "2× SNOCKS size 43–46", k: "item" },
        { t: "SNOCKS bundle · €67.47", k: "price" },
        { t: "Size in stock ✓", k: "ready" },
        { t: "Allbirds Wool Runner · size 10", k: "item" },
        { t: "Holiday gift under $50", k: "item" },
        { t: "Cart ready ✓", k: "ready" },
        { t: "Wool Runner NZ · $110.00", k: "price" },
        { t: "Checkout link", k: "link" },
        { t: "Black Friday price checked ✓", k: "ready" }
      ];
}

function renderConnectSwitcher(config: AppConfig, lang: Lang, slot: "hero" | "demo"): string {
  const de = lang === "de";
  const mcpUrl = `${config.appOrigin}/mcp`;
  const freeLimit = config.freeDailyLimit;
  const installLinks = buildInstallLinks(config);
  const copied = de ? "Kopiert ✓" : "Copied ✓";
  const trackLocation = slot === "hero" ? "hero" : "one_click";
  const guidesHref = de ? "/guides" : "/en/guides";
  const claudeCodeCmd = `claude mcp add --transport http shopcart ${mcpUrl}`;

  return `<div
    class="connect-card connect-card-${slot}"
    ${slot === "hero" ? 'id="start"' : ""}
    data-connect-switcher
    data-tabs-root
  >
    <div class="connect-tablist" role="tablist" aria-label="${de ? "KI-Client auswählen" : "Choose AI client"}">
      <button type="button" role="tab" id="connect-${slot}-tab-claude" class="connect-tab" aria-selected="true" aria-controls="connect-${slot}-panel-claude" tabindex="0" data-track-event="setup_tab_select" data-track-client="claude">Claude</button>
      <button type="button" role="tab" id="connect-${slot}-tab-chatgpt" class="connect-tab" aria-selected="false" aria-controls="connect-${slot}-panel-chatgpt" tabindex="-1" data-track-event="setup_tab_select" data-track-client="chatgpt">ChatGPT</button>
      <button type="button" role="tab" id="connect-${slot}-tab-cli" class="connect-tab" aria-selected="false" aria-controls="connect-${slot}-panel-cli" tabindex="-1" data-track-event="setup_tab_select" data-track-client="cursor">Cursor / Claude Code / CLI</button>
      <button type="button" role="tab" id="connect-${slot}-tab-other" class="connect-tab" aria-selected="false" aria-controls="connect-${slot}-panel-other" tabindex="-1" data-track-event="setup_tab_select" data-track-client="generic">${de ? "Andere MCP-Clients" : "Other MCP clients"}</button>
    </div>

    <div class="connect-panels">
      <div role="tabpanel" id="connect-${slot}-panel-claude" aria-labelledby="connect-${slot}-tab-claude">
        <div class="connect-panel-body">
          <div class="connect-primary-row">
            <a class="btn-connect-primary" href="${CLAUDE_DIRECTORY_URL}" target="_blank" rel="noopener noreferrer" data-track-event="connect_ai_click" data-track-client="claude" data-track-location="${trackLocation}">
              <span>${de ? "In Claude verbinden" : "Connect in Claude"}</span><span class="btn-arrow" aria-hidden="true">↗</span>
            </a>
          </div>
          <p class="connect-note">${
            de
              ? `1-Klick im Claude Directory – nach 1× Web-Connect auch in der Claude Mobile App. Gratis: <strong>${freeLimit}&nbsp;Calls/Tag</strong>.`
              : `1-click in the Claude Directory — after connecting once on web, it also works in the Claude mobile app. Free: <strong>${freeLimit}&nbsp;calls/day</strong>.`
          }</p>
          <details class="connect-details">
            <summary>${de ? "Manuelle Einrichtung oder Claude Desktop (.mcpb)" : "Manual setup or Claude Desktop (.mcpb)"}</summary>
            <div class="connect-details-body">
              <div class="connect-copy-row connect-copy-row-compact">
                <code class="connect-code" id="connect-${slot}-url-claude">${escapeHtml(mcpUrl)}</code>
                <button type="button" class="copy-mini" data-copy-target="connect-${slot}-url-claude" data-copied-label="${copied}" data-track-event="copy_setup_snippet" data-track-client="claude" data-track-snippet-type="mcp_url">${de ? "URL kopieren" : "Copy URL"}</button>
              </div>
              <p class="connect-details-sub">
                <a class="connect-inline-link" href="/downloads/shopcart-mcp.mcpb" download data-track-event="download_mcpb" data-track-source="${trackLocation}">${
                  de ? "Claude Desktop (.mcpb) herunterladen ↓" : "Download Claude Desktop (.mcpb) ↓"
                }</a>
              </p>
            </div>
          </details>
        </div>
      </div>

      <div role="tabpanel" id="connect-${slot}-panel-chatgpt" aria-labelledby="connect-${slot}-tab-chatgpt" hidden="until-found">
        <div class="connect-panel-body">
          <div class="connect-copy-row">
            <code class="connect-code" id="connect-${slot}-url-chatgpt">${escapeHtml(mcpUrl)}</code>
            <button type="button" class="btn-connect-primary btn-connect-copy" data-copy-target="connect-${slot}-url-chatgpt" data-copied-label="${copied}" data-track-event="copy_setup_snippet" data-track-client="chatgpt" data-track-snippet-type="mcp_url"><span>${de ? "Endpoint kopieren" : "Copy endpoint"}</span></button>
          </div>
          <p class="connect-note">${
            de
              ? `In ChatGPT unter <strong>Einstellungen → Apps / Connectors</strong> als Custom MCP eintragen (OAuth). OpenAI Directory: <span class="connect-badge-review">In review</span> · Gratis: <strong>${freeLimit} Calls/Tag</strong>. `
              : `Add as a Custom MCP in ChatGPT under <strong>Settings → Apps / Connectors</strong> (OAuth). OpenAI Directory: <span class="connect-badge-review">In review</span> · Free: <strong>${freeLimit} calls/day</strong>. `
          }<a class="connect-inline-link" href="${CONNECT_SETTINGS_URLS.chatgpt}" target="_blank" rel="noopener noreferrer" data-track-event="connect_ai_click" data-track-client="chatgpt" data-track-location="${trackLocation}">${de ? "ChatGPT öffnen ↗" : "Open ChatGPT ↗"}</a></p>
        </div>
      </div>

      <div role="tabpanel" id="connect-${slot}-panel-cli" aria-labelledby="connect-${slot}-tab-cli" hidden="until-found">
        <div class="connect-panel-body">
          <div class="connect-copy-row">
            <code class="connect-code" id="connect-${slot}-cmd-cli">npx -y shopcart-mcp</code>
            <button type="button" class="btn-connect-primary btn-connect-copy" data-copy-target="connect-${slot}-cmd-cli" data-copied-label="${copied}" data-track-event="copy_setup_snippet" data-track-client="local" data-track-snippet-type="oneshot_cli"><span>${de ? "Befehl kopieren" : "Copy command"}</span></button>
          </div>
          <p class="connect-note">${
            de
              ? `Lokal per stdio (MIT, unbegrenzt) – oder für Claude Code gehostet: <code class="connect-inline-code">${escapeHtml(claudeCodeCmd)}</code> · `
              : `Local stdio (MIT, unlimited) — or hosted for Claude Code: <code class="connect-inline-code">${escapeHtml(claudeCodeCmd)}</code> · `
          }<a class="connect-inline-link" href="${escapeHtml(installLinks.cursor)}" data-track-event="connect_ai_click" data-track-client="cursor" data-track-location="${trackLocation}">${de ? "In Cursor installieren ↗" : "Install in Cursor ↗"}</a></p>
        </div>
      </div>

      <div role="tabpanel" id="connect-${slot}-panel-other" aria-labelledby="connect-${slot}-tab-other" hidden="until-found">
        <div class="connect-panel-body">
          <div class="connect-copy-row">
            <code class="connect-code" id="connect-${slot}-url-other">${escapeHtml(mcpUrl)}</code>
            <button type="button" class="btn-connect-primary btn-connect-copy" data-copy-target="connect-${slot}-url-other" data-copied-label="${copied}" data-track-event="copy_setup_snippet" data-track-client="generic" data-track-snippet-type="mcp_url"><span>${de ? "Endpoint kopieren" : "Copy endpoint"}</span></button>
          </div>
          <p class="connect-note">${
            de
              ? `Für Google Gemini, Windsurf, Perplexity, Mistral &amp; jeden Streamable-HTTP-MCP-Client (OAuth 2.1 · <strong>${freeLimit} Calls/Tag</strong> gratis). `
              : `For Google Gemini, Windsurf, Perplexity, Mistral &amp; any Streamable HTTP MCP client (OAuth 2.1 · <strong>${freeLimit} calls/day</strong> free). `
          }<a class="connect-inline-link" href="${guidesHref}">${de ? "Alle Anleitungen →" : "All guides →"}</a></p>
        </div>
      </div>
    </div>

    <span class="visually-hidden" role="status" aria-live="polite" data-copy-live></span>
  </div>`;
}

function renderSimulation(lang: Lang): string {
  const de = lang === "de";
  const scenarios = getSimScenarios(lang);
  const first = scenarios[0]!;
  const verified = de ? EXAMPLE_PRICES_VERIFIED_DE : EXAMPLE_PRICES_VERIFIED_EN;

  return `<div class="media-frame media-frame-sim">
    <div class="sim-player" id="sim-player" data-phase="3" data-sim="${escapeHtml(JSON.stringify(scenarios))}">
      <div class="sim-chat">
        <div class="sim-chat-head">
          <span class="sim-avatar" aria-hidden="true">${de ? "KI" : "AI"}</span>
          <span>${de ? "Dein KI-Assistent · mit ShopCart verbunden" : "Your AI assistant · connected to ShopCart"}</span>
        </div>
        <div class="sim-msg sim-msg-user" id="sim-user">${escapeHtml(first.user)}</div>
        <ol class="sim-steps" id="sim-steps" aria-live="polite">
          ${first.steps
            .map(
              (step) => `<li class="sim-step" data-state="done">
            <span class="sim-step-icon" aria-hidden="true"></span>
            <span class="sim-step-label">${escapeHtml(step.label)}</span>
            <span class="sim-step-meta">${escapeHtml(step.meta)}</span>
          </li>`
            )
            .join("\n          ")}
        </ol>
        <div class="sim-msg sim-msg-ai" id="sim-answer" data-show="true">${escapeHtml(first.answer)}</div>
      </div>

      <aside class="sim-cart" id="sim-cart" data-ready="true" aria-label="${de ? "Beispiel-Warenkorb" : "Example cart"}">
        <div class="sim-cart-head">
          <span class="sim-cart-title">${de ? "Dein Warenkorb" : "Your cart"}</span>
          <span class="sim-cart-shop" id="sim-shop">${escapeHtml(first.shop)}</span>
        </div>
        <ul class="sim-cart-items" id="sim-items">
          ${first.items
            .map(
              (item) => `<li class="sim-cart-item" data-show="true">
            <span class="sim-cart-qty">${escapeHtml(item.qty)}</span>
            <span class="sim-cart-info"><span class="sim-cart-name">${escapeHtml(item.name)}</span><span class="sim-cart-meta">${escapeHtml(item.variant)}</span></span>
            <span class="sim-cart-price">${escapeHtml(item.price)}</span>
          </li>`
            )
            .join("\n          ")}
        </ul>
        <p class="sim-cart-empty">${de ? "Dein Warenkorb füllt sich gleich …" : "Your cart is about to fill up …"}</p>
        <div class="sim-cart-total">
          <span>${de ? "Zwischensumme" : "Subtotal"}</span>
          <strong id="sim-total">${escapeHtml(first.total)}</strong>
        </div>
        <a class="sim-cart-link" id="sim-link" href="${escapeHtml(first.cartUrl)}" target="_blank" rel="noopener noreferrer">
          <span id="sim-link-label">${escapeHtml(first.cta)}</span><span aria-hidden="true">↗</span>
        </a>
        <p class="sim-cart-note">${
          de
            ? `Du prüfst und bezahlst selbst im Shop. Beispielpreise vom ${verified}, Preise und Verfügbarkeit können sich ändern.`
            : `You review and pay in the store yourself. Example prices as of ${verified}; prices and availability may change.`
        }</p>
      </aside>
    </div>
  </div>`;
}

// ---------------------------------------------------------------------------
// Item 965 – Konzept B "Schaufenster": consumer-first home page content.
// All prices are illustrative examples and are labelled as such on the page.
// ---------------------------------------------------------------------------

interface ShowcaseItem {
  emoji: string;
  name: string;
  meta: string;
  price: string;
  was?: string;
  wasLabel?: string;
  badge?: string;
  tone: string;
}

export function getShowcaseItems(lang: Lang): ShowcaseItem[] {
  return lang === "de"
    ? [
        { emoji: "🎧", name: "Kopfhörer", meta: "Shop A · neu", price: "179 €", was: "219 €", wasLabel: "vorher 219 €", badge: "Deal", tone: "sky" },
        { emoji: "👟", name: "Laufschuhe", meta: "Shop B · Größe 42 lieferbar", price: "89 €", tone: "peach" },
        { emoji: "📱", name: "Smartphone", meta: "Refurbished · sehr gut", price: "349 €", was: "neu 499 €", wasLabel: "neu 499 €", tone: "lilac" }
      ]
    : [
        { emoji: "🎧", name: "Headphones", meta: "Store A · new", price: "€179", was: "€219", wasLabel: "was €219", badge: "Deal", tone: "sky" },
        { emoji: "👟", name: "Running shoes", meta: "Store B · size 9 in stock", price: "€89", tone: "peach" },
        { emoji: "📱", name: "Smartphone", meta: "Refurbished · very good", price: "€349", was: "new €499", wasLabel: "new €499", tone: "lilac" }
      ];
}

interface PromptChip {
  id: string;
  emoji: string;
  label: string;
  ask: string;
}

export function getPromptChips(lang: Lang): PromptChip[] {
  return lang === "de"
    ? [
        { id: "cheapest_headphones", emoji: "🎧", label: "Günstigste Kopfhörer mit Noise Cancelling", ask: "Finde mir die günstigsten Over-Ear-Kopfhörer mit Noise Cancelling und vergleiche die Preise in mehreren Shops." },
        { id: "used_or_new", emoji: "♻️", label: "Handy gebraucht oder neu?", ask: "Ich will ein neues Smartphone. Vergleiche den Neupreis mit gebrauchten und refurbished Angeboten. Was lohnt sich mehr?" },
        { id: "discount_code", emoji: "🏷️", label: "Gibt’s einen Rabattcode?", ask: "Gibt es für meinen Lieblingsshop gerade einen Rabattcode oder eine Aktion? Frag mich zuerst, welcher Shop es ist." },
        { id: "gift_budget", emoji: "🎁", label: "Geschenk unter 30 €", ask: "Finde mir drei lieferbare Geschenkideen unter 30 € und leg meinen Favoriten in einen Warenkorb." },
        { id: "shoes_on_sale", emoji: "👟", label: "Laufschuhe im Angebot", ask: "Welche Laufschuhe sind gerade im Angebot? Zeig mir Preis, Ersparnis und lieferbare Größen." },
        { id: "coffee_machine", emoji: "☕", label: "Beste Kaffeemaschine bis 300 €", ask: "Welche Kaffeemaschine bis 300 € ist gerade gut im Preis? Vergleiche ein paar Shops." }
      ]
    : [
        { id: "cheapest_headphones", emoji: "🎧", label: "Cheapest noise-cancelling headphones", ask: "Find me the cheapest over-ear noise-cancelling headphones and compare prices across several stores." },
        { id: "used_or_new", emoji: "♻️", label: "Phone: used or new?", ask: "I want a new smartphone. Compare the new price with used and refurbished offers. Which is the better deal?" },
        { id: "discount_code", emoji: "🏷️", label: "Any discount code?", ask: "Is there a discount code or promotion at my favorite store right now? Ask me which store first." },
        { id: "gift_budget", emoji: "🎁", label: "Gift under €30", ask: "Find me three in-stock gift ideas under €30 and put my favorite in a cart." },
        { id: "shoes_on_sale", emoji: "👟", label: "Running shoes on sale", ask: "Which running shoes are on sale right now? Show me price, savings, and sizes in stock." },
        { id: "coffee_machine", emoji: "☕", label: "Best coffee machine under €300", ask: "Which coffee machine under €300 is well priced right now? Compare a few stores." }
      ];
}

interface CategoryTile {
  id: string;
  emoji: string;
  name: string;
  hint: string;
  tone: string;
  ask: string;
}

export function getCategoryTiles(lang: Lang): CategoryTile[] {
  return lang === "de"
    ? [
        { id: "tech", emoji: "🎧", name: "Technik", hint: "Kopfhörer, Handys", tone: "sky", ask: "Ich suche Technik, zum Beispiel Kopfhörer oder ein Handy. Frag mich kurz nach meinem Wunsch und vergleiche dann die Preise." },
        { id: "fashion", emoji: "👟", name: "Mode", hint: "Schuhe, Socken", tone: "peach", ask: "Ich suche Schuhe oder Kleidung. Frag mich nach Größe und Budget und zeig mir lieferbare Angebote." },
        { id: "kitchen", emoji: "☕", name: "Küche", hint: "Kaffee, Geräte", tone: "lemon", ask: "Ich suche etwas für die Küche, zum Beispiel eine Kaffeemaschine. Frag mich nach dem Budget und vergleiche die Preise." },
        { id: "gifts", emoji: "🎁", name: "Geschenke", hint: "nach Budget", tone: "pink", ask: "Ich suche ein Geschenk. Frag mich nach Anlass und Budget und schlag mir lieferbare Ideen vor." },
        { id: "secondhand", emoji: "♻️", name: "Gebraucht", hint: "und refurbished", tone: "lilac", ask: "Ich möchte gebraucht oder refurbished kaufen. Frag mich, was ich suche, und vergleiche mit dem Neupreis." },
        { id: "kids", emoji: "🧸", name: "Kinder", hint: "Spielzeug, Bücher", tone: "mint", ask: "Ich suche etwas für Kinder, zum Beispiel Spielzeug oder Bücher. Frag mich nach Alter und Budget." }
      ]
    : [
        { id: "tech", emoji: "🎧", name: "Tech", hint: "Headphones, phones", tone: "sky", ask: "I'm looking for tech, like headphones or a phone. Ask me what I want, then compare prices." },
        { id: "fashion", emoji: "👟", name: "Fashion", hint: "Shoes, socks", tone: "peach", ask: "I'm looking for shoes or clothes. Ask me my size and budget, then show me offers in stock." },
        { id: "kitchen", emoji: "☕", name: "Kitchen", hint: "Coffee, appliances", tone: "lemon", ask: "I'm looking for something for the kitchen, like a coffee machine. Ask me my budget, then compare prices." },
        { id: "gifts", emoji: "🎁", name: "Gifts", hint: "by budget", tone: "pink", ask: "I'm looking for a gift. Ask me the occasion and budget, then suggest ideas that are in stock." },
        { id: "secondhand", emoji: "♻️", name: "Secondhand", hint: "and refurbished", tone: "lilac", ask: "I'd like to buy used or refurbished. Ask me what I'm after and compare it with the new price." },
        { id: "kids", emoji: "🧸", name: "Kids", hint: "Toys, books", tone: "mint", ask: "I'm looking for something for kids, like toys or books. Ask me their age and my budget." }
      ];
}

interface DealCard {
  emoji: string;
  name: string;
  meta: string;
  price: string;
  was?: string;
  wasLabel?: string;
  badge?: string;
  tone: string;
}

export function getDealCards(lang: Lang): DealCard[] {
  return lang === "de"
    ? [
        { emoji: "⌚", name: "Smartwatch", meta: "Shop A · lieferbar", price: "129 €", was: "159 €", wasLabel: "vorher 159 €", badge: "Deal", tone: "sky" },
        { emoji: "☕", name: "Siebträger-Maschine", meta: "Shop C · lieferbar", price: "299 €", was: "349 €", wasLabel: "vorher 349 €", badge: "Deal", tone: "lemon" },
        { emoji: "🧥", name: "Winterjacke", meta: "Shop D · mit Rabattcode", price: "119 €", was: "139 €", wasLabel: "vorher 139 €", badge: "Code", tone: "peach" },
        { emoji: "🧸", name: "Kuscheltier-Set", meta: "Shop E · Geschenk unter 30 €", price: "24 €", tone: "pink" }
      ]
    : [
        { emoji: "⌚", name: "Smartwatch", meta: "Store A · in stock", price: "€129", was: "€159", wasLabel: "was €159", badge: "Deal", tone: "sky" },
        { emoji: "☕", name: "Espresso machine", meta: "Store C · in stock", price: "€299", was: "€349", wasLabel: "was €349", badge: "Deal", tone: "lemon" },
        { emoji: "🧥", name: "Winter jacket", meta: "Store D · with discount code", price: "€119", was: "€139", wasLabel: "was €139", badge: "Code", tone: "peach" },
        { emoji: "🧸", name: "Plush toy set", meta: "Store E · gift under €30", price: "€24", tone: "pink" }
      ];
}

function renderPriceTag(price: string, was?: string, wasLabel?: string): string {
  return `<p class="tag"><span class="tag-now">${escapeHtml(price)}</span>${
    was ? ` <del class="tag-was" aria-label="${escapeHtml(wasLabel ?? was)}">${escapeHtml(was)}</del>` : ""
  }</p>`;
}

function renderProductCard(
  item: { emoji: string; name: string; meta: string; price: string; was?: string; wasLabel?: string; badge?: string; tone: string },
  cls: string
): string {
  return `<article class="${cls}">
          <div class="prod-img tone-${item.tone}"><span role="img" aria-label="${escapeHtml(item.name)}">${item.emoji}</span></div>
          ${item.badge ? `<span class="deal-badge">${escapeHtml(item.badge)}</span>` : ""}
          <h3>${escapeHtml(item.name)}</h3>
          <p class="prod-meta">${escapeHtml(item.meta)}</p>
          ${renderPriceTag(item.price, item.was, item.wasLabel)}
        </article>`;
}


export function renderLandingPage(config: AppConfig, lang: Lang): string {
  const de = lang === "de";
  const origin = config.appOrigin;
  const promoActive = isPromoFreeProActive(config);
  const promoEnd = formatPromoEnd(config, lang);
  const promoEndShort = de ? promoEnd.replace(/\.\d{4}$/, ".") : promoEnd.replace(/,\s*\d{4}$/, "");
  const otherLang = de ? "en" : "de";
  const assetVersion = encodeURIComponent(config.version);
  const pageUrl = `${origin}/?lang=${lang}`;
  const freeLimit = config.freeDailyLimit;
  const cookieLink = renderCookieSettingsFooterLink(config, lang);

  const faq = getFaq(config, lang);
  const promptHead = startPromptHead(config, lang);
  const guidesHref = `/guides?lang=${lang}`;

  const title = de
    ? "ShopCart – KI Shopping Assistent für Claude, ChatGPT & Gemini"
    : "ShopCart – AI Shopping Assistant for Claude, ChatGPT & Gemini";

  const description = de
    ? "Sag Claude, ChatGPT oder Google Gemini, was du suchst: ShopCart findet echte Produkte, Größen und Preise in Online-Shops und liefert einen Warenkorb-Link."
    : "Tell Claude, ChatGPT, or Google Gemini what you need: ShopCart verifies live prices and stock in online stores and returns a ready-to-review cart link.";

  const claudeCta = (location: "hero", label: string, cls: string) =>
    `<a class="${cls}" href="${CLAUDE_DIRECTORY_URL}" target="_blank" rel="noopener noreferrer" data-track-event="connect_ai_click" data-track-client="claude" data-track-location="${location}">${label} <span aria-hidden="true">↗</span></a>`;

  const promptLink = (ask: string) => buildAiLinks(`${promptHead} ${taskTail(lang, ask)}`).claude;
  const exampleLabel = de ? "Beispiel · Preise frei gewählt" : "Example · made-up prices";

  const showcaseHtml = getShowcaseItems(lang)
    .map((item, idx) => renderProductCard(item, `prod-card show-card show-card-${idx + 1}`))
    .join("\n        ");

  const chipsHtml = getPromptChips(lang)
    .map(
      (chip) => `<li><a class="chip" href="${escapeHtml(promptLink(chip.ask))}" target="_blank" rel="noopener" data-track-event="try_prompt_click" data-track-prompt-id="chip_${chip.id}_claude"><span aria-hidden="true">${chip.emoji}</span> ${escapeHtml(chip.label)}</a></li>`
    )
    .join("\n          ");

  const categoriesHtml = getCategoryTiles(lang)
    .map(
      (cat) => `<li><a class="cat-tile tone-${cat.tone}" href="${escapeHtml(promptLink(cat.ask))}" target="_blank" rel="noopener" data-track-event="try_prompt_click" data-track-prompt-id="category_${cat.id}_claude">
            <span class="cat-emoji" aria-hidden="true">${cat.emoji}</span>
            <strong>${escapeHtml(cat.name)}</strong>
            <span class="cat-hint">${escapeHtml(cat.hint)}</span>
          </a></li>`
    )
    .join("\n          ");

  const dealsHtml = getDealCards(lang)
    .map((deal) => renderProductCard(deal, "prod-card deal-card"))
    .join("\n        ");

  const stepsHtml = getHowTo(lang).steps
    .map(
      (step, idx) => `<li class="step">
          <span class="step-num" aria-hidden="true">${idx + 1}</span>
          <h3>${escapeHtml(step.name)}</h3>
          <p>${escapeHtml(step.text)}</p>
        </li>`
    )
    .join("\n        ");

  const trustItems = de
    ? [
        { emoji: "⚖️", t: "Neutral", d: "Kein Shop kann sich eine bessere Platzierung kaufen." },
        { emoji: "🛒", t: "Du bestellst selbst", d: "Du prüfst den Warenkorb und bezahlst direkt im Shop." },
        { emoji: "🔒", t: "Keine Zahlungsdaten", d: "ShopCart sieht weder Karte noch Konto." },
        { emoji: "🇪🇺", t: "Gehostet in der EU", d: "Der Dienst läuft in einem Rechenzentrum in der EU." }
      ]
    : [
        { emoji: "⚖️", t: "Neutral", d: "No store can pay for a better spot." },
        { emoji: "🛒", t: "You place the order", d: "You review the cart and pay in the store yourself." },
        { emoji: "🔒", t: "No payment data", d: "ShopCart never sees your card or account." },
        { emoji: "🇪🇺", t: "Hosted in the EU", d: "The service runs in an EU data center." }
      ];
  const trustHtml = trustItems
    .map(
      (item) => `<li class="trust-item">
          <span class="trust-emoji" aria-hidden="true">${item.emoji}</span>
          <h3>${escapeHtml(item.t)}</h3>
          <p>${escapeHtml(item.d)}</p>
        </li>`
    )
    .join("\n        ");

  const faqHtml = faq
    .map(
      (item, idx) => `<details class="faq-item"${idx === 0 ? " open" : ""}>
          <summary>${escapeHtml(item.q)}</summary>
          <p>${escapeHtml(item.a)}</p>
        </details>`
    )
    .join("\n        ");

  const navItems = de
    ? [
        ["#kategorien", "Entdecken"],
        ["#deals", "Deals"],
        ["#so-gehts", "So geht’s"],
        ["#faq", "Fragen"]
      ]
    : [
        ["#kategorien", "Browse"],
        ["#deals", "Deals"],
        ["#so-gehts", "How it works"],
        ["#faq", "FAQ"]
      ];

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="theme-color" content="#f4fbf8">
${renderFaviconHeadLinks()}
<title>${escapeHtml(title)}</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${escapeHtml(pageUrl)}">
<link rel="alternate" hreflang="de" href="${escapeHtml(`${origin}/?lang=de`)}">
<link rel="alternate" hreflang="en" href="${escapeHtml(`${origin}/?lang=en`)}">
<link rel="alternate" hreflang="x-default" href="${escapeHtml(`${origin}/`)}">
<link rel="alternate" type="text/plain" title="llms.txt" href="${escapeHtml(`${origin}/llms.txt`)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="ShopCart">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${escapeHtml(pageUrl)}">
<meta property="og:image" content="${escapeHtml(`${origin}/icon-512.png`)}">
<meta property="og:locale" content="${de ? "de_DE" : "en_US"}">
<meta name="twitter:card" content="summary">
<link rel="stylesheet" href="/assets/home.css?v=${assetVersion}">
<script defer src="/assets/hero-flow.js?v=${assetVersion}"></script>
${renderAnalyticsHead(config, { lang, pageType: "landing", promoActive })}
<script type="application/ld+json">${serializeJsonLd(buildJsonLd(config, lang))}</script>
</head>
<body class="home">
<a class="skip-link" href="#main">${de ? "Direkt zum Inhalt" : "Skip to content"}</a>

<header class="site-header">
  <div class="wrap header-row">
    <a class="logo" href="/?lang=${lang}" aria-label="ShopCart ${de ? "Startseite" : "home"}">
      ${renderSparkCartSvg({ size: 34, className: "logo-mark" })}
      <span>Shop<span class="brand-accent">Cart</span></span>
    </a>
    <nav class="main-nav" aria-label="${de ? "Hauptnavigation" : "Main navigation"}">
      <ul>
        ${navItems.map(([href, label]) => `<li><a href="${href}">${label}</a></li>`).join("\n        ")}
      </ul>
    </nav>
    <div class="header-actions">
      <a class="lang-switch" href="/?lang=${otherLang}" hreflang="${otherLang}" lang="${otherLang}" aria-label="${de ? "Switch to English" : "Auf Deutsch wechseln"}">${otherLang.toUpperCase()}</a>
      ${claudeCta("hero", de ? "Ausprobieren" : "Try it", "btn btn-primary btn-small header-cta")}
    </div>
  </div>
</header>

<main id="main">
  <!-- Hero: shop window -->
  <section id="top" class="hero">
    <div class="wrap hero-grid">
      <div class="hero-copy">
        <p class="kicker"><span aria-hidden="true">🛍️</span> ${de ? "Dein Einkaufshelfer im Chat" : "Your shopping helper in chat"}</p>
        <h1>${de ? "Gute Preise finden, <span>ohne Tab-Chaos.</span>" : "Find great prices, <span>skip the tab chaos.</span>"}</h1>
        <p class="lead">${
          de
            ? "Sag deiner KI, was du willst. Sie vergleicht Shops, zeigt Deals und Gebrauchtes und packt dir den Warenkorb."
            : "Tell your AI what you want. It compares stores, finds deals and secondhand options, and fills your cart."
        }</p>
        <div class="cta-row">
          ${claudeCta("hero", de ? "In Claude ausprobieren" : "Try it in Claude", "btn btn-primary")}
          <a class="btn btn-ghost" href="#so-gehts">ChatGPT / Gemini</a>
        </div>
        <p class="free-line">${
          de
            ? `<strong>Gratis: ${freeLimit} Abfragen pro Tag</strong> · Du bezahlst immer selbst im Shop`
            : `<strong>Free: ${freeLimit} lookups a day</strong> · You always pay in the store yourself`
        }</p>
        ${
          promoActive
            ? `<p class="promo-hint"><a href="/billing?lang=${lang}">${
                de ? `Pro bis ${escapeHtml(promoEnd)} gratis mit Code BLACKFRIDAY` : `Pro free until ${escapeHtml(promoEnd)} with code BLACKFRIDAY`
              }</a></p>`
            : ""
        }
      </div>
      <div class="showcase" role="group" aria-label="${de ? "Beispiel: Ergebnisse deiner KI" : "Example: what your AI finds"}">
        ${showcaseHtml}
        <div class="cart-ready"><strong><span aria-hidden="true">🛒</span> ${de ? "Warenkorb-Link fertig" : "Cart link ready"}</strong><span>${de ? "Prüfen und im Shop bezahlen" : "Check it and pay in the store"}</span></div>
        <p class="example-note">${de ? "Beispiele mit frei gewählten Preisen" : "Examples with made-up prices"}</p>
      </div>
    </div>
  </section>

  <!-- Example questions -->
  <section id="fragen-beispiele" class="section section-chips" aria-labelledby="chips-title">
    <div class="wrap">
      <h2 id="chips-title" class="section-title">${de ? "Frag einfach drauflos" : "Just ask"}</h2>
      <p class="section-sub">${
        de
          ? "Tipp auf eine Frage. Sie öffnet sich fertig formuliert in Claude."
          : "Tap a question. It opens in Claude, ready to send."
      }</p>
      <ul class="chip-list">
          ${chipsHtml}
      </ul>
    </div>
  </section>

  <!-- Categories -->
  <section id="kategorien" class="section" aria-labelledby="cat-title">
    <div class="wrap">
      <h2 id="cat-title" class="section-title">${de ? "Was suchst du heute?" : "What are you shopping for?"}</h2>
      <ul class="cat-grid">
          ${categoriesHtml}
      </ul>
    </div>
  </section>

  <!-- Deals -->
  <section id="deals" class="section section-tint" aria-labelledby="deals-title">
    <div class="wrap">
      <div class="section-head-row">
        <h2 id="deals-title" class="section-title">${de ? "So sehen Deals im Chat aus" : "What deals look like in chat"}</h2>
        <span class="example-pill">${exampleLabel}</span>
      </div>
      <div class="deal-grid">
        ${dealsHtml}
      </div>

      <div class="compare" aria-labelledby="compare-title">
        <div class="compare-copy">
          <h3 id="compare-title">${de ? "Neu oder gebraucht?" : "New or secondhand?"}</h3>
          <p>${
            de
              ? "Deine KI zeigt dir beides nebeneinander. Du entscheidest, was sich lohnt."
              : "Your AI shows you both side by side. You decide what’s worth it."
          }</p>
        </div>
        <div class="compare-pair">
          <div class="compare-item">
            <span class="compare-emoji" role="img" aria-label="${de ? "Laptop, neu" : "Laptop, new"}">💻</span>
            <span class="compare-label">${de ? "Neu" : "New"}</span>
            <strong>${de ? "899 €" : "€899"}</strong>
          </div>
          <div class="compare-item compare-item-win">
            <span class="compare-emoji" role="img" aria-label="${de ? "Laptop, refurbished" : "Laptop, refurbished"}">💻</span>
            <span class="compare-label">Refurbished</span>
            <strong>${de ? "649 €" : "€649"}</strong>
          </div>
        </div>
        <p class="example-note">${exampleLabel}</p>
      </div>
    </div>
  </section>

  <!-- How it works + connect -->
  <section id="so-gehts" class="section" aria-labelledby="how-title">
    <div class="wrap">
      <h2 id="how-title" class="section-title">${de ? "So geht’s" : "How it works"}</h2>
      <ol class="steps">
        ${stepsHtml}
      </ol>
      <div class="connect-wrap">
        <h3 class="connect-title">${de ? "Mit deiner KI verbinden" : "Connect your AI"}</h3>
        <p class="connect-sub">${
          de
            ? `Claude geht mit einem Klick. Für ChatGPT, Gemini und andere KI-Apps kopierst du eine Adresse. <a href="${guidesHref}">Schritt-für-Schritt-Anleitungen</a>`
            : `Claude takes one click. For ChatGPT, Gemini, and other AI apps you copy one address. <a href="${guidesHref}">Step-by-step guides</a>`
        }</p>
        ${renderConnectSwitcher(config, lang, "hero")}
      </div>
    </div>
  </section>

  <!-- Trust -->
  <section id="vertrauen" class="section section-tint" aria-labelledby="trust-title">
    <div class="wrap">
      <h2 id="trust-title" class="section-title">${de ? "Darauf kannst du dich verlassen" : "What you can count on"}</h2>
      <ul class="trust-grid">
        ${trustHtml}
      </ul>
    </div>
  </section>

  <!-- Pricing -->
  <section id="pricing" class="section" aria-labelledby="pricing-title">
    <div class="wrap">
      <h2 id="pricing-title" class="section-title">${de ? "Kostenlos starten" : "Start for free"}</h2>
      <p class="section-sub">${
        de
          ? "Eine Abfrage ist ein Schritt deiner KI, zum Beispiel eine Suche oder eine Größenprüfung. Ein Warenkorb braucht meist nur wenige davon."
          : "A lookup is one step your AI takes, like a search or a size check. A cart usually needs only a few."
      }</p>
      <div class="price-grid">
        <article class="price-card">
          <h3>${de ? "Kostenlos" : "Free"}</h3>
          <p class="price">${de ? "0 €" : "€0"} <span>/ ${de ? "Monat" : "month"}</span></p>
          <ul>
            <li>${de ? `${freeLimit} Abfragen pro Tag` : `${freeLimit} lookups a day`}</li>
            <li>${de ? "Für Claude, ChatGPT, Google Gemini und andere KI-Apps" : "For Claude, ChatGPT, Google Gemini, and other AI apps"}</li>
            <li>${de ? "Keine Kreditkarte nötig" : "No credit card needed"}</li>
          </ul>
          <a class="btn btn-ghost w-full" href="#start">${de ? "Kostenlos starten" : "Start free"}</a>
        </article>
        <article class="price-card price-card-pro">
          ${
            promoActive
              ? `<p class="promo-pill">${de ? `0 € bis ${escapeHtml(promoEnd)} · Code BLACKFRIDAY` : `€0 until ${escapeHtml(promoEnd)} · Code BLACKFRIDAY`}</p>`
              : ""
          }
          <h3>Pro</h3>
          <p class="price">${promoActive ? `<del>${de ? "9 €" : "€9"}</del> ` : ""}${promoActive ? (de ? "0 €" : "€0") : de ? "9 €" : "€9"} <span>/ ${
            promoActive ? (de ? `bis ${escapeHtml(promoEndShort)}` : `until ${escapeHtml(promoEndShort)}`) : de ? "Monat" : "month"
          }</span></p>
          ${promoActive ? `<p class="price-note">${de ? "Danach 9 €/Monat · jederzeit kündbar" : "Then €9/month · cancel anytime"}</p>` : ""}
          <ul>
            <li>${de ? `${config.proDailyLimit} Abfragen pro Tag` : `${config.proDailyLimit} lookups a day`}</li>
            <li>${de ? "Für Geschenke-Marathons und große Preisvergleiche" : "For gift marathons and big price comparisons"}</li>
            <li>${de ? "Monatlich kündbar, sichere Zahlung über Stripe" : "Cancel monthly, secure payment via Stripe"}</li>
          </ul>
          <a class="btn btn-primary w-full" href="/billing?lang=${lang}">${
            promoActive ? (de ? "Pro jetzt kostenlos sichern" : "Claim free Pro") : de ? "Auf Pro upgraden" : "Upgrade to Pro"
          }</a>
        </article>
      </div>
    </div>
  </section>

  <!-- FAQ (in sync with FAQPage JSON-LD) -->
  <section id="faq" class="section section-tint" aria-labelledby="faq-title">
    <div class="wrap wrap-narrow">
      <h2 id="faq-title" class="section-title">${de ? "Fragen und Antworten" : "Questions and answers"}</h2>
      <div class="faq-list">
        ${faqHtml}
      </div>
    </div>
  </section>

  <!-- Final CTA -->
  <section class="section">
    <div class="wrap">
      <div class="final-cta">
        <h2>${de ? "Bereit für den nächsten Einkauf?" : "Ready for your next shopping trip?"}</h2>
        <p>${de ? `Gratis starten, ${freeLimit} Abfragen pro Tag.` : `Start free with ${freeLimit} lookups a day.`}</p>
        <div class="cta-row cta-row-center">
          ${claudeCta("hero", de ? "In Claude ausprobieren" : "Try it in Claude", "btn btn-light")}
          <a class="btn btn-outline-light" href="#start">ChatGPT / Gemini</a>
        </div>
      </div>
    </div>
  </section>
</main>

<footer class="site-footer">
  <div class="wrap foot-grid">
    <div class="foot-brand">
      <a class="logo" href="/?lang=${lang}">${renderSparkCartSvg({ size: 28, className: "logo-mark" })}<span>Shop<span class="brand-accent">Cart</span></span></a>
      <p>${de ? "Ein Projekt von" : "A project by"} <a href="https://wals.pro" target="_blank" rel="noopener noreferrer">wals.pro</a></p>
    </div>
    <nav class="foot-col" aria-label="${de ? "Für Shops und Technik" : "For stores and tech"}">
      <h2>${de ? "Für Shops &amp; Technik" : "For stores &amp; tech"}</h2>
      <ul>
        <li><a href="${de ? "/check" : "/en/check"}">${de ? "Shop prüfen" : "Check store"}</a></li>
        <li><a href="${de ? "/for-merchants" : "/en/for-merchants"}">${de ? "Für Shops" : "For merchants"}</a></li>
        <li><a href="${escapeHtml(config.repoUrl)}" target="_blank" rel="noopener noreferrer">${de ? "Für Entwickler (GitHub)" : "For developers (GitHub)"}</a></li>
        <li><a href="${guidesHref}">${de ? "Anleitungen &amp; Ratgeber" : "Guides"}</a></li>
        <li><a href="/llms.txt">llms.txt</a></li>
      </ul>
    </nav>
    <nav class="foot-col" aria-label="${de ? "Konto und Rechtliches" : "Account and legal"}">
      <h2>${de ? "Konto &amp; Rechtliches" : "Account &amp; legal"}</h2>
      <ul>
        <li><a href="/billing?lang=${lang}">${de ? "Konto &amp; Abo" : "Account &amp; billing"}</a></li>
        <li><a href="/privacy?lang=${lang}">${de ? "Datenschutz" : "Privacy"}</a></li>
        <li><a href="/terms?lang=${lang}">${de ? "Nutzungsbedingungen" : "Terms"}</a></li>
        <li><a href="https://wals.pro/policies/legal-notice" target="_blank" rel="noopener noreferrer">${de ? "Impressum" : "Legal notice"}</a></li>
        <li><a href="/.well-known/security.txt">security.txt</a></li>
        ${cookieLink ? `<li>${cookieLink}</li>` : ""}
      </ul>
    </nav>
  </div>
  <div class="wrap">
    <p class="disclaimer">${
      de
        ? `${escapeHtml(getTrademarkDisclaimer("de"))} Alle Produkte und Preise auf dieser Seite sind Beispiele mit frei gewählten Preisen, keine echten Angebote. In Antworten genannte Shops und Marken dienen nur als Beispiele; es besteht keine Partnerschaft. Preise und Verfügbarkeit können sich ändern.`
        : `${escapeHtml(getTrademarkDisclaimer("en"))} All products and prices on this page are examples with made-up prices, not real offers. Stores and brands mentioned in answers are examples only; no partnership exists. Prices and availability may change.`
    }</p>
  </div>
</footer>
${renderConsentBanner(config, lang)}
</body>
</html>`;
}
