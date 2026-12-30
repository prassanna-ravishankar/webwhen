import assert from "node:assert/strict";
import test from "node:test";
import fence from "./index.mjs";

for (const path of [
  "api.webwhen.ai/health",
  "api.webwhen.ai/api/v1/tasks/",
  "webwhen.ai/robots.txt?x=1",
  "webwhen.ai/changelog.xml",
  "webwhen.ai/static/changelog.json",
  "webwhen.ai/",
  "webwhen.ai/dashboard?bypass=1",
]) {
  test(`maintenance on ${path}`, async () => {
    for (const method of ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]) {
      const request = new Request(`https://${path}`, {
        method,
        headers: {
          Authorization: "Bearer simulated",
          Cookie: "maintenance_bypass=true",
          "X-Forwarded-Host": "staging.webwhen.ai",
        },
      });
      const response = await fence.fetch(request);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get("Retry-After"), "60");
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(response.headers.get("Location"), null);
      if (method === "HEAD") assert.equal(response.body, null);
      else assert.match(await response.text(), /maintenance/);
    }
  });
}

test("unexpected hostnames fail closed", async () => {
  for (const host of ["staging.webwhen.ai", "docs.webwhen.ai", "webwhen.ai.example.org"]) {
    const response = await fence.fetch(new Request(`https://${host}/`));
    assert.equal(response.status, 404);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
  }
});
