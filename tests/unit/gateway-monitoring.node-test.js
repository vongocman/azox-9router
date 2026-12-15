import assert from "node:assert/strict";
import test from "node:test";

import {
  buildGatewayAttemptLog,
  createGatewayMonitoringContext,
} from "../../src/sse/utils/gatewayMonitoring.js";

test("preserves bounded correlation and alias headers", () => {
    const context = createGatewayMonitoringContext(
      {
        "X-Correlation-Id": "trace-123\nignored",
        "X-Llm-Key-Alias": "zbs-coding-tech-quanlt",
      }
    );

    const { trace, ...rest } = context;
    assert.deepEqual(rest, {
      correlationId: "trace-123ignored",
      keyAlias: "zbs-coding-tech-quanlt",
      parentAttemptId: null,
      combo: null,
      attempt: 1,
    });
    assert.deepEqual(trace.attempts, []);
});

test("builds metadata-only account attempt logs", () => {
    const event = buildGatewayAttemptLog(
      {
        monitoring: {
          correlationId: "trace-123",
          keyAlias: "key-alias",
          combo: "combo-name",
          attempt: 2,
        },
        provider: "claude",
        model: "claude-opus-5",
        account: "subscription-1",
        accountAttempt: 3,
        status: 429,
        success: false,
        startTime: 1_000,
      },
      1_718
    );

    const { attempt_id, ...eventRest } = event;
    assert.match(attempt_id, /^[0-9a-f]{16}$/);
    assert.deepEqual(eventRest, {
      event: "llm_gateway.router_attempt",
      router: "ninerouter",
      schema_version: 2,
      correlation_id: "trace-123",
      parent_attempt_id: null,
      dispatch_state: "dispatched",
      reason: null,
      upstream_request_id: null,
      key_alias: "key-alias",
      combo: "combo-name",
      attempt: 2,
      account_attempt: 3,
      provider: "claude",
      model: "claude-opus-5",
      account: "subscription-1",
      status: 429,
      outcome: "failure",
      latency_ms: 718,
    });
});
