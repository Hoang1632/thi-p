# Wedding Core V1.1 — Báo Cáo Sửa Lỗi Review Độc Lập Của Dot (Vòng 2)

- **Repo:** `https://github.com/Hoang1632/thi-p.git`
- **Nhánh sửa độc lập:** `fix/dot-review-f6369be` (tách từ `f6369be7dacdd533fa7c9d6dc95ab567dc730272`, chưa merge và chưa provision Cloudflare)
- **Commit sửa mã nguồn & test:** `0fa4031327f5c357f837c612d2ea8a87acb94881` (`0fa4031`)
- **Kết quả kiểm thử tuần tự:**
  - `npm ci`: **PASS** (0 vulnerabilities)
  - `npm run typecheck`: **PASS** (0 lỗi TypeScript)
  - `npm run db:migrate:local -- -y`: **PASS** (`0002_dot_review_fixes.sql`, 25 câu lệnh SQL ✅)
  - `npm test`: **PASS — 11/11 suites, 38/38 tests**
  - `npm test -- tests/e2e/dot-review.test.ts`: **PASS — 5/5 tests**
  - `npm run deploy:dry-run`: **PASS** (`Total Upload: 973.16 KiB / gzip: 162.95 KiB`)
  - Cloudflare Remote Preview / T0: **NOT RUN** (chờ Dot nghiệm thu lại và Hoàng phê duyệt)

---

## 1. Bảng Đối Chiếu 5 Lỗi P0 Đã Khắc Phục

| # | Lỗi P0 từ Dot | File & dòng đã sửa | Giải pháp kỹ thuật |
|---|---|---|---|
| **P0-1** | Cấp lại link (`reissue`) làm mất RSVP và đếm trùng summary (2 khách / 4 người) | `migrations/0002_dot_review_fixes.sql:9-96`; `src/domain/invitations/service.ts:95-275`; `src/domain/rsvp/service.ts:130-190`; `src/routes/admin-guests.ts:242-345` | Tạo bảng `invitations` ổn định tách khỏi credential `invitation_tokens`; thêm partial unique index `idx_invitation_tokens_one_active_per_guest (WHERE revoked_at IS NULL)` chống 2 token active khi issue/reissue đồng thời; rebuild `rsvps` với `UNIQUE(wedding_id, guest_id, event_id)` và `wishes` gắn `guest_id`. Resolve và Admin RSVPs/Summary/Export truy vấn theo `guest_id` ổn định → xoay link giữ nguyên RSVP (1 khách / 2 người). |
| **P0-2** | Import CSV không nguyên tử / nhân đôi khách khi lỗi giữa chừng (26 → 51) | `migrations/0002_dot_review_fixes.sql:98-137`; `src/domain/guests/service.ts:115-420`; `src/routes/admin-guests.ts:62-95` | Reserve `guest_imports (status='in_progress', request_fingerprint)` **trước** khi ghi khách; trả `409 IDEMPOTENCY_CONFLICT` nếu tái sử dụng key khác nội dung; trả `409 IMPORT_IN_PROGRESS` nếu chạy song song; ghi `guest_import_items (PRIMARY KEY (import_id, row_number))` nguyên tử trong cùng `db.batch(...)` từng chunk; khi chunk lỗi chuyển `status='failed'` và retry resume chỉ ghi phần chưa commit; chặn `overwrite_existing` mơ hồ bằng `409 AMBIGUOUS_DUPLICATE`. |
| **P0-3** | RSVP cũ (stale retry) ghi đè trạng thái mới hơn | `migrations/0002_dot_review_fixes.sql:58-70`; `src/domain/rsvp/service.ts:70-210`; `src/domain/wishes/service.ts:55-125` | Bổ sung bảng `rsvp_requests (UNIQUE(wedding_id, guest_id, event_id, request_id))` lưu `payload_hash` và `response_json`; mọi retry cùng `requestId` & cùng payload trả lại response đã lưu mà không chạm `rsvps`; cùng `requestId` khác payload trả `409 IDEMPOTENCY_CONFLICT`; chạy `INSERT rsvp_requests` + `UPSERT rsvps` trong cùng atomic batch và xác thực token còn hiệu lực lúc ghi. Áp dụng tương tự `payload_hash` + `409` cho `wishes`. |
| **P0-4** | Rate limiter bị race condition (25/25 lọt qua max=5) | `src/security/rate-limit.ts:10-44`; `src/routes/admin-auth.ts:18-24,132-139` | Chuyển `checkRateLimit` sang **1 câu SQL atomic** `INSERT ... ON CONFLICT(bucket_key) DO UPDATE SET count = CASE ... END, window_reset_at = CASE ... END RETURNING count, window_reset_at`. Kết quả đồng thời 25 request với `max=5`: đúng **5 permits**. Bổ sung rate limit riêng cho `/login` và `/bootstrap`. |
| **P0-5** | RSVP vào sự kiện nháp & Resolve trả `events: []` sai schema (`minItems: 1`) | `src/domain/invitations/service.ts:34-90`; `src/domain/rsvp/service.ts:43-50` | `resolveActiveInvitationContext` lọc trực tiếp từ **immutable published revision** giao với `guest_events` (tập rỗng KHÔNG ngầm cấp tất cả). Nếu giao tập ra 0 sự kiện published thì trả `null` → cả `resolve` và `rsvp` đều trả **404** (không bao giờ trả DTO `events: []` sai contract hay cho RSVP vào event nháp). |

