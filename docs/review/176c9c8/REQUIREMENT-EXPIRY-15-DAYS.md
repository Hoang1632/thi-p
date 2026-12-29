# Bổ sung yêu cầu Wedding Core: thời hạn thiệp 15 ngày (Hoàng, 29/12/2026)

**Ưu tiên sau khi sửa nhóm lỗi terminal-state trong review vòng 4.** Đây là yêu cầu mới của chủ sản phẩm, không phải lỗi của bản trước. Không làm giao diện xuất ảnh thiệp lúc này. Không triển khai remote hoặc tạo tài nguyên trả phí khi chưa được duyệt.

## 1. Quy tắc kinh doanh

- Mỗi đơn thiệp có một thời điểm hết hạn chung. Mặc định **15 ngày (360 giờ) kể từ lần xuất bản đầu tiên thành công**, không tính thời gian làm bản nháp. Ví dụ, xuất bản 29/12/2026 lúc 21:35 giờ Việt Nam, hết hạn 13/01/2027 lúc 21:35.
- Các link cá nhân hóa của cùng thiệp dùng chung hạn này. Không tự đặt lại hạn khi chỉnh nội dung, xuất bản revision mới, nhập khách mới hay cấp lại token. Token riêng đã thu hồi không tự sống lại khi gia hạn; nếu token riêng có hạn ngắn hơn thì tôn trọng hạn ngắn hơn.
- Quản trị studio có quyền có thể sửa ngày/giờ hết hạn hoặc gia hạn theo yêu cầu cô dâu chú rể, trước khi hết hạn. Ví dụ thêm 7/15/30 ngày hoặc chọn ngày cụ thể. Gia hạn giữ nguyên link đang hợp lệ, không phải gửi lại. Khách mời không có quyền chỉnh. Kiểm tra membership/role phía server, không chỉ trên giao diện.
- Đúng mốc hết hạn, link ngừng xem thiệp, gửi RSVP/lời chúc và mở ảnh ngay cả khi job dọn dữ liệu chưa chạy. Không hiện tên khách, ảnh hoặc dữ liệu riêng trên trang hết hạn. Hành động gia hạn sau khi đã hết hạn/xóa không âm thầm phục hồi; nếu muốn cho thuê lại sau này thì là đơn mới hoặc luồng riêng cần chủ sản phẩm quyết định.
- Tự động dọn dữ liệu riêng của đơn thiệp đã hết hạn (ảnh/metadata thuộc quyền quản lý, dữ liệu hiển thị, khách, token, RSVP, lời chúc, lịch sử gửi/nhập có PII). Đây là đề xuất mặc định cho ý “thiệp tự xóa”; nếu cần giữ báo cáo RSVP/lời chúc cho studio thì phải chốt chính sách lưu riêng trước pilot. Không xóa mẫu HTML/CSS/JS dùng chung, dữ liệu đơn khác hoặc thông tin nghiệp vụ không thuộc thiệp. Không hứa xóa ảnh khách đã tải xuống hoặc bản sao ngoài quyền quản lý.
- Trong web quản trị về sau: hiển thị ngày xuất bản, ngày hết hạn, thời gian còn lại, trạng thái Đang hoạt động / Sắp hết hạn / Hết hạn (đang dọn) / Đã xóa; nút “Gia hạn” hoặc “Chỉnh ngày hết hạn”. Xác nhận khi rút ngắn hạn, cảnh báo sau khi xóa không thể khôi phục theo luồng thông thường. Hiện tại chỉ làm Core/API; không triển khai UI hay xuất ảnh.

## 2. Thiết kế Core

