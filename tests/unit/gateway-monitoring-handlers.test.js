import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fx = vi.hoisted(() => ({ combos: [], settings: {}, fallback: false }));
const mocks = vi.hoisted(() => ({ core: vi.fn(), credentials: vi.fn() }));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false, comboStrategy: "fallback", ...fx.settings }),
  getModelAliases: async () => ({}),
  getComboByName: async name => fx.combos.find(c => c.name === name) || null,
  getCombos: async () => fx.combos,
  getProviderNodes: async () => [], getProviderConnections: async () => [],
  getProviderConnectionById: async () => null, getCustomModels: async () => [],
}));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => fx.combos }));
vi.mock("@/lib/db/repos/apiKeysRepo.js", () => ({ getApiKeyByKey: async () => null }));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/sse/services/auth.js", async (importOriginal) => ({
  ...await importOriginal(),
  getProviderCredentials: mocks.credentials,
  markAccountUnavailable: async () => ({ shouldFallback: fx.fallback }),
  clearAccountError: vi.fn(),
  extractApiKey: request => request.headers.get("Authorization")?.slice(7),
  isValidApiKey: async () => true,
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: vi.fn(),
}));
vi.mock("open-sse/handlers/chatCore.js", () => ({ handleChatCore: mocks.core }));
const { handleChat } = await import("../../src/sse/handlers/chat.js");

let output;
const success = () => ({ success: true, response: Response.json({ choices: [{ message: { content: "answer" } }] }) });
const failure = () => ({ success: false, status: 429, error: "dummy-upstream-error", response: Response.json({ error: "rate limited" }, { status: 429 }) });
const chat = model => handleChat(new Request("http://localhost/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret",
    "x-correlation-id": "trace-123", "x-llm-key-alias": "key-alias" },
  body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "dummy-private-body" }] }),
}));
const summaries = () => output.mock.calls.flatMap(([line]) => {
  try { const event = JSON.parse(line); return event.event === "llm_gateway.request_summary" ? [event] : []; }
  catch { return []; }
});
const events = () => output.mock.calls.flatMap(([line]) => {
  try { const event = JSON.parse(line); return event.event === "llm_gateway.router_attempt" ? [event] : []; }
  catch { return []; }
});
const combo = (name, models) => ({ id: name, name, models });

