import type {
  MediaAssetRow,
  PublicationRevisionRow,
  PublicInvitationDto,
  WeddingEventRow,
  WeddingRow,
} from "../../db/types";
import { recordAuditEvent } from "../../db/queries";
import { runAtomicBatch } from "../../db/transactions";
import { isSafeAssetUrl, isSafeHttpUrl, sanitizePlainText } from "../../security/validation";
import {
  isValidIanaTimezone,
  isValidLocalDatetime,
  validatePublicInvitationDtoContract,
} from "../../security/contract-validator";

export interface PublishedWeddingContent {
  title: string;
  template: {
    id: string;
    version: string;
  };
  theme: Record<string, unknown>;
  couple: {
    bride: string;
    groom: string;
    brideParents?: string;
    groomParents?: string;
  };
  story?: string;
  events: Array<{
    id: string;
    side: "groom" | "bride" | "both";
    title: string;
    localDatetime: string;
    timezone: string;
    venue: string;
    address?: string;
    mapsUrl?: string;
    lunarDateDisplay?: string;
  }>;
  images: Array<{
    url: string;
    alt: string;
    width?: number;
    height?: number;
  }>;
  publicGuestbook: boolean;
}

export function buildValidatedWeddingSnapshot(
  wedding: WeddingRow,
  events: WeddingEventRow[],
  media: MediaAssetRow[],
): PublishedWeddingContent {
  const theme = safeParseJsonObject(wedding.theme_json);
  const draft = safeParseJsonObject(wedding.draft_content_json);

  const couple: PublishedWeddingContent["couple"] = {
    bride: sanitizePlainText(wedding.bride_name),
    groom: sanitizePlainText(wedding.groom_name),
  };
  if (typeof draft.brideParents === "string" && sanitizePlainText(draft.brideParents)) {
    couple.brideParents = sanitizePlainText(draft.brideParents);
  }
  if (typeof draft.groomParents === "string" && sanitizePlainText(draft.groomParents)) {
    couple.groomParents = sanitizePlainText(draft.groomParents);
  }

  const snapshot: PublishedWeddingContent = {
    title: sanitizePlainText(wedding.title),
    template: {
      id: wedding.template_id,
      version: wedding.template_version,
    },
    theme,
    couple,
    events: events.map((evt) => {
      const dto: PublishedWeddingContent["events"][number] = {
        id: evt.id,
        side: evt.side,
        title: sanitizePlainText(evt.title),
        localDatetime: evt.local_datetime,
        timezone: evt.timezone,
        venue: sanitizePlainText(evt.venue),
      };
      const cleanAddress = sanitizePlainText(evt.address);
      if (cleanAddress) dto.address = cleanAddress;
      if (evt.maps_url) dto.mapsUrl = evt.maps_url;
      if (evt.lunar_date_display) {
        const cleanLunar = sanitizePlainText(evt.lunar_date_display);
        if (cleanLunar) dto.lunarDateDisplay = cleanLunar;
      }
      return dto;
    }),
    images: media
      .filter((m) => m.visibility === "public")
      .map((m) => {
        const img: PublishedWeddingContent["images"][number] = {
          url: m.url,
          alt: sanitizePlainText(m.alt),
        };
        if (m.width) img.width = m.width;
        if (m.height) img.height = m.height;
        return img;
      }),
    publicGuestbook: Boolean(draft.publicGuestbook === true),
  };

  if (typeof draft.story === "string" && sanitizePlainText(draft.story)) {
    snapshot.story = sanitizePlainText(draft.story);
  }

  return snapshot;
}

export function validatePublishSnapshot(snapshot: PublishedWeddingContent): string[] {
  const errors: string[] = [];

  if (!snapshot.title) errors.push("wedding.title cannot be empty after sanitization");
  if (!snapshot.couple.bride) errors.push("wedding.couple.bride cannot be empty after sanitization");
  if (!snapshot.couple.groom) errors.push("wedding.couple.groom cannot be empty after sanitization");

  if (snapshot.events.length < 1) {
    errors.push("Wedding must have at least 1 event before publishing");
  }
  if (snapshot.events.length > 10) {
    errors.push(`Wedding has ${snapshot.events.length} events; maximum allowed is 10`);
  }
  if (snapshot.images.length > 30) {
    errors.push(`Wedding has ${snapshot.images.length} public images; maximum allowed is 30`);
  }

  for (let i = 0; i < snapshot.events.length; i++) {
    const evt = snapshot.events[i]!;
    if (!evt.title) errors.push(`events[${i}].title cannot be empty after sanitization`);
    if (!evt.venue) errors.push(`events[${i}].venue cannot be empty after sanitization`);
    if (!isValidLocalDatetime(evt.localDatetime)) {
      errors.push(`events[${i}].localDatetime "${evt.localDatetime}" is not a valid calendar datetime`);
    }
    if (!isValidIanaTimezone(evt.timezone)) {
      errors.push(`events[${i}].timezone "${evt.timezone}" is not a valid IANA timezone`);
    }
    if (evt.mapsUrl && !isSafeHttpUrl(evt.mapsUrl)) {
      errors.push(`events[${i}].mapsUrl must be a safe http(s) URL`);
    }
  }

  for (let i = 0; i < snapshot.images.length; i++) {
    const img = snapshot.images[i]!;
    if (!isSafeAssetUrl(img.url)) {
      errors.push(`images[${i}].url is not a safe relative or http(s) asset URL`);
    }
  }

  // Validate full candidate DTO directly against invitation.schema.json
  const candidateDto: PublicInvitationDto = {
    apiVersion: "1",
    wedding: {
      title: snapshot.title,
      template: snapshot.template,
      theme: snapshot.theme,
      couple: snapshot.couple,
      ...(snapshot.story ? { story: snapshot.story } : {}),
      events: snapshot.events,
      images: snapshot.images,
    },
    guest: {
      displayName: "Contract Validation Guest",
      salutation: "Thân mời",
      partySizeLimit: 2,
      rsvps: [],
    },
    capabilities: {
      rsvp: true,
      wishes: true,
      publicGuestbook: snapshot.publicGuestbook,
    },
  };

  errors.push(...validatePublicInvitationDtoContract(candidateDto));
  return errors;
}

