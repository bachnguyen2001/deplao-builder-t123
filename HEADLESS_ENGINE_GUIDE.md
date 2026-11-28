# Deplao Headless Multi-Channel Engine — Tài liệu Tích hợp & Đóng gói

Tài liệu này tổng hợp toàn bộ kiến trúc và quy trình biến **Deplao (`deplao-builder-t123`)** thành một **Headless Channel Engine** thuần túy (Zalo cá nhân, Facebook, Telegram) để tích hợp vào bất kỳ hệ thống SaaS / Multi-tenant nào (như Stayra, P-123, CRM, Chatbot Platform...).

---

## 1. Tư duy Kiến trúc (Separation of Concerns)

- **Deplao Engine (Headless):**
  - Chỉ làm nhiệm vụ duy trì phiên đăng nhập Social, nhận/gửi tin nhắn, tải danh bạ/nhóm, và bắn Webhook `message.received`.
  - **Không** lộ giao diện Deplao Web ra ngoài cho người dùng cuối.
  - Chỉ giao tiếp nội bộ với Backend chính qua REST API v1 (`/api/v1/...`) dùng `Authorization: Bearer <apiKey>`.
- **Hệ thống chính (Host App — Backend + Frontend):**
  - Quản lý **User / Workspace / Tenant** độc lập.
  - Tự động xin cấp `apiKey` cho từng Tenant qua `POST /api/browser/provision-key`.
  - Bọc luồng đăng nhập kênh (như **Zalo QR**) ngay trên giao diện của Host App; khi Deplao báo đăng nhập thành công (`account_id`), Backend chính **tự động gán `account_id` đó cho `TenantId` hiện tại**.
  - Lưu **Whitelist nhóm/chat (`AllowedThreadIds`)** cho từng kết nối để tránh bot tự trả lời nhầm vào tin nhắn cá nhân không liên quan.

---

## 2. Những điểm đã nâng cấp trong `deplao-builder-t123`

1. **Docker Headless (`docker/headless.Dockerfile`):**
   - Dùng `npm ci --ignore-scripts`, sau đó chạy `node node_modules/electron/install.js && npm run rebuild:native && npm run build:electron && npm run build:web`.
   - Cài đủ thư viện hệ thống cho Electron headless (`xvfb`, `xauth`, `libcairo2`, `libgtk-3-0`, `libpango-1.0-0`, `libnss3`, `libgbm1`, `libasound2`, ...).
   - Chạy thẳng `Xvfb :99 -ac` + `exec ./node_modules/.bin/electron dist-electron/electron/bootstrap.js --no-sandbox --disable-gpu --disable-dev-shm-usage` (tránh lỗi `xvfb-run` bị treo hoặc mất `SIGTERM`).
2. **Bind network & Auto-Provision Key (`electron/web/BrowserServer.ts`):**
   - Hỗ trợ `DEPLAO_WEB_HOST=0.0.0.0` để các container khác gọi được sang `http://deplao:27800`.
   - Endpoint `POST /api/browser/provision-key` (xác thực qua header `X-Deplao-Admin-Password`) tự động tạo API key với đủ quyền:
     `['accounts:read', 'accounts:manage', 'chat:read', 'chat:send', 'contacts:read', 'webhooks:manage']`.
3. **Allow Private Webhooks trong Docker (`src/services/api/settings.ts`):**
   - Hỗ trợ `DEPLAO_ALLOW_PRIVATE_URLS=1` để `netGuard` không chặn webhook trỏ tới địa chỉ nội bộ Docker (ví dụ `http://api:8080/...`).
4. **Native Zalo QR Login qua API v1 (`src/services/api/routes/accounts.ts`, `EventBroadcaster.ts`, `ZaloLoginHelper.ts`):**
   - `POST /api/v1/accounts/zalo/qr` → khởi tạo phiên QR, trả về `{ data: { temp_id } }`.
   - `GET /api/v1/accounts/zalo/qr/:tempId` → trả về `{ data: { temp_id, status, qr_data_url, message, account_id, account_name } }`.
   - `POST /api/v1/accounts/zalo/qr/:tempId/abort` → hủy phiên QR khi người dùng đóng modal.

---

## 3. Cấu hình Docker Compose mẫu cho dự án mới