beforeEach(() => {
  vi.clearAllMocks();
  fx.combos = [combo("Main", ["openai/model-a", "openai/model-b"])];
  fx.settings = {}; fx.fallback = false;
  mocks.credentials.mockResolvedValue({ connectionId: "conn", connectionName: "account-alias", accessToken: "dummy-token-secret" });
  mocks.core.mockImplementation(async () => success());
  output = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("gateway attempt telemetry through real chat and combo handlers", () => {
  it("emits one bounded metadata-only event for a direct request", async () => {
    expect((await chat("openai/model-b")).status).toBe(200);
    expect(events()).toEqual([expect.objectContaining({
      event: "llm_gateway.router_attempt", router: "ninerouter", correlation_id: "trace-123",
      key_alias: "key-alias", combo: null, attempt: 1,
      account_attempt: 1, provider: "openai", model: "model-b", account: "account-alias",
      status: 200, outcome: "success", latency_ms: expect.any(Number),
    })]);
    expect(Object.keys(events()[0]).sort()).toEqual(["event", "router", "schema_version", "correlation_id", "attempt_id", "parent_attempt_id", "dispatch_state", "reason", "upstream_request_id", "key_alias", "combo", "attempt", "account_attempt", "provider", "model", "account", "status", "outcome", "latency_ms"].sort());
    expect(JSON.stringify(events())).not.toMatch(/dummy-key-secret|dummy-token-secret|dummy-private-body|Authorization/);
  });

  it("records each failed and successful model attempt in fallback order", async () => {
    mocks.core.mockImplementation(async ({ modelInfo }) => modelInfo.model === "model-a" ? failure() : success());
    expect((await chat("Main")).status).toBe(200);
    expect(events().map(e => [e.combo, e.attempt, e.model, e.status, e.outcome])).toEqual([
      ["Main", 1, "model-a", 429, "failure"], ["Main", 2, "model-b", 200, "success"],
    ]);
  });

  it("counts account fallback independently from the combo attempt", async () => {
    fx.fallback = true;
    mocks.credentials.mockImplementation(async (_provider, excluded) => ({ connectionId: excluded.size ? "conn2" : "conn1" }));
    mocks.core.mockResolvedValueOnce(failure()).mockImplementation(async () => success());
    expect((await chat("openai/model-b")).status).toBe(200);
    expect(events().map(e => [e.account, e.account_attempt, e.attempt, e.status])).toEqual([
      ["conn1", 1, 1, 429], ["conn2", 2, 1, 200],
    ]);
  });

  it("records thrown core failures once without logging the error payload", async () => {
    mocks.core.mockRejectedValueOnce(new Error("dummy-private-error"));
    await expect(chat("openai/model-b")).rejects.toThrow("dummy-private-error");
    expect(events()).toEqual([expect.objectContaining({ status: 500, outcome: "failure", account_attempt: 1 })]);
    expect(JSON.stringify(events())).not.toContain("dummy-private-error");
  });

  it("carries aliases into nested combos and uses the innermost combo attempt", async () => {
    fx.combos.push(combo("Outer", ["Main"]));
    mocks.core.mockImplementation(async ({ modelInfo }) => modelInfo.model === "model-a" ? failure() : success());
    expect((await chat("Outer")).status).toBe(200);
    expect(events().map(e => [e.correlation_id, e.combo, e.attempt])).toEqual([
      ["trace-123", "Main", 1], ["trace-123", "Main", 2],
    ]);
  });

  it.each([["Main"], ["Outer"]])("records fusion panel and judge attempts for %s", async target => {
    fx.combos.push(combo("Outer", ["Main"]));
    fx.settings = { comboStrategies: { Main: { fallbackStrategy: "fusion" } } };
    expect((await chat(target)).status).toBe(200);
    expect(events().map(e => [e.combo, e.attempt, e.model])).toEqual([
      ["Main", 1, "model-a"], ["Main", 2, "model-b"], ["Main", 3, "model-a"],
    ]);
    expect(events().every(e => e.correlation_id === "trace-123" && e.key_alias === "key-alias")).toBe(true);
  });
});

describe("request trace: parent/child attempt ids, skipped attempts, one summary per request", () => {
  const chatWith = (model, extraHeaders = {}, stream = false) => handleChat(new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret",
      "x-correlation-id": "trace-123", "x-llm-attempt-id": "litellm-attempt-1", ...extraHeaders },
    body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "dummy-private-body" }] }),
  }));

  it("links every vendor attempt to the LiteLLM attempt and gives each its own id", async () => {
    mocks.core.mockImplementationOnce(async () => failure()).mockImplementationOnce(async () => success());
    await chatWith("Main");
    const ev = events();
    expect(ev.map(e => e.parent_attempt_id)).toEqual(["litellm-attempt-1", "litellm-attempt-1"]);
    expect(new Set(ev.map(e => e.attempt_id)).size).toBe(2);
    expect(ev.every(e => e.dispatch_state === "dispatched")).toBe(true);
  });

  it("logs an attempt rejected before dispatch as skipped", async () => {
    mocks.credentials.mockResolvedValue({ allRateLimited: true, retryAfter: 30, retryAfterHuman: "30s", lastError: "cooling down" });
    const res = await chatWith("openai/model-a");
    expect(res.status).toBe(503);
    expect(events()).toEqual([expect.objectContaining({ dispatch_state: "skipped", status: 503, reason: "all_accounts_unavailable", upstream_request_id: null })]);
    expect(mocks.core).not.toHaveBeenCalled();
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 503, outcome: "failure", termination_reason: "no_available_account", attempt_count: 0, skipped_count: 1 })]);
  });

  it("emits exactly one summary for a fallback that ends in success", async () => {
    mocks.core.mockImplementationOnce(async () => failure()).mockImplementationOnce(async () => success());
    const res = await chatWith("Main");
    expect(res.status).toBe(200);
    expect(summaries()).toEqual([expect.objectContaining({
      correlation_id: "trace-123", parent_attempt_id: "litellm-attempt-1", requested_model: "Main", endpoint: "/v1/chat/completions",
      http_status: 200, outcome: "success", termination_reason: "completed", attempt_count: 2, final_model: "model-b",
    })]);
    expect(summaries()[0].attempt_ids).toEqual(events().map(e => e.attempt_id));
  });

  it("reports the upstream error status separately from the http status", async () => {
    mocks.core.mockImplementation(async () => failure());
    await chatWith("openai/model-a");
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 429, outcome: "failure", termination_reason: "upstream_http_error", observed_direction: "upstream", error_status_from_upstream: 429 })]);
  });

  it("records the upstream request id when the provider returns one", async () => {
    mocks.core.mockImplementation(async (opts) => {
      opts.onProviderResponse?.(new Headers({ "x-request-id": "req_vendor_123" }));
      return { success: true, response: Response.json({ ok: true }) };
    });
    await chatWith("openai/model-a");
    expect(events()[0].upstream_request_id).toBe("req_vendor_123");
    expect(summaries()[0].upstream_request_id).toBe("req_vendor_123");
  });

  it("keeps HTTP 200 but marks a stream that the upstream breaks as failure", async () => {
    const broken = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: {}\n\n")); c.error(new Error("terminated")); } });
    mocks.core.mockImplementation(async () => ({ success: true, response: new Response(broken, { headers: { "Content-Type": "text/event-stream" } }) }));
    const res = await chatWith("openai/model-a", {}, true);
    expect(res.status).toBe(200);
    expect(summaries()).toEqual([]);
    await expect(res.text()).rejects.toThrow();
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 200, stream: true, outcome: "failure", termination_reason: "upstream_read_error", observed_direction: "upstream" })]);
  });

  it("writes the summary only when a successful stream finishes", async () => {
    const ok = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close(); } });
    mocks.core.mockImplementation(async () => ({ success: true, response: new Response(ok, { headers: { "Content-Type": "text/event-stream" } }) }));
    const res = await chatWith("openai/model-a", {}, true);
    expect(summaries()).toEqual([]);
    await res.text();
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 200, outcome: "success", termination_reason: "completed" })]);
  });

  it("marks a stream the client cancels as cancelled", async () => {
    const slow = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: {}\n\n")); } });
    mocks.core.mockImplementation(async () => ({ success: true, response: new Response(slow, { headers: { "Content-Type": "text/event-stream" } }) }));
    const res = await chatWith("openai/model-a", {}, true);
    const reader = res.body.getReader();
    await reader.read();
    await reader.cancel("client gone");
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 200, outcome: "cancelled", termination_reason: "client_disconnected", observed_direction: "downstream" })]);
  });

  it("never logs credentials or the request body in the summary", async () => {
    await chatWith("openai/model-a");
    expect(JSON.stringify(summaries())).not.toMatch(/dummy-key-secret|dummy-token-secret|dummy-private-body|Authorization/);
  });

  it("marks a stream that closes without a terminal event as upstream_truncated", async () => {
    const cut = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: {\"choices\":[{\"delta\":{\"content\":\"o\"},\"finish_reason\":null}]}\n\n")); c.close(); } });
    mocks.core.mockImplementation(async () => ({ success: true, response: new Response(cut, { headers: { "Content-Type": "text/event-stream" } }) }));
    const res = await chatWith("openai/model-a", {}, true);
    await res.text();
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 200, outcome: "failure", termination_reason: "upstream_truncated", observed_direction: "upstream" })]);
  });

  it("takes the vendor request id from the provider response, not the router response", async () => {
    mocks.core.mockImplementation(async (opts) => {
      opts.onProviderResponse?.(new Headers({ "x-request-id": "req_from_vendor" }));
      return success();
    });
    await chatWith("openai/model-a");
    expect(events()[0].upstream_request_id).toBe("req_from_vendor");
  });

  it("treats an SSE error event as failure even when [DONE] follows", async () => {
    const body = "data: {\"choices\":[{\"delta\":{\"content\":\"o\"},\"finish_reason\":null}]}\n\n" +
      "data: {\"error\":{\"message\":\"Upstream stream closed before a terminal event\",\"type\":\"server_error\"}}\n\ndata: [DONE]\n\n";
    const s2 = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); } });
    mocks.core.mockImplementation(async () => ({ success: true, response: new Response(s2, { headers: { "Content-Type": "text/event-stream" } }) }));
    const res = await chatWith("openai/model-a", {}, true);
    await res.text();
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 200, outcome: "failure", termination_reason: "upstream_truncated", observed_direction: "upstream" })]);
  });

  it("trace-only: the request that locked the only account still gets 503 + retry-after (no B2)", async () => {
    fx.fallback = true;
    mocks.credentials
      .mockResolvedValueOnce({ connectionId: "conn", connectionName: "account-alias", accessToken: "dummy-token-secret" })
      .mockResolvedValueOnce({ allRateLimited: true, retryAfter: new Date(Date.now() + 30000).toISOString(), retryAfterHuman: "30s", lastError: "cooling down" });
    mocks.core.mockImplementation(async () => ({ success: false, status: 500, error: "upstream 500", response: Response.json({ error: "boom" }, { status: 500 }) }));
    const res = await chatWith("openai/model-a");
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).not.toBeNull();
    // Không có B2: lần gọi vendor (dispatched) rồi lần bị bỏ qua vì account vừa bị khóa (skipped)
    expect(events().map(e => [e.dispatch_state, e.reason])).toEqual([["dispatched", null], ["skipped", "all_accounts_unavailable"]]);
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 503, termination_reason: "upstream_http_error", error_status_from_upstream: 500 })]);
  });

  it("a request arriving while the account is already locked gets 503 + retry-after", async () => {
    mocks.credentials.mockResolvedValue({ allRateLimited: true, retryAfter: new Date(Date.now() + 30000).toISOString(), retryAfterHuman: "30s", lastError: "cooling down" });
    const res = await chatWith("openai/model-a");
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).not.toBeNull();
  });
});


