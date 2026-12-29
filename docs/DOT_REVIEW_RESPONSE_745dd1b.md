# Wedding Core V1.1 — Báo Cáo Khắc Phục Review Vòng 3 Của Dot (Nghiệm Thu Vòng 4)

- **Repository:** `https://github.com/Hoang1632/thi-p.git`
- **Nhánh độc lập vòng 4:** `fix/dot-review-745dd1b` (tách từ `745dd1bd624604e841175fdf3d5fe473c31b58a4`, chưa merge và chưa provision Cloudflare)
- **Commit mã nguồn & tests:** `7448cd24c7c99904ee84b318d085f781b7aba13b` (`7448cd2`)
- **Kết quả kiểm thử tuần tự:**
  - `npm ci`: **PASS** (0 vulnerabilities)
  - `npm run typecheck`: **PASS** (0 lỗi TypeScript)
  - `npm test`: **PASS — 16/16 suites, 55/55 tests** *(48 test trước + 3 test Dot R3 + 4 regression R3 mới)*
  - `npm test -- tests/e2e/dot-review-round3.test.ts`: **PASS — 3/3 tests** *(nguyên văn 100%, không BOM, không sửa kỳ vọng)*
  - `npm run deploy:dry-run`: **PASS** (`Total Upload: 986.14 KiB / gzip: 165.27 KiB`)
  - Cloudflare Remote Preview / Gate T0: **NOT RUN** (chờ Dot nghiệm thu vòng 4 & Hoàng phê duyệt)

---

## 1. Bảng Đối Chiếu Khắc Phục Chi Tiết

| Mục | Phát hiện vòng 3 của Dot | File & dòng | Giải pháp đã triển khai |
|---|---|---|---|
| **P0-1** | Purge đánh dấu `purged_at` trước khi chạy batch xóa → lỗi batch khiến retry bỏ qua wedding còn guest | `src/security/rate-limit.ts:44-160` | Gộp toàn bộ các câu `DELETE` (có guard `EXISTS` wedding `archived` + `purged_at IS NULL` + quá `retention_days`), lệnh hủy lease + scrub `guest_imports` (`status='failed'`, `lease_generation = lease_generation + 1`, xóa PII trong JSON) và câu cuối `UPDATE weddings SET purged_at = ?` vào **MỘT `db.batch()` nguyên tử duy nhất**. Nếu batch lỗi, toàn bộ rollback nên retry chạy lại trọn vẹn; chỉ cộng `purgedArchivedWeddings` khi câu `UPDATE weddings` cuối cùng trả `changes === 1`. |
| **P0-2** | Wedding đã purge vẫn nhận guest mới qua API & lease đang chạy trước purge không bị hủy | `src/db/queries.ts:32-41`; `src/domain/guests/service.ts:176-235,415-432,630-660`; `src/domain/invitations/service.ts:165-177`; `src/domain/weddings/service.ts:212-215`; `src/routes/admin-weddings.ts`; `src/routes/admin-guests.ts`; `src/routes/admin-deliveries.ts` | Định nghĩa trạng thái terminal `purged_at IS NOT NULL`: mọi mutation/replay (`PATCH`, `events`, `media`, `publish`, `import/preview`, `import/commit` kể cả replay key cũ, `invites`, `deliveries/preview|mark-shared|mock-dispatch`) trả **410 `WEDDING_PURGED`**. Trong SQL, `LEASE_GUARD_SQL`, heartbeat và finalize trên `guest_imports` đều kiểm `w.purged_at IS NULL AND w.status != 'archived'`, đồng thời purge hủy lease nguyên tử → in-flight import bị chặn với 0 row ghi. |
| **P1-3** | RSVP có thể vượt `party_size_limit` bị giảm ngay trước commit | `src/domain/rsvp/service.ts:32-60,150-260` | Đưa kiểm tra `(? = 'declined' OR ? <= g.party_size_limit)` trực tiếp vào `ACTIVE_RSVP_AUTH_GUARD_SQL` trên **cả 2 câu ghi `rsvp_requests` và `rsvps`** trong `db.batch()`. Khi bị từ chối do vượt limit mới: 0 row trong `rsvps`, 0 row trong `rsvp_requests`, trả `409 PARTY_SIZE_LIMIT_EXCEEDED`; cho phép `declined` với `partySize=0`; retry hợp lệ giữ nguyên canonical ID; RSVP lịch sử đã commit trước khi giảm limit được bảo toàn. |
| **Source Review** | Kiểm hết hạn theo đồng hồ UTC thật tại SQLite & Wish guard phải kiểm event còn trong published snapshot | `src/domain/rsvp/service.ts:45-58`; `src/domain/wishes/service.ts:95-120`; `src/domain/invitations/service.ts:36-58,285-305` | Chuyển toàn bộ kiểm tra `expires_at` sang `strftime('%Y-%m-%dT%H:%M:%fZ', t.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')` tại SQLite. Cả RSVP và Wish đều `JOIN publication_revisions pr` + `json_each(pr.validated_content_json, '$.events')` để xác nhận `ge.event_id` thực sự thuộc bản snapshot đã publish. Đã test hết hạn tự nhiên qua delay 350ms và wish khi scope đổi sang event nháp. |

---

## 2. Chính Sách Nghiệp Vụ & Migration Trước Remote

- **Chính sách RSVP khi admin hạ `party_size_limit`:** Các RSVP đã commit hợp lệ trước khi giảm hạn mức được **giữ nguyên** (không tự động xóa hoặc thay đổi phản hồi lịch sử). Mọi ghi/cập nhật mới sau thời điểm giảm hạn mức bắt buộc thỏa mãn hạn mức hiện hành (hoặc `declined` với `partySize = 0`).
- **Chính sách Migration trước Cloudflare Remote:** Hiện **chưa có D1 remote/production nào được tạo**. Khi được phê duyệt C5 Remote Preview, hệ thống sẽ provision một D1 preview mới sạch và áp tuần tự `0001_init.sql` → `0002_dot_review_fixes.sql` → `0003_dot_review_round2.sql`. Từ thời điểm tồn tại D1 remote, áp dụng tuyệt đối quy tắc forward-only migration (không sửa file migration đã áp).

---

## 3. Log Kiểm Thử Nguyên Văn

```text
> wedding-core@1.0.0 typecheck
> tsc --noEmit

> wedding-core@1.0.0 test
> vitest run
 Test Files  16 passed (16)
      Tests  55 passed (55)

> vitest run tests/e2e/dot-review-round3.test.ts
stdout | tests/e2e/dot-review-round3.test.ts > R3 cleanup failure must leave purge retryable
purge retry true 1 0
stdout | tests/e2e/dot-review-round3.test.ts > R3 a purged wedding must not accept new guests through API
purged wedding reimport 410 0 0
stdout | tests/e2e/dot-review-round3.test.ts > R3 RSVP cannot exceed party size reduced before commit
party limit race true false null

 ✓ tests/e2e/dot-review-round3.test.ts (3 tests) 690ms
 Test Files  1 passed (1)
      Tests  3 passed (3)

> wrangler deploy --dry-run
Total Upload: 986.14 KiB / gzip: 165.27 KiB
```
