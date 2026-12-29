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

const CODE_SHA = process.env.CODE_SHA || "PENDING_SHA";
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

const fixTable = new Table({
  width: { size: 100, type: WidthType.PERCENTAGE },
  rows: [
    new TableRow({
      tableHeader: true,
      children: [
        cell("Mục", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 10 }),
        cell("Phát hiện vòng 2 của Dot", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 26 }),
        cell("File đã sửa", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 24 }),
        cell("Giải pháp & Kết quả xác minh", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 40 }),
      ],
    }),
    new TableRow({
      children: [
        cell("P0-1", { bold: true, color: PASS_HEX }),
        cell("Thu hồi quyền ngay trước commit vẫn ghi RSVP / Wish (2 test)"),
        cell("src/domain/rsvp/service.ts; src/domain/wishes/service.ts"),
        cell("Dùng SQLite conditional INSERT ... SELECT ... WHERE EXISTS (...) kiểm tra nguyên tử tại chính lệnh ghi: token active, chưa hết hạn, guest active, wedding published đúng revision và guest_events. Nếu bị thu hồi/hết hạn/đổi phạm vi giữa read & write → 0 rows ghi, không tạo idempotency, trả 404. (PASS 2/2 test Dot + test extra)"),
      ],
    }),
    new TableRow({
      children: [
        cell("P0-2", { bold: true, color: PASS_HEX }),
        cell("CSV overwrite_existing có 2 dòng trùng tên âm thầm ghi đè cùng 1 khách"),
        cell("src/domain/guests/service.ts"),
        cell("Quét toàn bộ validRows trước khi ghi chunk 1; nếu xuất hiện tên trùng trong input CSV (cùng hoặc khác chunk) dưới overwrite_existing → trả 409 AMBIGUOUS_DUPLICATE và ghi 0 dòng. Giữ create_separate hoạt động bình thường. (PASS)"),
      ],
    }),
    new TableRow({
      children: [
        cell("P0-3", { bold: true, color: PASS_HEX }),
        cell("Retention chưa xóa tên khách trong guest_imports.result_json & đếm purge lần 2 sai (=1)"),
        cell("migrations/0003_dot_review_round2.sql; src/security/rate-limit.ts; src/routes/admin-auth.ts"),
        cell("Thêm cột weddings.purged_at; claim nguyên tử bằng UPDATE ... WHERE status='archived' AND purged_at IS NULL ... RETURNING id; scrub toàn bộ guest_imports.result_json/errors_json/counts_json thành tombstone không PII; hỗ trợ cleanup theo tenant owner hoặc global studio_admin. Lần 1=1, lần 2=0, concurrent sum=1. (PASS)"),
      ],
    }),
    new TableRow({
      children: [
        cell("P1-4", { bold: true, color: PASS_HEX }),
        cell("Hai RSVP đầu tiên đồng thời trả 2 ID khác nhau dù DB chỉ có 1 row"),
        cell("src/domain/rsvp/service.ts"),
        cell("Sinh canonical stable RSVP ID xác định từ SHA-256(wedding_id:guest_id:event_id) (tái dùng ID cũ nếu đã có row nâng cấp). Cả 2 request đồng thời và mọi replay trả đúng cùng 1 ID khớp DB. (PASS)"),
      ],
    }),
    new TableRow({
      children: [
        cell("P1-5", { bold: true, color: PASS_HEX }),
        cell("Migration 0002 lỗi UNIQUE khi DB V1 có nhiều token active cho 1 khách"),
        cell("migrations/0002_dot_review_fixes.sql; tests/integration/migration-v1-upgrade.test.ts"),
        cell("Bổ sung bước revoke tất định các token cũ thừa (giữ token mới nhất theo created_at DESC, id DESC, KHÔNG xóa hàng) trước khi tạo partial unique index; bảo toàn RSVP mới nhất, wish kèm guest_id, và backfill guest_import_items từ result_json.inviteIds qua json_each. (PASS test nâng cấp V1)"),
      ],
    }),
    new TableRow({
      children: [
        cell("Fenced Lease", { bold: true, color: PASS_HEX }),
        cell("Source review: import reclaim >30s thiếu fenced lease owner generation"),
        cell("migrations/0003_dot_review_round2.sql; src/domain/guests/service.ts"),
        cell("Thêm guest_imports.lease_generation tăng nguyên tử mỗi lần reclaim/retry; mọi lệnh ghi trong chunk batch, finalize và catch đều ràng buộc lease_generation = myLeaseGeneration. Worker cũ thức dậy bị chặn (0 rows ghi, trả 409 IMPORT_LEASE_LOST) không ghi đè trạng thái worker mới. (PASS)"),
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
              text: "BÁO CÁO NGHIỆM THU VÒNG 3 — WEDDING CORE V1.1 (FIX REVIEW 5c73af3)",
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
          "Toàn bộ 3 lỗi P0, 2 hạng mục P1 và phát hiện source review về fenced lease reclaim trong bản review vòng 2 của Dot (nhánh review/dot-5c73af3) đã được khắc phục hoàn chỉnh trên nhánh độc lập fix/dot-review-5c73af3. Giữ nguyên văn 100% dot-review-round2.test.ts không chỉnh sửa bất kỳ kỳ vọng nào.",
        ),

        h1("1. Thông Tin Commit & Kết Quả Kiểm Thử Tuần Tự"),
        bullet("Repository GitHub: ", "https://github.com/Hoang1632/thi-p.git"),
        bullet("Nhánh bàn giao vòng 3: ", "fix/dot-review-5c73af3 (tách từ 5c73af3, chưa merge, chưa deploy remote)"),
        bullet("Commit mã nguồn & tests: ", CODE_SHA),
        bullet("npm ci & npm run typecheck: ", "PASS (0 vulnerabilities, 0 lỗi TypeScript)"),
        bullet("wrangler d1 migrations apply DB --local -y: ", "PASS (0003_dot_review_round2.sql ✅)"),
        bullet("npm test (toàn bộ bộ test cũ + mới): ", "PASS — 14/14 suites, 48/48 tests"),
        bullet("npm test -- tests/e2e/dot-review-round2.test.ts: ", "PASS — 5/5 tests (nguyên văn không sửa kỳ vọng)"),
        bullet("npm run deploy:dry-run: ", "PASS (đóng gói sạch, dưới hạn mức free 3 MiB)"),
        bullet("Cloudflare Remote Preview / T0: ", "NOT RUN — chờ Dot nghiệm thu vòng 3 & Hoàng phê duyệt"),

        h1("2. Bảng Đối Chiếu Khắc Phục Chi Tiết"),
        fixTable,

        h1("3. Lưu Ý Về Chính Sách Nâng Cấp V1 & Giới Hạn Còn Lại"),
        bullet(
          "Chính sách nâng cấp V1 → 0002/0003: ",
          "Đã chứng minh bằng test tự động (migration-v1-upgrade.test.ts): V1 DB có 2 token active cùng 1 guest được nâng cấp sạch (token cũ tự động đặt revoked_at, không xóa hàng), RSVP mới nhất được giữ, wish giữ nguyên kèm guest_id, và guest_import_items được backfill từ V1 result_json.inviteIds. Lưu ý trung thực: lịch sử các requestId RSVP cũ trước 0002 không thể suy ngược lại vào rsvp_requests (chỉ áp dụng đầy đủ cho mọi request mới sau 0002), và wish cũ giữ idempotency_key theo token gốc với fallback so sánh message khi payload_hash rỗng.",
        ),
        bullet(
          "Phạm vi chưa chạy trước duyệt Remote: ",
          "Chưa kiểm thử đa isolate thực tế trên Cloudflare edge, chưa bật Cron Trigger tự động cho cleanup, chưa xử lý dữ liệu khách thật và chưa khởi tạo repo wedding-templates (T0).",
        ),
        p(
          "Lệnh kiểm thử vòng 3 cho Dot: git fetch origin && git checkout fix/dot-review-5c73af3 && npm ci && npm run typecheck && npm test && npm test -- tests/e2e/dot-review-round2.test.ts",
          { bold: true, color: PRIMARY_HEX },
        ),
      ],
    },
  ],
});

const outPath = path.resolve(import.meta.dirname, "../docs/HANDOFF_DOT_FIX_5c73af3.docx");
fs.mkdirSync(path.dirname(outPath), { recursive: true });
const buffer = await Packer.toBuffer(doc);
fs.writeFileSync(outPath, buffer);
console.log(`Generated Round 3 Word report for Dot: ${outPath} (${buffer.byteLength} bytes)`);
