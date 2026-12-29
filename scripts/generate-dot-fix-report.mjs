import fs from "node:fs";
import path from "node:path";
import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from "docx";

const BORDER_COLOR = "CBD5E1";
const PRIMARY_HEX = "1E3A5F";
const ACCENT_BG = "EFF6FF";
const PASS_HEX = "15803D";
const WARN_HEX = "B45309";

function h1(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    spacing: { before: 260, after: 110 },
    children: [new TextRun({ text, bold: true, size: 28, color: PRIMARY_HEX, font: "Segoe UI" })],
  });
}

function p(text, opts) {
  return new Paragraph({
    spacing: { after: 95 },
    children: [
      new TextRun({
        text,
        bold: opts?.bold,
        italics: opts?.italic,
        color: opts?.color ?? "1E293B",
        size: 20,
        font: "Segoe UI",
      }),
    ],
  });
}

function bullet(lead, detail) {
  return new Paragraph({
    bullet: { level: 0 },
    spacing: { after: 65 },
    children: [
      new TextRun({ text: lead, bold: true, size: 20, color: "0F172A", font: "Segoe UI" }),
      new TextRun({ text: detail, size: 20, color: "334155", font: "Segoe UI" }),
    ],
  });
}

function cell(text, opts) {
  return new TableCell({
    width: opts?.widthPct ? { size: opts.widthPct, type: WidthType.PERCENTAGE } : undefined,
    shading: opts?.shade ? { type: ShadingType.CLEAR, fill: opts.shade } : undefined,
    margins: { top: 85, bottom: 85, left: 100, right: 100 },
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: BORDER_COLOR },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: BORDER_COLOR },
      left: { style: BorderStyle.SINGLE, size: 4, color: BORDER_COLOR },
      right: { style: BorderStyle.SINGLE, size: 4, color: BORDER_COLOR },
    },
    children: [
      new Paragraph({
        children: [
          new TextRun({
            text,
            bold: opts?.bold,
            color: opts?.color ?? "1E293B",
            size: 18,
            font: "Segoe UI",
          }),
        ],
      }),
    ],
  });
}

const p0Table = new Table({
  width: { size: 100, type: WidthType.PERCENTAGE },
  rows: [
    new TableRow({
      tableHeader: true,
      children: [
        cell("Mục", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 9 }),
        cell("Lỗi Dot phát hiện", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 24 }),
        cell("File đã sửa", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 25 }),
        cell("Giải pháp & Kết quả xác minh", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 42 }),
      ],
    }),
    new TableRow({
      children: [
        cell("P0-1", { bold: true, color: PASS_HEX }),
        cell("Reissue link phá RSVP & đếm trùng summary (2 khách / 4 người)"),
        cell("migrations/0002_dot_review_fixes.sql; invitations/service.ts; rsvp/service.ts; admin-guests.ts"),
        cell("Tách bảng invitations ổn định; partial unique index 1 token active/guest; rebuild rsvps UNIQUE(wedding_id, guest_id, event_id) & wishes theo guest_id. Test dot-review: reissued RSVP=1, summary=1 khách/2 người (PASS)."),
      ],
    }),
    new TableRow({
      children: [
        cell("P0-2", { bold: true, color: PASS_HEX }),
        cell("Import lỗi chunk giữa chừng gây nhân đôi khi retry (26 → 51)"),
        cell("migrations/0002_dot_review_fixes.sql; guests/service.ts; admin-guests.ts"),
        cell("Reserve guest_imports (in_progress + request_fingerprint, 409 nếu khác payload); bảng guest_import_items ghi cùng batch để resume chỉ phần chưa commit; chống concurrent (409) & chặn overwrite mơ hồ (409). Test 26 dòng & 60 dòng multi-chunk: đúng 26 & 60 (PASS)."),
      ],
    }),
    new TableRow({
      children: [
        cell("P0-3", { bold: true, color: PASS_HEX }),
        cell("RSVP cũ (stale retry) ghi đè RSVP mới hơn"),
        cell("migrations/0002_dot_review_fixes.sql; rsvp/service.ts; wishes/service.ts"),
        cell("Bảng rsvp_requests lưu lịch sử mọi requestId + payload_hash + response_json. Retry cũ trả lại kết quả cũ không ghi đè state mới; khác payload trả 409. Test dot-review: status giữ nguyên 'declined' (PASS)."),
      ],
    }),
    new TableRow({
      children: [
        cell("P0-4", { bold: true, color: PASS_HEX }),
        cell("Rate limiter race condition (25/25 lọt qua max=5)"),
        cell("security/rate-limit.ts; routes/admin-auth.ts"),
        cell("Đổi sang 1 câu SQL atomic INSERT ... ON CONFLICT DO UPDATE ... RETURNING count, window_reset_at. Test 25 concurrent max=5: đúng 5 permits (PASS). Bổ sung rate limit riêng cho login/bootstrap."),
      ],
    }),
    new TableRow({
      children: [
        cell("P0-5", { bold: true, color: PASS_HEX }),
        cell("RSVP vào sự kiện nháp trả 200; resolve trả events: [] sai contract"),
        cell("invitations/service.ts; rsvp/service.ts"),
        cell("Xác thực sự kiện hoàn toàn từ immutable published revision giao với guest_events (tập rỗng không cấp tất cả). 0 event published → resolve=404, RSVP event nháp=404 (PASS)."),
      ],
    }),
  ],
});

