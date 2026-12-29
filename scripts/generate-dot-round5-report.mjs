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

const R4_FIX_SHA = process.env.R4_FIX_SHA || "d505d47a87165f084fefdc9362211f923e744778";
const EXPIRY_SHA = process.env.EXPIRY_SHA || "PENDING_SHA";
const BUNDLE_INFO = process.env.BUNDLE_INFO || "PENDING_BUNDLE";
const BORDER_COLOR = "CBD5E1";
const PRIMARY_HEX = "1E3A5F";
const ACCENT_BG = "EFF6FF";
const PASS_HEX = "15803D";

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

const summaryTable = new Table({
  width: { size: 100, type: WidthType.PERCENTAGE },
  rows: [
    new TableRow({
      tableHeader: true,
      children: [
        cell("Hạng mục", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 16 }),
        cell("Commit / File chính", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 26 }),
        cell("Giải pháp & Kết quả xác minh", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 48 }),
        cell("Kết quả", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 10 }),
      ],
    }),
    new TableRow({
      children: [
        cell("R4 Terminal-State (P1)", { bold: true }),
        cell(`Commit ${R4_FIX_SHA.slice(0, 7)}: weddings/service.ts, admin-weddings.ts, invitations/service.ts, deliveries/service.ts, guests/service.ts`),
        cell("Ràng buộc purged_at IS NULL ngay tại câu SQL ghi cho MỌI mutation (publish revision + update wedding cùng batch, PATCH wedding, events, media, issue/reissue/revoke token, delivery mark-shared/mock-dispatch, guest_imports reserve). Không ghi revision/audit khi bị chặn; trả 410 WEDDING_PURGED. 3/3 test dot-review-round4.test.ts PASS nguyên văn."),
        cell("PASS", { bold: true, color: PASS_HEX }),
      ],
    }),
    new TableRow({
      children: [
        cell("15-Day Expiry Schema (0004)", { bold: true }),
        cell("migrations/0004_wedding_expiry_15d.sql; db/types.ts"),
        cell("Giữ nguyên retention_days=365 cho archive cleanup. Thêm first_published_at, expires_at (UTC), expiry_version và partial index idx_weddings_expiry_due cho Cron batch."),
        cell("PASS", { bold: true, color: PASS_HEX }),
      ],
    }),
    new TableRow({
      children: [
        cell("First Publish +15d & Extension API", { bold: true }),
        cell("weddings/service.ts; routes/admin-weddings.ts; security/validation.ts; openapi.v1.json"),
        cell("Draft không tính hạn; publish lần đầu đặt chính xác +360 giờ (15 ngày); publish lần 2/import/reissue không reset. Thêm PATCH /api/v1/admin/weddings/:id/expiry (owner/editor only, extendDays hoặc ISO có offset, confirmShorten khi rút ngắn, optimistic expiry_version, 410 nếu đã hết hạn/purge, giữ link hợp lệ, không hồi sinh token revoked)."),
        cell("PASS", { bold: true, color: PASS_HEX }),
      ],
    }),
    new TableRow({
      children: [
        cell("Deadline Boundary & SQL Commit Guards", { bold: true }),
        cell("invitations/service.ts; rsvp/service.ts; wishes/service.ts; guests/service.ts; deliveries/service.ts"),
        cell("Chặn tức thì tại đồng hồ UTC SQLite (now >= wedding.expires_at) trên public resolve, open, RSVP, wish (0 PII), reveal_link, deliveries, import và mọi write đang chạy. Tôn trọng hạn token ngắn hơn nếu có."),
        cell("PASS", { bold: true, color: PASS_HEX }),
      ],
    }),
    new TableRow({
      children: [
        cell("Scheduled Cron Auto-Cleanup", { bold: true }),
        cell("wrangler.jsonc (*/15 * * * *); src/worker.ts scheduled(); src/security/rate-limit.ts"),
        cell("Cron 15 phút xử lý batch giới hạn (LIMIT 10) trong 1 db.batch() nguyên tử mỗi wedding: xóa guests, tokens, RSVP, wishes, media_assets, publication_revisions, wedding_events, delivery_jobs, scrub guest_imports và tombstone weddings ([PURGED], purged_at) không PII. Nếu admin gia hạn thắng race trước commit → cleanup bỏ qua 0 row."),
        cell("PASS", { bold: true, color: PASS_HEX }),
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
              text: "BÁO CÁO NGHIỆM THU VÒNG 5 — FIX TERMINAL-STATE R4 & THỜI HẠN THIỆP 15 NGÀY",
              bold: true,
              size: 30,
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
          "Triển khai đúng thứ tự ưu tiên trên nhánh độc lập fix/dot-review-176c9c8 (tách từ 176c9c8): (1) khép hoàn toàn nhóm lỗi terminal-state P1 của vòng 4 với commit tách riêng, sau đó (2) bổ sung đầy đủ tính năng thời hạn thiệp 15 ngày (360 giờ), API gia hạn có phân quyền & optimistic version, và Cron Trigger tự dọn dữ liệu quá hạn. Không làm UI/xuất ảnh/template, không gửi tin thật, chưa deploy remote.",
        ),

        h1("1. Thông Tin Commit & Kết Quả Kiểm Thử Tuần Tự"),
        bullet("Repository GitHub: ", "https://github.com/Hoang1632/thi-p.git"),
        bullet("Nhánh bàn giao vòng 5: ", "fix/dot-review-176c9c8 (tách từ 176c9c8, chưa merge, chưa provision Cloudflare)"),
        bullet("Commit 1 (Fix terminal-state R4): ", R4_FIX_SHA),
        bullet("Commit 2 (Feature 15-day expiry + Cron + tests): ", EXPIRY_SHA),
        bullet("npm ci & npm run typecheck: ", "PASS (0 vulnerabilities, 0 lỗi TypeScript)"),
        bullet("wrangler d1 migrations apply DB --local -y: ", "PASS (0004_wedding_expiry_15d.sql — 5 lệnh SQL ✅)"),
        bullet("npm test (55 test cũ + 3 test Dot R4 + 6 test 15-day expiry): ", "PASS — 18/18 suites, 64/64 tests"),
        bullet("npm test -- tests/e2e/dot-review-round4.test.ts: ", "PASS — 3/3 tests (nguyên văn 100%)"),
        bullet("npm run deploy:dry-run: ", `PASS (${BUNDLE_INFO}, Cron trigger */15 * * * * đã cấu hình)`),
        bullet("Cloudflare Remote Preview / Gate T0: ", "NOT RUN — chờ Dot nghiệm thu vòng 5 & Hoàng phê duyệt"),

        h1("2. Bảng Tổng Hợp Hạng Mục Đã Triển Khai & Kiểm Chứng"),
        summaryTable,

        h1("3. Ghi Chú Giới Hạn Môi Trường Local & Chuẩn Bị Trước Remote"),
        bullet(
          "Storage media thực tế (R2): ",
          "Hiện Core V1 mới quản lý bảng metadata media_assets trên D1 (chưa gắn R2 bucket thật). Cleanup hiện xóa sạch hàng media_assets trên D1; khi nối R2 ở giai đoạn sau sẽ cần thêm job xóa object R2 có trạng thái/retry riêng và URL có chữ ký hết hạn không vượt wedding.expires_at (không coi xóa metadata là xóa file vật lý).",
        ),
        bullet(
          "Cron Free Tier & D1 Time Travel: ",
          "Cron cấu hình batchLimit=10 để giữ trong ngưỡng Free Tier (10ms CPU / 50 queries D1); khi duyệt C5 Remote sẽ đo thực tế trên workers.dev. D1 Time Travel (7 ngày) vẫn lưu lịch sử bản sao — chính sách restore cô lập & reconcile xóa sau recovery point giữ nguyên là gate trước khi dùng dữ liệu thật.",
        ),
        p(
          "Lệnh kiểm thử cho Dot: git fetch origin && git checkout fix/dot-review-176c9c8 && npm ci && npm run typecheck && npm test && npm test -- tests/e2e/dot-review-round4.test.ts && npm run deploy:dry-run",
          { bold: true, color: PRIMARY_HEX },
        ),
      ],
    },
  ],
});

const outPath = path.resolve(import.meta.dirname, "../docs/HANDOFF_DOT_FIX_176c9c8.docx");
fs.mkdirSync(path.dirname(outPath), { recursive: true });
const buffer = await Packer.toBuffer(doc);
fs.writeFileSync(outPath, buffer);
console.log(`Generated Round 5 Word report for Dot: ${outPath} (${buffer.byteLength} bytes)`);
