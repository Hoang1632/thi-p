import type { DeliveryAdapter, MockDispatchOutcome } from "./interface";

/**
 * V1/V2 Outbox Mock Adapter for testing retry backoff (429) and permanent failure halts.
 * Never sends real external messages and explicitly marks delivered = false.
 */
export const mockOutboxAdapter: DeliveryAdapter = {
  channel: "mock_v2",
  isRealExternalSend: false,

  async dispatch(params): Promise<MockDispatchOutcome> {
    if (params.simulateOutcome === "permanent_invalid") {
      return {
        kind: "permanent_error",
        error: "INVALID_RECIPIENT: permanent failure — stop retries immediately",
      };
    }

    if (params.simulateOutcome === "rate_limit_429") {
      const backoffMs = Math.min(60_000, 2000 * Math.pow(2, Math.max(0, params.attempt - 1)));
      return {
        kind: "transient_rate_limit_429",
        error: "HTTP_429_RATE_LIMITED: transient provider throttle",
        backoffMs,
      };
    }

    return {
      kind: "simulated_ok",
      receiptId: `mock_dryrun_${crypto.randomUUID().slice(0, 12)}`,
      simulatedOnly: true,
      delivered: false,
    };
  },
};
