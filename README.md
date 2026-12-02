# Deplao T123

Deplao T123 là cổng web vận hành kết nối đa kênh cho P-123. Ứng dụng giữ phiên
đăng nhập Zalo, Facebook và Telegram, cung cấp giao diện operator, API, webhook
và hàng đợi gửi tin. P-123 chỉ cần truy cập URL và API key.

## Kiến trúc

Operator → Deplao T123 → Zalo / Facebook / Telegram

P-123 → Deplao T123 API

P-123 ← webhook có chữ ký ← Deplao T123

Repo này và repo P-123 là hai repo độc lập. Không cần triển khai CGW, node-agent
hoặc forwarder riêng. Deplao chạy Electron headless trên VPS, người dùng làm
việc qua trình duyệt.

## Phạm vi

Bản web tập trung vào account đa kênh, chat kiểm tra, API key, webhook, delivery
queue, nhật ký và trang hàng đợi tại /operations.

CRM, ERP/POS, workflow, AI assistant, marketing và plugin không được khởi động
trong profile web DEPLAO_CHANNELS_ONLY=1.

## Cài đặt, cấu hình và chạy

Mục này chạy Deplao trên máy bằng `npm`. Trên VPS của P-123, Deplao chạy bằng ảnh Docker headless trong compose của
P-123 (mục "Dùng với P-123").

Yêu cầu Node.js 22.12+, npm và môi trường chạy được Electron.

    npm ci
    npm run rebuild:native
    cp .env.example .env
    chmod 600 .env

File .env.example là mẫu tối thiểu:

    NODE_ENV=development
    DEPLAO_WEB=1
    DEPLAO_CHANNELS_ONLY=1
    DEPLAO_WEB_PASSWORD=mat-khau-local-dai-hon-12-ky-tu
    DEPLAO_WEB_PORT=27800
    DEPLAO_WEB_SECURE=0

Không commit .env, API key, cookie, secret webhook hoặc profile đăng nhập.

Khởi động ở local:

    npm run web

Khởi động lại khi source không đổi:

    npm run start:web

Mở các địa chỉ:

    http://127.0.0.1:27800/
    http://127.0.0.1:27800/operations
    http://127.0.0.1:27800/api/v1

Dùng 127.0.0.1 thay cho localhost vì gateway kiểm tra Host. Cấu hình tự đọc từ
.env; biến đã có trong shell được ưu tiên. Linux không có display cần Xvfb.
Facebook (đăng nhập email / mật khẩu và chat 1:1 mã hoá) cần hai bridge Go: chạy `git submodule update --init
src/bridge-e2ee/meta` rồi `npm run build:bridge-e2ee`. Ảnh Docker headless tự build hai bridge này (xem dưới).

## Dùng với P-123 (Porter)

Từ bản v2, P-123 tự lo mọi thứ phía Deplao. Đội vận hành **không** tạo key, không tạo webhook, không đăng nhập nick cho ban
quản lý.

- **Key**: backend P-123 có `DEPLAO_WEB_PASSWORD` (cùng mật khẩu web của Deplao) và tự xin một key cho từng tòa qua
  `/api/browser/provision-key`. Đây là cách duy nhất (P-123 spec 025 đã bỏ key chung `DEPLAO_ENGINE_KEY`).
- **Webhook**: P-123 tạo một webhook cho mỗi tòa, chỉ lọc nick của tòa đó. Không tạo webhook tay trỏ vào P-123.
- **Nick**: ban quản lý tự thêm trên trang BQL của P-123 → Kênh kết nối:
  - Zalo: quét mã QR (`POST /accounts/zalo/qr`);
  - Telegram: dán token BotFather (`POST /accounts/telegram/bot`);
  - Messenger: đăng nhập Facebook từng bước (`POST /accounts/facebook/wizard`, rồi `…/:sessionId/submit|wait|back|cancel`).
    Bước reCAPTCHA không làm được qua API: route huỷ phiên và trả `FB_RECAPTCHA_REQUIRED`.
- **Gỡ nick**: P-123 gọi `DELETE /accounts/:id` khi tòa cuối cùng gỡ nick.
- Cách ly giữa các tòa nằm ở P-123 (mỗi key Deplao vẫn thấy mọi nick). Vì vậy Deplao không được có địa chỉ công khai.

Tài liệu phía P-123: `docs/deploy_deplao_v2_vps.md` (deploy), `docs/channel_tenant_accounts.md` (nick theo tòa),
`docs/channel_messenger_deplao.md` (Messenger).

Webhook URL phải là địa chỉ Deplao gọi tới được. Nếu P-123 chạy trong Docker, WSL hoặc máy khác thì `localhost` không dùng
được; Deplao chặn URL nội bộ trừ khi bật `DEPLAO_ALLOW_PRIVATE_URLS=1` (ảnh headless bật sẵn).

## Bổ sung khi chạy trên VPS

Trên VPS của P-123, Deplao là service `deplao` trong `docker-compose.production.yml` của P-123
(container `sc19-p123-deplao-1`, profile `deplao`).

- Deplao không có địa chỉ công khai. Chỉ backend Porter gọi được, qua mạng nội bộ của compose:
  Porter gọi `http://deplao:27800/api/v1`, Deplao gửi webhook tới `http://backend:8000/integrations/deplao/events`.
- Deploy Porter không khởi động lại Deplao.

Các thư mục trên VPS:

- mã nguồn, dùng để build image: `/opt/deplao-builder-t123`;
- dữ liệu nick: `/opt/deplao-data` (bind vào `/root/.config/Deplao`);
- mật khẩu web: `/home/bachngo3/.config/p123/deplao.env` (`DEPLAO_WEB_PASSWORD`, tối thiểu 12 ký tự). Các biến host, port, secure
  do compose đặt.