Schema hiện có `retention_days` cho cleanup sau archive và token `expires_at`; **không chỉ đổi mặc định retention_days từ 365 thành 15**: đó không phải thời hạn thiệp đang hoạt động. Tạo forward migration (ví dụ 0004 nếu chưa dùng) thêm `first_published_at`, `expires_at` (wedding-level) và các trường/version cần thiết. Lưu UTC, hiển thị timezone của wedding; server là nguồn thời gian chính xác. Có index lọc wedding tới hạn. Input API có ngày giờ rõ offset, xác nhận ngày mới hợp lệ; audit tối giản (actor, hạn cũ/mới, không PII). Hạn đã đặt phải giữ qua publish/reissue. Tạo endpoint admin scoped riêng cho đổi hạn hoặc mở rộng contract có kiểm thử; ghi rõ quy tắc cạnh tranh optimistic version/SQL condition.

Resolve public, view/open, RSVP, wishes, media, delivery link/preview và mọi write đang chạy phải kiểm tra deadline và tombstone **tại thời điểm ghi/đọc có hiệu lực**, bao gồm replay. Không cache HTML có PII/ảnh công khai không giới hạn; API no-store, dùng quyền truy cập/URL media hết hạn không vượt deadline và khóa truy cập thực tế sau expiry. Không phát hành file công khai vĩnh viễn để vượt hạn. Dọn dữ liệu bằng transaction/lease đã sửa ở các vòng review; với storage ngoài D1 thì dùng job dọn có trạng thái, retry và idempotency, chỉ ghi hoàn tất khi thực sự xóa hết đối tượng do hệ thống sở hữu. Giữ tombstone tối thiểu không PII để ngăn resurrect. Nếu gia hạn và cleanup cạnh tranh thì giao dịch nào commit trước được tôn trọng; job cũ không được xóa wedding đã gia hạn thành công.

Cloudflare Workers có Cron Trigger gọi scheduled handler theo lịch. Đề xuất mỗi 15 phút, xử lý theo batch nhỏ hữu hạn, index + limit, retry cho job lỗi, không cần trình duyệt hay máy Hoàng bật. Deadline chính xác do API chặn tại timestamp, dọn vật lý có thể trễ do lịch hoặc lỗi hạ tầng. Kiểm giới hạn Free (CPU Cron 10ms, D1 queries và hàng ghi) trước remote; không tự bật gói trả phí. Đảm bảo các test chạy handler local. Tham khảo [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [D1 limits](https://developers.cloudflare.com/d1/platform/limits/).

D1 Free hiện có Time Travel 7 ngày; xóa khỏi live DB không đồng nghĩa xóa tức thì bản phục hồi. Gate trước dùng dữ liệu thật phải có restore cô lập, reconcile xóa sau recovery point, không tái xuất dữ liệu đã xóa. Xem [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/).

## 3. Tiêu chí nghiệm thu (dữ liệu giả)

1. Draft không đếm thời hạn; publish lần đầu đặt ngày +15 chính xác; publish lần hai không reset.
2. Hết hạn tại biên ngay trước / đúng / sau timestamp; public resolve, open, RSVP và wish bị chặn; không có PII trong response.
3. Gia hạn qua API đúng quyền giữ cùng link và dữ liệu, hạn mới được lưu; tenant khác và viewer không sửa được; token revoked không hồi sinh.
4. Race giữa gia hạn, expiry, publish và purge: kiểm tại commit; cleanup cũ không xóa thiệp đã gia hạn; đã expire/purge không mở lại; replay không làm sống dữ liệu.
5. Cron local cleanup, lỗi giữa chừng rồi retry, hai lần chạy đồng thời, nhiều wedding đến hạn; kiểm đúng tenant, không xóa assets dùng chung; tombstone không chứa PII.
6. Khi triển khai media thực, kiểm tra URL ảnh đã phát, cache và storage cleanup; không coi xóa hàng metadata là xóa file. Khi chưa có storage thật, ghi giới hạn test.
7. Giữ nguyên tất cả test vòng 4 (bao gồm 3 fixture bổ sung) và sửa nhóm terminal-state trước. Chạy tuần tự typecheck, toàn bộ tests, local migration, dry-run; bàn giao commit + log. C5 Remote Preview và T0 cần Hoàng phê duyệt riêng.

**Không làm tính năng xuất ảnh, không viết template, không gửi tin thật hoặc deploy trong patch này.**
