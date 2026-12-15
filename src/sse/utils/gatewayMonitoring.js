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

// ---------- Nhận diện kết thúc stream SSE theo từng dòng ----------
// Chỉ xét dòng bắt đầu bằng "event:" / "data:" (neo đầu dòng), nên chữ trong nội dung model
// (nằm trong chuỗi JSON đã escape) không giả được dấu hiệu kết thúc hay lỗi.
// Lỗi: event error | response.failed, data {"error":…}, data {"type":"error"|"response.failed"}.
// Kết thúc: data [DONE], event/type response.completed | response.done | message_stop,
// finish_reason / stop_reason khác null. response.incomplete: kết thúc, ghi termination_reason "incomplete".
// Lỗi đã thấy thì không bị [DONE] phía sau xóa.
const LINE_HEAD_MAX = 2048;   // giữ đầu dòng (event/type nằm đầu dòng)
const LINE_TAIL_MAX = 512;    // và cuối dòng (finish_reason nằm cuối chunk OpenAI)
const ERROR_EVENTS = new Set(["error", "response.failed"]);
const COMPLETED_EVENTS = new Set(["response.completed", "response.done", "message_stop"]);
const INCOMPLETE_EVENTS = new Set(["response.incomplete"]);
const DATA_TYPE = /^\{\s*"type"\s*:\s*"([^"]+)"/;
const DATA_ERROR = /^\{\s*"error"\s*:(?!\s*null\b)/;   // {"error":null,…} không phải lỗi
const FINISH = /"(?:finish_reason|stop_reason)"\s*:\s*"[A-Za-z_]+"/;
const ERROR_MESSAGE = /"message"\s*:\s*"([^"]{0,200})/;

export function createSseTerminalObserver() {
  let head = "";
  let tail = "";
  let lineLength = 0;
  const state = { error: null, terminal: null };   // terminal: "completed" | "incomplete"

  const onError = (text) => {
    if (state.error) return;
    const m = ERROR_MESSAGE.exec(text);
    state.error = (m && m[1]) || "error";
  };
  const onTerminal = (kind) => { if (!state.terminal) state.terminal = kind; };
  const onEvent = (name) => {
    if (ERROR_EVENTS.has(name)) state.pendingErrorEvent = true;
    else if (COMPLETED_EVENTS.has(name)) onTerminal("completed");
    else if (INCOMPLETE_EVENTS.has(name)) onTerminal("incomplete");
  };
  const onLine = (line) => {
    if (line.startsWith("event:")) { onEvent(line.slice(6).trim()); return; }
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trimStart();
    if (state.pendingErrorEvent) { state.pendingErrorEvent = false; onError(data); return; }
    if (data === "[DONE]") { onTerminal("completed"); return; }
    if (data[0] !== "{") return;
    if (DATA_ERROR.test(data)) { onError(data); return; }
    const type = DATA_TYPE.exec(data)?.[1];
    if (type) {
      if (ERROR_EVENTS.has(type)) { onError(data); return; }
      if (COMPLETED_EVENTS.has(type)) { onTerminal("completed"); return; }
      if (INCOMPLETE_EVENTS.has(type)) { onTerminal("incomplete"); return; }
    }
    if (!state.terminal && FINISH.test(data)) onTerminal("completed");
  };
  const endLine = () => {
    const line = (lineLength > LINE_HEAD_MAX ? head + "\u0000" + tail : head).replace(/\r$/, "");
    head = ""; tail = ""; lineLength = 0;
    if (line) onLine(line);
  };
  return {
    state,
    feed(text) {
      if (state.error) return;   // lỗi đã quyết định kết quả; không cần quét tiếp
      let from = 0;
      while (from <= text.length) {
        const nl = text.indexOf("\n", from);
        const seg = nl === -1 ? text.slice(from) : text.slice(from, nl);
        if (head.length < LINE_HEAD_MAX) head += seg.slice(0, LINE_HEAD_MAX - head.length);
        tail = (tail + seg).slice(-LINE_TAIL_MAX);
        lineLength += seg.length;
        if (nl === -1) break;
        endLine();
        if (state.error) return;
        from = nl + 1;
      }
    },
    flush() { if (lineLength) endLine(); },
  };
}

const TERMINATION = {
  completed: { outcome: "success", termination_reason: "completed", observed_direction: null, error_status_from_upstream: null },
  incomplete: { outcome: "success", termination_reason: "incomplete", observed_direction: null, error_status_from_upstream: null },
  truncated: { outcome: "failure", termination_reason: "upstream_truncated", observed_direction: "upstream", error_status_from_upstream: null },
  readError: { outcome: "failure", termination_reason: "upstream_read_error", observed_direction: "upstream", error_status_from_upstream: null },
  cancelled: { outcome: "cancelled", termination_reason: "client_disconnected", observed_direction: "downstream", error_status_from_upstream: null },
};

