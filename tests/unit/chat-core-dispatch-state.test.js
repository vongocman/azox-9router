// Trace (request-trace plan): handleChatCore báo rõ khi trả kết quả mà KHÔNG gọi vendor
// (bypass, lỗi dịch request), để tầng gọi ghi lần thử là "skipped" thay vì "dispatched".
import { beforeEach, describe, expect, it, vi } from "vitest";

const { executeMock, fx } = vi.hoisted(() => ({
  executeMock: vi.fn(),
  fx: { translateNull: false, translateError: null },
}));

vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: vi.fn(() => ({
    execute: executeMock,
    refreshCredentials: vi.fn().mockResolvedValue(null),
  })),
}));

vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: vi.fn(async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logError: vi.fn(),
  })),
}));

vi.mock("../../open-sse/utils/clientDetector.js", () => ({
  detectClientTool: vi.fn(() => null),
  isNativePassthrough: vi.fn(() => false),
}));

vi.mock("../../open-sse/translator/index.js", async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, translateRequest: vi.fn((...args) => { if (fx.translateError) throw fx.translateError; return fx.translateNull ? null : original.translateRequest(...args); }) };
});

vi.mock("../../open-sse/utils/bypassHandler.js", () => ({
  handleBypassRequest: vi.fn(() => null),
}));

vi.mock("../../open-sse/utils/streamHandler.js", () => ({
  createStreamController: vi.fn(() => ({
    signal: undefined,
    handleComplete: vi.fn(),
    handleError: vi.fn(),
  })),
}));

vi.mock("../../open-sse/services/tokenRefresh.js", () => ({
  refreshWithRetry: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  default: vi.fn(),
  proxyAwareFetch: vi.fn(),
}));

vi.mock("../../open-sse/translator/formats/claude.js", () => ({
  normalizeClaudePassthrough: vi.fn(),
}));

vi.mock("../../open-sse/utils/toolDeduper.js", () => ({
  dedupeTools: vi.fn((tools) => ({ tools, stripped: [] })),
}));

vi.mock("../../open-sse/rtk/caveman.js", () => ({
  injectCaveman: vi.fn(),
}));

vi.mock("../../open-sse/rtk/ponytail.js", () => ({
  injectPonytail: vi.fn(),
}));

vi.mock("../../open-sse/rtk/index.js", () => ({
  compressMessages: vi.fn(() => null),
  formatRtkLog: vi.fn(() => ""),
}));

vi.mock("../../open-sse/rtk/headroom.js", () => ({
  compressWithHeadroom: vi.fn(async () => null),
  formatHeadroomLog: vi.fn(() => ""),
  // chatCore also imports these (fb543a1f); a mock missing them fails the import.
  formatHeadroomSizeLog: vi.fn(() => ""),
  isHeadroomPhantomSavings: vi.fn(() => false),
}));

vi.mock("../../open-sse/providers/capabilities.js", () => ({
  getCapabilitiesForModel: vi.fn(() => ({})),
}));

vi.mock("../../open-sse/translator/concerns/modality.js", () => ({
  stripUnsupportedModalities: vi.fn(() => false),
}));

vi.mock("../../open-sse/translator/concerns/prefetch.js", () => ({
  prefetchRemoteImages: vi.fn(async () => 0),
}));

vi.mock("../../open-sse/handlers/chatCore/requestDetail.js", () => ({
  buildRequestDetail: vi.fn((detail) => detail),
  extractRequestConfig: vi.fn((body, stream) => ({ body, stream })),
}));

vi.mock("../../open-sse/utils/error.js", () => ({
  createErrorResult: vi.fn((status, message) => ({ success: false, status, error: message })),
  formatProviderError: vi.fn((error) => error.message),
  parseUpstreamError: vi.fn(),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(() => Promise.resolve()),
  saveRequestDetail: vi.fn(() => Promise.resolve()),
}));



function opts() {
  const body = { model: "m", messages: [{ role: "user", content: "hello" }], stream: false };
  return {
    body, modelInfo: { provider: "deepseek", model: "m" }, credentials: { apiKey: "sk-test" },
    clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: {} },
    connectionId: "test-connection", sourceFormatOverride: "openai",
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}

describe("handleChatCore reports results produced without a vendor call", { timeout: 20_000 }, () => {
  beforeEach(() => { executeMock.mockReset(); executeMock.mockRejectedValue(new Error("boom")); fx.translateNull = false; fx.translateError = null; });

  it("bypass responses carry notDispatched=bypass", async () => {
    const { handleBypassRequest } = await import("../../open-sse/utils/bypassHandler.js");
    vi.mocked(handleBypassRequest).mockReturnValueOnce({ success: true, response: new Response("{}") });
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(opts());
    expect(executeMock).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ bypass: true, notDispatched: "bypass" }));
  });

  it("translation failures carry notDispatched=translation_error", async () => {
    fx.translateNull = true;
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(opts());
    expect(executeMock).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ success: false, status: 400, notDispatched: "translation_error" }));
  });

  // v0.6.1: hai đường 400 mới chạy TRƯỚC khi gọi vendor; phải được đánh dấu như lỗi dịch request.
  it("Antigravity inline-data rejection (translator) carries notDispatched=translation_error", async () => {
    const { AntigravityInlineDataError } = await import("../../open-sse/translator/errors.js");
    fx.translateError = new AntigravityInlineDataError("Invalid inline data");
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(opts());
    expect(executeMock).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ success: false, status: 400, notDispatched: "translation_error" }));
  });

  it("Codex tool-history rejection (executor, before any fetch) carries notDispatched=translation_error", async () => {
    const { InvalidCodexToolHistoryError } = await import("../../open-sse/translator/concerns/codexToolHistory.js");
    executeMock.mockRejectedValue(new InvalidCodexToolHistoryError("missing output"));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(opts());
    expect(result).toEqual(expect.objectContaining({ success: false, status: 400, notDispatched: "translation_error" }));
  });

  it("a real vendor call does not set notDispatched", async () => {
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(opts());
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(result?.notDispatched).toBeUndefined();
  });
});
