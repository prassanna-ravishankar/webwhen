import { describe, expect, it } from "vitest";

import { decide } from "../src/policy";

const denied = (source: "api" | "agent", method: string, url: string) =>
  decide(source, method, url).action === "deny";

describe("nothing reaches users or shared state", () => {
  it.each([
    ["api", "POST", "https://eu.api.novu.co/v1/events/trigger"],
    ["api", "POST", "https://receiver.example/webhook"],
    // decide() only sees ports 80/443: a non-HTTP port from the API container never
    // reaches it (enableInternet). This case covers a URL that names another port.
    ["api", "POST", "http://receiver.example:8080/hook"],
    ["api", "POST", "https://eu.i.posthog.com/batch/"],
    ["api", "GET", "https://backend.composio.dev/api/v3/mcp"],
    ["api", "POST", "https://api.clerk.com/v1/users"],
    ["agent", "POST", "https://eu.api.novu.co/v1/events/trigger"],
    ["agent", "GET", "https://eu.posthog.com/decide"],
    ["agent", "POST", "https://backend.composio.dev/v3/mcp/abc"],
    ["agent", "POST", "https://api.mem0.ai/v3/memories/add/"],
    ["agent", "POST", "https://api.mem0.ai/v3/memories/"],
    ["agent", "PUT", "https://api.mem0.ai/v1/memories/m1/"],
    ["agent", "DELETE", "https://api.mem0.ai/v1/memories/m1/"],
    ["agent", "DELETE", "https://api.mem0.ai/v1/memories/"],
    ["agent", "POST", "https://receiver.example/webhook"],
    ["agent", "POST", "http://generativelanguage.googleapis.com/v1beta/models"],
    // POSTs are allowed by exact path only.
    ["agent", "POST", "https://api.twitterapi.io/twitter/create_tweet_v2"],
    ["agent", "POST", "https://api.parallel.ai/v1/tasks/runs"],
    ["agent", "POST", "https://api.parallel.ai/v1beta/search/../tasks/runs"],
    ["agent", "POST", "https://api.perplexity.ai/chat/completions"],
    ["agent", "POST", "https://generativelanguage.googleapis.com/v1beta/files"],
    ["agent", "POST", "https://generativelanguage.googleapis.com/v1beta/models/x:generateContent/extra"],
    ["agent", "POST", "https://api.mem0.ai/v3/memories/search/x"],
    // Spelling tricks on denied hosts.
    ["agent", "GET", "https://eu.api.novu.co./v1/events"],
    ["agent", "GET", "https://EU.API.NOVU.CO../v1/events"],
    ["agent", "GET", "https://novu.co/"],
    // Logfire, and services that act on a GET.
    ["agent", "POST", "https://logfire-us.pydantic.dev/v1/traces"],
    ["agent", "GET", "https://api.telegram.org/botX/sendMessage?chat_id=1&text=hi"],
    ["agent", "GET", "https://ntfy.sh/topic/publish?message=hi"],
    ["agent", "GET", "https://hooks.zapier.com/hooks/catch/1/abc/"],
    ["agent", "GET", "https://hook.eu1.make.com/abc"],
  ] as const)("%s %s %s is refused", (source, method, url) => {
    expect(denied(source, method, url)).toBe(true);
  });
});

describe("what the shadow needs still works", () => {
  it("routes the API's agent calls to the agent container", () => {
    expect(decide("api", "POST", "http://agent.shadow/").action).toBe("agent");
  });

  it.each([
    ["api", "POST", "https://sqladmin.googleapis.com/sql/v1beta4/projects/p/instances/i/connectSettings"],
    ["api", "POST", "https://oauth2.googleapis.com/token"],
    ["agent", "POST", "https://generativelanguage.googleapis.com/v1beta/models/x:generateContent"],
    ["agent", "POST", "https://generativelanguage.googleapis.com/v1beta/models/x:streamGenerateContent?alt=sse"],
    ["agent", "POST", "https://api.perplexity.ai/search"],
    ["agent", "POST", "https://api.parallel.ai/v1beta/search"],
    ["agent", "GET", "https://api.twitterapi.io/twitter/tweet/advanced_search"],
    ["agent", "POST", "https://api.mem0.ai/v3/memories/search/"],
    ["agent", "GET", "https://api.mem0.ai/v1/ping/"],
    ["agent", "GET", "https://www.apple.com/newsroom/"],
  ] as const)("%s %s %s is forwarded", (source, method, url) => {
    expect(decide(source, method, url).action).toBe("forward");
  });
});