Ảnh `docker/headless.Dockerfile`:

- có tầng Go (`golang:1.26-bookworm`) build `fbchat-login-bridge` và `fbchat-bridge-e2ee` vào `/opt/fbchat`. Thiếu hai bridge thì
  không đăng nhập Facebook bằng mật khẩu được, và chat Messenger 1:1 không nhận / không gửi được;
- cần submodule `src/bridge-e2ee/meta` (`deploy/deploy-vps.sh` tự chạy `git submodule update --init`) và mạng ra GitHub để tải
  Go module lúc build. Build lâu hơn bản không có bridge;
- có `ca-certificates`; thiếu thì bridge báo `x509: certificate signed by unknown authority`.

Nâng cấp gồm 2 bước:

- merge `main` → workflow chỉ build image `deplao-engine:<sha>` (in ra ở cuối log);
- sau đó vào P-123 → Actions → **Deploy Deplao engine** → nhập `image=deplao-engine:<sha>`. Image lỗi thì tự quay về image trước.

Quay về một bản cũ:

- chạy workflow P-123 với tag cũ;
- nếu image đã bị dọn: `deploy/rollback-vps.sh /opt/deplao-builder-t123/.deploy-backups/<thời điểm>.commit` để build lại, rồi
  chạy workflow.

Vào giao diện (xem nick, webhook, delivery):

    ssh -L 27800:127.0.0.1:27800 <user>@<vps>
    # rồi mở http://127.0.0.1:27800. Cổng local PHẢI là 27800 vì Deplao kiểm header Host

Chuyển một lần từ systemd: theo P-123 `docs/deploy_deplao_v2_vps.md` (bản 4, cửa sổ W1–W6):
`sudo systemctl stop deplao-web` → `sudo deploy/migrate-from-systemd.sh` → `DEPLAO_WEB_PASSWORD` vào `.env` của P-123 →
workflow Deploy Deplao engine → deploy P-123 → `deplao_adopt` gắn nick đang chạy vào tòa.

Chạy Deplao ngoài P-123 (cho dự án khác): dùng `docker-compose.headless.yml` như `HEADLESS_ENGINE_GUIDE.md` §3. Mẫu đó chỉ mở
cổng ở `127.0.0.1` và bắt buộc đặt `DEPLAO_WEB_PASSWORD`. VPS của P-123 dùng compose của P-123, không dùng mẫu này.

## Quy trình operator

Với P-123, giao diện Deplao chỉ dùng để xem và cứu hộ:

1. Mở qua SSH tunnel, đăng nhập bằng mật khẩu web.
2. Xem nick, webhook của từng tòa, delivery và nhật ký.
3. Nick mất kết nối: ban quản lý thêm lại trên trang BQL (cùng tài khoản thì id nick không đổi). Chỉ khi cần cứu hộ mới đăng nhập
   nick trong giao diện Deplao rồi gắn vào tòa bằng `deplao_adopt` của P-123.
4. Không sửa, không xoá webhook của P-123: P-123 tự đặt lại khi khởi động.

Cookie web chỉ dùng cho operator. P-123 luôn dùng Authorization Bearer API key.

## API chính cho P-123

Base URL là https://channels.example.com/api/v1.

- GET /accounts (accounts:read): danh sách account và trạng thái.
- POST /deliveries (chat:send): ghi lệnh gửi vào hàng đợi.
- GET /deliveries, GET /deliveries/{outbound_id} (chat:send): tra delivery.
- GET /accounts/{id}/groups/{gid}, .../members (chat:read): thông tin và thành
  viên nhóm.
- GET /accounts/{id}/users/{uid}, /accounts/{id}/users/lookup?phone=
  (contacts:read): hồ sơ người dùng, tra theo số điện thoại.
- GET/POST/PATCH/DELETE /webhooks (webhooks:manage): P-123 tự quản webhook.
- GET /docs: tài liệu API.

Body gửi gồm outbound_id, account_id, conversation_id, text và thread_type.
Giữ nguyên outbound_id khi retry. PENDING là đã lưu; SENT là nền tảng đã nhận
lệnh; FAILED có thể retry; UNKNOWN cần đối chiếu trước khi gửi lại.

## CI/CD

CI chạy khi mở PR hoặc push main: cài dependency, rebuild native module, test,
kiểm tra TypeScript và build web/Electron.

CD chạy khi push `main` hoặc khi chạy tay. Workflow test trên runner GitHub, rồi SSH vào VPS chạy `deploy/deploy-vps.sh`: lấy đúng
commit và `docker build` image `deplao-engine:<sha>`. **Workflow không chạy container.** Kích hoạt image bằng workflow
"Deploy Deplao engine" của P-123. User SSH cần quyền `docker`.

Tạo GitHub Environment production với:

    VPS_HOST
    VPS_USER
    VPS_PORT
    VPS_SSH_KEY
    VPS_KNOWN_HOSTS

Chi tiết nằm trong .github/workflows và thư mục deploy.

## Kiểm thử và xử lý sự cố

    npm run build:electron
    npm run build:web
    npm run test:web
    npm run test:delivery

Web 403: kiểm tra Host proxy và DEPLAO_WEB_ORIGIN.
API 401/403: kiểm tra key, scope và account.
Delivery PENDING lâu: kiểm tra account online và service.
Webhook lỗi: kiểm tra URL, secret và log P-123.
Container không lên: `docker logs sc19-p123-deplao-1` (VPS của P-123). Chạy `npm` trên máy: xem log, Xvfb và native module.

Sao lưu thư mục dữ liệu (`/opt/deplao-data` trên VPS của P-123) khi bảo trì; dữ liệu gồm phiên đăng nhập,
SQLite và media.