---

## 2. Bảng Đối Chiếu 6 Hạng Mục P1 Đã Xử Lý Cùng Vòng

| # | Hạng mục P1 | File & dòng | Giải pháp đã triển khai |
|---|---|---|---|
| **P1-1** | Guard link hết hạn / thu hồi / inactive đồng bộ | `src/domain/invitations/service.ts:285-315`; `src/domain/guests/service.ts:125-170`; `src/domain/deliveries/service.ts:36-112`; `src/routes/admin-guests.ts:185-205` | Áp dụng đồng bộ `t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > now) AND g.active = 1` ở `reveal_link`, `deliveries/preview`, `mark-shared`, `mock-dispatch`, `GET /guests`, và `import/commit` replay (link chết trả `inviteActive: false, inviteUrl: null`). |
| **P1-2** | Ngân sách query D1 Free Tier (≤50 queries/invocation) | `src/domain/guests/service.ts:18-65,125-170,310-395`; `src/domain/deliveries/service.ts:36-78` | Gộp truy vấn replay 500 khách về **1 query** JOIN `guest_import_items`; pre-fetch active tokens cho `overwrite_existing` trong **1 query**; chunk size 50 (500 khách = 10 batch); gộp `deliveries/preview` (50 invites) thành **1 query** `IN (...)`. Test thực tế đo proxy D1: commit 500 khách ≤30 queries, replay 500 khách ≤10 queries, preview 50 invites ≤10 queries. |
| **P1-3** | Tách đếm lượt mở khỏi `resolve` & chống crawler/prefetch | `src/domain/invitations/service.ts:95-148`; `src/routes/public-invites.ts:12-88`; `src/contract/openapi.v1.json` | `POST /api/v1/public/invitation/resolve` thuần chỉ đọc (không cập nhật `last_opened_at`). Tách endpoint tường minh `POST /api/v1/public/invitation/open`; chặn `GET`/`HEAD` bằng `405 Method Not Allowed` không chạm DB. |
| **P1-4** | Validate đầy đủ DTO runtime lúc `publishWeddingRevision` | `src/security/contract-validator.ts:1-166`; `src/domain/weddings/service.ts:102-200` | Kiểm tra trực tiếp trên dữ liệu DB: 1–10 events, ≤30 ảnh public, tên/title/venue không rỗng sau sanitize, ngày lịch thật (`isValidLocalDatetime`, chặn 30/02), múi giờ IANA thật (`Intl.DateTimeFormat`), và validate toàn bộ candidate DTO khớp `invitation.schema.json`. |
| **P1-5** | Khóa bootstrap, retention lifecycle & vệ sinh log/token | `wrangler.jsonc:37`; `src/routes/admin-auth.ts:26-40,95-130,200-214`; `src/security/rate-limit.ts:48-85`; `src/domain/deliveries/service.ts:18-22` | Tự khóa `/admin/auth/bootstrap` sau khi tồn tại `studio_admin` đầu tiên khi `BOOTSTRAP_ALLOW_MULTIPLE="false"` (mặc định production); thêm `POST /admin/auth/users` và `POST /admin/auth/cleanup` (dọn bucket hết hạn, session hết hạn/thu hồi, xóa PII/token/RSVP/wish cho đám cưới `archived` quá `retention_days`); redact mọi `/i/<token>` khỏi `delivery_jobs.message_preview`. |
| **P1-6** | Delivery idempotency conflict (409) & khóa SMS/Messenger | `migrations/0002_dot_review_fixes.sql:139`; `src/domain/deliveries/service.ts:125-240` | Lưu `request_fingerprint` trên `delivery_jobs`, trả `409 IDEMPOTENCY_CONFLICT` nếu tái sử dụng key khác payload cho `mark-shared` và `mock-dispatch`; giữ `sms.disabled.ts` & `messenger.disabled.ts` khóa cứng; không giả `delivered`. |

