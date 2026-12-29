-- Wedding Core V1.1 — Migration 0002: Dot Review P0/P1 Remediations (V1-upgrade safe)
-- 1. Stable invitation identity (invitations)
-- 2. Deterministic revocation of superseded active V1 tokens per (wedding_id, guest_id) without deleting rows,
--    followed by partial unique index enforcing <=1 active token per guest
-- 3. Stable guest-keyed rsvps (preserving latest RSVP per guest/event) + rsvp_requests idempotency log
-- 4. Guest-keyed wishes preserving V1 wishes + payload_hash column
-- 5. Durable/resumable guest_imports + guest_import_items backfilled from V1 result_json.inviteIds
-- 6. Delivery jobs request_fingerprint for idempotency conflict detection

CREATE TABLE IF NOT EXISTS invitations (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  guest_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (wedding_id, guest_id),
  UNIQUE (id, wedding_id),
  FOREIGN KEY (guest_id, wedding_id) REFERENCES guests(id, wedding_id) ON DELETE CASCADE
);

INSERT OR IGNORE INTO invitations (id, wedding_id, guest_id, created_at)
SELECT 'invid_' || g.id, g.wedding_id, g.id, g.created_at
FROM guests g;

-- V1 schema allowed multiple non-revoked tokens for the same (wedding_id, guest_id).
-- Deterministically revoke older superseded tokens (keeping the newest by created_at DESC, id DESC)
-- without deleting any rows so historical references and audit trails remain intact.
UPDATE invitation_tokens
SET revoked_at = COALESCE(revoked_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
WHERE revoked_at IS NULL
  AND id NOT IN (
    SELECT id FROM (
      SELECT id,
             ROW_NUMBER() OVER (
               PARTITION BY wedding_id, guest_id
               ORDER BY created_at DESC, id DESC
             ) AS rn
      FROM invitation_tokens
      WHERE revoked_at IS NULL
    )
    WHERE rn = 1
  );

-- Enforce at most one non-revoked token per guest per wedding (guards concurrent issue/reissue)
CREATE UNIQUE INDEX IF NOT EXISTS idx_invitation_tokens_one_active_per_guest
  ON invitation_tokens(wedding_id, guest_id)
  WHERE revoked_at IS NULL;

-- Rebuild rsvps keyed stably by (wedding_id, guest_id, event_id) so token rotation preserves RSVPs
CREATE TABLE IF NOT EXISTS rsvps_v2 (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  guest_id TEXT NOT NULL,
  invite_id TEXT,
  event_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('attending', 'declined', 'maybe')),
  party_size INTEGER NOT NULL DEFAULT 1 CHECK (party_size >= 0 AND party_size <= 20),
  note TEXT,
  last_request_id TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (wedding_id, guest_id, event_id),
  FOREIGN KEY (guest_id, wedding_id) REFERENCES guests(id, wedding_id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, wedding_id) REFERENCES wedding_events(id, wedding_id) ON DELETE CASCADE
);

-- Deterministically preserve the most recently updated RSVP per (wedding_id, guest_id, event_id)
INSERT OR IGNORE INTO rsvps_v2 (
  id, wedding_id, guest_id, invite_id, event_id, status, party_size, note, last_request_id, updated_at
)
SELECT id, wedding_id, guest_id, invite_id, event_id, status, party_size, note, last_request_id, updated_at
FROM (
  SELECT
    r.id, r.wedding_id, t.guest_id, r.invite_id, r.event_id, r.status, r.party_size, r.note, r.last_request_id, r.updated_at,
    ROW_NUMBER() OVER (
      PARTITION BY r.wedding_id, t.guest_id, r.event_id
      ORDER BY r.updated_at DESC, r.id DESC
    ) AS rn
  FROM rsvps r
  JOIN invitation_tokens t ON t.id = r.invite_id AND t.wedding_id = r.wedding_id
)
WHERE rn = 1;

DROP TABLE rsvps;
ALTER TABLE rsvps_v2 RENAME TO rsvps;

CREATE INDEX IF NOT EXISTS idx_rsvps_wedding_event ON rsvps(wedding_id, event_id);
CREATE INDEX IF NOT EXISTS idx_rsvps_wedding_guest ON rsvps(wedding_id, guest_id);

