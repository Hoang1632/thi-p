export type DeliveryChannel =
  | "share_manual"
  | "mock_v2"
  | "sms_disabled"
  | "messenger_disabled";

export interface DeliveryPreviewInput {
  salutation: string;
  displayName: string;
  weddingTitle: string;
  inviteUrl: string;
  messageTemplate?: string;
}

export interface DeliveryPreviewOutput {
  channel: DeliveryChannel;
  inviteUrl: string;
  messageText: string;
  realExternalSend: false;
}

export type MockDispatchOutcome =
  | {
      kind: "simulated_ok";
      receiptId: string;
      simulatedOnly: true;
      delivered: false;
    }
  | {
      kind: "transient_rate_limit_429";
      error: string;
      backoffMs: number;
    }
  | {
      kind: "permanent_error";
      error: string;
    }
  | {
      kind: "disabled";
      error: string;
    };

export interface DeliveryAdapter {
  readonly channel: DeliveryChannel;
  readonly isRealExternalSend: boolean;
  dispatch(params: {
    inviteId: string;
    attempt: number;
    simulateOutcome?: "sent" | "rate_limit_429" | "permanent_invalid";
  }): Promise<MockDispatchOutcome>;
}
