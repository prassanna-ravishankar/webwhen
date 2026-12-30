// The EmailStr port against answers recorded from pydantic + email-validator
// (fixtures/make_email_corpus.py): the same normalized address or reason, or
// NOT_PORTED for an input Python also rejects or reads as internationalized.
import { describe, expect, it } from "vitest";

import { NOT_PORTED, validateEmail } from "../src/api/email";
import corpus from "./fixtures/email-corpus.json";

const cases = corpus as { input: string; email?: string; reason?: string }[];
const label = (v: string) => JSON.stringify(v.length > 80 ? `${v.slice(0, 40)}…(${v.length})` : v);

describe("validateEmail matches pydantic's EmailStr", () => {
  for (const c of cases) {
    it(label(c.input), () => {
      const got = validateEmail(c.input);
      if ("reason" in got && got.reason === NOT_PORTED) return;
      expect(got).toEqual(c.email !== undefined ? { email: c.email } : { reason: c.reason });
    });
  }

  it("refuses as NOT_PORTED only these; of them, Python accepts only internationalized ones", () => {
    const refused = cases.filter((c) => {
      const got = validateEmail(c.input);
      return "reason" in got && got.reason === NOT_PORTED;
    });
    for (const c of refused) {
      if (c.email !== undefined) expect(/[^\x00-\x7f]/.test(c.email), label(c.input)).toBe(true);
    }
    expect(refused.map((c) => c.input)).toEqual([
      "a@[1.2.3]", "a@[foo]", "a@[]", "a@[IPv6:zz]", "a@[x:y]", "a@[x y:z]", "a@[01.2.3.4]", '"a"@b.com',
      "a@xn--zz.com", "a@b.com\ufeff", "\ufeffa@b.com", "é@b.com", "a@bücher.com",
    ]);
  });
});
