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
    spacing: { before: 280, after: 120 },
    children: [
      new TextRun({
        text,
        bold: true,
        size: 28,
        color: PRIMARY_HEX,
        font: "Segoe UI",
      }),
    ],
  });
}

function h2(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    spacing: { before: 200, after: 80 },
    children: [
      new TextRun({
        text,
        bold: true,
        size: 23,
        color: "0F172A",
        font: "Segoe UI",
      }),
    ],
  });
}

function p(text, opts) {
  return new Paragraph({
    spacing: { after: 100 },
    children: [
      new TextRun({
        text,
        bold: opts?.bold,
        italics: opts?.italic,
        color: opts?.color ?? "1E293B",
        size: 21,
        font: "Segoe UI",
      }),
    ],
  });
}

function bullet(lead, detail) {
  return new Paragraph({
    bullet: { level: 0 },
    spacing: { after: 70 },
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
    margins: { top: 90, bottom: 90, left: 110, right: 110 },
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
            size: 19,
            font: "Segoe UI",
          }),
        ],
      }),
    ],
  });
}

const gatesTable = new Table({
  width: { size: 100, type: WidthType.PERCENTAGE },
  rows: [
    new TableRow({
      tableHeader: true,
      children: [
        cell("Gate", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 11 }),
        cell("Commit", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 11 }),
        cell("Hạng mục & File chính", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 44 }),
        cell("Kiểm thử thực thi", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 20 }),
        cell("Kết quả", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 14 }),
      ],
    }),
    new TableRow({
      children: [
        cell("C0", { bold: true }),
        cell("3b7b1a6"),
        cell("Khởi tạo repo độc lập, OpenAPI 3.1 (openapi.v1.json), JSON Schema (invitation.schema.json), demo-fixture.json, migration 0001_init.sql (14 bảng lõi + session/rate-limit), wrangler.jsonc, README.md"),
        cell("tsc --noEmit; Vitest contract suite (5/5)"),
        cell("PASS", { bold: true, color: PASS_HEX }),
      ],
    }),
    new TableRow({
      children: [
        cell("C1", { bold: true }),
        cell("7472c5e"),
        cell("Auth studio (PBKDF2-SHA256, bearer session hash), RBAC wedding_members cô lập tenant A/B, CRUD weddings/events/media, authenticated draft preview, publish immutable publication_revisions"),
        cell("tsc --noEmit; Vitest unit + C1 integration (13/13)"),
        cell("PASS", { bold: true, color: PASS_HEX }),
      ],
    }),
    new TableRow({
      children: [
        cell("C2", { bold: true }),
        cell("b6650a7"),
        cell("CSV UTF-8 parser & preview (lỗi dòng, cảnh báo trùng tên không tự gộp), chunked atomic commit (đã test 500 dòng Unicode) + idempotency key, token 192-bit (SHA-256 + AES-256-GCM vault), revoke/reissue/reveal_link, POST /public/invitation/resolve"),
        cell("tsc --noEmit; Vitest CSV + C2 integration (17/17)"),
        cell("PASS", { bold: true, color: PASS_HEX }),
      ],
    }),
    new TableRow({
      children: [
        cell("C3", { bold: true }),
        cell("b63ac9b"),
        cell("POST /public/rsvp (upsert, giới hạn party_size_limit, chặn chéo tenant), POST /public/wishes (độc lập RSVP, private mặc định, lọc XSS, idempotency), Admin RSVPs/Wishes, Export CSV chống formula injection"),
        cell("tsc --noEmit; Vitest C3 integration (18/18)"),
        cell("PASS", { bold: true, color: PASS_HEX }),
      ],
    }),
    new TableRow({
      children: [
        cell("C4", { bold: true }),
        cell("7adab9c"),
        cell("Share Adapter V1 (copy link/lời mời, đánh dấu shared_manually — không giả delivered), Mock Outbox (429 backoff giới hạn & dừng lỗi permanent), khóa cứng sms.disabled.ts & messenger.disabled.ts, E2E regression (đổi template giữ link/data + CORS allowlist)"),
        cell("tsc --noEmit; Vitest C4 + E2E regression (21/21)"),
        cell("PASS", { bold: true, color: PASS_HEX }),
      ],
    }),
    new TableRow({
      children: [
        cell("C5 Local", { bold: true }),
        cell("3a7f533"),
        cell("Technical smoke/index.html phục vụ tại GET /smoke (không thiết kế theme thương mại), endpoint contract v1 (/api/v1/contract/*), kiểm thử rate limit 429, headers no-store/no-referrer/noindex, D1 migrate local (35 câu SQL), deploy --dry-run (156.96 KiB gzip)"),
        cell("types + typecheck + deploy:dry-run + migrate local + Vitest (25/25)"),
        cell("PASS", { bold: true, color: PASS_HEX }),
      ],
    }),
    new TableRow({
      children: [
        cell("C5 Remote", { bold: true }),
        cell("—"),
        cell("Provision Cloudflare D1 preview + deploy Worker preview lên workers.dev miễn phí + cấu hình secrets + test HTTP thực tế"),
        cell("Chưa chạy (dừng chờ Dot review & Hoàng phê duyệt)"),
        cell("NOT RUN", { bold: true, color: WARN_HEX }),
      ],
    }),
  ],
});

