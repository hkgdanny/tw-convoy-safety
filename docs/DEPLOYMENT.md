# 自架部署指南（Deployment & HTTPS）

本工具設計為「打開連結即可使用」的開源 PWA，任何露營車隊都可在自己的主機（VPS、Fly.io、Render、Cloudflare Pages + 小型 Node VPS 等）於數分鐘內部署。

## 重要：HTTPS 與 `wss://` 需求

在手機（iOS Safari / Android Chrome）實測時，以下瀏覽器安全功能 **強制要求 HTTPS**：

1. **Geolocation API（GPS 定位）**：非 `localhost` 來源在純 HTTP 下會被瀏覽器直接拒絕定位。
2. **Screen Wake Lock API（行車防熄屏）**：僅於 Secure Context (`https://`) 有效。
3. **Service Worker（本機測速資料快取與圖磚 LRU 快取）**：僅於 HTTPS 或 `localhost` 可註冊。
4. **WebSocket (`wss://`)**：HTTPS 頁面不可連線明文 `ws://`（會被 Mixed Content 阻擋），必須透過反向代理啟用 TLS 並改用 `wss://`。

## 1. 設定地圖圖磚環境變數（避免寫死免費圖磚）

請在 `app/.env` 設定（可複製 `app/.env.example`）：

```env
# 建議自架或替換為 MapTiler / Stadia / Protomaps / 自架圖磚伺服器
# 避免多人車隊直接使用免費 OSM 公共伺服器造成限流
VITE_MAP_TILE_URL=https://api.maptiler.com/maps/streets-v2/256/{z}/{x}/{y}.png?key={key}
VITE_MAP_API_KEY=你的_API_KEY
VITE_MAP_ATTRIBUTION=© MapTiler © OpenStreetMap contributors (ODbL)

# 指向你的 HTTPS/WSS 車隊伺服器
VITE_WS_URL=wss://convoy.example.com/ws
```

> 若未設定 `VITE_MAP_TILE_URL`，本機開發預設使用 `https://tile.openstreetmap.org/{z}/{x}/{y}.png`（僅供低流量個人測試，上線給多人車隊使用請務必依 [OSM Tile Usage Policy](https://operations.osmfoundation.org/policies/tiles/) 替換為商業免費額度圖磚或自架 Protomaps／TileServer GL）。

## 2. 編譯前端 PWA (`app/`)

```bash
cd app
npm install
npm run build
# 產出靜態檔位於 app/dist/，可直接部署於 Nginx、Caddy、Cloudflare Pages、Netlify 等
```

## 3. 啟動車隊 WebSocket 伺服器 (`server/`)

```bash
cd server
npm install
npm run build

# 預設 24 小時過期；測試過期時可將 ROOM_TTL_MS 設為例如 60000（60 秒）
PORT=8799 ROOM_TTL_MS=86400000 JOIN_RATE_LIMIT_MAX=15 npm start
```

健康檢查端點：`GET http://127.0.0.1:8799/health`（僅回傳記憶體房間數，絕不外洩房間碼或座標）。

## 4. 使用 Caddy 自動簽發 HTTPS 與轉發 `wss://` 範例

```caddyfile
convoy.example.com {
    # 靜態 PWA 前端
    root * /srv/tw-convoy-safety/app/dist
    file_server

    # WebSocket 房間轉發 (wss://convoy.example.com/ws)
    handle /ws* {
        reverse_proxy 127.0.0.1:8799
    }

    handle /health {
        reverse_proxy 127.0.0.1:8799
    }
}
```

設定完成後，在 `app/.env` 將 `VITE_WS_URL=wss://convoy.example.com/ws` 重新 `npm run build`，朋友打開 `https://convoy.example.com` 或掃描 QR Code 即可零門檻加入車隊。

## 5. 定期更新官方測速資料

可透過 GitHub Actions 或伺服器排程（例如每週一次）執行：

```bash
cd data-pipeline
python -m pipeline.build
```

程式會自動抓取最新官方開放資料、產出更新版 `app/public/data/cameras.min.json` 與 `cameras.geojson`，再重新建置前端即可。