describe("trace-only: status after an account lock is unchanged (no B2)", () => {
  const send = () => handleChat(new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret", "x-correlation-id": "trace-b2" },
    body: JSON.stringify({ model: "openai/model-a", stream: false, messages: [{ role: "user", content: "hi" }] }),
  }));
  const lockAfter = (status, headers = {}) => {
    fx.fallback = true;
    mocks.credentials
      .mockResolvedValueOnce({ connectionId: "conn", connectionName: "account-alias", accessToken: "dummy-token-secret" })
      .mockResolvedValueOnce({ allRateLimited: true, retryAfter: new Date(Date.now() + 30000).toISOString(), retryAfterHuman: "30s", lastError: "cooling down" });
    mocks.core.mockImplementation(async () => ({ success: false, status, error: `upstream ${status}`,
      response: Response.json({ error: "x" }, { status, headers }) }));
  };

  it.each([500, 502, 503, 429, 401, 402, 403, 404])("vendor %i -> 503 + internal retry-after, as in production", async (status) => {
    lockAfter(status, status === 429 ? { "retry-after": "7" } : {});
    const res = await send();
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).not.toBeNull();
  });
});

describe("SSE end-of-stream classification (v2: line-anchored events)", () => {
  const enc = new TextEncoder();
  const streamOf = (...parts) => new ReadableStream({ start(c) { for (const p of parts) c.enqueue(typeof p === "string" ? enc.encode(p) : p); c.close(); } });
  const run = async (body) => {
    mocks.core.mockImplementation(async () => ({ success: true, response: new Response(body, { headers: { "Content-Type": "text/event-stream" } }) }));
    const res = await handleChat(new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret", "x-correlation-id": "trace-sse" },
      body: JSON.stringify({ model: "openai/model-a", stream: true, input: "hi" }),
    }));
    await res.text();
    return summaries();
  };
  const chunk = (content, finish = null) => `data: ${JSON.stringify({ choices: [{ delta: content == null ? {} : { content }, finish_reason: finish }] })}\n\n`;

  it("Responses response.failed followed by [DONE] is a failure (real failureBytes)", async () => {
    const { createStreamTerminalState } = await import("open-sse/utils/streamTerminalState.js");
    const { FORMATS } = await import("open-sse/translator/formats.js");
    const st = createStreamTerminalState(FORMATS.OPENAI_RESPONSES);
    const delta = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"o"}\n\n';
    expect(await run(streamOf(delta, st.failureBytes()))).toEqual([expect.objectContaining({ http_status: 200, outcome: "failure", termination_reason: "upstream_truncated", observed_direction: "upstream" })]);
  });

  it("Claude error event is a failure", async () => {
    const { buildStreamErrorBytes } = await import("open-sse/utils/streamHelpers.js");
    const { FORMATS } = await import("open-sse/translator/formats.js");
    const start = 'event: message_start\ndata: {"type":"message_start","message":{"id":"m1"}}\n\n';
    expect(await run(streamOf(start, buildStreamErrorBytes(502, "boom", FORMATS.CLAUDE)))).toEqual([expect.objectContaining({ outcome: "failure", termination_reason: "upstream_read_error" })]);
  });

  it("a [DONE] marker split across two chunks still counts as terminal", async () => {
    expect(await run(streamOf(chunk("o"), "data: [DO", "NE]\n\n"))).toEqual([expect.objectContaining({ outcome: "success", termination_reason: "completed" })]);
  });

  it("model text that contains terminal markers cannot fake a completed stream", async () => {
    const s = await run(streamOf(chunk("see data: [DONE] and response.completed and message_stop here")));
    expect(s).toEqual([expect.objectContaining({ outcome: "failure", termination_reason: "upstream_truncated" })]);
  });

  it("OpenAI finish_reason without [DONE] is completed, even at the end of a long line", async () => {
    expect(await run(streamOf(chunk("x".repeat(9000), "stop")))).toEqual([expect.objectContaining({ outcome: "success", termination_reason: "completed" })]);
  });

  it("Responses response.completed is completed", async () => {
    const done = 'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n';
    expect(await run(streamOf(done))).toEqual([expect.objectContaining({ outcome: "success", termination_reason: "completed" })]);
  });

  it("Responses response.incomplete is a terminal success marked incomplete", async () => {
    const inc = 'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete"}}\n\n';
    expect(await run(streamOf(inc))).toEqual([expect.objectContaining({ outcome: "success", termination_reason: "incomplete" })]);
  });

  it("Anthropic message_stop is completed", async () => {
    const parts = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
    expect(await run(streamOf(parts))).toEqual([expect.objectContaining({ outcome: "success", termination_reason: "completed" })]);
  });

  it("an OpenAI error frame wins over a later [DONE]", async () => {
    const err = 'data: {"error":{"message":"rate limited mid-stream","type":"server_error"}}\n\ndata: [DONE]\n\n';
    expect(await run(streamOf(chunk("o"), err))).toEqual([expect.objectContaining({ outcome: "failure", termination_reason: "upstream_read_error" })]);
  });
});

