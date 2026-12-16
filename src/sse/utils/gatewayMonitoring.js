import { randomUUID } from "node:crypto";

const MAX_FIELD_LENGTH = 256;

function boundedText(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).replace(/[\r\n]/g, "").trim();
  return text ? text.slice(0, MAX_FIELD_LENGTH) : null;
}

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return boundedText(headers.get(name));
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return boundedText(value);
  }
  return null;
}

export function createGatewayMonitoringContext(headers) {
  try {
    return buildMonitoringContext(headers);
  } catch {
    // Truy vết không bao giờ làm hỏng request: header lạ thì vẫn có context tối thiểu
    return { correlationId: null, keyAlias: null, parentAttemptId: null, combo: null, attempt: 1,
      trace: { startedAt: Date.now(), requestedModel: null, endpoint: null, attempts: [] } };
  }
}

function buildMonitoringContext(headers) {
  return {
    correlationId: readHeader(headers, "x-correlation-id") || randomUUID(),
    keyAlias: readHeader(headers, "x-llm-key-alias"),
    // Lần thử phía LiteLLM gọi tới 9router (cha của mọi lần gọi vendor trong request này)
    parentAttemptId: readHeader(headers, "x-llm-attempt-id"),
    combo: null,
    attempt: 1,
    // Dùng chung (theo tham chiếu) cho mọi bản sao monitoring của combo; phục vụ dòng tóm tắt cuối request
    trace: { startedAt: Date.now(), requestedModel: null, endpoint: null, attempts: [] },
  };
}

function shortId() {
  return randomUUID().replace(/-/g, "").slice(0, 16);
}

// cf-ray là id của CDN Cloudflare, không phải id request của vendor: không dùng.
const UPSTREAM_REQUEST_ID_HEADERS = ["x-request-id", "request-id", "x-amzn-requestid"];

function upstreamRequestId(headers) {
  for (const name of UPSTREAM_REQUEST_ID_HEADERS) {
    const value = readHeader(headers, name);
    if (value) return value;
  }
  return null;
}

export function buildGatewayAttemptLog(
  {
    monitoring,
    provider,
    model,
    account,
    accountAttempt,
    status,
    success,
    startTime,
    dispatchState = "dispatched",
    upstreamHeaders = null,
    reason = null,
  },
  endTime = Date.now()
) {
  const safeStatus = Number.isFinite(status) ? status : 500;
  try {
  return {
    event: "llm_gateway.router_attempt",
    router: "ninerouter",
    schema_version: 2,
    correlation_id: boundedText(monitoring?.correlationId),
    attempt_id: shortId(),
    parent_attempt_id: boundedText(monitoring?.parentAttemptId),
    dispatch_state: dispatchState === "skipped" ? "skipped" : "dispatched",
    reason: boundedText(reason),
    upstream_request_id: dispatchState === "skipped" ? null : upstreamRequestId(upstreamHeaders),
    key_alias: boundedText(monitoring?.keyAlias),
    combo: boundedText(monitoring?.combo),
    attempt: Number.isInteger(monitoring?.attempt) ? monitoring.attempt : 1,
    account_attempt: Number.isInteger(accountAttempt) ? accountAttempt : 1,
    provider: boundedText(provider),
    model: boundedText(model),
    account: boundedText(account),
    status: safeStatus,
    outcome: success && safeStatus >= 200 && safeStatus < 400 ? "success" : "failure",
    latency_ms: Math.max(0, endTime - startTime),
  };
  } catch {
    // Truy vết không bao giờ làm hỏng request
    return { event: "llm_gateway.router_attempt", router: "ninerouter", schema_version: 2, correlation_id: null,
      attempt_id: null, dispatch_state: dispatchState === "skipped" ? "skipped" : "dispatched", status: safeStatus,
      outcome: "failure", trace_error: true };
  }
}

export function emitGatewayAttempt(event, monitoring = null) {
  try {
    console.log(JSON.stringify(event));
    const attempts = monitoring?.trace?.attempts;
    if (Array.isArray(attempts) && attempts.length < 200) {
      attempts.push({
        attempt_id: event.attempt_id, dispatch_state: event.dispatch_state, combo: event.combo,
        provider: event.provider, model: event.model, account: event.account, status: event.status,
        upstream_request_id: event.upstream_request_id, reason: event.reason,
      });
    }
  } catch { /* truy vết không bao giờ làm hỏng request */ }
}

// ---------- Dòng tóm tắt cuối request (một dòng / request) ----------
// http_status: mã thực tế đã gửi cho phía gọi (stream đã bắt đầu thì là 200, kể cả khi sau đó lỗi).
// outcome: success | failure | cancelled | unknown. termination_reason: completed | incomplete | upstream_http_error |
// upstream_read_error | upstream_truncated | no_available_account | client_disconnected | rejected_by_gateway |
// internal_error (handler ném exception) | unknown.
// observed_direction: phía kết nối 9router thấy có sự cố (upstream | downstream | null) — không phải tầng gây lỗi.

const NO_ACCOUNT_REASONS = new Set(["all_accounts_unavailable", "no_active_credentials"]);

