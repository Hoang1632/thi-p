# Wedding Core V1.1 — Independent review / yêu cầu Anti sửa

Commit đã kiểm tra: f6369be7dacdd533fa7c9d6dc95ab567dc730272
Nhánh: feat/wedding-core-v1
Repo: https://github.com/Hoang1632/thi-p

## Kết luận
**C0–C5 local: chưa đạt nghiệm thu độc lập.** npm ci theo lockfile thành công, TypeScript 0 lỗi, 9/9 suite / 25/25 test gốc PASS. 5/5 test độc lập mới FAIL trên Workers runtime cục bộ với dữ liệu giả. Không phải sự cố trên hệ thống đang phục vụ khách. Chưa chạy Cloudflare Remote; không provision hoặc làm mẫu thiệp T0 cho đến khi sửa đạt.

Đã làm đúng kiến trúc Core riêng, giữ dữ liệu khi đổi template trong test gốc, giới hạn chức năng gửi thật. Giữ các phần đang đạt, không viết lại toàn bộ.

## P0 — bắt buộc sửa
1. **Cấp lại link phá RSVP.** `src/domain/invitations/service.ts:98–112,168–196`; `src/domain/rsvp/service.ts:86–131`; `migrations/0001_init.sql:139–151`; `src/routes/admin-guests.ts:253–261`. Test: khách xác nhận 2 người, reissue, resolve link mới có 0 RSVP; xác nhận lại, summary đếm 2 khách/4 người. Kỳ vọng 1 RSVP, 1 khách/2 người; link cũ 404, link mới giữ dữ liệu. Tách invitation identity ổn định khỏi credential/token; UNIQUE theo khách/sự kiện hoặc invitation ổn định; số liệu không đếm theo từng token; xử lý issue/reissue đồng thời, link hết hạn, bảo toàn dữ liệu khi rotate.
2. **Import không nguyên tử/idempotent qua lỗi giữa chừng.** `src/domain/guests/service.ts:92–150,165–169,343–373`. 26 khách, giả lập lỗi tại chunk 2: HTTP 500 nhưng 25 khách đã ghi; retry cùng key trả 201 và tổng 51. Kỳ vọng đúng 26, không nhân đôi, trạng thái công việc minh bạch. Dùng transaction thực sự hoặc job durable với progress từng chunk và idempotency theo hàng, reserve key trước khi ghi, request fingerprint và 409 khi key tái sử dụng khác nội dung. Không bỏ qua dữ liệu đã commit. Test hai commit song song, timeout, resume, duplicate name; không chọn người để overwrite chỉ theo tên nếu mơ hồ.
3. **RSVP cũ ghi đè mới.** `src/domain/rsvp/service.ts:86–131`. A=attending, B=declined, resend A cùng requestId → attending. Kỳ vọng declined. Lưu lịch sử idempotency mỗi request và phản hồi tương ứng, phát hiện khác payload; transaction/conditional update chống race; kiểm tra token còn hiệu lực tại thời điểm ghi.
4. **Rate limiter race.** `src/security/rate-limit.ts:17–51`. 25 check đồng thời cùng bucket max=5, cả 25 allowed. Kỳ vọng <=5. Dùng atomic UPSERT/counter có điều kiện, xác thực thời gian cửa sổ; bảo vệ login/bootstrap riêng, đặt TTL/cleanup bucket và session; test đồng thời ở nhiều isolate, limit hết hạn. Không tắt rate limit.
5. **RSVP vào event nháp.** `src/domain/rsvp/service.ts:44–65`; `src/domain/invitations/service.ts:93–96`. Sự kiện B tạo sau khi publish A, import khách chỉ vào B, resolve trả 0 event nhưng RSVP B HTTP 200. Kỳ vọng reject B (404), pending/unpublished invitation không trả DTO sai contract. Xác thực event từ immutable published revision và phạm vi cụ thể của khách tại thời điểm ghi; empty set không ngầm cấp tất cả, không trả DTO events rỗng nếu contract minItems=1.

## P1 — xử lý cùng vòng nếu khả thi, bắt buộc đánh giá trước Remote
- Expired/revoked/inactive link: reveal/preview/import retry có các query chỉ xét revoked_at hoặc không xét cả revoked_at (invitations/service.ts:248–255; guests/service.ts:114–117,219–224; deliveries/service.ts:44–47). Không trả link chết như active; mark_shared/dispatch cũng cần guard. Test expire/revoke, replay 500 guest.
- Free tier: `guests/service.ts:111–139` replay N lần query riêng; `216–224` overwrite N lần; `deliveries/service.ts:40–56` preview 50 query + auth/Membership/wedding. D1 batch tính một query; Free giới hạn 50 queries mỗi invocation. Dùng batch/bounded chunk/cursor, không mua gói. Nghiệm thu local và thực tế với dữ liệu giả sau duyệt remote. Nguồn: https://developers.cloudflare.com/d1/platform/limits/
- `buildPublicInvitationDto` tự cập nhật last_opened_at (109–112): tách explicit open event khỏi resolve/prefetch, HEAD/GET crawler chỉ metadata chung. Template host phải không gọi resolve mở thiệp tự động để đếm open.
- `publishWeddingRevision` mới chỉ kiểm tra có event (150–158), chưa xác thực toàn bộ DTO JSON schema runtime, 11 events/31 images, tên thành rỗng sau sanitize, ngày lịch không hợp lệ hoặc timezone sai phải bị reject; kiểm tra schema với dữ liệu từ DB chứ không chỉ fixture.
- Retention 365 chỉ là trường cấu hình; chưa có lifecycle purge rõ ràng. Chưa đủ để dùng dữ liệu khách thật. Ràng buộc quyền studio, viewer, lưu/xóa PII, audit và bảo mật log; tắt bootstrap sau khi tạo admin thật. Không đưa dữ liệu thật lên repo công khai.
- Giữ mock SMS/Messenger disabled và không ghi token vào delivery message_preview/audit/log; idempotency key dùng lại khác payload trả conflict; không gửi thật. Không tự báo delivered.

## Hướng chạy và bàn giao
1. Không đổi repo/kiến trúc. Sửa nhánh riêng từ commit trên; không merge hoặc provision Cloudflare khi chưa được chủ dự án duyệt.
2. Copy file `dot-review.test.ts` đi kèm vào `tests/e2e/`. Chạy `npm ci`, `npm run typecheck`, `npm test` và `npm test -- tests/e2e/dot-review.test.ts` tuần tự. Test cũ và mới phải PASS, không sửa kỳ vọng để che lỗi. Nếu đổi contract, bổ sung assertion tương đương nhưng giải thích rõ.
3. Thêm regression cho concurrent duplicate import/reissue/refresh, requestId khác payload, token hết hạn, privacy/crawler, 500 guest replay/overwrite với ngân sách query.
4. Báo cáo SHA mới, file/dòng/giải pháp, log nguyên văn và giới hạn còn lại, không deploy, không xử lý khách thật.