describe("one summary even when the handler throws", () => {
  const send = () => handleChat(new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret", "x-correlation-id": "trace-throw" },
    body: JSON.stringify({ model: "openai/model-a", stream: false, messages: [{ role: "user", content: "hi" }] }),
  }));

  it("writes internal_error and rethrows the original error", async () => {
    mocks.core.mockRejectedValueOnce(new Error("dummy-private-error"));
    await expect(send()).rejects.toThrow("dummy-private-error");
    expect(summaries()).toEqual([expect.objectContaining({ correlation_id: "trace-throw", http_status: 500, outcome: "failure", termination_reason: "internal_error" })]);
    expect(JSON.stringify(summaries())).not.toContain("dummy-private-error");
  });

  it("covers errors thrown before any vendor call (credential lookup)", async () => {
    mocks.credentials.mockRejectedValueOnce(new Error("db down"));
    await expect(send()).rejects.toThrow("db down");
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 500, termination_reason: "internal_error", attempt_count: 0 })]);
  });
});

describe("client disconnect seen through the upstream abort signal", () => {
  const enc = new TextEncoder();
  const start = (ac) => handleChat(new Request("http://localhost/v1/chat/completions", {
    method: "POST", signal: ac.signal,
    headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret", "x-correlation-id": "trace-abort" },
    body: JSON.stringify({ model: "openai/model-a", stream: true, messages: [{ role: "user", content: "hi" }] }),
  }));

  it.each([
    ["closes cleanly", (c) => c.close()],
    ["errors with AbortError", (c) => c.error(new DOMException("aborted", "AbortError"))],
  ])("inner stream that %s after the abort is recorded as cancelled", async (_name, endInner) => {
    mocks.core.mockImplementation(async (opts) => {
      const body = new ReadableStream({ start(c) {
        c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "o" }, finish_reason: null }] })}\n\n`));
        opts.signal.addEventListener("abort", () => endInner(c));
      } });
      return { success: true, response: new Response(body, { headers: { "Content-Type": "text/event-stream" } }) };
    });
    const ac = new AbortController();
    const res = await start(ac);
    const reader = res.body.getReader();
    await reader.read();
    ac.abort();
    await reader.read().catch(() => {});
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 200, outcome: "cancelled", termination_reason: "client_disconnected", observed_direction: "downstream" })]);
  });
});

describe("dispatch_state and vendor request id (v2)", () => {
  const send = () => handleChat(new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret", "x-correlation-id": "trace-dispatch" },
    body: JSON.stringify({ model: "openai/model-a", stream: false, messages: [{ role: "user", content: "hi" }] }),
  }));

  it("a bypass answered without a vendor call is logged as skipped", async () => {
    mocks.core.mockImplementation(async () => ({ ...success(), bypass: true, notDispatched: "bypass" }));
    expect((await send()).status).toBe(200);
    expect(events()).toEqual([expect.objectContaining({ dispatch_state: "skipped", reason: "bypass", upstream_request_id: null })]);
    expect(summaries()).toEqual([expect.objectContaining({ outcome: "success", attempt_count: 0, skipped_count: 1 })]);
  });

  it("a translation failure is logged as skipped, not as a vendor attempt", async () => {
    mocks.core.mockImplementation(async () => ({ success: false, status: 400, error: "Failed to translate",
      response: Response.json({ error: "x" }, { status: 400 }), notDispatched: "translation_error" }));
    expect((await send()).status).toBe(400);
    expect(events()).toEqual([expect.objectContaining({ dispatch_state: "skipped", reason: "translation_error", status: 400 })]);
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 400, termination_reason: "rejected_by_gateway", attempt_count: 0, skipped_count: 1 })]);
  });

  it("never takes the vendor id from 9router's own response headers", async () => {
    mocks.core.mockImplementation(async () => ({ success: true, response: Response.json({ ok: true }, { headers: { "x-request-id": "router-own-id" } }) }));
    await send();
    expect(events()[0].upstream_request_id).toBeNull();
  });

  it("does not treat a CDN cf-ray as the vendor request id", async () => {
    mocks.core.mockImplementation(async (opts) => { opts.onProviderResponse?.(new Headers({ "cf-ray": "8abc-SIN" })); return success(); });
    await send();
    expect(events()[0].upstream_request_id).toBeNull();
  });
});

describe("tracing never breaks the response body", () => {
  it("returns the original, still readable stream if wrapping it fails", async () => {
    const RealResponse = globalThis.Response;
    let failWrap = false;
    vi.stubGlobal("Response", class extends RealResponse {
      constructor(body, init) {
        if (failWrap && body instanceof ReadableStream) throw new TypeError("wrap failed");
        super(body, init);
      }
    });
    try {
      mocks.core.mockImplementation(async () => {
        const body = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close(); } });
        const response = new RealResponse(body, { headers: { "Content-Type": "text/event-stream" } });
        failWrap = true;
        return { success: true, response };
      });
      const res = await handleChat(new Request("http://localhost/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret" },
        body: JSON.stringify({ model: "openai/model-a", stream: true, messages: [{ role: "user", content: "hi" }] }),
      }));
      expect(res.body.locked).toBe(false);
      expect(await res.text()).toBe("data: [DONE]\n\n");
      expect(summaries()).toEqual([expect.objectContaining({ http_status: 200, termination_reason: "unknown" })]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("re-review fixes (v2.1)", () => {
  const enc = new TextEncoder();
  const req = (extra = {}) => new Request("http://localhost/v1/chat/completions", {
    method: "POST", ...extra,
    headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret", "x-correlation-id": "trace-v21" },
    body: JSON.stringify({ model: "openai/model-a", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  const sseResult = (body) => ({ success: true, response: new Response(body, { headers: { "Content-Type": "text/event-stream" } }) });
  const streamOf = (...parts) => new ReadableStream({ start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); } });
  const finishChunk = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`;

  it("{\"error\":null} in a normal chunk is not an error event", async () => {
    mocks.core.mockImplementation(async () => sseResult(streamOf('data: {"error":null,"choices":[{"delta":{"content":"o"},"finish_reason":null}]}\n\n', finishChunk)));
    await (await handleChat(req())).text();
    expect(summaries()).toEqual([expect.objectContaining({ outcome: "success", termination_reason: "completed" })]);
  });

  it("a client cancel after the terminal marker counts as completed", async () => {
    mocks.core.mockImplementation(async () => sseResult(new ReadableStream({ start(c) { c.enqueue(enc.encode(finishChunk + "data: [DONE]\n\n")); } })));
    const reader = (await handleChat(req())).body.getReader();
    await reader.read();
    await reader.cancel("client gone");
    expect(summaries()).toEqual([expect.objectContaining({ outcome: "success", termination_reason: "completed" })]);
  });

  it("an upstream abort after the terminal marker counts as completed", async () => {
    mocks.core.mockImplementation(async (opts) => sseResult(new ReadableStream({ start(c) {
      c.enqueue(enc.encode(finishChunk));
      opts.signal.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
    } })));
    const ac = new AbortController();
    const reader = (await handleChat(req({ signal: ac.signal }))).body.getReader();
    await reader.read();
    ac.abort();
    await reader.read().catch(() => {});
    expect(summaries()).toEqual([expect.objectContaining({ outcome: "success", termination_reason: "completed" })]);
  });

  it("an AbortError without a client abort is an upstream read error", async () => {
    mocks.core.mockImplementation(async () => sseResult(new ReadableStream({ start(c) {
      c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "o" }, finish_reason: null }] })}\n\n`));
      c.error(new DOMException("upstream timeout", "AbortError"));
    } })));
    await (await handleChat(req())).text().catch(() => {});
    expect(summaries()).toEqual([expect.objectContaining({ outcome: "failure", termination_reason: "upstream_read_error" })]);
  });

  it("a thrown abort reports http_status null (nothing was sent); a plain throw stays 500", async () => {
    const { emitGatewayRequestError, createGatewayMonitoringContext } = await import("../../src/sse/utils/gatewayMonitoring.js");
    emitGatewayRequestError(createGatewayMonitoringContext(new Headers({ "x-correlation-id": "abort-1" })), { aborted: true });
    emitGatewayRequestError(createGatewayMonitoringContext(new Headers({ "x-correlation-id": "throw-1" })), { aborted: false });
    expect(summaries()).toEqual([
      expect.objectContaining({ correlation_id: "abort-1", http_status: null, outcome: "cancelled", termination_reason: "client_disconnected" }),
      expect.objectContaining({ correlation_id: "throw-1", http_status: 500, outcome: "failure", termination_reason: "internal_error" }),
    ]);
  });

  it("CRLF line endings are parsed", async () => {
    const crlf = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\r\n\r\ndata: [DONE]\r\n\r\n';
    mocks.core.mockImplementation(async () => sseResult(streamOf(crlf)));
    await (await handleChat(req())).text();
    expect(summaries()).toEqual([expect.objectContaining({ outcome: "success", termination_reason: "completed" })]);
  });

  it("CRLF error event is a failure", async () => {
    mocks.core.mockImplementation(async () => sseResult(streamOf('event: response.failed\r\ndata: {"type":"response.failed","response":{"error":{"message":"boom"}}}\r\n\r\ndata: [DONE]\r\n\r\n')));
    await (await handleChat(req())).text();
    expect(summaries()).toEqual([expect.objectContaining({ outcome: "failure", termination_reason: "upstream_read_error" })]);
  });

  it("an event: error / data pair split across chunks is a failure", async () => {
    mocks.core.mockImplementation(async () => sseResult(streamOf("event: err", "or\n", 'data: {"type":"error","error":{"message":"boom"}}', "\n\n")));
    await (await handleChat(req())).text();
    expect(summaries()).toEqual([expect.objectContaining({ outcome: "failure", termination_reason: "upstream_read_error" })]);
  });

  it("multi-account: A 500 then B 401 -> 503 + internal retry-after", async () => {
    fx.fallback = true;
    mocks.credentials
      .mockResolvedValueOnce({ connectionId: "a", connectionName: "acc-a", accessToken: "t" })
      .mockResolvedValueOnce({ connectionId: "b", connectionName: "acc-b", accessToken: "t" })
      .mockResolvedValueOnce({ allRateLimited: true, retryAfter: new Date(Date.now() + 30000).toISOString(), retryAfterHuman: "30s", lastError: "cooling down" });
    mocks.core
      .mockResolvedValueOnce({ success: false, status: 500, error: "upstream 500", response: Response.json({}, { status: 500 }) })
      .mockResolvedValueOnce({ success: false, status: 401, error: "upstream 401", response: Response.json({}, { status: 401 }) });
    const res = await handleChat(new Request("http://localhost/v1/chat/completions", { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret" },
      body: JSON.stringify({ model: "openai/model-a", stream: false, messages: [{ role: "user", content: "hi" }] }) }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).not.toBeNull();
  });

  it("a vendor 5xx that locks the account still returns 503 with a retry-after", async () => {
    fx.fallback = true;
    mocks.credentials
      .mockResolvedValueOnce({ connectionId: "a", connectionName: "acc-a", accessToken: "t" })
      .mockResolvedValueOnce({ allRateLimited: true, retryAfter: new Date(Date.now() + 30000).toISOString(), retryAfterHuman: "30s", lastError: "cooling down" });
    mocks.core.mockResolvedValueOnce({ success: false, status: 503, error: "overloaded", response: Response.json({}, { status: 503, headers: { "retry-after": "12" } }) });
    const res = await handleChat(new Request("http://localhost/v1/chat/completions", { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret" },
      body: JSON.stringify({ model: "openai/model-a", stream: false, messages: [{ role: "user", content: "hi" }] }) }));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).not.toBeNull();
  });
});

describe("final review fixes (v2.2)", () => {
  const enc = new TextEncoder();
  const req = (stream, extra = {}) => new Request("http://localhost/v1/chat/completions", {
    method: "POST", ...extra,
    headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret", "x-correlation-id": "trace-v22" },
    body: JSON.stringify({ model: "openai/model-a", stream, messages: [{ role: "user", content: "hi" }] }),
  });
  const finishChunk = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`;

  it('{"error": null} with a space is not an error event', async () => {
    const body = new ReadableStream({ start(c) {
      c.enqueue(enc.encode('data: {"error": null,"choices":[{"delta":{"content":"o"},"finish_reason":null}]}\n\n' + finishChunk)); c.close();
    } });
    mocks.core.mockImplementation(async () => ({ success: true, response: new Response(body, { headers: { "Content-Type": "text/event-stream" } }) }));
    await (await handleChat(req(true))).text();
    expect(summaries()).toEqual([expect.objectContaining({ outcome: "success", termination_reason: "completed" })]);
  });

  const aborted499 = () => ({ success: false, status: 499, error: "Request aborted",
    response: Response.json({ error: { message: "Request aborted" } }, { status: 499 }) });

  it("a non-stream 499 from an upstream AbortError (client still connected) is not a client abort", async () => {
    mocks.core.mockImplementation(async () => aborted499());
    const res = await handleChat(req(false));
    expect(res.status).toBe(499);
    expect(summaries()).toEqual([expect.objectContaining({ http_status: 499, outcome: "failure", termination_reason: "upstream_read_error" })]);
  });

  it("a non-stream 499 after the client aborted is cancelled", async () => {
    const ac = new AbortController();
    mocks.core.mockImplementation(async () => { ac.abort(); return aborted499(); });
    const res = await handleChat(req(false, { signal: ac.signal }));
    expect(res.status).toBe(499);
    expect(summaries()).toEqual([expect.objectContaining({ outcome: "cancelled", termination_reason: "client_disconnected" })]);
  });

  it("a handler result without a response still gets one unknown summary", async () => {
    mocks.core.mockImplementation(async () => ({ success: true, response: null }));
    await handleChat(req(false));
    expect(summaries()).toEqual([expect.objectContaining({ http_status: null, outcome: "unknown", termination_reason: "unknown" })]);
  });

  it("the wrap-failure fallback summary keeps the stream flag", async () => {
    const RealResponse = globalThis.Response;
    let failWrap = false;
    vi.stubGlobal("Response", class extends RealResponse {
      constructor(b, i) { if (failWrap && b instanceof ReadableStream) throw new TypeError("wrap failed"); super(b, i); }
    });
    try {
      mocks.core.mockImplementation(async () => {
        const r = new RealResponse(new ReadableStream({ start(c) { c.enqueue(enc.encode("data: [DONE]\n\n")); c.close(); } }), { headers: { "Content-Type": "text/event-stream" } });
        failWrap = true;
        return { success: true, response: r };
      });
      await (await handleChat(req(true))).text();
      expect(summaries()).toEqual([expect.objectContaining({ stream: true, termination_reason: "unknown" })]);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("v0.6.1 interplay (trace on the new base)", () => {
  const post = model => handleChat(new Request("http://localhost/v1/chat/completions", { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret", "x-correlation-id": "trace-v3" },
    body: JSON.stringify({ model, stream: false, messages: [{ role: "user", content: "hi" }] }) }));

  it("a request-scoped Claude 429 (v0.6.1 early return) logs exactly one attempt, no account rotation, one summary", async () => {
    fx.fallback = true; // would rotate accounts on the generic path
    mocks.core.mockResolvedValueOnce({ success: false, status: 429, error: "model rate limited",
      response: Response.json({ error: "model rate limited" }, { status: 429 }) });
    const res = await post("claude/claude-sonnet-x");
    expect(res.status).toBe(429);
    expect(mocks.credentials).toHaveBeenCalledTimes(1); // no second account lookup
    expect(events()).toEqual([expect.objectContaining({ provider: "claude", status: 429, outcome: "failure", dispatch_state: "dispatched" })]);
    expect(summaries()).toHaveLength(1);
    expect(summaries()[0]).toEqual(expect.objectContaining({ http_status: 429, outcome: "failure", attempt_count: 1 }));
  });

  it("a Claude transport 502 (request-scoped) is one attempt and one summary, status unchanged", async () => {
    fx.fallback = true;
    mocks.core.mockResolvedValueOnce({ success: false, status: 502, error: "ECONNRESET upstream",
      response: Response.json({ error: "ECONNRESET" }, { status: 502 }) });
    const res = await post("claude/claude-sonnet-x");
    expect(res.status).toBe(502);
    expect(events()).toHaveLength(1);
    expect(summaries()).toHaveLength(1);
    expect(summaries()[0].http_status).toBe(502);
  });
});

describe("trace-only (E10): tracing faults never change the response", () => {
  const enc = new TextEncoder();
  const PARTS = ['data: {"choices":[{"delta":{"content":"a"}}]}\n\n', 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n', "data: [DONE]\n\n"];
  const req = (stream, headers = {}) => new Request("http://localhost/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer dummy-key-secret", ...headers },
    body: JSON.stringify({ model: "openai/model-a", stream, messages: [{ role: "user", content: "hi" }] }),
  });
  const breakLogger = () => output.mockImplementation(() => { throw new Error("logger down"); });

  it("non-stream: a throwing logger leaves status and body unchanged", async () => {
    breakLogger();
    const res = await chat("openai/model-a");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ choices: [{ message: { content: "answer" } }] });
  });

  it("stream: a throwing logger leaves the bytes unchanged and the stream closes normally", async () => {
    mocks.core.mockImplementation(async () => ({ success: true, response: new Response(new ReadableStream({ start(c) { for (const p of PARTS) c.enqueue(enc.encode(p)); c.close(); } }), { headers: { "Content-Type": "text/event-stream" } }) }));
    breakLogger();
    const res = await handleChat(req(true));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(PARTS.join(""));
  });

  it("stream: a client cancel still reaches the upstream body when the logger throws", async () => {
    let cancelled = null;
    mocks.core.mockImplementation(async () => ({ success: true, response: new Response(new ReadableStream({
      pull(c) { c.enqueue(enc.encode(PARTS[0])); }, cancel(reason) { cancelled = reason; },
    }), { headers: { "Content-Type": "text/event-stream" } }) }));
    breakLogger();
    const res = await handleChat(req(true));
    const reader = res.body.getReader();
    await reader.read();
    await reader.cancel("gone");
    expect(cancelled).toBe("gone");
  });

  it("a request without x-correlation-id gets a generated id and is otherwise unchanged", async () => {
    const res = await handleChat(req(false));
    expect(res.status).toBe(200);
    expect(summaries()).toEqual([expect.objectContaining({ correlation_id: expect.stringMatching(/^[0-9a-f-]{36}$/) })]);
  });
});