```yaml
services:
  deplao:
    build:
      context: ./deplao-builder-t123
      dockerfile: docker/headless.Dockerfile
    restart: unless-stopped
    environment:
      NODE_ENV: production
      DEPLAO_WEB: 1
      DEPLAO_CHANNELS_ONLY: 1
      DEPLAO_WEB_PASSWORD: ${DEPLAO_WEB_PASSWORD:-change-me-min-12-chars}
      DEPLAO_WEB_PORT: 27800
      DEPLAO_WEB_HOST: 0.0.0.0
      DEPLAO_WEB_SECURE: 0
      DEPLAO_ALLOW_PRIVATE_URLS: 1
    volumes:
      # QUAN TRỌNG: Tên thư mục trên Linux phân biệt hoa/thường — bắt buộc là /root/.config/Deplao
      - deplao_data:/root/.config/Deplao

volumes:
  deplao_data:
```

> **Lưu ý sống còn:**
> 1. `package.json` đặt `"name": "Deplao"` nên Electron lưu SQLite (`deplao-tool.db`) tại `/root/.config/Deplao` (**D viết hoa**). Nếu mount nhầm `/root/.config/deplao` thì mọi phiên đăng nhập và API key sẽ bị mất mỗi khi recreate container.
> 2. Không cần mở port `27800` ra ngoài Internet nếu chỉ dùng nội bộ giữa `api` và `deplao`.

---

## 4. Quy trình tích hợp chuẩn vào Backend mới

### Bước 1: Tự động cấp API Key & Webhook cho Tenant mới
1. Gọi `POST http://deplao:27800/api/browser/provision-key` với header `X-Deplao-Admin-Password: <DEPLAO_WEB_PASSWORD>` và body `{"tenantSlug": "<slug>"}`.
2. Lưu `apiKey` (mã hóa) vào DB của Tenant.
3. Gọi `POST http://deplao:27800/api/v1/webhooks` (với `Authorization: Bearer <apiKey>`) để đăng ký URL nhận sự kiện **nội bộ Docker**, ví dụ:
   `http://api:8080/api/webhooks/deplao/<tenantSlug>`
   - **Lưu ý:** Nếu gọi Deplao API nhận về `401` hoặc `403` (do volume reset hoặc thiếu scope), backend nên tự động xóa key cũ, gọi lại `provision-key` và retry 1 lần.

### Bước 2: Đăng nhập Zalo QR ngay trên Web chính
1. Frontend bấm **"Kết nối Zalo (Quét QR)"** → Backend gọi `POST /api/v1/accounts/zalo/qr` → trả `temp_id`.
2. Frontend poll `GET .../zalo/qr/:tempId` mỗi 1.5s:
   - `status = "waiting"` → hiển thị ảnh `<img src={qr_data_url} />`.
   - `status = "scanned"` → báo chờ xác nhận trên điện thoại.
   - `status = "success"` → Backend kiểm tra `account_id` chưa thuộc Tenant khác, rồi **lưu thẳng vào bảng `ChannelConnections(TenantId, Channel, AccountId, AccountName, AllowedThreadIds)`**.

### Bước 3: Lấy danh bạ & Nhóm để chọn Whitelist / Gửi test
- Gọi cả 2 endpoint và gộp theo `thread_id`:
  - `GET /api/v1/accounts/:accountId/conversations?limit=50` (hội thoại gần đây)
  - `GET /api/v1/accounts/:accountId/groups?limit=50` (danh sách nhóm Zalo)
- Lưu danh sách `AllowedThreadIds` cho từng `ChannelConnection`.

### Bước 4: Xử lý Webhook `message.received` an toàn
Khi Deplao POST tới webhook:
1. Verify HMAC-SHA256 (`X-Deplao-Signature: v1=...`, `X-Deplao-Timestamp`).
2. Bỏ qua nếu `data.message.is_self == true` (tin nhắn do chính tài khoản gửi ra) hoặc `msg_type == "system"`.
3. Kiểm tra `ChannelConnection` tương ứng:
   - Nếu `IsEnabled == false` → bỏ qua.
   - Nếu `AllowedThreadIds` có giá trị và `thread_id` không nằm trong danh sách → bỏ qua ngay (tránh bot tự trả lời tin nhắn cá nhân/nhóm ngoài luồng).
4. Đưa nội dung vào AI Agent / Inbox của Tenant và gửi phản hồi qua `POST /api/v1/accounts/:accountId/conversations/:threadId/messages`.
