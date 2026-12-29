-- Wedding Core V1.1 — Migration 0004: 15-Day Active Wedding Expiry & Extension
-- Keeps existing retention_days (365) intact for archived-retention cleanup.
-- Adds wedding-level first_published_at, expires_at (UTC ISO-8601), and optimistic expiry_version.

ALTER TABLE weddings ADD COLUMN first_published_at TEXT;
ALTER TABLE weddings ADD COLUMN expires_at TEXT;
ALTER TABLE weddings ADD COLUMN expiry_version INTEGER NOT NULL DEFAULT 1;

-- Index for bounded Cron batch scans of expired weddings awaiting cleanup
CREATE INDEX IF NOT EXISTS idx_weddings_expiry_due
  ON weddings(purged_at, expires_at)
  WHERE purged_at IS NULL AND expires_at IS NOT NULL;