// clientAborted: tín hiệu hủy của client đã bật. 499 chỉ là "client hủy" khi đúng vậy; 499 do AbortError phía upstream
// (vd. timeout) mà client vẫn kết nối là lỗi đọc upstream.
function classifyNonStream(status, attempts, clientAborted = false) {
  const dispatched = attempts.filter((a) => a.dispatch_state === "dispatched");
  const lastFailed = [...dispatched].reverse().find((a) => !(a.status >= 200 && a.status < 400));
  if (status >= 200 && status < 400) return { outcome: "success", termination_reason: "completed", observed_direction: null, error_status_from_upstream: null };
  if (status === 499) {
    return clientAborted
      ? { outcome: "cancelled", termination_reason: "client_disconnected", observed_direction: "downstream", error_status_from_upstream: null }
      : { outcome: "failure", termination_reason: "upstream_read_error", observed_direction: "upstream", error_status_from_upstream: null };
  }
  if (attempts.length === 0) return { outcome: "failure", termination_reason: "rejected_by_gateway", observed_direction: null, error_status_from_upstream: null };
  if (dispatched.length === 0) {
    // Không có lần gọi vendor: chỉ "no_available_account" khi thật sự hết account; còn lại (lỗi dịch request…) là gateway từ chối
    const noAccount = attempts.some((a) => NO_ACCOUNT_REASONS.has(a.reason));
    return { outcome: "failure", termination_reason: noAccount ? "no_available_account" : "rejected_by_gateway", observed_direction: null, error_status_from_upstream: null };
  }
  if (lastFailed) return { outcome: "failure", termination_reason: "upstream_http_error", observed_direction: "upstream", error_status_from_upstream: lastFailed.status };
  return { outcome: "failure", termination_reason: "unknown", observed_direction: null, error_status_from_upstream: null };
}

export function buildGatewayRequestSummary(monitoring, { httpStatus, stream, termination = null, clientAborted = false }, endTime = Date.now()) {
  const trace = monitoring?.trace || { attempts: [], startedAt: endTime };
  const attempts = trace.attempts || [];
  const dispatched = attempts.filter((a) => a.dispatch_state === "dispatched");
  const last = dispatched[dispatched.length - 1] || attempts[attempts.length - 1] || null;
  const cls = termination || classifyNonStream(httpStatus, attempts, clientAborted);
  return {
    event: "llm_gateway.request_summary",
    router: "ninerouter",
    schema_version: 2,
    correlation_id: boundedText(monitoring?.correlationId),
    parent_attempt_id: boundedText(monitoring?.parentAttemptId),
    key_alias: boundedText(monitoring?.keyAlias),
    endpoint: boundedText(trace.endpoint),
    requested_model: boundedText(trace.requestedModel),
    stream: stream == null ? null : !!stream,
    http_status: Number.isFinite(httpStatus) ? httpStatus : null,
    ...cls,
    attempt_count: dispatched.length,
    skipped_count: attempts.length - dispatched.length,
    final_provider: last?.provider ?? null,
    final_model: last?.model ?? null,
    final_account: last?.account ?? null,
    final_attempt_id: last?.attempt_id ?? null,
    upstream_request_id: last?.upstream_request_id ?? null,
    attempt_ids: attempts.map((a) => a.attempt_id).slice(0, 50),
    total_ms: Math.max(0, endTime - (trace.startedAt || endTime)),
  };
}

function emitSummary(monitoring, opts) {
  try {
    // Mỗi request đúng 1 dòng: cờ nằm trên trace (dùng chung cho mọi bản sao monitoring của combo)
    const trace = monitoring?.trace;
    if (trace) {
      if (trace.summaryEmitted) return;
      trace.summaryEmitted = true;
    }
    console.log(JSON.stringify(buildGatewayRequestSummary(monitoring, opts)));
  } catch { /* không làm hỏng request */ }
}

// Handler ném exception (không có response): ghi dòng tóm tắt rồi để exception đi tiếp như cũ.
export function emitGatewayRequestError(monitoring, { aborted = false } = {}) {
  emitSummary(monitoring, {
    httpStatus: aborted ? null : 500,   // abort: chưa gửi gì cho client
    stream: false,
    termination: aborted
      ? { outcome: "cancelled", termination_reason: "client_disconnected", observed_direction: "downstream", error_status_from_upstream: null }
      : { outcome: "failure", termination_reason: "internal_error", observed_direction: null, error_status_from_upstream: null },
  });
}

// ---------- Tóm tắt theo thời điểm header (D9 = (a): KHÔNG quan sát stream) ----------
// Body của response (stream và non-stream) đi qua đúng object gốc, không bọc, không đọc, không tee.
// Với SSE trạng thái cuối stream không biết được ở đây: termination_reason = "headers_only".
// Bản quan sát stream (bọc ReadableStream, nhận diện kết thúc/cắt/hủy) nằm ở nhánh release/trace-stream.
const UNKNOWN_END = { outcome: "unknown", termination_reason: "unknown", observed_direction: null, error_status_from_upstream: null };
const HEADERS_ONLY = { outcome: "unknown", termination_reason: "headers_only", observed_direction: null, error_status_from_upstream: null };

// signal: tín hiệu hủy của request client (dùng cho phân loại 499 ở nhánh không phải SSE).
// Luôn trả về đúng `response` nhận vào.
export function finalizeGatewayRequest(monitoring, response, { signal = null } = {}) {
  try {
    if (!response || typeof response.status !== "number") {
      emitSummary(monitoring, { httpStatus: null, stream: null, termination: UNKNOWN_END });
      return response;
    }
    const contentType = response.headers?.get?.("content-type") || "";
    const isStream = contentType.includes("text/event-stream");
    if (isStream && response.status >= 200 && response.status < 400) {
      emitSummary(monitoring, { httpStatus: response.status, stream: true, termination: HEADERS_ONLY });
    } else {
      emitSummary(monitoring, { httpStatus: response.status, stream: isStream, clientAborted: signal?.aborted === true });
    }
  } catch { /* chỉ để quan sát */ }
  return response;
}
