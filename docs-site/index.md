---
layout: home
description: webwhen developer documentation. REST API for the agent that watches the open web and tells you when something matters.

hero:
  name: webwhen docs
  text: Build with the agent that waits.
  tagline: Tell webwhen what to watch for. It will sit with the question and tell you when the answer arrives.
  image:
    light: /logo.svg
    dark: /logo-dark.svg
    alt: webwhen
  actions:
    - theme: brand
      text: Quickstart
      link: /getting-started/
    - theme: alt
      text: API Reference
      link: /api/overview
---

## Overview

webwhen runs scheduled grounded-search executions, evaluates the results against a trigger condition, and stores the history. Grounded search combines live web search with LLM evaluation, so each answer is backed by sources.

## Example

```bash
# Create a watch
curl -X POST https://api.webwhen.ai/api/v1/tasks/ \
  -H "Authorization: Bearer $WEBWHEN_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "iPhone release date",
    "search_query": "When is the next iPhone being released?",
    "condition_description": "Apple has announced a specific release date"
  }'

# See when the condition was met
curl https://api.webwhen.ai/api/v1/tasks/$WATCH_ID/notifications \
  -H "Authorization: Bearer $WEBWHEN_API_KEY"
```

## Interfaces

- [REST API](/api/overview) — HTTP API reference
