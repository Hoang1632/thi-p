# Wedding Core V1.1 — Review độc lập vòng 3 (Dot → Antigravity)

**Kết luận: CHƯA ĐẠT nghiệm thu Core.** Không mở C5 Remote Preview/T0, không merge/deploy. Chỉ sửa các lỗi dưới đây, không viết lại kiến trúc hoặc làm giao diện.

- Nhánh Anti: `fix/dot-review-5c73af3`
- Head đã kiểm: `745dd1bd624604e841175fdf3d5fe473c31b58a4`; commit code `281bde9ff2204f8ec1e0be92e078878fa8357dc5`. Ba tệp khác nhau giữa hai commit chỉ là báo cáo và script tạo báo cáo.
- Đã đọc cả Markdown và DOCX bàn giao. Đối chiếu diff và test, kiểm lại trên Cloudflare Workers test runtime/D1 cục bộ, chỉ dữ liệu giả, không remote.
- npm ci, typecheck: PASS. Bộ Anti: **14/14 suites, 48/48 tests PASS**. 5 test vòng 2 không bị thay kỳ vọng (khác BOM UTF-8). Migration V1 → bản mới, hồi phục lease và guard thu hồi được kiểm trong bộ 48 test.
- Wrangler dry-run độc lập PASS (980.24 KiB, gzip 164.22 KiB); không có deploy. Cần chuyển thư mục log Wrangler sang /tmp vì sandbox.
- Ba test độc lập bổ sung: **0/3 PASS**. Đây là lỗi tái hiện trên dữ liệu giả, không phải sự cố production.

## P0-1 — Purge đánh dấu thành công trước khi thực sự xóa

`src/security/rate-limit.ts:76–139`. UPDATE purged_at và batch xóa là hai transaction. Nếu batch lỗi, lần sau bỏ qua wedding vì purged_at đã có. Test inject lỗi D1 ngay sau claim và trước batch: retry trả 0 wedding purged, còn 1 guest. Đây là lỗi lưu giữ dữ liệu trái mục đích cleanup, không phải chỉ thống kê.

**Yêu cầu:** claim/guard + xóa/scrub + đánh dấu hoàn tất cùng một batch nguyên tử, hoặc state machine purge_pending/purged có recovery/fencing rõ ràng. Tất cả lệnh xóa cần đảm bảo wedding vẫn thuộc đúng tenant và đủ điều kiện. Chỉ tính hoàn tất sau commit thành công. Test batch failure, retry, concurrent retry, archive/unarchive trong lúc cleanup.

## P0-2 — Có thể ghi dữ liệu khách mới vào wedding đã purge

`src/routes/admin-guests.ts:57–90`, `src/domain/guests/service.ts:188–226,413–422,632–667`, `src/routes/admin-weddings.ts:235–272`.
Test thực tế gọi API import sau cleanup: HTTP 201; guest mới tồn tại; cleanup lần nữa = 0. Tombstone không ngăn mutation. Worker import đang chạy trước purge cũng có thể ghi lại sau khi purge vì lease guard hiện không kiểm trạng thái wedding và cleanup không vô hiệu hóa lease (source review, chưa thử riêng).

**Yêu cầu:** xác định trạng thái terminal sau purge: không import/tạo link/republish/write lại hoặc mở lại âm thầm. Nếu nghiệp vụ muốn tái sử dụng, dùng wedding mới hoặc quy trình khôi phục minh bạch khác, không tái sinh lịch sử cũ. Guard trạng thái tại commit, không chỉ tại route; hủy lease đang chạy và chặn finalize/replay trả dữ liệu cũ. Kiểm tra các mutation khác (invitation/reissue, delivery, media, event, patch/publish), xử lý 409/410 theo contract. Test API sau purge và controlled interleaving import → archive/purge → resume. Không sửa lịch sử một cách phá hủy trên remote.

## P1-3 — RSVP có thể vượt hạn mức số khách vừa bị giảm

`src/domain/rsvp/service.ts:32–47,75–91,149–219`. Kiểm party_size_limit lúc đọc, không kiểm trong commit guard. Test thay limit từ 2 xuống 1 ngay trước batch: vẫn ok=true và DB lưu party_size=2 trong khi limit=1.

**Yêu cầu:** kiểm party size theo trạng thái hiện hành ở transaction, với cả hai câu ghi rsvp_requests và rsvps; không lưu receipt thành công nếu không lưu RSVP. Trả lỗi nghiệp vụ rõ (409/400); cho phép từ chối với partySize=0. Thêm kiểm thử giảm limit đồng thời, retry hợp lệ sau refresh, không phá canonical ID. Chính sách các RSVP đã commit trước khi admin giảm limit cần được ghi rõ; không tự ý mất phản hồi lịch sử.

## Các lưu ý cần khép trước remote (source review, không tính vào 3 test thất bại)

- Guard hết hạn ở RSVP/Wish hiện so với nowIso từ trước thực thi; cần kiểm thời gian thực tại SQL (UTC định dạng nhất quán), kiểm thử token hết hạn tự nhiên trong khoảng đợi write. Wish guard JOIN guest_events chỉ cần bất kỳ event, chưa bảo đảm event còn thuộc snapshot đã publish; kiểm trường hợp scope chuyển sang event draft. Đừng chỉ set expires_at về quá khứ để mô phỏng mọi trường hợp.
- `0002_dot_review_fixes.sql` được sửa sau khi đã tồn tại bản 0002 cũ. Đã có test 0001 → mới, nhưng database đã apply 0002 cũ sẽ không tự chạy lại theo số migration. Chỉ dùng fresh DB disposable nếu đúng phạm vi bản đầu; nếu cần nâng cấp DB 0002 cũ thì thêm forward migration có test và không giả lập rằng file 0002 sửa tự chạy lại. Không thay đổi database thật.
- Idempotency lịch sử trước 0002: report Anti đã thừa nhận giới hạn RSVP/wish cũ. Với fresh DB đây không chặn local; nếu cần bảo toàn replay cũ, đặc tả migration rõ (wish key theo token gốc khác key theo guest mới).

## Prompt cho Anti

Đọc nội dung trên và file `dot-review-round3.test.ts`; tạo nhánh fix riêng từ chính head 745dd1b. Sao chép nguyên fixture vào `tests/e2e/dot-review-round3.test.ts`, **không đổi kỳ vọng hoặc bỏ test**. Chỉ sửa 3 vấn đề và các phụ thuộc trực tiếp; bổ sung kiểm thử vòng đời purge, quyền tại commit, migration theo phạm vi rõ. Giữ đủ 48 test gốc và 3 test Dot mới. Chạy tuần tự npm ci, npm run typecheck, npm test, migration local nếu cần và npm run deploy:dry-run. Bàn giao SHA, log nguyên văn, bảng từng lỗi và kết quả. Mọi kiểm thử chỉ dùng dữ liệu giả; không provision, merge, deploy hay gửi tin thật. Nếu đạt tất cả mới xin Hoàng duyệt Remote Preview.
