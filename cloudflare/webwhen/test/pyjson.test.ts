// pyFloatRepr against Python's repr(float) (values recorded as float.hex()).
import { describe, expect, it } from "vitest";

import { pyFloatRepr } from "../src/api/pyjson";
import reprs from "./fixtures/float-repr.json";

// float.fromhex.
function fromHex(h: string): number {
  const m = /^(-?)0x([01])\.([0-9a-f]+)p([-+]\d+)$/.exec(h);
  if (!m) throw new Error(h);
  const v = (Number(m[2]) + parseInt(m[3], 16) / 16 ** m[3].length) * 2 ** Number(m[4]);
  return m[1] ? -v : v;
}

describe("pyFloatRepr matches repr(float)", () => {
  it(`all ${reprs.length} recorded values`, () => {
    const wrong = (reprs as [string, string][]).filter(([h, r]) => pyFloatRepr(fromHex(h)) !== r);
    expect(wrong).toEqual([]);
  });
});
