// /changelog.xml, /robots.txt and /static/changelog.json: what feed readers,
// crawlers and the frontend's changelog page read.
import { beforeAll, describe, expect, it } from "vitest";

import changelog from "../../../backend/static/changelog.json";
import { changelogRss, robotsTxt } from "../src/api/seo";
import { apiEnv, call, setupApi } from "./api-helpers";

beforeAll(setupApi);

const at = (origin: string, path: string) => call("GET", path, { env: apiEnv({ FRONTEND_URL: "https://webwhen.ai" }), origin });

describe("changelog.json", () => {
  it("serves the changelog the frontend parses", async () => {
    const res = await call("GET", "/static/changelog.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.json).toEqual(changelog);
    expect(await call("GET", "/static/og-default.jpg")).toMatchObject({ status: 404, json: { detail: "Not Found" } });
    for (const e of res.json) expect(Object.keys(e)).toEqual(expect.arrayContaining(["id", "title", "date", "description", "category"]));
  });
});

describe("changelog.xml", () => {
  it("is well-formed RSS 2.0 with the newest 50 entries", () => {
    const body = changelogRss("https://webwhen.ai", changelog as never);
    expect(body.match(/xmlns:atom=/g)?.length).toBe(1);
    expect(body.match(/<item>/g)?.length).toBe(Math.min(50, changelog.length));
    const first = changelog[0];
    expect(body).toContain(`<guid isPermaLink="true">https://webwhen.ai/changelog#${first.id}</guid>`);
    expect(body).toContain('<atom:link rel="self" type="application/rss+xml" href="https://webwhen.ai/changelog.xml" />');
  });

  it("formats dates as format_datetime does and escapes text", () => {
    const body = changelogRss("https://x.test", [{ id: "a&b", title: "<T> & U", date: "2026-11-20", description: "x > y", category: "odd-thing" }]);
    expect(body).toContain("<pubDate>Fri, 20 Nov 2026 00:00:00 -0000</pubDate>");
    expect(body).toContain("<title>&lt;T&gt; &amp; U</title>");
    expect(body).toContain("<link>https://x.test/changelog#a&amp;b</link>");
    expect(body).toContain("<description>x &gt; y</description>");
    expect(body).toContain("<category>Odd-Thing</category>");
  });

  it("matches prod's feed apart from the duplicate xmlns:atom prod emits", async () => {
    const prod = `<?xml version='1.0' encoding='utf-8'?>\n<rss xmlns:atom="http://www.w3.org/2005/Atom" version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel>`;
    expect(changelogRss("https://webwhen.ai", []).startsWith(prod.replace(' xmlns:atom="http://www.w3.org/2005/Atom"><channel>', "><channel>"))).toBe(true);
  });
});

describe("by host", () => {
  it("serves the feed and robots on the marketing host only", async () => {
    const feed = await at("https://webwhen.ai", "/changelog.xml");
    expect(feed.status).toBe(200);
    expect(feed.headers.get("content-type")).toBe("application/rss+xml");
    expect(feed.text.startsWith("<?xml version='1.0' encoding='utf-8'?>\n<rss")).toBe(true);
    expect(await at("https://api.webwhen.ai", "/changelog.xml")).toMatchObject({ status: 404, json: { detail: "Not Found" } });
    const robots = await at("https://webwhen.ai", "/robots.txt");
    expect(robots.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(robots.text).toContain("Disallow: /dashboard");
    expect((await at("https://api.webwhen.ai", "/robots.txt")).text).toBe("User-agent: *\nDisallow: /\n");
  });
});

describe("robots.txt", () => {
  it("allows the marketing host in prod and disallows everything elsewhere", () => {
    expect(robotsTxt("https://webwhen.ai", true)).toContain("Sitemap: https://webwhen.ai/sitemap.xml");
    expect(robotsTxt("https://webwhen.ai", false)).toBe("User-agent: *\nDisallow: /\n");
    expect(robotsTxt("https://staging.webwhen.ai", true)).toBe("User-agent: *\nDisallow: /\n");
  });
});

describe("the bundled changelog", () => {
  it("has a valid date and the fields the feed needs on every entry, so the feed cannot 500", () => {
    for (const e of changelog as Record<string, unknown>[]) {
      expect(e.date, String(e.id)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isNaN(Date.parse(`${e.date}T00:00:00Z`)), String(e.id)).toBe(false);
      for (const k of ["id", "title", "description", "category"]) expect(typeof e[k], `${e.id} ${k}`).toBe("string");
    }
  });
});

describe("staging noindex", () => {
  it("every response carries X-Robots-Tag: noindex with NOINDEX=1, and none without", async () => {
    const preflight = { origin: "https://staging.webwhen.ai", "access-control-request-method": "GET" };
    const cases: [string, string, Record<string, string>?][] = [
      ["GET", "/health"],
      ["GET", "/robots.txt"],
      ["GET", "/api/v1/nope"],
      ["HEAD", "/health"],
      ["GET", "/api/v1/tasks/"], // the trailing-slash redirect
      ["OPTIONS", "/api/v1/tasks", preflight],
    ];
    for (const [method, path, headers] of cases) {
      const staged = await call(method, path, { headers, env: apiEnv({ NOINDEX: "1", FRONTEND_URL: "https://staging.webwhen.ai" }) });
      expect(staged.headers.get("x-robots-tag"), `${method} ${path}`).toBe("noindex, nofollow");
      expect((await call(method, path, { headers })).headers.get("x-robots-tag"), `${method} ${path}`).toBeNull();
    }
  });
});
