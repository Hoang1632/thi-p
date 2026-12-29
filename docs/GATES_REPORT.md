# Wedding Core V1.1 — Báo Cáo Nghiệm Thu Gates C0–C5 (Bàn Giao Dot Review)

- **Ngày lập:** 29/12/2026
- **Repository:** `https://github.com/Hoang1632/thi-p.git`
- **Nhánh làm việc:** `feat/wedding-core-v1`
- **Phương án kỹ thuật đã chốt:** Phương án B (TypeScript + Hono + Zod + Web Crypto SHA-256/PBKDF2/AES-256-GCM + Cloudflare Workers & D1 + Vitest Workers Runtime)
- **Trạng thái tổng:** **C0–C4 & C5 Local: PASS (25/25 tests, 9/9 suites)** | **C5 Remote Preview Provisioning: NOT RUN (chờ Dot review & Hoàng phê duyệt)**

---

## 1. Bảng Tổng Hợp Trạng Thái Từng Gate

| Gate | Commit | Nội dung chính | Lệnh kiểm thử | Trạng thái |
|---|---|---|---|---|
| **C0** | `3b7b1a6` | Khởi tạo repo độc lập, OpenAPI 3.1 (`openapi.v1.json`), JSON Schema (`invitation.schema.json`), `demo-fixture.json`, D1 migration `0001_init.sql` (14 bảng lõi + session/rate-limit), `README.md`, `wrangler.jsonc` | `npm run typecheck`, `npm test` (5/5 tests) | **PASS** |
| **C1** | `7472c5e` | Auth studio (bootstrap/login/logout/me, PBKDF2-SHA256, bearer session hash), RBAC `wedding_members` cô lập tenant A/B, CRUD weddings/events/media, authenticated draft preview, publish immutable `publication_revisions` | `npm run typecheck`, `npm test` (13/13 tests) | **PASS** |
| **C2** | `b6650a7` | UTF-8 CSV parser & preview (báo lỗi dòng, cảnh báo trùng tên không tự gộp), chunked atomic commit (đã test 500 dòng Unicode) + idempotency key, token 192-bit (SHA-256 hash + AES-256-GCM vault), revoke/reissue/reveal_link, `POST /api/v1/public/invitation/resolve` | `npm run typecheck`, `npm test` (17/17 tests) | **PASS** |
| **C3** | `b63ac9b` | `POST /api/v1/public/rsvp` (upsert, giới hạn `party_size_limit`, chặn chéo tenant), `POST /api/v1/public/wishes` (độc lập RSVP, private mặc định, lọc XSS, idempotency), Admin list RSVPs/Wishes, Export CSV an toàn chống formula injection | `npm run typecheck`, `npm test` (18/18 tests) | **PASS** |
| **C4** | `7adab9c` | Share Adapter V1 (copy link/lời mời, đánh dấu `shared_manually` — không giả `delivered`), Mock Outbox Adapter (test 429 exponential backoff + dừng tại `maxAttempts`, dừng ngay lỗi permanent), khóa cứng `sms.disabled.ts` & `messenger.disabled.ts` (`REAL_DELIVERY_ENABLED="false"`), E2E regression (nâng cấp template giữ nguyên link/RSVP/wish + CORS allowlist) | `npm run typecheck`, `npm test` (21/21 tests) | **PASS** |
| **C5 (Local)** | `3a7f533` | Technical `smoke/index.html` phục vụ tại `GET /smoke` (zero commercial theme), endpoint contract v1 (`/api/v1/contract/*`), test rate limit 429, headers `no-store`/`no-referrer`/`noindex`, `wrangler d1 migrations apply DB --local -y` (35 lệnh SQL), `wrangler deploy --dry-run` (`943.93 KiB` / `156.96 KiB gzip`) | `npm run types`, `npm run typecheck`, `npm run deploy:dry-run`, `npm run db:migrate:local -- -y`, `npm test` (25/25 tests) | **PASS** |
| **C5 (Remote Preview)** | — | Provision D1 preview + deploy preview lên `workers.dev` miễn phí + set secrets + test HTTP live | Chưa chạy theo đúng quy tắc "chỉ provision sau phê duyệt" | **NOT RUN (Chờ duyệt)** |

---

## 2. Nhật Ký Lỗi Kỹ Thuật Đã Phát Hiện & Khắc Phục (Change Log)

