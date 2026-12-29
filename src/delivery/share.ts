import type { DeliveryPreviewInput, DeliveryPreviewOutput } from "./interface";
import { sanitizePlainText } from "../security/validation";

const DEFAULT_SHARE_TEMPLATE =
  "{{salutation}} {{displayName}} đến chung vui trong lễ cưới của {{weddingTitle}}. Xem thiệp mời tại: {{inviteUrl}}";

/**
 * V1 Free Share Adapter: prepares copyable invitation text & URL only.
 * Never performs external SMS/Messenger sends and never fabricates 'delivered' status.
 */
export function buildSharePreview(input: DeliveryPreviewInput): DeliveryPreviewOutput {
  const template = input.messageTemplate?.trim()
    ? sanitizePlainText(input.messageTemplate)
    : DEFAULT_SHARE_TEMPLATE;

  const messageText = template
    .replace(/\{\{\s*salutation\s*\}\}/g, input.salutation)
    .replace(/\{\{\s*displayName\s*\}\}/g, input.displayName)
    .replace(/\{\{\s*weddingTitle\s*\}\}/g, input.weddingTitle)
    .replace(/\{\{\s*inviteUrl\s*\}\}/g, input.inviteUrl);

  return {
    channel: "share_manual",
    inviteUrl: input.inviteUrl,
    messageText,
    realExternalSend: false,
  };
}
