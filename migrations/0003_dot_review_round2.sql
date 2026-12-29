-- Wedding Core V1.1 — Migration 0003: Round 2 Remediations
-- 1. Track retention purge tombstone on weddings (purged_at) so retention cleanup is strictly idempotent
-- 2. Track fenced lease generation on guest_imports so stale workers cannot write after lease reclaim

ALTER TABLE weddings ADD COLUMN purged_at TEXT;

ALTER TABLE guest_imports ADD COLUMN lease_generation INTEGER NOT NULL DEFAULT 1;
