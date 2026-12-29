# Wedding Core V1.1 — Báo Cáo Nghiệm Thu Vòng 5 (Fix Terminal-State R4 & Thời Hạn Thiệp 15 Ngày)

- **Repository:** `https://github.com/Hoang1632/thi-p.git`
- **Nhánh độc lập vòng 5:** `fix/dot-review-176c9c8` (tách từ `176c9c869d5ad2203cd126440a05bd9511344ba2`, chưa merge và chưa provision Cloudflare)
- **Commit 1 (Fix P1 Terminal-State R4):** `d505d47a87165f084fefdc9362211f923e744778` (`d505d47`)
- **Commit 2 (Feature 15-day Expiry + Admin Extension + Scheduled Cron):** `4f81dba53dac27939b0a32867d56d9008d2143ed` (`4f81dba`)
- **Kết quả kiểm thử tuần tự:**
  - `npm ci`: **PASS** (0 vulnerabilities)
  - `npm run typecheck`: **PASS** (0 lỗi TypeScript)
  - `npm run db:migrate:local -- -y`: **PASS** (`0004_wedding_expiry_15d.sql`, 5 lệnh SQL ✅)
  - `npm test`: **PASS — 18/18 suites, 64/64 tests** *(55 test trước + 3 test Dot R4 + 6 test 15-day expiry & extra R4)*
  - `npm test -- tests/e2e/dot-review-round4.test.ts`: **PASS — 3/3 tests** *(nguyên văn 100%, không BOM, không sửa kỳ vọng)*
  - `npm run deploy:dry-run`: **PASS** (`Total Upload: 1010.48 KiB / gzip: 168.55 KiB`, Cron trigger `*/15 * * * *`)
  - Cloudflare Remote Preview / Gate T0: **NOT RUN** (chờ Dot nghiệm thu vòng 5 & Hoàng phê duyệt)

---

## 1. Phần A — Khép Hoàn Toàn Nhóm Lỗi Terminal-State Vòng 4 (Commit `d505d47`)

| Đường ghi (Mutation) | File sửa | Ràng buộc SQL Commit-Time |
|---|---|---|
| `publishWeddingRevision` | `src/domain/weddings/service.ts` | Gộp `INSERT INTO publication_revisions ... SELECT ... WHERE EXISTS (SELECT 1 FROM weddings WHERE id = ? AND purged_at IS NULL)` và `UPDATE weddings ... WHERE id = ? AND purged_at IS NULL` trong cùng `db.batch()`. Nếu `changes === 0` → không ghi audit, trả `410 WEDDING_PURGED`. |
| `PATCH /api/v1/admin/weddings/:id` | `src/routes/admin-weddings.ts` | Thêm `AND purged_at IS NULL` tại `UPDATE weddings`; kiểm `meta.changes === 0` → không ghi audit, trả `410 WEDDING_PURGED`. |
| `POST /:id/events` & `POST /:id/media` | `src/routes/admin-weddings.ts` | Mọi `INSERT ... SELECT` / `UPDATE` đều kiểm `EXISTS (SELECT 1 FROM weddings WHERE id = ? AND purged_at IS NULL)`; trả `410` khi `changes === 0`. |
| `issue` / `reissue` / `revoke` token | `src/domain/invitations/service.ts` | Toàn bộ lệnh trong batch kiểm `w.purged_at IS NULL`; trả `410` nếu bị purge giữa chừng. |
| `mark-shared` / `mock-dispatch` | `src/domain/deliveries/service.ts` | `INSERT ... SELECT` / `UPDATE` kiểm `w.purged_at IS NULL` + token active; trả `410` khi `changes === 0`. |
| `guest_imports` reserve | `src/domain/guests/service.ts` | `INSERT INTO guest_imports ... SELECT ... WHERE EXISTS (SELECT 1 FROM weddings WHERE id = ? AND purged_at IS NULL AND status != 'archived')`. |

---

## 2. Phần B — Tính Năng Thời Hạn Thiệp 15 Ngày, Gia Hạn & Cron Tự Dọn (Commit `4f81dba`)

1. **Migration `migrations/0004_wedding_expiry_15d.sql`:**
   - Giữ nguyên `retention_days = 365` cho luồng archive-retention; thêm `first_published_at`, `expires_at` (UTC ISO-8601), `expiry_version` và partial index `idx_weddings_expiry_due`.
