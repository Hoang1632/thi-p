import type { DeliveryAdapter, MockDispatchOutcome } from "./interface";

/**
 * Messenger Provider Adapter — HARD DISABLED in V1.
 * Personal Facebook profile URLs cannot be messaged via official Messenger API; personal account automation is forbidden.
 */
export const messengerDisabledAdapter: DeliveryAdapter = {
  channel: "messenger_disabled",
  isRealExternalSend: true,

  async dispatch(): Promise<MockDispatchOutcome> {
    return {
      kind: "disabled",
      error:
        "MESSENGER_DISABLED_IN_V1: Requires official Messenger Platform permissions and opt-in; personal profile automation is forbidden",
    };
  },
};
