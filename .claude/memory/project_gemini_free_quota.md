---
name: gemini-free-quota
description: Free Gemini key allows 20 gemini-3.5-flash requests/day; local .env uses the prod free key, so local runs spend prod's quota
type: project
---

The free Gemini key (`GEMINI_API_KEY`) is limited to 20 gemini-3.5-flash requests per day per project (`GenerateRequestsPerDayPerProjectPerModel-FreeTier`), reset at 08:00Z. A nightly research run (04:20Z) uses 10-16 requests. Weekly consolidation's flash fallback shares the same quota day.

The repo-root `.env` holds the same free key as prod (checked 2026-12-03). Any local flash run (dry runs, evals) spends prod's quota, and the next research run then falls through to the paid key.

**Why:** paid research nights (11-27, 12-03, 12-04) were all caused by test runs spending the free quota earlier the same quota day, not by normal traffic. On a normal night research is billed about $0.

**How to apply:** before running gemini-3.5-flash locally or in a pod, count requests against the 20/day budget and expect the next night's spillover to the paid key. Prefer replaying a past night's recorded run as the baseline instead of rerunning it.
