import { describe, expect, it } from "vitest";

import { decide } from "../src/policy";

const denied = (source: "api" | "agent", method: string, url: string) =>
  decide(source, method, url).action === "deny";

describe("nothing reaches users or shared state", () => {
  it.each([
    ["api", "POST", "https://eu.api.novu.co/v1/events/trigger"],
    ["api", "POST", "https://receiver.example/webhook"],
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