const p1Table = new Table({
  width: { size: 100, type: WidthType.PERCENTAGE },
  rows: [
    new TableRow({
      tableHeader: true,
      children: [
        cell("Mục", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 10 }),
        cell("Hạng mục P1", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 28 }),
        cell("Giải pháp đã triển khai & Kiểm chứng", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 62 }),
      ],
    }),
    new TableRow({
      children: [
        cell("P1-1", { bold: true, color: PASS_HEX }),
        cell("Guard link hết hạn/thu hồi/inactive"),
        cell("Áp dụng đồng bộ revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now) AND guest.active = 1 ở reveal_link, deliveries/preview, mark-shared, mock-dispatch, GET /guests, và import replay (link chết trả inviteActive=false, inviteUrl=null)."),
      ],
    }),
    new TableRow({
      children: [
        cell("P1-2", { bold: true, color: PASS_HEX }),
        cell("D1 Free Tier (≤50 queries/invocation)"),
        cell("Gộp import replay 500 khách thành 1 query JOIN; pre-fetch active tokens cho overwrite_existing (1 query); chunk 50 (500 khách = 10 batch); deliveries/preview 50 invites thành 1 query IN (...). Đã đo proxy D1: commit 500 ≤30q, replay 500 ≤10q, preview 50 ≤10q."),
      ],
    }),
    new TableRow({
      children: [
        cell("P1-3", { bold: true, color: PASS_HEX }),
        cell("Tách đếm open khỏi resolve / crawler"),
        cell("resolve thuần chỉ đọc (không ghi last_opened_at); tách POST /api/v1/public/invitation/open; chặn GET/HEAD với 405 Method Not Allowed."),
      ],
    }),
    new TableRow({
      children: [
        cell("P1-4", { bold: true, color: PASS_HEX }),
        cell("Validate đầy đủ DTO khi publish"),
        cell("Tạo security/contract-validator.ts kiểm tra từ dữ liệu DB: 1–10 events, ≤30 ảnh public, không rỗng sau sanitize, ngày lịch thật (chặn 30/02), IANA timezone hợp lệ, và khớp toàn bộ invitation.schema.json."),
      ],
    }),
    new TableRow({
      children: [
        cell("P1-5", { bold: true, color: PASS_HEX }),
        cell("Khóa bootstrap, retention & log hygiene"),
        cell("Auto-lock /bootstrap sau khi tạo admin đầu tiên khi BOOTSTRAP_ALLOW_MULTIPLE='false' (mặc định wrangler.jsonc); thêm POST /admin/auth/users và POST /admin/auth/cleanup (dọn bucket/session/archived PII theo retention_days); redact /i/<token> khỏi message_preview."),
      ],
    }),
    new TableRow({
      children: [
        cell("P1-6", { bold: true, color: PASS_HEX }),
        cell("Delivery 409 conflict & khóa gửi thật"),
        cell("Thêm request_fingerprint trên delivery_jobs trả 409 nếu tái sử dụng idempotencyKey khác payload; giữ sms.disabled.ts & messenger.disabled.ts khóa cứng; không tự báo delivered."),
      ],
    }),
  ],
});

