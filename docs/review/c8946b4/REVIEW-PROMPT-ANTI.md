# Nghiệm thu Wedding Core vòng 5 — c8946b4

**Kết luận:** nhóm lỗi terminal-state vòng 4 đã đạt trong phạm vi kiểm thử. Tính năng mới 15 ngày/gia hạn/Cron đã triển khai và chạy được đường bình thường, nhưng còn **2 nhóm lỗi** tại biên hết hạn/dọn dữ liệu. Chưa duyệt C5 Remote Preview.

- Nhánh Anti `fix/dot-review-176c9c8`, head `c8946b4f6409716a9b91f13017c8a96b5cad1c5f`; fix cũ `d505d47a87165f084fefdc9362211f923e744778`, feature `4f81dba53dac27939b0a32867d56d9008d2143ed`.
- Đọc báo cáo Anti, rà diff, so fixture R4 bằng cmp: trùng từng byte. TypeScript PASS, **18 suites/64 test PASS** gồm cả 3 test R4 và 6 test mới của Anti. Dry-run độc lập PASS: 1010.48 KiB / gzip 168.55 KiB. Migration 0004 được dùng trong runtime test local. Chưa provision/deploy remote.
- 4 test độc lập Dot thêm mới: **0/4 PASS**; 3 test cùng một nhóm biên hết hạn, 1 test cleanup theo hai đường. Chỉ dữ liệu giả và mô phỏng trình tự có kiểm soát; không phải sự cố production.

## P0 — Đóng link đúng hạn chưa triệt để với request đang xử lý

Deadline được kiểm lúc resolve đầu, nhưng có thể hết hạn *trong khi* xử lý. Test đặt deadline thật +700ms, delay đúng lệnh sau kiểm tra cho tới deadline +60ms; không giả lập đổi đồng hồ, không sửa code sản phẩm.
- `src/domain/invitations/service.ts:163–180`: UPDATE last_opened_at chỉ kiểm revoked_at, không kiểm wedding expiry/state/event scope ở lúc ghi và không kiểm changes. **open sau hạn: true, ghi last_opened_at thật**.
- `src/routes/public-invites.ts:49–58`, `src/domain/invitations/service.ts:118–157`: resolve giữ snapshot/guest context rồi đọc RSVP và trả DTO; khi hết hạn trong lần đọc cuối vẫn **HTTP 200 chứa tên khách giả**. Spec yêu cầu 0 PII sau deadline.
- `src/routes/admin-weddings.ts:255–305`: PATCH kiểm hạn lúc đọc, UPDATE chỉ kiểm purged_at. **HTTP 200, title bị sửa sau deadline**.

Yêu cầu: guard tại SQL commit cho open/PATCH, kiểm changes và trả 404 public/410 admin tương ứng, không ghi audit success khi bị chặn; resolve kiểm lại hợp lệ sau đọc DTO và trước trả response (hoặc dùng một snapshot query có guard ở lần đọc cuối), fail closed. Không trả PII cho request đã hết hạn. Giữ quyền archive tối thiểu nếu đặc tả cần nhưng không cho phép sửa nội dung expired qua kèm status=archived. Kiểm cả token riêng hết hạn/thu hồi, guest active và event publish scope. Mọi request đã hoàn tất trước deadline vẫn hợp lệ; không hứa thu hồi nội dung người dùng đã tải. Public expiry phase đã có test basic PASS nên chỉ sửa khoảng interleaving.

## P0 — Archive retention purge trước có thể bỏ sót toàn bộ xóa thiệp sau 15 ngày

`src/security/rate-limit.ts:58–65,102–125,205–280`. Đường archive retention cũ chỉ xóa dữ liệu khách, set purged_at; không xóa wedding title/bride/groom, events, revisions, media. Đường expiry sau đó bỏ qua tất cả wedding purged_at != NULL. Test: wedding đã publish, archive đủ retention trước deadline, cleanup đầu trả 1; tới deadline cleanup bỏ qua, **title, tên cô dâu, 1 event, 1 publication revision và published_revision_id vẫn còn**. Không phải link sống trở lại, mà là xóa dữ liệu chưa hoàn tất.

Yêu cầu: thống nhất cleanup terminal theo cùng contract xóa dữ liệu riêng hoặc tách các stage rõ ràng (guest_purged_at/full_purged_at, chỉ set terminal hoàn tất sau cả hai); không để marker xóa một phần khiến job đủ điều kiện sau bị bỏ qua. Giữ tenant guard, transaction/retry, không xóa template chung. Test cả expiry trước archive, archive trước expiry, transaction failure, concurrent extension, repeated cleanup. Rà PII trong slug (có thể chứa tên cặp đôi) và audit metadata slug tại create wedding; không gọi tombstone "không PII" nếu giữ tên trong slug/metadata. Đây là source-traced bổ sung, chưa test riêng. Giữ identifier ngẫu nhiên tối thiểu thay vì slug chứa tên nếu cần bảo toàn audit.

## Những điểm chưa cần mở rộng patch

- Migration cho fresh preview DB: giữ quy tắc forward-only; nếu database đã có wedding published từ trước 0004 thì cần backfill theo first publication hoặc xác định fresh-only. Không có dữ liệu remote thực tế được xác minh.
- Media hiện chỉ là metadata, chưa có R2; khi nối R2 phải kiểm expiry URL/cache và xóa object. Cron Free thực tế chưa đo. D1 backup retention và restore reconciliation thuộc gate trước pilot dữ liệu thật; không đánh đồng với xóa live.
- Không triển khai xuất ảnh hoặc UI ở vòng này.

## Prompt cho Anti

Từ head c8946b4 tạo nhánh fix riêng, khép 2 nhóm lỗi trên. Giữ nguyên 64 test gốc; sao chép file `dot-review-round5.test.ts` vào tests/e2e, không sửa kỳ vọng. Tất cả **68 test** cùng các test bổ sung trực tiếp phải PASS. Chạy tuần tự npm ci, typecheck, npm test, local migration/dry-run. Ghi SHA, log, kết quả từng test. Không merge, deploy hoặc dùng dữ liệu thật. Sau khi đạt mới xin Hoàng duyệt C5 Remote Preview.