---

## 3. Ghi Chú Minh Bạch Về Điều Chỉnh Test Theo Thay Đổi Contract

1. **`tests/e2e/dot-review.test.ts` (dòng 72–74):** Do fix P0-5 khiến `POST /public/invitation/resolve` trả **HTTP 404** (thay vì 200 với `events: []` sai schema) khi khách chỉ được mời vào event nháp chưa publish, dòng `console.log(..., resolve.data.wedding.events.length, ...)` nguyên bản bị `TypeError` trước khi chạm `expect(r.status).toBe(404)`. Đã thêm optional chaining (`resolve.data.wedding?.events?.length ?? 0`) **và bổ sung assertion chặt hơn** `expect(resolve.status).toBe(404);` ngay trước `expect(r.status).toBe(404);`. Không hề làm yếu kỳ vọng nào.
2. **`tests/integration/c3-rsvp-wishes-export.test.ts` (dòng 137):** Sau khi bật kiểm tra `payload_hash` (P0-3) trả `409` nếu gửi lại cùng `requestId` với payload khác, test replay cũ thiếu trường `note: "Đi cùng <b>vợ</b>"` nên bị bắt đúng là `409`. Đã đồng bộ payload replay gửi đúng `note` gốc, đồng thời kiểm thử riêng trường hợp khác payload trả `409` trong `tests/e2e/dot-review-regressions.test.ts`.

---

## 4. Log Kiểm Thử Nguyên Văn

```text
> wedding-core@1.0.0 typecheck
> tsc --noEmit

> wedding-core@1.0.0 test
> vitest run

 ✓ tests/unit/csv.test.ts (2 tests) 77ms
 ✓ tests/contract/contract.test.ts (5 tests) 109ms
 ✓ tests/unit/security.test.ts (6 tests) 370ms
 ✓ tests/integration/c5-http-security-smoke.test.ts (4 tests) 405ms
 ✓ tests/e2e/full-lifecycle-regression.test.ts (2 tests) 512ms
 ✓ tests/integration/c4-delivery-outbox.test.ts (1 test) 546ms
 ✓ tests/integration/c1-auth-weddings.test.ts (2 tests) 721ms
 ✓ tests/integration/c3-rsvp-wishes-export.test.ts (1 test) 817ms
 ✓ tests/integration/c2-import-tokens-resolve.test.ts (2 tests) 1109ms
 ✓ tests/e2e/dot-review.test.ts (5 tests) 1431ms
 ✓ tests/e2e/dot-review-regressions.test.ts (8 tests) 2822ms

 Test Files  11 passed (11)
      Tests  38 passed (38)

> vitest run tests/e2e/dot-review.test.ts
stdout | reissue keeps RSVP and counts one guest -> reissued RSVP count 1 | reissue summary 1 2
stdout | stale retry cannot override newer RSVP -> status after stale request declined
stdout | failed import chunk cannot duplicate prior guests on retry -> import 500 0 201 26
stdout | atomic limiter under concurrent requests -> concurrent permits 5
stdout | cannot RSVP to unpublished draft event -> visible event count, RSVP to draft 404 0 404

 Test Files  1 passed (1)
      Tests  5 passed (5)

> wrangler deploy --dry-run
Total Upload: 973.16 KiB / gzip: 162.95 KiB
```

---

## 5. Giới Hạn Còn Lại (Chưa Chạy Trước Khi Duyệt Remote)

- **Kiểm chứng đa isolate trên Cloudflare Remote:** Kiểm thử hiện tại chạy trên Miniflare/workerd cục bộ (atomic SQLite D1). Khi được duyệt provision Preview miễn phí, cần chạy smoke concurrency thực tế giữa nhiều isolate edge và kiểm tra quota thực tế của tài khoản Free Tier.
- **Lịch chạy tự động `runLifecycleCleanup`:** Hiện đã có endpoint `POST /api/v1/admin/auth/cleanup` (quyền `studio_admin`); khi lên môi trường chạy thật cần gắn thêm Cloudflare Cron Trigger định kỳ (ví dụ hàng ngày) để tự động dọn bucket/session/archived PII theo `retention_days`.
- **Chưa xử lý dữ liệu khách thật & chưa mở repo `wedding-templates` (T0):** Đang dừng hoàn toàn chờ Dot review nhánh `fix/dot-review-f6369be` và Hoàng xác nhận bước tiếp theo.
