# Wedding Core V1.1 — Báo Cáo Khắc Phục Review Vòng 2 Của Dot (Nghiệm Thu Vòng 3)

- **Repository:** `https://github.com/Hoang1632/thi-p.git`
- **Nhánh độc lập vòng 3:** `fix/dot-review-5c73af3` (tách từ `5c73af36d5f79b0eea8dac71c30a474391e87f61`, chưa merge và chưa provision Cloudflare)
- **Commit mã nguồn & tests:** `281bde9ff2204f8ec1e0be92e078878fa8357dc5` (`281bde9`)
- **Kết quả kiểm thử tuần tự:**
  - `npm ci`: **PASS** (0 vulnerabilities)
  - `npm run typecheck`: **PASS** (0 lỗi TypeScript)
  - `npm run db:migrate:local -- -y`: **PASS** (`0003_dot_review_round2.sql`, 3 lệnh SQL ✅)
  - `npm test`: **PASS — 14/14 suites, 48/48 tests**
  - `npm test -- tests/e2e/dot-review-round2.test.ts`: **PASS — 5/5 tests** *(nguyên văn 100%, không chỉnh sửa kỳ vọng)*
  - `npm run deploy:dry-run`: **PASS** (`Total Upload: 980.24 KiB / gzip: 164.22 KiB`)
  - Cloudflare Remote Preview / T0: **NOT RUN** (dừng chờ Dot nghiệm thu vòng 3 & Hoàng phê duyệt)

---

## 1. Đối Chiếu Chi Tiết Từng Hạng Mục Vòng 2

| Mục | Phát hiện của Dot | File & dòng | Giải pháp đã triển khai |
|---|---|---|---|
| **P0-1** | Thu hồi quyền ngay trước khi ghi vẫn ghi RSVP & Wish (2 test) | `src/domain/rsvp/service.ts:28-45,140-235`; `src/domain/wishes/service.ts:80-130` | Chuyển cả `rsvp_requests`/`rsvps` trong `db.batch(...)` và `INSERT INTO wishes` sang SQLite conditional `INSERT ... SELECT ... WHERE EXISTS (...)` kiểm tra nguyên tử tại thời điểm ghi: `t.revoked_at IS NULL`, `expires_at`, `g.active = 1`, `w.status = 'published'`, `w.published_revision_id = ?`, và `guest_events`. Khi bị thu hồi/hết hạn/archive/xóa phạm vi event ngay trước commit → `changes === 0`, 0 row ghi, không tạo idempotency, trả 404. |
| **P0-2** | CSV `overwrite_existing` có 2 dòng trùng tên âm thầm ghi đè cùng 1 khách | `src/domain/guests/service.ts:310-370` | Kiểm tra trùng tên trong **toàn bộ `parsed.validRows`** (cả cùng chunk lẫn khác chunk) TRƯỚC khi ghi chunk 1. Nếu phát hiện tên lặp trong CSV hoặc >1 khách trùng tên trong DB dưới `overwrite_existing` → trả `409 AMBIGUOUS_DUPLICATE` (0 dòng ghi). Giữ `create_separate` cho khách trùng tên thật. |
| **P0-3** | Retention chưa xóa tên khách còn trong `guest_imports.result_json` & đếm purge lần 2 sai (`=1`) | `migrations/0003_dot_review_round2.sql`; `src/security/rate-limit.ts:46-115`; `src/routes/admin-auth.ts:200-226` | Thêm cột `weddings.purged_at`; claim nguyên tử bằng `UPDATE weddings SET purged_at = ? WHERE ... AND status = 'archived' AND purged_at IS NULL ... RETURNING id`; xóa sạch dữ liệu khách và **scrub `guest_imports`** (`result_json='{"purged":true}', errors_json='[]', counts_json='{"purged":true}'`). Hỗ trợ cleanup theo tenant owner (`weddingId`) hoặc global (`studio_admin`). Lần 1=1, lần 2=0, concurrent sum=1. |
| **P1-4** | Hai RSVP đầu tiên đồng thời trả 2 ID khác nhau | `src/domain/rsvp/service.ts:125-138` | Sinh canonical deterministic RSVP ID `rsv_<sha256(wedding_id:guest_id:event_id).slice(0,24)>` (tái dùng ID cũ nếu đã có row nâng cấp). Cả 2 request đồng thời và mọi replay đều trả cùng 1 canonical ID khớp 100% với `rsvps.id` trong DB. |
| **P1-5** | Migration `0002` lỗi `UNIQUE` trên DB V1 có nhiều token active/khách | `migrations/0002_dot_review_fixes.sql:23-85,154-168`; `tests/integration/migration-v1-upgrade.test.ts` | Thêm bước revoke tất định các token cũ thừa (giữ token mới nhất theo `created_at DESC, id DESC`, không xóa row) trước khi tạo partial unique index; bảo toàn RSVP mới nhất (`ROW_NUMBER()`), bảo toàn wish có `guest_id`, và backfill `guest_import_items` từ `result_json.inviteIds` qua `json_each`. Đã viết test tự động chạy trên DB V1 thật có 2 token unrevoked. |
| **Fenced Lease** | Source review: import reclaim >30s thiếu owner generation | `migrations/0003_dot_review_round2.sql`; `src/domain/guests/service.ts:176-520` | Thêm `guest_imports.lease_generation` tăng nguyên tử khi reclaim/retry; mọi câu ghi trong từng chunk batch, finalize và catch đều ràng buộc `lease_generation = myLeaseGeneration`. Worker cũ thức dậy ghi 0 dòng, nhận `409 IMPORT_LEASE_LOST` và không ghi đè trạng thái của worker mới. |

