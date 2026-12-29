-- Wedding Core V1.1 — Migration 0002: Dot Review P0/P1 Remediations
-- 1. Stable invitation identity (invitations) + partial unique index for active tokens
-- 2. Stable guest-keyed rsvps (UNIQUE(wedding_id, guest_id, event_id)) + rsvp_requests idempotency log
-- 3. Guest-keyed wishes with payload_hash conflict detection
-- 4. Durable/resumable guest_imports (in_progress + request_fingerprint) + guest_import_items
-- 5. Delivery jobs request_fingerprint for idempotency conflict detection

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

INSERT OR IGNORE INTO rsvps_v2 (
  id, wedding_id, guest_id, invite_id, event_id, status, party_size, note, last_request_id, updated_at
)
SELECT
  r.id, r.wedding_id, t.guest_id, r.invite_id, r.event_id, r.status, r.party_size, r.note, r.last_request_id, r.updated_at
FROM rsvps r
JOIN invitation_tokens t ON t.id = r.invite_id AND t.wedding_id = r.wedding_id
ORDER BY r.updated_at DESC;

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

-- Rebuild wishes keyed by guest_id with payload_hash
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

-- Track request fingerprint on delivery_jobs to reject mismatched idempotency key reuse with 409
ALTER TABLE delivery_jobs ADD COLUMN request_fingerprint TEXT NOT NULL DEFAULT '';
