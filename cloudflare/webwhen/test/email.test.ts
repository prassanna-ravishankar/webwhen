// The EmailStr port against answers recorded from pydantic + email-validator
// (fixtures/make_email_corpus.py).
import { describe, expect, it } from "vitest";

import { REFUSED_INTL, validateEmail } from "../src/api/email";
import corpus from "./fixtures/email-corpus.json";

describe("validateEmail matches pydantic's EmailStr", () => {
  for (const c of corpus as { input: string; email?: string; reason?: string }[]) {
    it(JSON.stringify(c.input.length > 80 ? `${c.input.slice(0, 40)}…(${c.input.length})` : c.input), () => {
      expect(validateEmail(c.input)).toEqual(c.email !== undefined ? { email: c.email } : { reason: c.reason });
    });
  }

  it("refuses what it does not port: non-ASCII, Punycode, quoted local parts", () => {
    for (const v of ["é@b.com", "a@bücher.com", "a@xn--bcher-kva.com", "a@xn--zz.com", '"a b"@c.com']) expect(validateEmail(v)).toEqual({ reason: REFUSED_INTL });
  });
});