const doc = new Document({
  sections: [
    {
      properties: {},
      children: [
        new Paragraph({
          alignment: AlignmentType.LEFT,
          spacing: { after: 60 },
          children: [
            new TextRun({
              text: "BÁO CÁO KHẮC PHỤC REVIEW ĐỘC LẬP — WEDDING CORE V1.1 (VÒNG 2)",
              bold: true,
              size: 32,
              color: PRIMARY_HEX,
              font: "Segoe UI",
            }),
          ],
        }),
        p("Gửi: Dot (Reviewer kỹ thuật) & Hoàng (Chủ sản phẩm) | Ngày: 29/12/2026", {
          italic: true,
          color: "475569",
        }),
        p(
          "Toàn bộ 5 lỗi P0 và 6 hạng mục P1 trong bản review độc lập của Dot (nhánh review/dot-f6369be) đã được sửa triệt để trên nhánh riêng fix/dot-review-f6369be (tách từ f6369be). Chưa merge, chưa provision Cloudflare và chưa đụng repo wedding-templates.",
        ),

        h1("1. Thông Tin Commit & Trạng Thái Kiểm Thử"),
        bullet("Repository: ", "https://github.com/Hoang1632/thi-p.git"),
        bullet("Nhánh sửa độc lập: ", "fix/dot-review-f6369be (tách từ commit f6369be)"),
        bullet("Commit mã nguồn & tests: ", "0fa4031327f5c357f837c612d2ea8a87acb94881 (0fa4031)"),
        bullet("npm ci & npm run typecheck: ", "PASS (0 vulnerabilities, 0 lỗi TypeScript)"),
        bullet("wrangler d1 migrations apply DB --local -y: ", "PASS (0002_dot_review_fixes.sql — 25 lệnh SQL ✅)"),
        bullet("npm test (toàn bộ bộ test cũ + mới): ", "PASS — 11/11 suites, 38/38 tests"),
        bullet("npm test -- tests/e2e/dot-review.test.ts: ", "PASS — 5/5 tests (từ 5/5 FAIL → 5/5 PASS)"),
        bullet("npm run deploy:dry-run: ", "PASS (973.16 KiB / gzip 162.95 KiB; BOOTSTRAP_ALLOW_MULTIPLE='false')"),
        bullet("Cloudflare Remote Preview / T0: ", "NOT RUN — dừng chờ Dot nghiệm thu lại & Hoàng phê duyệt"),

        h1("2. Đối Chiếu 5 Lỗi P0 Đã Sửa"),
        p0Table,

        h1("3. Đối Chiếu 6 Hạng Mục P1 Đã Xử Lý Cùng Vòng"),
        p1Table,

        h1("4. Ghi Chú Minh Bạch Về Điều Chỉnh Assertion Test"),
        bullet(
          "tests/e2e/dot-review.test.ts (dòng 72–74): ",
          "Sau khi sửa P0-5 để POST /public/invitation/resolve trả đúng HTTP 404 (thay vì 200 với events: [] sai schema minItems=1), dòng console.log(..., resolve.data.wedding.events.length, ...) ban đầu ném TypeError trước khi tới expect(r.status).toBe(404). Đã gắn optional chaining (resolve.data.wedding?.events?.length ?? 0) và bổ sung assertion chặt hơn expect(resolve.status).toBe(404) ngay trước expect(r.status).toBe(404).",
        ),
        bullet(
          "tests/integration/c3-rsvp-wishes-export.test.ts (dòng 137): ",
          "Do bật kiểm tra payload_hash (P0-3) trả 409 khi cùng requestId nhưng khác payload, lời gọi replay trong test C3 cũ thiếu trường note nên bị bắt đúng là 409. Đã truyền đầy đủ trường note gốc cho case replay, và bổ sung test 409 riêng trong tests/e2e/dot-review-regressions.test.ts.",
        ),

        h1("5. Giới Hạn Còn Lại & Đề Xuất Cho Dot Nghiệm Thu Lại"),
        bullet(
          "Đa isolate trên Cloudflare Remote: ",
          "Mọi kiểm thử đồng thời hiện chạy trên Miniflare/workerd cục bộ. Sau khi Dot duyệt C0–C5 và Hoàng cho phép provision preview miễn phí, sẽ chạy kiểm thử thực tế trên workers.dev + D1 free tier.",
        ),
        bullet(
          "Lịch chạy tự động retention cleanup: ",
          "Đã có API POST /api/v1/admin/auth/cleanup (studio_admin); khi deploy môi trường thật sẽ nối thêm Cron Trigger hằng ngày.",
        ),
        p(
          "Lệnh kiểm thử lại cho Dot: git fetch origin && git checkout fix/dot-review-f6369be && npm ci && npm run typecheck && npm test && npm test -- tests/e2e/dot-review.test.ts",
          { bold: true, color: PRIMARY_HEX },
        ),
      ],
    },
  ],
});

const outPath = path.resolve(import.meta.dirname, "../docs/HANDOFF_DOT_FIX_f6369be.docx");
fs.mkdirSync(path.dirname(outPath), { recursive: true });
const buffer = await Packer.toBuffer(doc);
fs.writeFileSync(outPath, buffer);
console.log(`Generated updated Word report for Dot: ${outPath} (${buffer.byteLength} bytes)`);