function classifyStreamEnd(observer) {
  const { error, terminal } = observer.state;
  // Có event lỗi trong stream (kể cả khi sau đó có [DONE]): request lỗi dù HTTP 200
  if (error) return /closed before a terminal event/i.test(error) ? TERMINATION.truncated : TERMINATION.readError;
  if (terminal) return TERMINATION[terminal];
  // Đóng "êm" nhưng chưa thấy dấu hiệu kết thúc hợp lệ: stream bị cắt
  return TERMINATION.truncated;
}

// Gắn dòng tóm tắt vào response trả cho client. Với SSE: ghi khi stream thực sự kết thúc.
// signal: tín hiệu hủy của request client. Khi client bỏ đi, tín hiệu này có thể làm stream bên trong
// kết thúc/lỗi TRƯỚC khi cancel() của wrapper chạy; khi đó vẫn phải ghi là client hủy, không phải lỗi upstream.
const UNKNOWN_END = { outcome: "unknown", termination_reason: "unknown", observed_direction: null, error_status_from_upstream: null };

export function finalizeGatewayRequest(monitoring, response, { signal = null } = {}) {
  let isStream = null;   // chưa xác định được thì để null trong dòng tóm tắt
  try {
    if (!response || typeof response.status !== "number") {
      // Không có response hợp lệ: vẫn ghi đúng 1 dòng, không đoán mã đã gửi
      emitSummary(monitoring, { httpStatus: null, stream: null, termination: UNKNOWN_END });
      return response;
    }
    const contentType = response.headers?.get?.("content-type") || "";
    isStream = Boolean(contentType.includes("text/event-stream") && response.body && typeof response.body.getReader === "function");
    if (!isStream) {
      emitSummary(monitoring, { httpStatus: response.status, stream: false, clientAborted: signal?.aborted === true });
      return response;
    }
    // Lấy reader lúc đọc lần đầu (không lấy ngay): nếu dựng Response mới bên dưới bị lỗi,
    // nhánh catch trả lại response gốc với body chưa bị khóa.
    let reader = null;
    const getReader = () => (reader ??= response.body.getReader());
    const decoder = new TextDecoder();
    const observer = createSseTerminalObserver();
    let done = false;
    // Client bỏ đi: nếu stream đã có dấu hiệu kết thúc hợp lệ (và không có lỗi) thì coi là đã xong.
    const clientEnd = () => (observer.state.terminal && !observer.state.error ? TERMINATION[observer.state.terminal] : TERMINATION.cancelled);
    // termination là hàm: phân loại + ghi tóm tắt chạy trong try, lỗi truy vết không bao giờ làm hỏng stream của client
    // hay chặn việc truyền hủy xuống upstream.
    const finish = (termination) => {
      if (done) return;
      done = true;
      try {
        emitSummary(monitoring, { httpStatus: response.status, stream: true, termination: termination() });
      } catch { /* chỉ để quan sát */ }
    };
    const body = new ReadableStream({
      async pull(controller) {
        try {
          const { value, done: end } = await getReader().read();
          if (end) {
            try { observer.feed(decoder.decode()); observer.flush(); } catch { /* chỉ để quan sát */ }
            finish(() => signal?.aborted
              ? clientEnd()
              : response.status >= 400
                ? classifyNonStream(response.status, monitoring?.trace?.attempts || [], signal?.aborted === true)
                : classifyStreamEnd(observer));
            controller.close();
            return;
          }
          if (value && !observer.state.error) {
            try { observer.feed(decoder.decode(value, { stream: true })); } catch { /* chỉ để quan sát */ }
          }
          controller.enqueue(value);
        } catch (error) {
          // Chỉ tín hiệu hủy của client mới là client bỏ đi; AbortError đơn thuần có thể là timeout phía upstream.
          finish(() => (signal?.aborted ? clientEnd() : TERMINATION.readError));
          controller.error(error);
        }
      },
      cancel(reason) {
        finish(clientEnd);
        return (reader ? reader.cancel(reason) : response.body.cancel(reason)).catch(() => {});
      },
    // highWaterMark 0: chỉ đọc stream gốc khi phía client đọc (không đọc trước 1 chunk, không khóa body sớm)
    }, { highWaterMark: 0 });
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch {
    // Không bọc được response: trả nguyên response gốc, vẫn ghi đúng 1 dòng tóm tắt
    emitSummary(monitoring, {
      httpStatus: typeof response?.status === "number" ? response.status : null, stream: isStream,
      termination: UNKNOWN_END,
    });
    return response;
  }
}
