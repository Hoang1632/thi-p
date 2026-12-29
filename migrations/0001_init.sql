-- Wedding Core V1.1 — Initial Idempotent D1 Schema Migration
-- Compatible with Cloudflare D1 (SQLite)
-- All tenant-owned relationships enforce composite (id, wedding_id) foreign keys.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS studio_users (
  id TEXT PRIMARY KEY,
  identity_provider_id TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('studio_admin', 'studio_editor', 'couple_viewer')),
  password_hash TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES studio_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS weddings (
  id TEXT PRIMARY KEY,
  studio_id TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  bride_name TEXT NOT NULL,
  groom_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
  timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  template_id TEXT NOT NULL DEFAULT 'ivory',
  template_version TEXT NOT NULL DEFAULT '1',
  theme_json TEXT NOT NULL DEFAULT '{}',
  draft_content_json TEXT NOT NULL DEFAULT '{}',
  published_revision_id TEXT,
  retention_days INTEGER NOT NULL DEFAULT 365 CHECK (retention_days > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS wedding_members (
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES studio_users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'editor', 'viewer')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (wedding_id, user_id)
);

CREATE TABLE IF NOT EXISTS wedding_events (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  slug TEXT NOT NULL,
  side TEXT NOT NULL DEFAULT 'both' CHECK (side IN ('groom', 'bride', 'both')),
  title TEXT NOT NULL,
  local_datetime TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Ho_Chi_Minh',
  venue TEXT NOT NULL,
  address TEXT NOT NULL DEFAULT '',
  maps_url TEXT,
  lunar_date_display TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (wedding_id, slug),
  UNIQUE (id, wedding_id)
);

CREATE TABLE IF NOT EXISTS publication_revisions (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  revision_number INTEGER NOT NULL CHECK (revision_number >= 1),
  template_id TEXT NOT NULL,
  template_version TEXT NOT NULL,
  validated_content_json TEXT NOT NULL,
  published_by TEXT REFERENCES studio_users(id) ON DELETE SET NULL,
  published_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (wedding_id, revision_number),
  UNIQUE (id, wedding_id)
);

CREATE TABLE IF NOT EXISTS media_assets (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL,
  url TEXT NOT NULL,
  width INTEGER CHECK (width IS NULL OR width > 0),
  height INTEGER CHECK (height IS NULL OR height > 0),
  alt TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'private')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (wedding_id, object_key)
);

CREATE TABLE IF NOT EXISTS guests (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  salutation TEXT NOT NULL DEFAULT 'Thân mời',
  party_size_limit INTEGER NOT NULL DEFAULT 2 CHECK (party_size_limit >= 1 AND party_size_limit <= 20),
  contact_phone TEXT,
  facebook_url TEXT,
  notes TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (id, wedding_id)
);

CREATE TABLE IF NOT EXISTS guest_events (
  guest_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (guest_id, event_id),
  FOREIGN KEY (guest_id, wedding_id) REFERENCES guests(id, wedding_id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, wedding_id) REFERENCES wedding_events(id, wedding_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS invitation_tokens (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  guest_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_ciphertext TEXT,
  token_iv TEXT,
  revoked_at TEXT,
  expires_at TEXT,
  last_opened_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (id, wedding_id),
  FOREIGN KEY (guest_id, wedding_id) REFERENCES guests(id, wedding_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS rsvps (
  id TEXT PRIMARY KEY,
  invite_id TEXT NOT NULL,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('attending', 'declined', 'maybe')),
  party_size INTEGER NOT NULL DEFAULT 1 CHECK (party_size >= 0 AND party_size <= 20),
  note TEXT,
  last_request_id TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (invite_id, event_id),
  FOREIGN KEY (invite_id, wedding_id) REFERENCES invitation_tokens(id, wedding_id) ON DELETE CASCADE,
  FOREIGN KEY (event_id, wedding_id) REFERENCES wedding_events(id, wedding_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS wishes (
  id TEXT PRIMARY KEY,
  invite_id TEXT NOT NULL,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  moderation_status TEXT NOT NULL DEFAULT 'private' CHECK (moderation_status IN ('private', 'pending', 'approved', 'rejected')),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (invite_id, wedding_id) REFERENCES invitation_tokens(id, wedding_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS guest_imports (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('previewed', 'committed', 'failed')),
  counts_json TEXT NOT NULL DEFAULT '{}',
  errors_json TEXT NOT NULL DEFAULT '[]',
  result_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT NOT NULL,
  created_by TEXT REFERENCES studio_users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (wedding_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS delivery_jobs (
  id TEXT PRIMARY KEY,
  wedding_id TEXT NOT NULL REFERENCES weddings(id) ON DELETE CASCADE,
  invite_id TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('share_manual', 'mock_v2', 'sms_disabled', 'messenger_disabled')),
  message_revision INTEGER NOT NULL DEFAULT 1,
  message_preview TEXT NOT NULL DEFAULT '',
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN (
    'draft',
    'shared_manually',
    'queued',
    'retry_scheduled',
    'sent',
    'failed_permanent',
    'failed_max_attempts'
  )),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 3 CHECK (max_attempts >= 1),
  next_retry_at TEXT,
  last_error TEXT,
  provider_receipt_id TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (invite_id, wedding_id) REFERENCES invitation_tokens(id, wedding_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  actor_id TEXT,
  wedding_id TEXT REFERENCES weddings(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  timestamp TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  metadata_minimal TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_reset_at INTEGER NOT NULL
);

-- Indexes for tenant-scoped queries and token lookup
CREATE INDEX IF NOT EXISTS idx_admin_sessions_user ON admin_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_hash ON admin_sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_wedding_members_user ON wedding_members(user_id);
CREATE INDEX IF NOT EXISTS idx_wedding_events_wedding ON wedding_events(wedding_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_publication_revisions_wedding ON publication_revisions(wedding_id, revision_number DESC);
CREATE INDEX IF NOT EXISTS idx_media_assets_wedding ON media_assets(wedding_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_guests_wedding ON guests(wedding_id, active);
CREATE INDEX IF NOT EXISTS idx_guests_wedding_name ON guests(wedding_id, display_name);
CREATE INDEX IF NOT EXISTS idx_guest_events_wedding_guest ON guest_events(wedding_id, guest_id);
CREATE INDEX IF NOT EXISTS idx_invitation_tokens_wedding ON invitation_tokens(wedding_id);
CREATE INDEX IF NOT EXISTS idx_invitation_tokens_guest ON invitation_tokens(guest_id);
CREATE INDEX IF NOT EXISTS idx_invitation_tokens_hash ON invitation_tokens(token_hash);
CREATE INDEX IF NOT EXISTS idx_rsvps_wedding_event ON rsvps(wedding_id, event_id);
CREATE INDEX IF NOT EXISTS idx_wishes_wedding_created ON wishes(wedding_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_guest_imports_wedding ON guest_imports(wedding_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_delivery_jobs_wedding_status ON delivery_jobs(wedding_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_events_wedding_ts ON audit_events(wedding_id, timestamp DESC);