1. **Gate C0 — `ajv` không tương thích CSP của Cloudflare Workers (`workerd`):**
   - *Nguyên nhân:* `ajv` dùng `new Function()` và CJS subpath require, bị chặn trong isolate Workers.
   - *Cách xử lý:* Xây dựng validator JSON Schema Draft 2020-12 zero-eval thuần ESM (`tests/helpers/json-schema-validator.ts`) kiểm tra trực tiếp `src/contract/invitation.schema.json`.
   - *Xác minh:* 5/5 contract tests PASS trong `@cloudflare/vitest-plugin`.
2. **Gate C1 — Xung đột kiểu `SubtleCrypto.timingSafeEqual` và `Uint8Array<ArrayBuffer>`:**
   - *Nguyên nhân:* `tsconfig.json` khai báo `"lib": ["ES2022", "WebWorker"]` làm che định nghĩa `SubtleCrypto` của Cloudflare runtime trong `worker-configuration.d.ts`.
   - *Cách xử lý:* Đặt `"lib": ["ES2022"]`, dựa hoàn toàn vào `worker-configuration.d.ts` (do `wrangler types` sinh ra) và chuẩn hóa kiểu trả về `Uint8Array<ArrayBuffer>` trong `src/security/tokens.ts`.
   - *Xác minh:* `tsc --noEmit` đạt 0 lỗi, 13/13 tests PASS.
3. **Gate C4 — So sánh biến môi trường kiểu literal `"false"`:**
   - *Nguyên nhân:* `wrangler types` định kiểu chính xác `REAL_DELIVERY_ENABLED: "false"` từ `wrangler.jsonc`.
   - *Cách xử lý:* Tạo hàm chuẩn `isRealDeliveryEnabled(env)` so sánh qua `String(env.REAL_DELIVERY_ENABLED) === "true"`.
   - *Xác minh:* `tsc --noEmit` đạt 0 lỗi, 21/21 tests PASS.
4. **Gate C5 — Import `smoke/index.html?raw` thất bại khi `wrangler deploy --dry-run`:**
   - *Nguyên nhân:* Hậu tố `?raw` là quy ước của Vite, còn esbuild trong Wrangler yêu cầu khai báo module rule `Text`.
   - *Cách xử lý:* Bổ sung `"rules": [{ "type": "Text", "globs": ["**/*.html"], "fallthrough": true }]` trong `wrangler.jsonc` và import trực tiếp `../../smoke/index.html`.
   - *Xác minh:* `wrangler deploy --dry-run` đóng gói thành công (`156.96 KiB gzip`) và 25/25 Vitest PASS.

---

## 3. Các Điểm Cần Dot Review & Chốt Trước Khi Tiếp Tục

1. **Review mã nguồn & hợp đồng v1 (C0–C5 local):**
   - Kiểm tra `src/contract/openapi.v1.json`, `src/contract/invitation.schema.json`, `migrations/0001_init.sql`, bảo mật tenant isolation, token vault AES-GCM, và chạy `npm test`.
2. **Quyết định Provision Cloudflare Preview (C5 Remote):**
   - [ ] **Lựa chọn 1:** Duyệt provision preview miễn phí trên `workers.dev` + D1 free tier (kiểm tra hạn mức tài khoản trước khi tạo, KHÔNG bật gói trả phí; nạp 3 secret qua `wrangler secret put`: `SESSION_SECRET`, `TOKEN_ENCRYPTION_KEY`, `BOOTSTRAP_ADMIN_KEY`).
   - [ ] **Lựa chọn 2:** Yêu cầu chỉnh sửa bổ sung trên nhánh `feat/wedding-core-v1` trước khi provision.
3. **Quyết định cấu hình sản phẩm trước Gate T0 (`wedding-templates`):**
   - Vai trò V1: Giữ mặc định **studio admin-only** hay mở đăng nhập `couple_viewer` read-only ngay?
   - Thời hạn giữ dữ liệu `retention_days` (hiện mặc định `365` ngày, configurable) và `expires_at` của link khách.
   - Chốt `PUBLIC_INVITE_ORIGIN` thật và 2 mẫu đầu tiên (`ivory/v1`, `crimson/v1`) cho repo `wedding-templates`.

---

## 4. Lệnh Chạy Kiểm Thử Nhanh Cho Dot

```bash
git clone -b feat/wedding-core-v1 https://github.com/Hoang1632/thi-p.git wedding-core
cd wedding-core
npm install
cp .dev.vars.example .dev.vars
npm run types
npm run typecheck
npm run db:migrate:local -- -y
npm test
npm run deploy:dry-run
# Chạy thử server cục bộ và mở http://127.0.0.1:8787/smoke
npm run dev
```
