import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { MemoryStore } from "../src/store/memory.js";
import { escapeHtml } from "../src/auth/pages.js";
import {
  buildAiLinks,
  buildInstallLinks,
  buildStartPrompt,
  encodePrompt,
  getFaq,
  getHowTo,
  getWishes
} from "../src/web/content.js";
import { getSimScenarios, HERO_VIDEO_ASSETS, resolveDemoMedia } from "../src/web/landing.js";
import {
  AMAZON_MARKETPLACES,
  PLATFORM_NAMES,
  getComfortFeatures,
  getPlatformRows,
  renderPlatformMatrixMarkdown
} from "../src/web/platforms.js";

function makeLandingApp(extraEnv: Record<string, string> = {}) {
  const config = loadConfig({
    APP_ORIGIN: "https://shopcart.wals.pro",
    STORAGE_BACKEND: "memory",
    SESSION_SECRET: "test-session-secret-0123456789abcdef",
    PROMO_FREE_PRO_UNTIL: "2026-12-06T23:59:59+01:00",
    ...extraEnv
  });
  return { config, app: createApp({ config, store: new MemoryStore() }) };
}


// The Black Friday promo window (PROMO_FREE_PRO_UNTIL 2026-12-06) is in the past now; promo-path
// assertions pin only Date (not timers) inside the window so they stay deterministic.
async function atPromoTime<T>(fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T12:00:00+01:00"));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

describe("Landing page, static assets, CSP & demo video embeds", () => {
  it("serves the light consumer home page (DE & EN) with strict CSP, home.css, analytics hooks and kept meta", async () => {
    const { app } = makeLandingApp();

    const de = await request(app).get("/").expect(200);
    expect(de.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(de.headers["content-security-policy"]).toContain("style-src 'self'");
    expect(de.text).toContain('href="/assets/home.css');
    expect(de.text).not.toContain('href="/assets/landing.css');
    expect(de.text).toContain('src="/assets/hero-flow.js');
    expect(de.text).toContain('<meta name="color-scheme" content="light">');
    // Strict CSP: the only script without src is the JSON-LD data block; no inline styles or handlers
    const inlineScripts = de.text.match(/<script(?![^>]*\bsrc=)[^>]*>/gi) ?? [];
    expect(inlineScripts).toEqual(['<script type="application/ld+json">']);
    expect(de.text).not.toMatch(/<style[\s>]/i);
    expect(de.text).not.toMatch(/\sstyle="/i);
    expect(de.text).not.toMatch(/\son[a-z]+="/i);

    // Title, meta, hreflang and llms.txt stay unchanged
    expect(de.text).toContain("<title>ShopCart – KI Shopping Assistent für Claude, ChatGPT &amp; Gemini</title>");
    expect(de.text).toContain('<link rel="alternate" hreflang="de" href="https://shopcart.wals.pro/">');
    expect(de.text).toContain('<link rel="alternate" hreflang="en" href="https://shopcart.wals.pro/en">');
    expect(de.text).toContain('<link rel="alternate" hreflang="x-default" href="https://shopcart.wals.pro/">');
    expect(de.text).toContain('title="llms.txt" href="https://shopcart.wals.pro/llms.txt"');
    expect(de.text).toContain("/.well-known/security.txt");
    expect(de.text).toContain("/privacy");
    expect(de.text).toContain("/terms");

    const en = await request(app).get("/en").expect(200);
    expect(en.text).toContain("<title>ShopCart – AI Shopping Assistant for Claude, ChatGPT &amp; Gemini</title>");
    expect(en.text).toContain(
      "Independent open-source tool by wals.pro, not affiliated with or endorsed by Shopify, WooCommerce (Automattic), Amazon, BigCommerce, Shopware, or Adobe (Magento)."
    );
    expect(de.text).toContain(
      "Unabhängiges Open-Source-Tool von wals.pro, nicht verbunden mit oder unterstützt von Shopify, WooCommerce (Automattic), Amazon, BigCommerce, Shopware oder Adobe (Magento)."
    );

    for (const html of [de.text, en.text]) {
      // Analytics hooks: 1-click Claude CTA in hero/header/final band plus the connect switcher
      expect(html.match(/data-track-event="connect_ai_click" data-track-client="claude" data-track-location="hero"/g)!.length).toBeGreaterThanOrEqual(4);
      expect(html).toContain('href="https://claude.ai/directory/shopcart-mcp"');
      expect(html).toContain('data-track-event="setup_tab_select"');
      expect(html).toContain('data-track-event="copy_setup_snippet"');
      expect(html).toContain('data-track-event="download_mcpb" data-track-source="hero"');
      expect(html).not.toMatch(/community tool for Shopify|Community-Tool für Shopify|only Shopify|nur Shopify-Shops/i);
      expect(html).not.toContain("walspro-mark");
      expect(html).not.toMatch(/Wals\.pro|WALS\.PRO/);
      expect(html).not.toMatch(/odoo/i);
    }

    const css = await request(app).get("/assets/home.css").expect(200);
    expect(css.headers["content-type"]).toContain("text/css");
    expect(css.headers["x-content-type-options"]).toBe("nosniff");
    expect(css.text).toContain("prefers-reduced-motion");

    // Shared corporate design (tokens, focus ring, header/footer) comes from site.css
    for (const page of [de, en]) {
      expect(page.text).toMatch(/<link rel="stylesheet" href="\/assets\/site\.css\?v=[^"]+">\s*<link rel="stylesheet" href="\/assets\/home\.css/);
    }
    const siteCss = await request(app).get("/assets/site.css").expect(200);
    expect(siteCss.headers["content-type"]).toContain("text/css");
    expect(siteCss.headers["x-content-type-options"]).toBe("nosniff");
    expect(siteCss.text).toContain(":focus-visible");
    expect(siteCss.text).toContain("color-scheme: light");

    // legacy landing.css is still served (no page links it since /check moved to site.css)
    const legacyCss = await request(app).get("/assets/landing.css").expect(200);
    expect(legacyCss.text).toContain("--walspro-accent: #ff1f4d");

    const js = await request(app).get("/assets/hero-flow.js").expect(200);
    expect(js.headers["content-type"]).toContain("application/javascript");
    expect(js.headers["x-content-type-options"]).toBe("nosniff");
    expect(js.text).not.toContain("window.prompt");

    const logo = await request(app).get("/logo.svg").expect(200);
    const logoText = Buffer.isBuffer(logo.body) ? logo.body.toString("utf8") : String(logo.text ?? "");
    expect(logoText).toContain('fill="#FF1F4D"');

    const billing = await request(app).get("/billing?lang=de").expect(200);
    expect(billing.text).toContain("--walspro-accent: var(--teal);");
    expect(billing.text).toContain('class="sh-footer"');
  });

  it("is a B2C shop window: shared 5-item nav, product showcase, example chips, categories, deals, steps, trust; no B2B content in main", () =>
    atPromoTime(async () => {
    const { app } = makeLandingApp();

    const de = await request(app).get("/").expect(200);
    expect(de.headers["content-language"]).toBe("de");
    expect(de.text).toContain("Gute Preise finden, <span>ohne Tab-Chaos.</span>");
    expect(de.text).toContain("Sag deiner KI, was du willst.");
    expect(de.text).toContain("Gratis: 20 Abfragen pro Tag");
    expect(de.text).toContain("Warenkorb-Link fertig");
    expect(de.text).toContain("Beispiele mit frei gewählten Preisen");
    expect(de.text).toContain("Beispiel · Preise frei gewählt");
    expect(de.text).toContain("Neu oder gebraucht?");

    const order = [
      'class="sh-header"',
      'id="top"',
      'id="fragen-beispiele"',
      'id="kategorien"',
      'id="deals"',
      'id="so-gehts"',
      'id="vertrauen"',
      'id="pricing"',
      'id="faq"',
      "<footer"
    ].map((marker) => de.text.indexOf(marker));
    expect(order.every((pos) => pos > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);

    // No promo bar; the promo is only a small hint below the free-tier line
    expect(de.text).not.toContain('class="promo-bar"');
    const hero = de.text.slice(de.text.indexOf('id="top"'), de.text.indexOf('id="fragen-beispiele"'));
    expect(hero.indexOf('class="promo-hint"')).toBeGreaterThan(hero.indexOf('class="free-line"'));
    expect(hero).toContain("BLACKFRIDAY");

    // One main navigation for all pages (Item 1116): 5 items, section anchors point to the home page,
    // Shop-Check and the merchant area are visible from the start page.
    const header = de.text.slice(de.text.indexOf('class="sh-header"'), de.text.indexOf("</header>"));
    const nav = header.slice(header.indexOf("<nav"), header.indexOf("</nav>"));
    expect(nav.match(/<li[ >]/g)).toHaveLength(5);
    expect(nav).toContain('href="/#kategorien">Entdecken</a>');
    expect(nav).toContain('href="/#deals">Deals</a>');
    expect(nav).toContain('href="/guides">Ratgeber</a>');
    expect(nav).toContain('href="/check">Shop prüfen</a>');
    expect(nav).toContain('<li class="sh-nav-merchant"><a href="/for-merchants">Für Shops</a>');
    expect(header).toContain('class="sh-logo" href="/" aria-current="page"');
    const main = de.text.slice(de.text.indexOf('id="main"'), de.text.indexOf("<footer"));
    for (const b2b of ['href="/check"', 'href="/for-merchants"', "Für Entwickler", "Für Shops"]) {
      expect(main).not.toContain(b2b);
    }
    // ... but they remain reachable from the footer
    const footer = de.text.slice(de.text.indexOf("<footer"));
    expect(footer).toContain('href="/check">Shop prüfen</a>');
    expect(footer).toContain('href="/for-merchants">Für Shops</a>');
    expect(footer).toContain("Für Entwickler");
    expect(footer).toContain('href="/guides"');
    expect(footer).toContain('href="/llms.txt"');
    await request(app).get("/check").expect(200);
    await request(app).get("/for-merchants").expect(200);

    // Emoji products carry accessible names; struck-through prices carry aria text
    expect(hero).toContain('<span role="img" aria-label="Kopfhörer">🎧</span>');
    expect(hero).toContain('<del class="tag-was" aria-label="vorher 219 €">219 €</del>');

    // Example chips lead into the connect flow (Claude with prefilled prompt) and are tracked
    const chips = de.text.slice(de.text.indexOf('id="fragen-beispiele"'), de.text.indexOf('id="kategorien"'));
    const chipIds = [...chips.matchAll(/data-track-prompt-id="([^"]+)"/g)].map((m) => m[1]);
    expect(chipIds.length).toBeGreaterThanOrEqual(5);
    for (const id of chipIds) expect(id).toMatch(/^chip_[a-z0-9_-]+_claude$/);
    expect(chips).toContain('data-track-event="try_prompt_click"');
    expect(chips).toContain('href="https://claude.ai/new?q=');
    expect(chips).toContain("Handy gebraucht oder neu?");

    const cats = de.text.slice(de.text.indexOf('id="kategorien"'), de.text.indexOf('id="deals"'));
    expect(cats.match(/data-track-prompt-id="category_[a-z]+_claude"/g)).toHaveLength(6);

    // Outbound prompt links send no referrer (run-68 hardening), like every other external link
    for (const section of [chips, cats]) {
      const anchors = section.match(/<a [^>]*target="_blank"[^>]*>/g) ?? [];
      expect(anchors.length).toBeGreaterThan(0);
      for (const a of anchors) expect(a).toContain('rel="noopener noreferrer"');
    }

    // ChatGPT / Gemini path lands on the connect switcher in "So geht’s"
    expect(hero).toContain('href="#so-gehts">ChatGPT / Gemini</a>');
    const how = de.text.slice(de.text.indexOf('id="so-gehts"'), de.text.indexOf('id="vertrauen"'));
    expect(how).toContain('id="start"');
    expect(how).toContain("data-connect-switcher");

    const en = await request(app).get("/en").expect(200);
    expect(en.headers["content-language"]).toBe("en");
    expect(en.text).toContain("Find great prices, <span>skip the tab chaos.</span>");
    expect(en.text).toContain("Free: 20 lookups a day");
    expect(en.text).toContain("Cart link ready");
    expect(en.text).toContain("Examples with made-up prices");
    const enNav = en.text.slice(en.text.indexOf('<nav class="sh-nav"'), en.text.indexOf("</nav>"));
    expect(enNav.match(/<li[ >]/g)).toHaveLength(5);
    expect(enNav).toContain('href="/en#kategorien">Browse</a>');
    expect(enNav).toContain('href="/en/check">Check store</a>');
    expect(enNav).toContain('href="/en/for-merchants">For merchants</a>');

    // Without an active promo there is no promo hint at all
    const { app: noPromo } = makeLandingApp({ PROMO_FREE_PRO_UNTIL: "2020-01-01T00:00:00Z" });
    const plain = await request(noPromo).get("/").expect(200);
    expect(plain.text).not.toContain("BLACKFRIDAY");
    expect(plain.text).not.toContain('class="promo-hint"');
    }));

  it("renders the streamlined 4-tab Connect client switcher (Claude default, ChatGPT, Cursor/CLI, Other MCP) in DE & EN with strict CSP and WAI-ARIA", async () => {
    const { app, config } = makeLandingApp();
    const expectedDe = buildStartPrompt(config, "de");
    expect(expectedDe).toContain("Verbinde ShopCart (https://shopcart.wals.pro/mcp) für mich");
    expect(expectedDe).toContain("https://shopcart.wals.pro/llms.txt");
    expect(expectedDe).toContain("Wunsch-Shop");

    const de = await request(app).get("/").expect(200);
    const en = await request(app).get("/en").expect(200);
    const enQuery = await request(app).get("/en").expect(200);
    expect(en.text).toBe(enQuery.text);

    // /en/guides overview route resolves cleanly for the EN "Other MCP clients" link
    await request(app).get("/en/guides").expect(200);

    // One connect switcher in "So geht’s"
    expect(de.text.match(/data-connect-switcher/g)).toHaveLength(1);
    expect(en.text.match(/data-connect-switcher/g)).toHaveLength(1);

    // Verify 4 accessible tabs per switcher, Claude active by default (SSR-visible), others hidden="until-found"
    for (const { html, lang } of [
      { html: de.text, lang: "de" as const },
      { html: en.text, lang: "en" as const }
    ]) {
      const heroStart = html.indexOf('id="start"');
      const heroEnd = html.indexOf('id="vertrauen"');
      const switcher = html.slice(heroStart, heroEnd);

      // 4 WAI-ARIA tabs with aria-controls & aria-selected
      expect(switcher.match(/role="tab"/g)).toHaveLength(4);
      expect(switcher.match(/role="tabpanel"/g)).toHaveLength(4);
      expect(switcher).toContain('role="tablist"');
      expect(switcher).toContain(
        'id="connect-hero-tab-claude" class="connect-tab" aria-selected="true" aria-controls="connect-hero-panel-claude" tabindex="0"'
      );
      expect(switcher).toContain(
        'id="connect-hero-tab-chatgpt" class="connect-tab" aria-selected="false" aria-controls="connect-hero-panel-chatgpt" tabindex="-1"'
      );
      expect(switcher).toContain(
        'id="connect-hero-tab-cli" class="connect-tab" aria-selected="false" aria-controls="connect-hero-panel-cli" tabindex="-1"'
      );
      expect(switcher).toContain(
        'id="connect-hero-tab-other" class="connect-tab" aria-selected="false" aria-controls="connect-hero-panel-other" tabindex="-1"'
      );

      // Default Claude panel is SSR-visible (not hidden), other 3 panels have hidden="until-found"
      expect(switcher).toContain(
        '<div role="tabpanel" id="connect-hero-panel-claude" aria-labelledby="connect-hero-tab-claude">'
      );
      expect(switcher.match(/hidden="until-found"/g)).toHaveLength(3);

      // Default Claude tab: 1 direct primary CTA to Claude Directory, free tier 20 calls/day, collapsed <details> for manual & .mcpb
      const claudePanel = switcher.slice(
        switcher.indexOf('id="connect-hero-panel-claude"'),
        switcher.indexOf('id="connect-hero-panel-chatgpt"')
      );
      expect(claudePanel).toContain('href="https://claude.ai/directory/shopcart-mcp"');
      expect(claudePanel).toContain('data-track-event="connect_ai_click" data-track-client="claude" data-track-location="hero"');
      expect(claudePanel.match(/class="btn-connect-primary"/g)).toHaveLength(1);
      expect(claudePanel).toContain("<details class=\"connect-details\">");
      expect(claudePanel).not.toContain("<details class=\"connect-details\" open");
      expect(claudePanel).toContain('href="/downloads/shopcart-mcp.mcpb" download');
      expect(claudePanel).toContain('data-track-event="download_mcpb" data-track-source="hero"');
      expect(claudePanel).toContain('data-copy-target="connect-hero-url-claude"');

      if (lang === "de") {
        expect(claudePanel).toContain("<span>In Claude verbinden</span>");
        expect(claudePanel).toMatch(/20(?:\s|&nbsp;)Calls\/Tag/);
        expect(claudePanel).toContain("Manuelle Einrichtung oder Claude Desktop (.mcpb)");
        expect(switcher).toContain("Andere MCP-Clients");
        expect(switcher).toContain('href="/guides"');
        expect(switcher).toContain('data-copied-label="Kopiert ✓"');
      } else {
        expect(claudePanel).toContain("<span>Connect in Claude</span>");
        expect(claudePanel).toMatch(/20(?:\s|&nbsp;)calls\/day/);
        expect(claudePanel).toContain("Manual setup or Claude Desktop (.mcpb)");
        expect(switcher).toContain("Other MCP clients");
        expect(switcher).toContain('href="/en/guides"');
        expect(switcher).toContain('data-copied-label="Copied ✓"');
      }

      // ChatGPT panel: endpoint + copy button + honest "In review" notice
      const chatgptPanel = switcher.slice(
        switcher.indexOf('id="connect-hero-panel-chatgpt"'),
        switcher.indexOf('id="connect-hero-panel-cli"')
      );
      expect(chatgptPanel).toContain('id="connect-hero-url-chatgpt">https://shopcart.wals.pro/mcp</code>');
      expect(chatgptPanel).toContain('data-copy-target="connect-hero-url-chatgpt"');
      expect(chatgptPanel).toContain("In review");

      // Cursor / Claude Code / CLI panel: compact npx command + copy button + claude mcp add + Cursor link
      const cliPanel = switcher.slice(
        switcher.indexOf('id="connect-hero-panel-cli"'),
        switcher.indexOf('id="connect-hero-panel-other"')
      );
      expect(cliPanel).toContain('id="connect-hero-cmd-cli">npx -y shopcart-mcp</code>');
      expect(cliPanel).toContain('data-copy-target="connect-hero-cmd-cli"');
      expect(cliPanel).toContain("claude mcp add --transport http shopcart https://shopcart.wals.pro/mcp");

      // Other MCP clients panel: endpoint + copy button + guides link
      const otherPanel = switcher.slice(switcher.indexOf('id="connect-hero-panel-other"'));
      expect(otherPanel).toContain('id="connect-hero-url-other">https://shopcart.wals.pro/mcp</code>');
      expect(otherPanel).toContain('data-copy-target="connect-hero-url-other"');
      expect(otherPanel).toContain('role="status" aria-live="polite" data-copy-live');

      // Zero inline scripts, inline styles, or inline handlers
      expect(switcher).not.toMatch(/<script| style="| on[a-z]+="/i);
    }

    // Helper functions and start-prompt links remain intact for Use Cases section
    const encoded = encodePrompt(expectedDe);
    expect(encoded).not.toMatch(/['()"<>&\s]/);
    const deWishes = getWishes("de");
    expect(deWishes.map((w) => w.label)).toEqual([
      "SNOCKS Socken-Bundle",
      "KERNenergie Adventskalender",
      "PURELEI Geschenk unter 50 €",
      "Eigener Wunsch-Shop"
    ]);
    expect(buildAiLinks(buildStartPrompt(config, "de", deWishes[0]!.tail)).claude).toMatch(
      /^https:\/\/claude\.ai\/new\?q=Verbinde%20ShopCart%20%28https%3A%2F%2Fshopcart\.wals\.pro%2Fmcp%29/
    );
    expect(getWishes("en").map((w) => w.label)).toEqual([
      "Allbirds sneakers",
      "Holiday gift under $50",
      "SNOCKS bundle",
      "My own store"
    ]);

    // Native 1-click install deeplinks
    const install = buildInstallLinks(config);
    expect(install.cursor).toMatch(/^cursor:\/\/anysphere\.cursor-deeplink\/mcp\/install\?name=shopcart&config=[A-Za-z0-9%]+$/);
    const cursorConfig = decodeURIComponent(install.cursor.split("config=")[1]!);
    expect(JSON.parse(Buffer.from(cursorConfig, "base64").toString("utf8"))).toEqual({
      url: "https://shopcart.wals.pro/mcp"
    });
    expect(install.vscode.startsWith("vscode:mcp/install?")).toBe(true);
    expect(JSON.parse(decodeURIComponent(install.vscode.slice("vscode:mcp/install?".length)))).toEqual({
      name: "shopcart",
      type: "http",
      url: "https://shopcart.wals.pro/mcp"
    });
    // Claude Desktop extension (.mcpb): inside the collapsed <details> of the connect switcher
    expect(en.text.match(/href="\/downloads\/shopcart-mcp\.mcpb" download/g)).toHaveLength(1);
    await request(app).get("/downloads/shopcart-mcp.mcpb").expect(200);
  });

  it("keeps the honest platform capability data and comfort features; the consumer home page stays free of the matrix and tool jargon (DE + EN)", async () => {
    const { app } = makeLandingApp();
    for (const lang of ["de", "en"] as const) {
      const res = await request(app).get(lang === "en" ? "/en" : "/").expect(200);
      const html = res.text;

      // Item 965: the platform matrix and tool names live in llms.txt / guides, not on the consumer home page
      expect(html).not.toContain('class="matrix-row"');
      expect(html).not.toMatch(/inspect_store|create_cart_link|search_products/);
      const rows = getPlatformRows(lang);
      expect(rows.map((row) => row.id)).toEqual([
        "shopify",
        "woocommerce",
        "bigcommerce",
        "amazon",
        "shopware",
        "magento",
        "secondhand",
        "universal"
      ]);
      // Honest handoff levels: only Shopify and Amazon get one link for the whole cart
      expect(rows.filter((row) => row.handoffLevel === "cart").map((row) => row.id)).toEqual(["shopify"]);
      expect(rows.filter((row) => row.handoffLevel === "amazon").map((row) => row.id)).toEqual(["amazon"]);
      expect(rows.filter((row) => row.handoffLevel === "sequence").map((row) => row.id)).toEqual([
        "woocommerce",
        "bigcommerce"
      ]);
      expect(rows.filter((row) => row.handoffLevel === "product").map((row) => row.id)).toEqual([
        "shopware",
        "magento",
        "universal"
      ]);
      expect(rows.filter((row) => row.handoffLevel === "search").map((row) => row.id)).toEqual([
        "secondhand"
      ]);
      expect(AMAZON_MARKETPLACES.split(", ")).toHaveLength(10);

      const features = getComfortFeatures(lang);
      expect(features.map((f) => f.id)).toEqual(["policies", "deals", "connect", "desktop", "login", "readonly"]);
      // Team-Direktive 8 & brand spelling
      expect(html).not.toMatch(/DataForSEO|Suchvolumen|search volume/i);
      expect(html).not.toMatch(/Wals\.pro|WALS\.PRO/);
    }

    const md = renderPlatformMatrixMarkdown("en");
    for (const name of PLATFORM_NAMES) expect(md).toContain(name);
    expect(md).toContain(AMAZON_MARKETPLACES);
    expect(md.split("\n").filter((line) => line.startsWith("| ")).length).toBe(10); // header + separator + 8 platform rows
  });

  it("embeds Schema.org JSON-LD (SoftwareApplication, FAQPage, HowTo) in sync with the visible FAQ and steps", async () => {
    const { app, config } = makeLandingApp();

    for (const lang of ["de", "en"] as const) {
      const res = await request(app).get(lang === "en" ? "/en" : "/").expect(200);
      const match = res.text.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      expect(match).not.toBeNull();
      const data = JSON.parse(match![1]!) as { "@context": string; "@graph": Array<Record<string, any>> };
      expect(data["@context"]).toBe("https://schema.org");
      const byType = (type: string) => data["@graph"].find((node) => node["@type"] === type);

      const app_ = byType("SoftwareApplication")!;
      expect(app_.name).toBe("ShopCart");
      expect(app_.url).toBe(`https://shopcart.wals.pro${lang === "en" ? "/en" : "/"}`);
      expect(JSON.stringify(app_.offers)).toContain('"price":"0"');
      expect(app_.inLanguage).toBe(lang);

      const faqPage = byType("FAQPage")!;
      const faq = getFaq(config, lang);
      expect(faq).toHaveLength(9);
      expect(faqPage.mainEntity).toHaveLength(9);
      expect(
        faq.some((item) =>
          lang === "de"
            ? item.q === "Funktioniert ShopCart MCP mit Google Gemini?"
            : item.q === "Does ShopCart MCP work with Google Gemini?"
        )
      ).toBe(true);
      // SoftwareApplication lists every connected platform and the comfort features
      for (const row of getPlatformRows(lang)) {
        expect(app_.featureList.some((f: string) => f.startsWith(`${row.name}:`))).toBe(true);
      }
      for (const feature of getComfortFeatures(lang)) {
        expect(app_.featureList).toContain(feature.title);
      }
      faq.forEach((item, idx) => {
        expect(faqPage.mainEntity[idx]["@type"]).toBe("Question");
        expect(faqPage.mainEntity[idx].name).toBe(item.q);
        expect(faqPage.mainEntity[idx].acceptedAnswer.text).toBe(item.a);
        // ...and the same question is visible in the accordion
        expect(res.text).toContain(`<summary>${escapeHtml(item.q)}</summary>`);
        expect(res.text).toContain(`<p>${escapeHtml(item.a)}</p>`);
      });

      const howTo = byType("HowTo")!;
      const how = getHowTo(lang);
      expect(howTo.name).toBe(how.name);
      expect(howTo.step).toHaveLength(how.steps.length);
      how.steps.forEach((step, idx) => {
        expect(howTo.step[idx].name).toBe(step.name);
        expect(res.text).toContain(`<h3>${escapeHtml(step.name)}</h3>`);
      });

      // No fabricated ratings or review counts
      expect(match![1]).not.toMatch(/aggregateRating|reviewCount|ratingValue/);
    }

    const de = await request(app).get("/").expect(200);
    expect(de.text).toContain('"name":"In 30 Sekunden mit Claude, ChatGPT oder Gemini einkaufen"');
  });

  it("keeps live-verified example carts for the simulation data and never renders unverified merchant cart links", async () => {
    const { app } = makeLandingApp();
    const de = await request(app).get("/").expect(200);
    // Item 965: the consumer home page shows illustrative products only, no merchant carts
    expect(de.text).not.toContain('id="sim-player"');
    expect(de.text).not.toMatch(/SNOCKS|KERNenergie|PURELEI|Allbirds/);

    // Allowlist: the only example cart links that may ever appear on the site. Each one was opened
    // live in a browser and resolves (302 -> /cart?cart_link_id=...) to a filled merchant cart.
    const VERIFIED_CARTS: Record<string, { url: string; total: { de?: string; en?: string } }> = {
      snocks: {
        url: "https://snocks.com/cart/44434567725323:2,19729211981894:1?storefront=true",
        total: { de: "67,47 €", en: "€67.47" }
      },
      kernenergie: {
        url: "https://kern-energie.com/cart/49277053370627:1,49277057696003:1?storefront=true",
        total: { de: "37,90 €", en: "€37.90" }
      },
      purelei: {
        url: "https://purelei.com/cart/57560981766409:1,55956947566857:1?storefront=true",
        total: { de: "167,83 €" }
      },
      allbirds: {
        url: "https://www.allbirds.com/cart/41243558707280:1?storefront=true",
        total: { en: "$110.00" }
      }
    };
    expect(getSimScenarios("de").map((s) => s.id)).toEqual(["snocks", "kernenergie", "purelei"]);
    expect(getSimScenarios("en").map((s) => s.id)).toEqual(["allbirds", "snocks", "kernenergie"]);
    for (const lang of ["de", "en"] as const) {
      for (const sc of getSimScenarios(lang)) {
        const verified = VERIFIED_CARTS[sc.id];
        expect(verified, sc.id).toBeDefined();
        expect(sc.cartUrl).toBe(verified!.url);
        expect(sc.total).toBe(verified!.total[lang]);
        expect(sc.steps).toHaveLength(4);
      }
      // No other merchant cart permalink anywhere on the rendered page (e.g. the old shop.allbirds.eu bug)
      const page = (await request(app).get(lang === "en" ? "/en" : "/").expect(200)).text.replace(/&quot;/g, '"');
      const allowed = new Set(Object.values(VERIFIED_CARTS).map((v) => v.url));
      const found = page.match(/https:\/\/[a-z0-9.-]+\/cart\/[0-9][0-9:,]*[^"\s<]*/g) ?? [];
      for (const url of found) expect(allowed.has(url), url).toBe(true);
      expect(page).not.toContain("shop.allbirds.eu");
    }
  });

  it("supports zero-redeploy DEMO_VIDEO_URL / _DE / _EN for YouTube, Vimeo, TikTok, and direct mp4/webm", async () => {
    const { config: ytCfg, app: ytApp } = makeLandingApp({
      DEMO_VIDEO_URL_DE: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      DEMO_VIDEO_URL_EN: "https://www.tiktok.com/@walspro/video/7441234567890123456"
    });

    expect(resolveDemoMedia(ytCfg, "de")).toEqual({
      kind: "iframe",
      src: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0&modestbranding=1",
      title: "shopcart-mcp Demo-Video",
      defaultAspect: "16:9"
    });
    expect(resolveDemoMedia(ytCfg, "en")).toEqual({
      kind: "iframe",
      src: "https://www.tiktok.com/embed/v2/7441234567890123456",
      title: "shopcart-mcp TikTok demo",
      defaultAspect: "9:16"
    });

    // Item 965: the consumer home page does not embed the demo video; resolveDemoMedia stays for reuse
    const ytHtml = await request(ytApp).get("/").expect(200);
    expect(ytHtml.text).not.toContain("youtube-nocookie.com");
    expect(ytHtml.text).not.toContain("<iframe");

    // Unsafe schemes are rejected and safely fall back to simulation
    const { config: badCfg } = makeLandingApp({
      DEMO_VIDEO_URL: "javascript:alert(1)"
    });
    expect(resolveDemoMedia(badCfg, "de")).toEqual({ kind: "simulation" });
  });

  it("upgrades hosted GCS hero videos to versioned v2 MP4s with poster attributes and supports explicit DEMO_VIDEO_POSTER overrides", async () => {
    // Legacy v1 GCS URLs (current Cloud Run env) automatically resolve to v2 MP4 + poster + dimensions
    const { config: legacyCfg, app: legacyApp } = makeLandingApp({
      DEMO_VIDEO_URL_DE: HERO_VIDEO_ASSETS.de.legacySrc,
      DEMO_VIDEO_URL_EN: HERO_VIDEO_ASSETS.en.legacySrc
    });

    expect(resolveDemoMedia(legacyCfg, "de")).toEqual({
      kind: "video",
      src: HERO_VIDEO_ASSETS.de.src,
      poster: HERO_VIDEO_ASSETS.de.poster,
      width: 1920,
      height: 1080,
      mimeType: "video/mp4",
      defaultAspect: "16:9"
    });
    expect(resolveDemoMedia(legacyCfg, "en")).toEqual({
      kind: "video",
      src: HERO_VIDEO_ASSETS.en.src,
      poster: HERO_VIDEO_ASSETS.en.poster,
      width: 1920,
      height: 1080,
      mimeType: "video/mp4",
      defaultAspect: "16:9"
    });

    const deHtml = await request(legacyApp).get("/").expect(200);
    expect(deHtml.text).not.toContain("<video");

    // Direct v2 GCS URLs also get their canonical poster automatically
    const { config: v2Cfg } = makeLandingApp({
      DEMO_VIDEO_URL_DE: HERO_VIDEO_ASSETS.de.src,
      DEMO_VIDEO_URL_EN: HERO_VIDEO_ASSETS.en.src
    });
    expect(resolveDemoMedia(v2Cfg, "de")).toMatchObject({
      kind: "video",
      src: HERO_VIDEO_ASSETS.de.src,
      poster: HERO_VIDEO_ASSETS.de.poster
    });
    expect(resolveDemoMedia(v2Cfg, "en")).toMatchObject({
      kind: "video",
      src: HERO_VIDEO_ASSETS.en.src,
      poster: HERO_VIDEO_ASSETS.en.poster
    });

    // Explicit DEMO_VIDEO_POSTER overrides work and reject unsafe schemes
    const { config: customCfg, app: customApp } = makeLandingApp({
      DEMO_VIDEO_URL_DE: "https://cdn.wals.pro/demos/custom-de.mp4",
      DEMO_VIDEO_POSTER_DE: "https://cdn.wals.pro/demos/custom-de-poster.jpg",
      DEMO_VIDEO_URL_EN: "https://cdn.wals.pro/demos/custom-en.mp4",
      DEMO_VIDEO_POSTER_EN: "javascript:alert(1)"
    });
    expect(resolveDemoMedia(customCfg, "de")).toMatchObject({
      kind: "video",
      src: "https://cdn.wals.pro/demos/custom-de.mp4",
      poster: "https://cdn.wals.pro/demos/custom-de-poster.jpg"
    });
    expect(JSON.stringify(resolveDemoMedia(customCfg, "en"))).not.toContain("javascript:");

    const customEn = await request(customApp).get("/en").expect(200);
    expect(customEn.text).not.toContain("javascript:");
    expect(customEn.text).not.toContain('poster="');
  });
});
