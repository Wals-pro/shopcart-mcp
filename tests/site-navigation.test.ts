import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { MemoryStore } from "../src/store/memory.js";
import { GUIDE_DEFINITIONS } from "../src/web/guides.js";
import { matchLocalizedSitePath } from "../src/web/lang-redirect.js";
import { getSiteNavItems, localePath } from "../src/web/site-chrome.js";

function makeApp() {
  const config = loadConfig({
    APP_ORIGIN: "https://shopcart.wals.pro",
    STORAGE_BACKEND: "memory",
    SESSION_SECRET: "test-session-secret-0123456789abcdef"
  });
  return createApp({ config, store: new MemoryStore() });
}

function navOf(html: string): string {
  const start = html.indexOf('<nav class="sh-nav"');
  return html.slice(start, html.indexOf("</nav>", start));
}

function navHrefs(html: string): string[] {
  return [...navOf(html).matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);
}

const guideDe = GUIDE_DEFINITIONS.find((g) => g.lang === "de")!;
const guideEn = GUIDE_DEFINITIONS.find((g) => g.path === guideDe.hreflang.en)!;

// [path, lang, nav key marked current, expected language switch target]
const PAGES: Array<[string, "de" | "en", string | null, string]> = [
  ["/", "de", null, "/en"],
  ["/en", "en", null, "/"],
  ["/check", "de", "/check", "/en/check"],
  ["/en/check", "en", "/en/check", "/check"],
  ["/for-merchants", "de", "/for-merchants", "/en/for-merchants"],
  ["/en/for-merchants", "en", "/en/for-merchants", "/for-merchants"],
  ["/guides", "de", "/guides", "/en/guides"],
  ["/en/guides", "en", "/en/guides", "/guides"],
  [guideDe.path, "de", "/guides", guideEn.path],
  [guideEn.path, "en", "/en/guides", guideDe.path],
  ["/stores", "de", null, "/en/stores"],
  ["/en/stores", "en", null, "/stores"],
  ["/privacy", "de", null, "/en/privacy"],
  ["/en/privacy", "en", null, "/privacy"],
  ["/terms", "de", null, "/en/terms"],
  ["/en/terms", "en", null, "/terms"]
];

describe("Shared main navigation and language URLs (Item 1116)", () => {
  it("localePath maps German paths to the /en prefix scheme", () => {
    expect(localePath("/", "de")).toBe("/");
    expect(localePath("/", "en")).toBe("/en");
    expect(localePath("/check", "en")).toBe("/en/check");
    expect(matchLocalizedSitePath("/en/guides/")).toEqual({ dePath: "/guides", lang: "en" });
    expect(matchLocalizedSitePath("/oauth/authorize")).toBeUndefined();
    expect(matchLocalizedSitePath("/billing")).toBeUndefined();
  });

  it.each(PAGES)("%s renders the same 5 menu items, aria-current and the matching language switch", async (path, lang, current, switchHref) => {
    const res = await request(makeApp()).get(path).set("Accept-Language", lang === "de" ? "en-US,en" : "de-DE,de").expect(200);
    expect(res.text).toContain(`<html lang="${lang}">`);
    expect(navHrefs(res.text)).toEqual(getSiteNavItems(lang).map((i) => i.href));
    const marked = [...navOf(res.text).matchAll(/<a href="([^"]+)" aria-current="(page|true)"/g)].map((m) => m[1]);
    expect(marked).toEqual(current ? [current] : []);
    const header = res.text.slice(res.text.indexOf('class="sh-header"'), res.text.indexOf("</header>"));
    const lin = header.match(/<a class="sh-lang" href="([^"]+)"/);
    expect(lin?.[1].replace(/&amp;/g, "&").split("?")[0]).toBe(switchHref);
  });

  it("the home page links Shop-Check and the merchant area from the header", async () => {
    const de = await request(makeApp()).get("/").expect(200);
    expect(navOf(de.text)).toContain('<a href="/check">Shop prüfen</a>');
    expect(navOf(de.text)).toContain('<li class="sh-nav-merchant"><a href="/for-merchants">Für Shops</a>');
  });

  it("serves German at / regardless of Accept-Language, with path-based canonical and hreflang", async () => {
    const app = makeApp();
    const de = await request(app).get("/").set("Accept-Language", "en-US,en;q=0.9").expect(200);
    expect(de.text).toContain('<html lang="de">');
    expect(de.text).toContain('<link rel="canonical" href="https://shopcart.wals.pro/">');
    expect(de.text).toContain('<link rel="alternate" hreflang="en" href="https://shopcart.wals.pro/en">');
    const guides = await request(app).get("/guides").set("Accept-Language", "en").expect(200);
    expect(guides.text).toContain('<html lang="de">');
    const enGuides = await request(app).get("/en/guides").expect(200);
    expect(enGuides.text).toContain('<link rel="canonical" href="https://shopcart.wals.pro/en/guides">');
    const privacyEn = await request(app).get("/en/privacy").expect(200);
    expect(privacyEn.text).toContain('<link rel="canonical" href="https://shopcart.wals.pro/en/privacy">');
    expect(privacyEn.text).toContain('<link rel="alternate" hreflang="de" href="https://shopcart.wals.pro/privacy">');
  });

  it.each([
    ["/?lang=en", "/en"],
    ["/?lang=de", "/"],
    ["/?lang=en&utm_source=x", "/en?utm_source=x"],
    ["/guides?lang=en", "/en/guides"],
    ["/guides?lang=de", "/guides"],
    ["/en/guides?lang=de", "/guides"],
    ["/check?lang=en", "/en/check"],
    ["/en/check?lang=de", "/check"],
    ["/for-merchants?lang=en", "/en/for-merchants"],
    ["/stores?lang=en&q=shoes", "/en/stores?q=shoes"],
    ["/privacy?lang=en", "/en/privacy"],
    ["/terms?lang=de", "/terms"],
    ["/guides?lang=xx", "/guides"]
  ])("redirects legacy %s with 301 to %s", async (from, to) => {
    const res = await request(makeApp()).get(from).expect(301);
    expect(res.headers.location).toBe(to);
  });

  it("leaves auth and billing routes on their ?lang= handling", async () => {
    const app = makeApp();
    const billing = await request(app).get("/billing/login?lang=en").expect(200);
    expect(billing.text).toContain('<html lang="en">');
    // Header nav of the billing page uses the shared items, too
    expect(navHrefs(billing.text)).toEqual(getSiteNavItems("en").map((i) => i.href));
  });
});