-- Full RSVP request idempotency history (prevents stale retries from overwriting newer state)
CREATE TABLE IF NOT EXISTS rsvp_requests (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  guest_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (wedding_id, guest_id, event_id, request_id),
  FOREIGN KEY (guest_id, wedding_id) REFERENCES guests(id, wedding_id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, wedding_id) REFERENCES wedding_events(id, wedding_id) ON DELETE CASCADE
);

-- Rebuild wishes keyed by guest_id with payload_hash (preserves existing V1 wishes)
CREATE TABLE IF NOT EXISTS wishes_v2 (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  guest_id TEXT NOT NULL,
  invite_id TEXT,
  message TEXT NOT NULL,
  moderation_status TEXT NOT NULL DEFAULT 'private' CHECK (moderation_status IN ('private', 'pending', 'approved', 'rejected')),
  idempotency_key TEXT NOT NULL UNIQUE,
  payload_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (guest_id, wedding_id) REFERENCES guests(id, wedding_id) ON DELETE CASCADE
);

INSERT OR IGNORE INTO wishes_v2 (
  id, wedding_id, guest_id, invite_id, message, moderation_status, idempotency_key, payload_hash, created_at
)
SELECT
  w.id, w.wedding_id, t.guest_id, w.invite_id, w.message, w.moderation_status, w.idempotency_key, '', w.created_at
FROM wishes w
JOIN invitation_tokens t ON t.id = w.invite_id AND t.wedding_id = w.wedding_id;

DROP TABLE wishes;
ALTER TABLE wishes_v2 RENAME TO wishes;

CREATE INDEX IF NOT EXISTS idx_wishes_wedding_created ON wishes(wedding_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_wishes_wedding_guest ON wishes(wedding_id, guest_id);

-- Rebuild guest_imports to support durable 'in_progress' reservation + request_fingerprint
CREATE TABLE IF NOT EXISTS guest_imports_v2 (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'previewed', 'committed', 'failed')),
  request_fingerprint TEXT NOT NULL DEFAULT '',
  counts_json TEXT NOT NULL DEFAULT '{}',
  errors_json TEXT NOT NULL DEFAULT '[]',
  result_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT NOT NULL,
  created_by TEXT REFERENCES studio_users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (wedding_id, idempotency_key)
);

INSERT OR IGNORE INTO guest_imports_v2 (
  id, wedding_id, status, request_fingerprint, counts_json, errors_json, result_json, idempotency_key, created_by, created_at, updated_at
)
SELECT
  id, wedding_id, status, '', counts_json, errors_json, result_json, idempotency_key, created_by, created_at, created_at
FROM guest_imports;

DROP TABLE guest_imports;
ALTER TABLE guest_imports_v2 RENAME TO guest_imports;

CREATE INDEX IF NOT EXISTS idx_guest_imports_wedding ON guest_imports(wedding_id, created_at DESC);

-- Durable per-row progress table so mid-import failures resume cleanly without duplicating committed rows
CREATE TABLE IF NOT EXISTS guest_import_items (
  import_id TEXT NOT NULL REFERENCES guest_imports(id) ON DELETE CASCADE,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  row_number INTEGER NOT NULL,
  guest_id TEXT NOT NULL,
  invite_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('created', 'updated')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (import_id, row_number)
);

CREATE INDEX IF NOT EXISTS idx_guest_import_items_wedding ON guest_import_items(wedding_id, import_id);

-- Backfill guest_import_items from V1 guest_imports.result_json.inviteIds where present
INSERT OR IGNORE INTO guest_import_items (import_id, wedding_id, row_number, guest_id, invite_id, action, created_at)
SELECT
  gi.id,
  gi.wedding_id,
  CAST(je.key AS INTEGER) + 2,
  t.guest_id,
  t.id,
  'created',
  gi.created_at
FROM guest_imports gi,
     json_each(gi.result_json, '$.inviteIds') AS je
JOIN invitation_tokens t ON t.id = je.value AND t.wedding_id = gi.wedding_id
WHERE json_valid(gi.result_json)
  AND json_type(gi.result_json, '$.inviteIds') = 'array';

-- Track request fingerprint on delivery_jobs to reject mismatched idempotency key reuse with 409
ALTER TABLE delivery_jobs ADD COLUMN request_fingerprint TEXT NOT NULL DEFAULT '';
