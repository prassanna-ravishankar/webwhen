// The HttpUrl port against answers recorded from pydantic
// (fixtures/make_url_corpus.py).
import { describe, expect, it } from "vitest";

import { httpUrl, IDN_NOT_PORTED } from "../src/api/url";
import type { PyError } from "../src/api/validate";
import corpus from "./fixtures/url-corpus.json";

const label = (v: string) => JSON.stringify(v.length > 60 ? `${v.slice(0, 30)}…(${v.length})` : v);

// Inputs with an internationalized host, which the port refuses whatever
// pydantic says (see url.ts). Pinned, so the list can only shrink on purpose.
const NOT_PORTED = [
  "https://b\u00fccher.example/", "https://xn--bcher-kva.example/", "https://\u00e9xample.com/", "https://xn--zz.com/", "https://\u00c4\u00d6\u00dc.de/",
  "https://xn--4ca0bs.de/", "https://xn--xample-9ua.com/", "https://XN--BCHER-KVA.example/", "https://xn--abc.com/", "https://xn--.com/",
  "https://xn--a-ecp.ru/", "https://xn--80ak6aa92e.com/", "https://xn--ls8h.la/", "https://xn--zca.com/", "https://xn--55qx5d.cn/",
  "https://xn--fiqs8s/", "https://xn--1234.com/", "https://xn--e1afmkfd.xn--p1ai/", "https://\u2061.com/", "https://\uffa0.com/",
  "https://\u3164.com/", "https://\u1160.com/", "https://\u2132.com/", "https://xn--a-0hc.com/", "https://xn--x1b4256j.com/",
  "https://xn--tvg8126c.com/", "https://xn--09d.com/", "https://b\u00fccher.de/", "https://%C3%BC.de/", "ftp://xn--zz.com/",
];

describe("httpUrl matches pydantic's HttpUrl", () => {
  it("refuses exactly the pinned internationalized hosts", () => {
    const refused = (corpus as { input: string }[]).filter((c) => {
      const errs: PyError[] = [];
      httpUrl(c.input, ["body", "url"], errs);
      return errs[0]?.ctx?.error === IDN_NOT_PORTED;
    });
    expect(refused.map((c) => c.input)).toEqual(NOT_PORTED);
  });

  for (const c of corpus as { input: string; url?: string; type?: string; msg?: string; ctx?: Record<string, unknown> }[]) {
    it(label(c.input), () => {
      const errs: PyError[] = [];
      const got = httpUrl(c.input, ["body", "url"], errs);
      if (NOT_PORTED.includes(c.input)) {
        // Refused either way; pydantic may accept it or name another reason.
        expect(c.url !== undefined || c.type === "url_parsing").toBe(true);
        expect(errs.map((e) => e.type)).toEqual(["url_parsing"]);
        return;
      }
      if (c.url !== undefined) {
        expect(errs).toEqual([]);
        expect(got).toBe(c.url);
      } else {
        expect(errs.map(({ type, msg, ctx }) => ({ type, msg, ctx }))).toEqual([{ type: c.type, msg: c.msg, ctx: c.ctx }]);
      }
    });
  }
});
