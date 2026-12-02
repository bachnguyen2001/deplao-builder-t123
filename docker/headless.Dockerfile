# Build context: ./deplao (see docker-compose.yml)

# --- Tầng 1: hai chương trình Go cho Facebook ---------------------------------
#   fbchat-bridge-e2ee  : đọc / gửi tin Messenger 1:1 đã mã hoá đầu cuối (E2EE)
#   fbchat-login-bridge : đăng nhập Facebook bằng email / mật khẩu
# Cần submodule src/bridge-e2ee/meta (git submodule update --init src/bridge-e2ee/meta).
FROM golang:1.26-bookworm AS fbbridge
WORKDIR /src
COPY src/bridge-e2ee/ ./
ARG FBCHAT_VERSION=2.3.3
ENV CGO_ENABLED=0
RUN test -f meta/go.mod || { echo "Thiếu submodule src/bridge-e2ee/meta: chạy git submodule update --init src/bridge-e2ee/meta" >&2; exit 1; }
RUN go build -trimpath -buildvcs=false -ldflags="-s -w -X main.bridgeVersion=${FBCHAT_VERSION}" -o /out/fbchat-bridge-e2ee . \
 && cd login \
 && go build -trimpath -buildvcs=false -ldflags="-s -w -X main.bridgeVersion=${FBCHAT_VERSION}" -o /out/fbchat-login-bridge .

# --- Tầng 2: engine Deplao (như cũ, thêm 1 dòng COPY + 2 biến ENV) -------------
FROM node:22-bookworm-slim

# ca-certificates: bridge Go đọc chứng chỉ gốc của hệ thống (Node.js có bộ riêng nên trước đây không cần)
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    xvfb \
    xauth \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libcairo2 \
    libgtk-3-0 \
    libpango-1.0-0 \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts

COPY . .
RUN node node_modules/electron/install.js && npm run rebuild:native && npm run build:electron && npm run build:web
COPY --from=fbbridge /out/ /opt/fbchat/

ENV NODE_ENV=production \
    DEPLAO_WEB=1 \
    DEPLAO_CHANNELS_ONLY=1 \
    DEPLAO_WEB_PORT=27800 \
    DEPLAO_WEB_HOST=0.0.0.0 \
    DEPLAO_WEB_SECURE=0 \
    DBUS_SESSION_BUS_ADDRESS=/dev/null \
    FBCHAT_E2EE_BIN=/opt/fbchat/fbchat-bridge-e2ee \
    FBCHAT_LOGIN_BIN=/opt/fbchat/fbchat-login-bridge

EXPOSE 27800
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:27800/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "-c", "rm -f /tmp/.X99-lock && Xvfb :99 -screen 0 1024x768x24 -ac >/dev/null 2>&1 & sleep 1 && DISPLAY=:99 exec ./node_modules/.bin/electron dist-electron/electron/bootstrap.js --no-sandbox --disable-gpu --disable-dev-shm-usage"]
