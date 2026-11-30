---
name: landing-page-copy-feedback
description: Landing copy rules from Prass - plain words for a non-technical reader, no "watch" noun, fresh and current examples, true claims only
type: feedback
---

Lead with the user's moment, not the mechanism. "Grounded search monitoring platform" is jargon.

Rules from the everyday-landing round (PR #409, Nov 2026):
- Write for a non-technical person. Avoid product nouns like "watch" (as a noun) and "condition" in marketing copy: say "request" or "it". Verbs like "Start watching" are fine. "Wait for it" reads as passive, so prefer "tell you".
- No overused examples (PS5 restocks, generic "back in stock"). Prass prefers examples only an agent reading the web can do: planning applications, Ofgem price cap, term-date PDFs, hi-fi forum listings, WWDC dates.
- Check every dated example is still current before shipping (Glastonbury was already sold out). Real brands and events are fine in text, but no logos, no mock-ups of a real company's site or emails, and no celebrities.
- Only claim what the product does today. Verify FAQ answers against the code (pricing/beta, check cadence, channels).
- Don't add FAQ entries that state the obvious ("Do I need to be technical?" was cut).

**Why:** External feedback said the page spoke only to people who already wanted monitoring software. Prass reviewed the plan on his phone and pushed for plainer, fresher copy.

**How to apply:** For marketing copy, draft a plan artifact with the examples, verify each one is current and true, then build. Shared landing copy lives in `frontend/app/(marketing)/_components/landing/content.ts`. The site title and description live in `frontend/lib/seo/siteCopy.ts`.