const decisionsTable = new Table({
  width: { size: 100, type: WidthType.PERCENTAGE },
  rows: [
    new TableRow({
      tableHeader: true,
      children: [
        cell("Mục cần chốt", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 24 }),
        cell("Trạng thái hiện tại trong Core", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 36 }),
        cell("Lựa chọn cần Dot review & báo lại Hoàng", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 40 }),
      ],
    }),
    new TableRow({
      children: [
        cell("1. Provision Preview Cloudflare (C5 Remote)", { bold: true }),
        cell("Đã verify đóng gói wrangler deploy --dry-run (156.96 KiB gzip, dưới hạn mức free 3 MiB). Chưa tạo tài nguyên remote."),
        cell("[ ] Chọn A: Duyệt provision preview miễn phí trên workers.dev + D1 free (kiểm tra quota trước).\n[ ] Chọn B: Chỉnh sửa thêm trên nhánh local trước khi provision."),
      ],
    }),
    new TableRow({
      children: [
        cell("2. Cơ chế Quyền V1 (Studio vs Couple)", { bold: true }),
        cell("Mặc định studio admin-only (có sẵn role couple_viewer trong schema & permissions nếu bật sau)."),
        cell("[ ] Chọn A: Giữ studio admin-only cho đợt preview V1 (khuyên dùng).\n[ ] Chọn B: Mở thêm API cấp tài khoản couple_viewer chỉ đọc cho cặp đôi."),
      ],
    }),
    new TableRow({
      children: [
        cell("3. Thời hạn dữ liệu & Thu hồi link", { bold: true }),
        cell("Configurable: retention_days mặc định 365 ngày trên bảng weddings; expires_at tùy chọn trên từng token."),
        cell("[ ] Chọn A: Giữ cấu hình mặc định (365 ngày, không ép hết hạn cứng khi chưa chốt).\n[ ] Chọn B: Áp quy tắc hết hạn tự động cụ thể (ví dụ 90/180 ngày sau ngày cưới)."),
      ],
    }),
    new TableRow({
      children: [
        cell("4. Bắt đầu Repo 2: wedding-templates (Gate T0)", { bold: true }),
        cell("Đã khóa chặt hợp đồng v1 (invitation.schema.json + demo-fixture.json + openapi.v1.json). Chưa code theme thương mại."),
        cell("[ ] Chọn A: Sau khi Dot duyệt C0–C5, tiến sang T0 tạo repo wedding-templates với 2 mẫu ivory/v1 và crimson/v1.\n[ ] Chọn B: Bổ sung thêm trường dữ liệu vào Contract v1 trước khi mở T0."),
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
              text: "BÁO CÁO BÀN GIAO & ĐỀ NGHỊ REVIEW — WEDDING CORE V1.1",
              bold: true,
              size: 34,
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
          "Tài liệu này tổng hợp toàn bộ kết quả triển khai Wedding Core V1.1 theo lộ trình CORE-FIRST (Gates C0–C5 local), danh sách kiểm thử tự động, nhật ký lỗi đã khắc phục, và các hạng mục cần Dot review & chốt lựa chọn trước khi provision preview Cloudflare hoặc bước sang Gate T0 (wedding-templates).",
        ),

        h1("1. Thông Tin Repository & Kiến Trúc Đã Triển Khai"),
        bullet("Repository GitHub: ", "https://github.com/Hoang1632/thi-p.git"),
        bullet("Nhánh bàn giao: ", "feat/wedding-core-v1 (6 commit nhỏ tuần tự theo từng gate C0 → C5)"),
        bullet(
          "Phương án kỹ thuật (Phương án B): ",
          "TypeScript + Hono 5 + Zod 4.6 + Web Crypto (PBKDF2-SHA256, SHA-256, AES-256-GCM Link Vault) + Cloudflare Workers + D1 SQL + Vitest Workers Runtime (@cloudflare/vitest-plugin).",
        ),
        bullet(
          "Ranh giới 2 Repository: ",
          "wedding-core hoàn toàn độc lập, KHÔNG chứa mã giao diện thiệp cưới thương mại. Trang smoke/index.html chỉ phục vụ kiểm thử API kỹ thuật. wedding-templates sẽ triển khai riêng ở T0 qua Cloudflare Static Assets và chỉ gọi Public API v1.",
        ),

        h1("2. Bảng Nghiệm Thu Từng Gate (C0 → C5)"),
        gatesTable,

        h1("3. Các Bất Biến Bảo Mật & Nghiệp Vụ Đã Kiểm Chứng"),
        bullet(
          "Cô lập Tenant (Tenant Isolation): ",
          "Mọi truy vấn Admin kiểm tra quyền wedding_members và mọi bảng phụ thuộc trong D1 (guest_events, invitation_tokens, rsvps, wishes, delivery_jobs) áp ràng buộc khóa ngoại composite (id, wedding_id). Đã test Studio A không thể xem/sửa/export dữ liệu của Studio B (HTTP 403), Khách A không thể RSVP vào sự kiện của Đám cưới B (HTTP 404).",
        ),
        bullet(
          "Draft không bao giờ lộ ra Public: ",
          "Public resolve chỉ đọc publication_revisions đã publish. Khi cập nhật nội dung hoặc đổi template (ivory/v1 → crimson/v2), Core tạo revision mới mà giữ nguyên link khách, RSVP và lời chúc.",
        ),
        bullet(
          "Token ≥128-bit & Link Vault an toàn: ",
          "Sinh token ngẫu nhiên 192-bit bằng crypto.getRandomValues, tra cứu qua SHA-256 token_hash, lưu bản mã hóa AES-256-GCM bằng secret riêng TOKEN_ENCRYPTION_KEY để Admin hợp lệ copy lại link mà tuyệt đối không ghi raw token vào log. Hỗ trợ thu hồi (revoke), cấp lại (reissue) và kiểm tra hết hạn (expires_at).",
        ),
        bullet(
          "Bảo mật Public API & Dữ liệu Khách: ",
          "Token truyền trong body POST /api/v1/public/invitation/resolve; phản hồi luôn gắn Cache-Control: no-store, Referrer-Policy: no-referrer, X-Robots-Tag: noindex, nofollow và CORS allowlist chặt theo CORS_ALLOWED_ORIGINS. Public DTO loại bỏ hoàn toàn SĐT, Facebook URL, danh sách khách khác và lời chúc riêng tư.",
        ),
        bullet(
          "Chống XSS, CSV Formula Injection & Chống Spam: ",
          "Lời chúc độc lập với RSVP, mặc định moderation_status='private', lọc sạch thẻ script/HTML, có idempotency key chống gửi trùng. Export CSV tự động vô hiệu hóa công thức (=, +, -, @). Rate limiter lưu trên D1 (không dùng biến toàn cục) trả HTTP 429 khi vượt ngưỡng.",
        ),
        bullet(
          "An toàn Gửi Thiệp V1: ",
          "REAL_DELIVERY_ENABLED='false'. Share Adapter chỉ tạo nội dung/link copy và đánh dấu shared_manually (không gọi là delivered). SMS và Messenger bị khóa cứng ở mức mã nguồn (*.disabled.ts). Mock Outbox đã kiểm thử backoff 429 có giới hạn và dừng ngay lỗi permanent.",
        ),

        h1("4. Nhật Ký Lỗi Kỹ Thuật Đã Phát Hiện & Khắc Phục"),
        bullet(
          "[C0] Ajv bị chặn bởi CSP workerd (new Function): ",
          "Đã thay bằng bộ validator JSON Schema Draft 2020-12 zero-eval thuần ESM (tests/helpers/json-schema-validator.ts) chạy trực tiếp trong Workers runtime. Xác minh 5/5 contract tests PASS.",
        ),
        bullet(
          "[C1] Xung đột kiểu SubtleCrypto.timingSafeEqual do lib WebWorker: ",
          "Đã chuyển tsconfig.json sang lib: ['ES2022'] dùng trực tiếp worker-configuration.d.ts sinh từ wrangler types và chuẩn hóa Uint8Array<ArrayBuffer>. Xác minh tsc --noEmit 0 lỗi.",
        ),
        bullet(
          "[C4] So sánh literal type REAL_DELIVERY_ENABLED ('false'): ",
          "Đã tách helper isRealDeliveryEnabled(env) giữ nguyên strict typing từ wrangler types.",
        ),
        bullet(
          "[C5] Import smoke/index.html?raw không khớp bundler Wrangler: ",
          "Đã khai báo Cloudflare Text module rule (**/*.html) trong wrangler.jsonc và bỏ hậu tố ?raw. Xác minh cả wrangler deploy --dry-run (156.96 KiB gzip) và 25/25 Vitest đều PASS.",
        ),

        h1("5. Các Hạng Mục Cần Dot Review & Chốt Lựa Chọn"),
        p(
          "Đề nghị Dot review mã nguồn trên nhánh feat/wedding-core-v1, chọn phương án cho 4 mục dưới đây và báo lại cho Hoàng trước khi thực thi C5 Remote hoặc T0:",
        ),
        decisionsTable,

        h1("6. Hướng Dẫn Chạy Kiểm Thử Cục Bộ Cho Dot"),
        h2("Bước 1 — Kéo nhánh & Cài đặt"),
        p("git clone -b feat/wedding-core-v1 https://github.com/Hoang1632/thi-p.git wedding-core", { bold: true }),
        p("cd wedding-core && npm install && cp .dev.vars.example .dev.vars"),
        h2("Bước 2 — Chạy kiểm tra đầy đủ (Types, Migration, Dry-Run, 25 Tests)"),
        p("npm run types && npm run typecheck && npm run db:migrate:local -- -y && npm test && npm run deploy:dry-run"),
        h2("Bước 3 — Kiểm thử trực quan qua Technical Smoke Console"),
        p("Chạy `npm run dev` rồi mở trình duyệt tại http://127.0.0.1:8787/smoke để thử toàn bộ luồng Bootstrap → Login → Tạo/Publish đám cưới → Import CSV → Resolve/RSVP/Wish → Share/Mock 429."),
      ],
    },
  ],
});

const outPath = path.resolve(import.meta.dirname, "../docs/HANDOFF_DOT_C0_C5.docx");
fs.mkdirSync(path.dirname(outPath), { recursive: true });
const buffer = await Packer.toBuffer(doc);
fs.writeFileSync(outPath, buffer);
console.log(`Generated Word handover report: ${outPath} (${buffer.byteLength} bytes)`);
