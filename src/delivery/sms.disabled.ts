import type { DeliveryAdapter, MockDispatchOutcome } from "./interface";

/**
 * SMS Provider Adapter — HARD DISABLED in V1.
 * Real SMS requires studio approval, recipient opt-in consent, legal sender compliance, and budget.
 */
export const smsDisabledAdapter: DeliveryAdapter = {
  channel: "sms_disabled",
  isRealExternalSend: true,

  async dispatch(): Promise<MockDispatchOutcome> {
    return {
      kind: "disabled",
      error: "SMS_DISABLED_IN_V1: Real SMS sending requires V2 provider approval, consent, and budget",
    };
  },
};
