---
description: Get started with webwhen. Create an API key and make your first watch over the REST API.
---

# Getting Started

Integrate with webwhen over its REST API, from any language that can make an HTTP request.

## 1. Get an API key

Create one in the web dashboard under Settings. Creating keys needs the developer role. See [Authentication](/api/authentication).

## 2. Create a watch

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
```

The agent decides when to look next, so there is no schedule to set.

## 3. Hear about it

webwhen emails you when the condition is met. To receive a signed HTTP request instead, add `"notifications": [{"type": "webhook", "url": "https://..."}]` when you create the watch. See the [notification config](/api/tasks#notification-config-object).

[API Reference →](/api/overview)

## Learn more

- [Building Torale: Ambient AI for Web Monitoring](https://prassanna.io/blog/ambient-ai-torale/) — the original architecture and design decisions, written when the product was still called Torale.
