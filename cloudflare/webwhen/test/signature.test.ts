// sign() against signatures recorded from Python's WebhookSignature.sign.
import { describe, expect, it } from "vitest";

import { sign } from "../src/deliver/signature";

const RECORDED: [string, string, number, string][] = [
  ["{\"a\":1}", "s3cret", 1700000000, "t=1700000000,v1=1698a50bc74d1ff1db85c4e0a5297c2ad9fdba245d5737cdb789e4cc6e098940"],
  ["x", "", 1, "t=1,v1=d356c76f2be16120eca994746a279fd612267e791d245c4745ebbf0f98fc31f2"],
  ["ü€😀", "kéy", 42, "t=42,v1=c5ffb0bbefc118847b8494b948395d5e3d26a12970f204a583cf55d4a76d445a"],
  ["", "longlonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglonglong", 0, "t=0,v1=efb2e5412b5d0c74f5007357fbdd84f5019595c35d2d5068969138e82894ba0c"],
];

describe("sign matches Python", () => {
  for (const [payload, secret, ts, want] of RECORDED) {
    it(`secret of ${secret.length} chars`, async () => expect(await sign(payload, secret, ts)).toBe(want));
  }
});
