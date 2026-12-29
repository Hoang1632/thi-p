# Wedding Core (V1.1)

Backend API độc lập (Cloudflare Workers + D1 + TypeScript) cho dịch vụ thiết kế thiệp cưới online.
Dự án này tuân thủ nguyên tắc **CORE-FIRST** và tách biệt hoàn toàn với repository giao diện `wedding-templates` (triển khai riêng từ Gate T0).

## 1. Ranh giới 2 Repository

| `wedding-core` (Repo này) | `wedding-templates` (Repo riêng — làm sau) |
|---|---|
| API TypeScript (Hono + Zod), D1 SQL, Auth/RBAC, Revisions, CSV Import, 128-bit Tokens, RSVP, Wishes, Share/Outbox | HTML/CSS/JS, ảnh, font, animation, phong bì theo từng mẫu khách |
| Cloudflare Worker + D1 riêng | Cloudflare Workers Static Assets riêng, **không** có binding D1 |
| Không chứa mã giao diện thiệp thương mại | Không tự sinh token, không truy cập DB, không nắm API secret |

## 2. Kiến trúc Tổng thể

```text
STUDIO / ADMIN                            KHÁCH MỜI
  │                                             │
  │ đăng nhập / import / publish                │ mở URL /i/<token>
  ▼                                             ▼
┌─────────────────────────────┐      ┌─────────────────────────────┐
│ WEDDING CORE (Repo này)     │◄────►│ WEDDING TEMPLATES (Sau này) │
│ Cloudflare Worker (API v1)  │HTTPS │ Static HTML / CSS / JS      │
│ Hono + Zod + Web Crypto     │JSON  │ Chỉ gọi Public Contract v1  │
└─────────────┬───────────────┘      └─────────────────────────────┘
              │
              ▼
          D1 SQL (14 bảng + session/rate-limit)
              │
              ├── Share Adapter (V1: copy link/lời mời, đánh dấu thủ công)
              ├── Mock Outbox Adapter (V1: test backoff 429 / permanent stop)
              └── SMS / Messenger Adapters (*.disabled.ts — khóa ở V1)
```

## 3. Hợp đồng API & Fixtures (v1)

- OpenAPI 3.1: `src/contract/openapi.v1.json`
- Public DTO JSON Schema: `src/contract/invitation.schema.json`
- Demo Fixture (không PII thật): `src/contract/demo-fixture.json`
- D1 Initial Migration: `migrations/0001_init.sql`

## 4. Hướng dẫn chạy Cục bộ (Local Development)

```bash
# 1. Cài dependencies
npm install

# 2. Tạo file biến bí mật cục bộ (không commit .dev.vars)
cp .dev.vars.example .dev.vars

# 3. Sinh binding types từ wrangler.jsonc
npm run types

# 4. Chạy migration D1 cục bộ
npm run db:migrate:local

# 5. Chạy typecheck & bộ kiểm thử tự động (Vitest + Cloudflare Workers runtime)
npm run typecheck
npm test

# 6. Chạy local dev server + mở Technical Smoke Console tại http://127.0.0.1:8787/smoke
npm run dev

# 7. Kiểm tra build đóng gói trước khi deploy (không chạm remote)
npm run deploy:dry-run
```

## 5. Nguyên tắc Bảo mật Cốt lõi

- **Token khách mời:** Ngẫu nhiên ≥128-bit (`crypto.getRandomValues`), tra cứu qua SHA-256 `token_hash`, lưu bản mã hóa AES-256-GCM (`TOKEN_ENCRYPTION_KEY`) chỉ giải mã cho Admin hợp lệ; tuyệt đối không ghi raw token vào log.
- **Public API headers:** `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`, CORS allowlist chặt theo `CORS_ALLOWED_ORIGINS`.
- **Tenant Isolation:** Mọi truy vấn Admin kiểm tra quyền trong `wedding_members` và FK composite `(id, wedding_id)` trên D1.
- **An toàn gửi thiệp V1:** `REAL_DELIVERY_ENABLED="false"`, không tự gửi SMS/Messenger, không giả mạo trạng thái `delivered`.

## 6. Trạng thái Gate (C0–C5)

Xem báo cáo chi tiết từng Gate trong `docs/GATES_REPORT.md` và bản Word bàn giao cho Dot tại `docs/HANDOFF_DOT_C0_C5.docx`.
