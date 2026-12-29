# Wedding Core V1.1 — Nghiệm thu độc lập vòng 4

**Kết luận: 3 lỗi vòng 3 đã sửa đạt trong bộ kiểm thử; còn MỘT nhóm lỗi terminal-state khi thao tác đồng thời. Chưa chốt C5 Remote Preview.** Không thiết kế lại hệ thống, không nâng phạm vi.

- Nhánh Anti: `fix/dot-review-745dd1b`, head `176c9c869d5ad2203cd126440a05bd9511344ba2`; commit code `7448cd24c7c99904ee84b318d085f781b7aba13b`.
- Đã đọc báo cáo Anti, rà diff, so byte-for-byte fixture R3 với bản gốc. Không có thay đổi ở 48 test trước.
- npm ci, typecheck PASS; **16 suites, 55/55 test PASS**. Ba test R3 giữ nguyên, đều đạt. Kiểm thử mới của Anti về hết hạn tại SQLite, wish draft-only scope, purge khi import đang chạy, RSVP limit và replay đều đạt trong runtime local.
- Dry-run độc lập PASS (986.14 KiB, gzip 165.27 KiB). Không tạo Cloudflare resource hoặc deploy.
- Test thêm Dot: **1/3 PASS, 2/3 FAIL**, nhưng cả hai thất bại cùng một nguyên nhân. Test rollback thực sự của batch (thêm câu SQL vi phạm NOT NULL ở cuối) PASS: tombstone vẫn NULL và guest còn nguyên sau rollback; retry xóa thành công. Không có dữ liệu thật.

## P1 — Trạng thái terminal chưa được thực thi ở thời điểm ghi của mọi mutation

**Đã tái hiện với hai luồng khác nhau**, đều dùng fixture giả và controlled interleaving trên D1 local. Sau khi một request qua kiểm tra đầu vào, cho một cleanup hợp lệ commit trước lệnh ghi của request đó.

1. Publish: `src/domain/weddings/service.ts:205–215,257–281`. Kiểm `purged_at` khi đọc rồi INSERT revision và UPDATE status không guard ở batch. Kết quả `publish after purge true true published true 1 2`: API domain trả success, status published trong khi có purged_at, số revision tăng 1 → 2.
2. PATCH: `src/routes/admin-weddings.ts:238–284`. Điều kiện UPDATE chỉ có id. Kết quả `patch after purge true 200 draft Synthetic Reopen true`: PATCH HTTP 200, thay title và chuyển về draft dù purge đã commit.

Không phát hiện guest bị khôi phục hoặc link truy cập lại trong hai test này; guard của guest import và public resolve vẫn chặn purged_at. Tuy nhiên terminal wedding vừa bị xóa lại báo đã publish/được mở, làm trạng thái quản trị sai và tạo thêm revision. Đây là phần chưa hoàn tất của yêu cầu P0-2 vòng trước, không phải ba lỗi mới độc lập.

**Cách sửa:** Bảo đảm mọi thao tác thay đổi wedding sau tombstone bị chặn ở *SQL commit*, không chỉ kiểm route/SELECT. Với PATCH thêm điều kiện `purged_at IS NULL` tại UPDATE, kiểm meta.changes, trả 410 nếu đã purge. Với publish gộp INSERT revision và UPDATE wedding có guard nhất quán trong cùng transaction, không tạo revision/audit thành công khi bị chặn; trả lỗi rõ. Có thể dùng constraint/trigger nhất quán nếu phù hợp, nhưng tránh migration kiến trúc lớn. Rà event/media, delivery/invite và import reserve/replay/catch nếu có đường ghi sau tombstone; giữ nguyên policy archive/unarchive trước purge đã test đạt. Các điểm này là source review, chưa tái hiện từng luồng. Không làm sai policy rằng admin vẫn có thể xem dữ liệu tối thiểu đã archive/purge theo đặc tả.

**Yêu cầu nghiệm thu:** Giữ 55 test đã có, thêm nguyên fixture `dot-review-round4.test.ts` vào tests/e2e; cả 58 phải PASS. Thêm kiểm thử tương ứng cho các mutation còn thiếu trong phạm vi tombstone; nếu đều đã guarded bằng điều kiện FK/transaction thì chứng minh, không chỉnh code không cần thiết. Chạy tuần tự typecheck, test, dry-run; nêu SHA và log. Không merge/provision/deploy khi chưa duyệt.

## Các gate sau khi fix

Dùng D1 preview mới, dữ liệu giả, provider gửi thật tắt. Chờ Hoàng phê duyệt trước khi provision. Nghiệm thu C5 remote (runtime, tenant isolation, limits và smoke E2E) riêng với local. Sau khi pass C5 mới tới giao diện/T0. Trước pilot dữ liệu thật, kiểm chính sách backup/restore độc lập: [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) có thời gian lưu bản phục hồi; nếu restore bản cũ, cô lập dịch vụ, reconcile các xóa sau recovery point rồi kiểm bằng dữ liệu giả, không hứa xóa ngay mọi bản sao. Đây là gate về sau, không mở rộng patch local này.
