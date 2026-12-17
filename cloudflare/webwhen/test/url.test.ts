// The HttpUrl port against answers recorded from pydantic
// (fixtures/make_url_corpus.py).
import { describe, expect, it } from "vitest";

import { httpUrl } from "../src/api/url";
import type { PyError } from "../src/api/validate";
import corpus from "./fixtures/url-corpus.json";

const label = (v: string) => JSON.stringify(v.length > 60 ? `${v.slice(0, 30)}…(${v.length})` : v);

describe("httpUrl matches pydantic's HttpUrl", () => {
  for (const c of corpus as { input: string; url?: string; type?: string; msg?: string; ctx?: Record<string, unknown> }[]) {
    it(label(c.input), () => {
      const errs: PyError[] = [];
      const got = httpUrl(c.input, ["body", "url"], errs);
      if (c.url !== undefined) {
        expect(errs).toEqual([]);
        expect(got).toBe(c.url);
      } else {
        expect(errs.map(({ type, msg, ctx }) => ({ type, msg, ctx }))).toEqual([{ type: c.type, msg: c.msg, ctx: c.ctx }]);
      }
    });
  }
});