export function safeParseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function publishWeddingRevision(
  db: D1Database,
  weddingId: string,
  actorId: string,
): Promise<
  | { ok: true; revision: PublicationRevisionRow }
  | { ok: false; status?: 400 | 404 | 410; error: string; validationErrors?: string[] }
> {
  const wedding = await db
    .prepare("SELECT * FROM weddings WHERE id = ?")
    .bind(weddingId)
    .first<WeddingRow>();

  if (!wedding) {
    return { ok: false, status: 404, error: "Wedding not found" };
  }
  if (wedding.purged_at !== null) {
    return {
      ok: false,
      status: 410,
      error: "Wedding has been permanently purged and cannot be published",
    };
  }

  if (!isValidIanaTimezone(wedding.timezone)) {
    return {
      ok: false,
      status: 400,
      error: "Invalid wedding timezone",
      validationErrors: [`wedding.timezone "${wedding.timezone}" is not a valid IANA timezone`],
    };
  }

  const [eventsRes, mediaRes, latestRev] = await Promise.all([
    db
      .prepare("SELECT * FROM wedding_events WHERE wedding_id = ? ORDER BY sort_order ASC, created_at ASC")
      .bind(weddingId)
      .all<WeddingEventRow>(),
    db
      .prepare("SELECT * FROM media_assets WHERE wedding_id = ? ORDER BY sort_order ASC, created_at ASC")
      .bind(weddingId)
      .all<MediaAssetRow>(),
    db
      .prepare(
        "SELECT MAX(revision_number) AS max_rev FROM publication_revisions WHERE wedding_id = ?",
      )
      .bind(weddingId)
      .first<{ max_rev: number | null }>(),
  ]);

  const snapshot = buildValidatedWeddingSnapshot(wedding, eventsRes.results, mediaRes.results);
  const validationErrors = validatePublishSnapshot(snapshot);
  if (validationErrors.length > 0) {
    return {
      ok: false,
      status: 400,
      error: validationErrors[0]!,
      validationErrors,
    };
  }

  const nextRevisionNumber = (latestRev?.max_rev ?? 0) + 1;
  const revId = `rev_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();
  const validatedJson = JSON.stringify(snapshot);

  // Atomic SQL commit-time guard: neither revision insert nor status update commits if wedding was purged concurrently
  const batchRes = await runAtomicBatch(db, [
    db
      .prepare(
        `INSERT INTO publication_revisions
         (id, wedding_id, revision_number, template_id, template_version, validated_content_json, published_by, published_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM weddings WHERE id = ? AND purged_at IS NULL)`,
      )
      .bind(
        revId,
        weddingId,
        nextRevisionNumber,
        wedding.template_id,
        wedding.template_version,
        validatedJson,
        actorId,
        nowIso,
        weddingId,
      ),
    db
      .prepare(
        `UPDATE weddings
         SET status = 'published', published_revision_id = ?, updated_at = ?
         WHERE id = ? AND purged_at IS NULL`,
      )
      .bind(revId, nowIso, weddingId),
  ]);

  if ((batchRes[0]?.meta.changes ?? 0) === 0 || (batchRes[1]?.meta.changes ?? 0) === 0) {
    return {
      ok: false,
      status: 410,
      error: "Wedding has been permanently purged and cannot be published",
    };
  }

  await recordAuditEvent(db, {
    actorId,
    weddingId,
    eventType: "wedding.published",
    metadata: {
      revisionId: revId,
      revisionNumber: nextRevisionNumber,
      templateId: wedding.template_id,
      templateVersion: wedding.template_version,
    },
  });

  return {
    ok: true,
    revision: {
      id: revId,
      wedding_id: weddingId,
      revision_number: nextRevisionNumber,
      template_id: wedding.template_id,
      template_version: wedding.template_version,
      validated_content_json: validatedJson,
      published_by: actorId,
      published_at: nowIso,
    },
  };
}
