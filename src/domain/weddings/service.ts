import type {
  MediaAssetRow,
  PublicationRevisionRow,
  WeddingEventRow,
  WeddingRow,
} from "../../db/types";
import { recordAuditEvent } from "../../db/queries";
import { runAtomicBatch } from "../../db/transactions";
import { sanitizePlainText } from "../../security/validation";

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
  if (typeof draft.brideParents === "string" && draft.brideParents.trim()) {
    couple.brideParents = sanitizePlainText(draft.brideParents);
  }
  if (typeof draft.groomParents === "string" && draft.groomParents.trim()) {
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
      if (evt.address) dto.address = sanitizePlainText(evt.address);
      if (evt.maps_url) dto.mapsUrl = evt.maps_url;
      if (evt.lunar_date_display) dto.lunarDateDisplay = sanitizePlainText(evt.lunar_date_display);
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

  if (typeof draft.story === "string" && draft.story.trim()) {
    snapshot.story = sanitizePlainText(draft.story);
  }

  return snapshot;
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
): Promise<{ ok: true; revision: PublicationRevisionRow } | { ok: false; error: string }> {
  const wedding = await db
    .prepare("SELECT * FROM weddings WHERE id = ?")
    .bind(weddingId)
    .first<WeddingRow>();

  if (!wedding) {
    return { ok: false, error: "Wedding not found" };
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

  if (eventsRes.results.length === 0) {
    return { ok: false, error: "Wedding must have at least one event before publishing" };
  }

  const snapshot = buildValidatedWeddingSnapshot(wedding, eventsRes.results, mediaRes.results);
  const nextRevisionNumber = (latestRev?.max_rev ?? 0) + 1;
  const revId = `rev_${crypto.randomUUID()}`;
  const nowIso = new Date().toISOString();
  const validatedJson = JSON.stringify(snapshot);

  await runAtomicBatch(db, [
    db
      .prepare(
        `INSERT INTO publication_revisions
         (id, wedding_id, revision_number, template_id, template_version, validated_content_json, published_by, published_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
      ),
    db
      .prepare(
        `UPDATE weddings
         SET status = 'published', published_revision_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(revId, nowIso, weddingId),
  ]);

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
