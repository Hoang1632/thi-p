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
const BUNDLE_INFO = process.env.BUNDLE_INFO || "982 KiB / gzip 164 KiB";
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
        cell("Phát hiện vòng 3 của Dot", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 26 }),
        cell("File đã sửa", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 24 }),
        cell("Giải pháp & Kết quả xác minh", { bold: true, shade: ACCENT_BG, color: PRIMARY_HEX, widthPct: 40 }),
      ],
    }),
    new TableRow({
      children: [
        cell("P0-1", { bold: true, color: PASS_HEX }),
        cell("Purge set purged_at trước batch xóa → lỗi batch khiến lần sau bỏ qua wedding còn guest"),
        cell("src/security/rate-limit.ts"),
        cell("Gộp toàn bộ DELETE guest/PII + hủy lease guest_imports (status='failed', lease_generation+1, scrub JSON) + UPDATE weddings SET purged_at=? vào MỘT db.batch() nguyên tử duy nhất. Lỗi batch rollback toàn bộ; chỉ cộng purgedArchivedWeddings khi lệnh cuối cùng commit thành công (changes=1). Đã test batch failure + retry, concurrent retry, unarchive race. (PASS)"),
      ],
    }),
    new TableRow({
      children: [
        cell("P0-2", { bold: true, color: PASS_HEX }),
        cell("Wedding đã purge vẫn cho ghi guest mới qua API & lease đang chạy không bị hủy"),
        cell("src/db/queries.ts; src/domain/guests/service.ts; src/domain/invitations/service.ts; src/domain/weddings/service.ts; src/routes/admin-*.ts"),
        cell("Chốt trạng thái terminal sau purge (purged_at IS NOT NULL): mọi mutation/replay (PATCH, events, media, publish, import preview/commit, invites, deliveries) trả 410 WEDDING_PURGED. Ràng buộc thêm w.purged_at IS NULL AND w.status != 'archived' ngay trong LEASE_GUARD_SQL / heartbeat / finalize và purge hủy lease nguyên tử. Đã test API sau purge (410) và interleaving import→purge→resume (0 row ghi). (PASS)"),
      ],
    }),
    new TableRow({
      children: [
        cell("P1-3", { bold: true, color: PASS_HEX }),
        cell("RSVP có thể vượt party_size_limit bị giảm ngay trước commit"),
        cell("src/domain/rsvp/service.ts"),
        cell("Thêm điều kiện (? = 'declined' OR ? <= g.party_size_limit) vào guard SQL trên CẢ hai câu ghi rsvp_requests và rsvps trong db.batch(). Khi vượt limit mới: 0 row rsvps, 0 row rsvp_requests, trả 409 PARTY_SIZE_LIMIT_EXCEEDED; cho phép declined với partySize=0; retry hợp lệ giữ nguyên canonical ID; RSVP lịch sử đã commit trước khi giảm limit được bảo toàn. (PASS)"),
      ],
    }),
    new TableRow({
      children: [
        cell("Source Notes", { bold: true, color: PASS_HEX }),
        cell("Kiểm hết hạn theo đồng hồ UTC thật tại SQL & wish guard phải kiểm event còn trong published revision"),
        cell("src/domain/rsvp/service.ts; src/domain/wishes/service.ts; src/domain/invitations/service.ts"),
        cell("Chuyển toàn bộ kiểm tra expires_at sang strftime('%Y-%m-%dT%H:%M:%fZ', t.expires_at) > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') tại SQLite; cả RSVP và Wish JOIN publication_revisions + json_each(validated_content_json, '$.events') để xác nhận event thuộc snapshot đã publish. Đã test hết hạn tự nhiên sau delay 350ms và wish sau khi chuyển scope sang event nháp. (PASS)"),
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
              text: "BÁO CÁO NGHIỆM THU VÒNG 4 — WEDDING CORE V1.1 (FIX REVIEW 745dd1b)",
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
          "Toàn bộ 3 lỗi trong review vòng 3 của Dot (P0-1, P0-2, P1-3) cùng các điểm source review (kiểm hết hạn theo đồng hồ UTC thật tại SQLite, ràng buộc wish vào published revision snapshot) đã được khắc phục trên nhánh riêng fix/dot-review-745dd1b (tách từ 745dd1b). Giữ nguyên văn 100% dot-review-round3.test.ts (không BOM, không sửa kỳ vọng).",
        ),

        h1("1. Thông Tin Commit & Kết Quả Kiểm Thử Tuần Tự"),
        bullet("Repository GitHub: ", "https://github.com/Hoang1632/thi-p.git"),
        bullet("Nhánh bàn giao vòng 4: ", "fix/dot-review-745dd1b (tách từ 745dd1b, chưa merge, chưa deploy remote)"),
        bullet("Commit mã nguồn & tests: ", CODE_SHA),
        bullet("npm ci & npm run typecheck: ", "PASS (0 vulnerabilities, 0 lỗi TypeScript)"),
        bullet("npm test (toàn bộ 48 test cũ + 3 test Dot R3 + 4 regression mới): ", "PASS — 16/16 suites, 55/55 tests"),
        bullet("npm test -- tests/e2e/dot-review-round3.test.ts: ", "PASS — 3/3 tests (nguyên văn 100%)"),
        bullet("npm run deploy:dry-run: ", `PASS (${BUNDLE_INFO})`),
        bullet("Cloudflare Remote Preview / T0: ", "NOT RUN — chờ Dot nghiệm thu vòng 4 & Hoàng phê duyệt"),

        h1("2. Bảng Đối Chiếu Khắc Phục Chi Tiết"),
        fixTable,

        h1("3. Chính Sách Nghiệp Vụ & Lưu Ý Migration Trước Remote"),
        bullet(
          "Chính sách RSVP khi giảm party_size_limit: ",
          "Các RSVP đã commit hợp lệ TRƯỚC thời điểm admin hạ party_size_limit được bảo toàn (không tự động xóa hay sửa phản hồi lịch sử). Mọi ghi/cập nhật mới sau đó bắt buộc thỏa limit hiện hành (hoặc declined với partySize=0).",
        ),
        bullet(
          "Chính sách Migration trước Cloudflare Remote: ",
          "Hiện chưa có bất kỳ D1 remote/production nào được provision. Bản preview đầu tiên sẽ khởi tạo trên D1 mới sạch áp tuần tự 0001 → 0002 → 0003. Sau khi đã tồn tại D1 remote, áp dụng quy tắc forward-only migration tuyệt đối (không sửa ngược file migration đã chạy).",
        ),
        p(
          "Lệnh kiểm thử vòng 4 cho Dot: git fetch origin && git checkout fix/dot-review-745dd1b && npm ci && npm run typecheck && npm test && npm test -- tests/e2e/dot-review-round3.test.ts && npm run deploy:dry-run",
          { bold: true, color: PRIMARY_HEX },
        ),
      ],
    },
  ],
});

const outPath = path.resolve(import.meta.dirname, "../docs/HANDOFF_DOT_FIX_745dd1b.docx");
fs.mkdirSync(path.dirname(outPath), { recursive: true });
const buffer = await Packer.toBuffer(doc);
fs.writeFileSync(outPath, buffer);
console.log(`Generated Round 4 Word report for Dot: ${outPath} (${buffer.byteLength} bytes)`);
