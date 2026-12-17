// The SEO and static surface of routers/sitemap.py and the /static mount,
// cut to what has a caller: /changelog.xml (feed readers), /robots.txt
// (crawlers) and /static/changelog.json (the frontend's changelog page).
// The other files under backend/static and the per-task OG image route have
// no caller (the frontend's share image is its own /og-image.webp).
import changelog from "../../../../backend/static/changelog.json";
import type { ApiCtx } from "./ctx";
import { HttpError, type Route } from "./http";

interface Entry {
  id: string;
  title: string;
  date: string;
  description: string;
  category: string;
}

const PROD_FRONTEND_URLS = new Set(["https://webwhen.ai", "https://torale.ai"]);
const MAX_RSS_ENTRIES = 50;
const CATEGORY: Record<string, string> = { feature: "New Feature", improvement: "Improvement", infra: "Infrastructure", research: "Research" };

// These paths reach the API on both hosts; only the marketing host serves
// them as pages (the api host would mirror the marketing surface).
function marketingHost(c: ApiCtx): boolean {
  return new URL(c.req.url).hostname === new URL(c.frontendUrl).hostname;
}

const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const attr = (s: string) => xml(s).replaceAll('"', "&quot;");

// RFC 2822 for a date at midnight, as email.utils.format_datetime on a
// naive datetime: "Fri, 20 Nov 2026 00:00:00 -0000".
function rfc2822(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`bad changelog date: ${date}`);
  return d.toUTCString().replace("GMT", "-0000");
}

const titleCase = (s: string) => s.toLowerCase().replace(/(^|[^a-z])([a-z])/g, (_, p: string, ch: string) => p + ch.toUpperCase());

export function changelogRss(base: string, entries: Entry[]): string {
  const items = entries.slice(0, MAX_RSS_ENTRIES).map((e) => {
    const link = xml(`${base}/changelog#${e.id}`);
    return (
      `<item><title>${xml(e.title)}</title><link>${link}</link><guid isPermaLink="true">${link}</guid>` +
      `<pubDate>${rfc2822(e.date)}</pubDate><description>${xml(e.description)}</description>` +
      `<category>${xml(CATEGORY[e.category] ?? titleCase(e.category))}</category></item>`
    );
  });
  return (
    `<?xml version='1.0' encoding='utf-8'?>\n` +
    `<rss xmlns:atom="http://www.w3.org/2005/Atom" version="2.0"><channel>` +
    `<title>webwhen changelog</title><link>${xml(base)}/changelog</link>` +
    `<description>Updates to webwhen — the agent that waits for the web.</description><language>en-us</language>` +
    `<atom:link rel="self" type="application/rss+xml" href="${attr(base)}/changelog.xml" />` +
    items.join("") +
    `</channel></rss>`
  );
}

export function robotsTxt(base: string, marketing: boolean): string {
  if (!marketing || !PROD_FRONTEND_URLS.has(base)) return "User-agent: *\nDisallow: /\n";
  return `User-agent: *
Allow: /
Allow: /explore
Allow: /tasks/

Disallow: /api/
Disallow: /auth/
Disallow: /signin
Disallow: /sign-in
Disallow: /signup
Disallow: /sign-up
Disallow: /settings
Disallow: /admin
Disallow: /admin/
Disallow: /dashboard
Disallow: /welcome

Sitemap: ${base}/sitemap.xml
`;
}

const ENTRIES = changelog as Entry[];
const CHANGELOG_JSON = JSON.stringify(changelog);

export const seoRoutes: Route<ApiCtx>[] = [
  {
    method: "GET",
    path: "/changelog.xml",
    auth: "none",
    status: 200,
    raises: [404],
    handle: async (c) => {
      if (!marketingHost(c)) throw new HttpError(404, "Not Found");
      return new Response(changelogRss(c.frontendUrl, ENTRIES), { headers: { "content-type": "application/rss+xml" } });
    },
  },
  {
    method: "GET",
    path: "/robots.txt",
    auth: "none",
    status: 200,
    raises: [],
    handle: async (c) => new Response(robotsTxt(c.frontendUrl, marketingHost(c)), { headers: { "content-type": "text/plain; charset=utf-8" } }),
  },
];

export const staticRoutes: Route<ApiCtx>[] = [
  {
    method: "GET",
    // The StaticFiles mount, holding only the file with a caller.
    path: "/static/{path}",
    kind: "static",
    auth: "none",
    status: 200,
    raises: [],
    handle: async (_c, params) => {
      if (params.path !== "changelog.json") throw new HttpError(404, "Not Found");
      return new Response(CHANGELOG_JSON, { headers: { "content-type": "application/json" } });
    },
  },
];
