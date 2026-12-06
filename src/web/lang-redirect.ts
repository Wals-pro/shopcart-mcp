import type { NextFunction, Request, Response } from "express";
import type { Lang } from "../auth/pages.js";
import { localePath } from "./site-chrome.js";

/**
 * Website pages that exist in both languages under the path-prefix scheme
 * (German without prefix, English under /en). Item 1116.
 *
 * Only these public website routes are covered. OAuth (/oauth/*, /auth/*),
 * billing (/billing*) and the MCP endpoints keep their `?lang=` handling,
 * because login links, Stripe return URLs and form posts depend on it.
 */
export const LOCALIZED_SITE_PATHS = ["/", "/guides", "/check", "/for-merchants", "/stores", "/privacy", "/terms"] as const;

function parseLang(raw: unknown): Lang | undefined {
  if (typeof raw !== "string") return undefined;
  const q = raw.trim().toLowerCase();
  if (q === "de" || q.startsWith("de-")) return "de";
  if (q === "en" || q.startsWith("en-")) return "en";
  return undefined;
}

/** Maps a request path to its German base path and language, if it is a localized site page. */
export function matchLocalizedSitePath(path: string): { dePath: string; lang: Lang } | undefined {
  const normalized = path.length > 1 ? path.replace(/\/+$/, "") || "/" : path;
  for (const dePath of LOCALIZED_SITE_PATHS) {
    if (normalized === dePath) return { dePath, lang: "de" };
    if (normalized === localePath(dePath, "en")) return { dePath, lang: "en" };
  }
  return undefined;
}

/**
 * Legacy language links (`/?lang=en`, `/guides?lang=de`, `/check?lang=en`, …)
 * answer with a 301 to the path-prefixed URL of the requested language. Other
 * query parameters (e.g. utm_*) are kept.
 */
export function legacyLangRedirect(req: Request, res: Response, next: NextFunction): void {
  if ((req.method !== "GET" && req.method !== "HEAD") || req.query.lang === undefined) {
    next();
    return;
  }
  const match = matchLocalizedSitePath(req.path);
  if (!match) {
    next();
    return;
  }
  const targetLang = parseLang(req.query.lang) ?? match.lang;
  const queryIndex = req.originalUrl.indexOf("?");
  const params = new URLSearchParams(queryIndex >= 0 ? req.originalUrl.slice(queryIndex + 1) : "");
  params.delete("lang");
  const rest = params.toString();
  res.setHeader("Cache-Control", "public, max-age=3600");
  res.redirect(301, `${localePath(match.dePath, targetLang)}${rest ? `?${rest}` : ""}`);
}