2. **Mặc định 15 ngày (360 giờ) từ lần publish đầu tiên:**
   - Bản nháp không tính thời hạn (`firstPublishedAt: null, expiresAt: null, lifecycleState: 'draft'`).
   - Publish lần đầu đặt `first_published_at = now` và `expires_at = first_published_at + 360h`.
   - Publish lần 2+, chỉnh nội dung, nhập khách mới hay reissue token đều giữ nguyên `first_published_at` và `expires_at` (`COALESCE`).
3. **API Gia hạn / Chỉnh hạn (`PATCH /api/v1/admin/weddings/:id/expiry`):**
   - Kiểm tra quyền `owner` hoặc `editor` trong `wedding_members` phía server (`viewer` và tenant khác nhận `403`; khách nhận `401`).
   - Hỗ trợ `extendDays` (1–365 ngày) hoặc `expiresAt` (ISO-8601 có offset rõ ràng, lưu UTC), yêu cầu `confirmShorten: true` khi rút ngắn hạn, hỗ trợ optimistic concurrency `expectedVersion` (`409 EXPIRY_VERSION_CONFLICT`).
   - Chặn sửa hạn trên draft (`409`), đã hết hạn (`410 WEDDING_EXPIRED`) hoặc đã purge (`410 WEDDING_PURGED`). Gia hạn giữ nguyên link hợp lệ và **không** hồi sinh token đã thu hồi. Ghi audit tối giản `{ oldExpiresAt, newExpiresAt, expiryVersion }` (không PII).
4. **Khóa truy cập tức thì tại mốc hết hạn UTC:**
   - Tại `now >= wedding.expires_at`, ngay cả khi Cron chưa chạy: `POST /public/invitation/resolve`, `/open`, `/rsvp`, `/wishes` đều trả `404` với **0 PII**; mọi API ghi/reveal/delivery/import/republish của wedding trả `410 WEDDING_EXPIRED`. Nếu token riêng có hạn ngắn hơn thì tôn trọng hạn ngắn hơn.
5. **Cron Trigger tự dọn (`wrangler.jsonc` `*/15 * * * *` + `scheduled()` trong `src/worker.ts`):**
   - Chạy theo batch giới hạn (`batchLimit = 10`) để giữ trong giới hạn Free Tier.
   - Mỗi wedding quá hạn được dọn trong **1 `db.batch()` nguyên tử duy nhất**: xóa `delivery_jobs`, `rsvp_requests`, `rsvps`, `wishes`, `invitation_tokens`, `guest_import_items`, `guest_events`, `invitations`, `guests`, `media_assets`, `publication_revisions`, `wedding_events`; scrub `guest_imports`; đặt tombstone không PII trên `weddings` (`title/bride_name/groom_name = '[PURGED]'`, `status = 'archived'`, `published_revision_id = NULL`, `purged_at = now`).
   - Nếu admin gia hạn thành công trước khi cleanup commit → điều kiện `expires_at <= now` tại SQL trả 0 row, không xóa wedding đã gia hạn. Không ảnh hưởng tenant khác hay mẫu dùng chung.

---

## 3. Giới Hạn Môi Trường Local (Chưa Triển Khai Storage R2 / Remote)

- **Media storage vật lý (R2):** Core V1 hiện chỉ lưu metadata trong bảng `media_assets` (chưa kết nối R2 bucket). Khi nối R2 ở giai đoạn sau, cần bổ sung job xóa object R2 có trạng thái/retry riêng và URL có chữ ký hết hạn không vượt `wedding.expires_at`.
- **D1 Time Travel (7 ngày Free Tier) & Cron Free Tier thực tế:** Chưa đo trên edge remote; giữ làm gate kiểm chứng khi được Hoàng duyệt provision C5 Remote Preview.

---

## 4. Log Kiểm Thử Nguyên Văn

```text
> wedding-core@1.0.0 typecheck
> tsc --noEmit

> wedding-core@1.0.0 test
> vitest run
 Test Files  18 passed (18)
      Tests  64 passed (64)

> vitest run tests/e2e/dot-review-round4.test.ts
stdout | R4 purge and publish interleaving preserves terminal state -> publish after purge true false archived true 1 1
stdout | R4 real transactional failure rolls back purge deletes and tombstone -> transaction rollback null 1 1 0
stdout | R4 in-flight PATCH cannot reopen a purged wedding -> patch after purge true 410 archived Wedding r4-purge-patch true
 Test Files  1 passed (1)
      Tests  3 passed (3)

> wrangler deploy --dry-run
Total Upload: 1010.48 KiB / gzip: 168.55 KiB
```