---

## 2. Log Kiểm Thử Nguyên Văn

```text
> wedding-core@1.0.0 typecheck
> tsc --noEmit

> wedding-core@1.0.0 db:migrate:local
> wrangler d1 migrations apply DB --local -y
🚣 3 commands executed successfully.
0003_dot_review_round2.sql ✅

> wedding-core@1.0.0 test
> vitest run
 Test Files  14 passed (14)
      Tests  48 passed (48)

> vitest run tests/e2e/dot-review-round2.test.ts
stdout | revocation before RSVP transaction must reject write -> revoked before batch true false 0
stdout | revocation before wish write rejects write -> revoked before wish write true false 0
stdout | duplicate input rows may not silently overwrite same guest -> ambiguous input overwrite 409 undefined Thân mời
stdout | cleanup deletes guest personal names still in import history and counts purge once -> retention import name remains, purge counts false 1 0
stdout | two concurrent first RSVP writes must return the same stable ID -> concurrent initial RSVP 200 200 same id true stored matches true true

 Test Files  1 passed (1)
      Tests  5 passed (5)

> wrangler deploy --dry-run
Total Upload: 980.24 KiB / gzip: 164.22 KiB
```

---

## 3. Minh Bạch Về Phạm Vi Nâng Cấp V1 & Giới Hạn Còn Lại

- **Nâng cấp V1 → 0002/0003:** Đã chứng minh bằng test tự động ([migration-v1-upgrade.test.ts](../../tests/integration/migration-v1-upgrade.test.ts)) cho token đa bản ghi, RSVP mới nhất, wishes có `guest_id` và backfill `guest_import_items`. Ghi nhận trung thực: các `requestId` RSVP lịch sử trước thời điểm chạy `0002` không thể tự suy ngược vào `rsvp_requests` (áp dụng đầy đủ cho mọi request sau nâng cấp); các bản ghi `wishes` cũ giữ `idempotency_key` gốc và sử dụng so sánh `existing.message !== sanitized` khi `payload_hash` rỗng.
- **Chưa chạy Remote / T0:** Chưa provision Cloudflare Preview, chưa bật Cron Trigger tự động cho cleanup, chưa xử lý dữ liệu khách thật và chưa mở repo `wedding-templates`.
