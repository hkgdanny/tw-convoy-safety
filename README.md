# 台灣行車安全提醒＋露營朋友車隊即時定位（Taiwan Convoy Safety）

> **核心定位：行車安全提醒＋朋友車隊集合，絕不鼓勵超速。**
> 專為三五好友各自開車走高速公路去露營設計——打開網頁連結即可零門檻使用，提前掌握前方官方固定／區間／科技執法與速限，並即時確認車隊夥伴位置與集合進度。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

---

## 功能亮點（MVP v0.1）

### 1. 官方測速資料管線 (`data-pipeline/`)
- 直接抓取台灣政府資料開放平臺官方開放資料（內政部警政署 dataset `7320`、國道公路警察局 dataset `13940`，可擴充各縣市科技執法／區間測速資料集）。
- **嚴格不猜測**：缺少座標、座標異常或僅有地標名稱而無法解析羅盤方向之點位，一律隔離至 `review_queue.json` 待核清單，不納入正式提醒。
- **程式碼層去重**：同位置（≤ 25m）、同方向、同種類才合併，完整保留來源清單。
- 產出輕量版本化 `cameras.min.json`（約 600 KB）與 `cameras.geojson`。

### 2. 免下載地圖 PWA 前端 (`app/`)
- **預設網上即時圖磚**：採用 MapLibre GL JS，打開連結即用，不強制下載全台灣離線地圖；透過 `VITE_MAP_TILE_URL` 等環境變數即可快速切換為 MapTiler／Stadia／Protomaps 或自架圖磚伺服器。
- **輕量快取與離線優雅降級**：
  - Service Worker 僅對用戶「已瀏覽過」的圖磚作 180 張上限之 LRU Runtime Cache。
  - 測速資料包啟動時自動快取於本機；**即使圖磚完全載入失敗變空白，核心 GPS 車速、速限、前方走廊與語音提醒仍照常運作。**
- **前方走廊防誤報演算法**：同時驗證前方距離（`5–1150m`）、橫向垂直偏移（`≤ 40m`）與航向角誤差（`≤ 40°`），有效排除對面車道與平行高架／平面道路誤報。
- **三段距離提醒與區間容錯**：`1000m`／`500m`／`200m` 階段語音提示、超速加強警告；僅在官方具明確起終點配對座標時計算區間均速，隧道斷訊時顯示「訊號遺失，暫停計算均速」。
- **一鍵防熄屏與語音解鎖**：提供明顯「開始駕駛／啟用提醒」大按鈕，點擊同時啟用 Screen Wake Lock API 與短語音測試解鎖手機音效。
- **行車安全模式**：車速 `≥ 25 km/h` 自動鎖定打字與複雜設定，僅保留大按鈕與語音，提示由副駕操作。

### 3. 車隊即時房間 (`server/`)
- 建立房間產生 **6 位房間碼、邀請連結與 QR Code**；朋友輸入暱稱並明確同意分享位置即可入房，**無須註冊**。
- 地圖即時顯示每位隊友位置、方向、車速、最後更新時間、距目的地／集合點距離與預估到達時間（ETA）。
- 支援設定露營地／集合點／國道服務區，提供行車中免打字大按鈕：**「我到服務區」「塞車」「跟住我」「已到達」**。
- **車隊對講機（Push-to-Talk）**：按住說話（最長 15 秒、Opus/MP4 壓縮低流量），伺服器純記憶體即時轉發且不存錄音；前方測速警報優先插播，並可獨立開關收聽對講。
- 支援心跳（ping/pong）與斷線指數退避自動重連，兼容 `wss://`。

---

## 畫面預覽（實測截圖）

| 國道 1 號走廊防誤報與安全鎖定 | 雙端車隊即時同步與距離 ETA |
|---|---|
| ![Corridor HUD](./docs/screenshots/verify_01_corridor_hud.png) | ![Convoy Sync](./docs/screenshots/verify_02_convoy_sync.png) |

| 暫停分享後對方即時清除位置 | 圖磚斷線時本機測速提醒照常運作 |
|---|---|
| ![Convoy Paused](./docs/screenshots/verify_03_convoy_paused.png) | ![Offline Tile Fallback](./docs/screenshots/verify_04_offline_tile_fallback.png) |

---

## 本機啟動方法

前置需求：**Python 3.11+**、**Node.js 20+**

### 1. 更新官方測速資料（選用，專案已內附最新產出）
```bash
cd data-pipeline
pip install requests
python -m pipeline.build
```

### 2. 啟動車隊 WebSocket 伺服器
```bash
cd server
npm install
npm run build
npm start
# 預設監聽 ws://0.0.0.0:8799（健康檢查 http://127.0.0.1:8799/health）
```

### 3. 啟動前端 PWA
```bash
cd app
cp .env.example .env
npm install
npm run dev
# 瀏覽器開啟 http://localhost:5173
```

---

## 地圖圖磚與伺服器環境變數 (`app/.env`)

```env
# 可替換為 MapTiler / Stadia / Protomaps / 自架圖磚伺服器，避免多人車隊對免費 OSM 造成限流
VITE_MAP_TILE_URL=https://tile.openstreetmap.org/{z}/{x}/{y}.png
VITE_MAP_API_KEY=
VITE_MAP_ATTRIBUTION=© OpenStreetMap contributors (ODbL)

# 部署至正式環境時請改為 wss://（詳見 docs/DEPLOYMENT.md）
VITE_WS_URL=ws://localhost:8799
```

---

## 私隱與安全設計（全部實作於程式碼與測試）

- **零追蹤、無廣告、無第三方分析**。
- **不註冊、無資料庫、不儲存歷史軌跡**：伺服器僅在 RAM 保留每位隊友「當下單一座標快照」，不寫入磁碟。
- **嚴格房間隔離**：位置只轉發給同一 6 位房間碼之成員，預設絕不公開。
- **自動過期清除**：房間預設 24 小時（`ROOM_TTL_MS=86400000`）自動過期並即時刪除記憶體內所有位置資料。
- **暴力列舉防護**：6 位房間碼加入滑動視窗 Rate Limit（預設每分鐘最多 15 次嘗試）。
- **隨時暫停／離開**：按下「暫停分享」或「離開房間」即刻從伺服器記憶體抹除座標並同步給隊友。

---

## 自架部署與 HTTPS 需求

> **重要提醒**：手機瀏覽器（iOS Safari / Android Chrome）強制要求 **HTTPS (`https://` + `wss://`)** 才能啟用 GPS 定位、Screen Wake Lock 防熄屏與 Service Worker。

詳細的 Caddy／反向代理 HTTPS 與 `wss://` 設定教學請見 [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md)。

---

## 測試與驗收指令

```bash
# 1. 資料管線單元測試（方向正規化、待核規則、去重規則）
cd data-pipeline && python -m unittest discover -s tests -v

# 2. WebSocket 伺服器測試（同意檢查、雙端同步、暫停清除、短 TTL 過期、限流）
cd server && npm test && npm run build

# 3. PWA 核心演算法測試（前方走廊防誤報、三段提醒、區間隧道斷訊、節流、安全鎖、離線快取）
cd app && npm test && npm run build

# 4. 瀏覽器端到端驗證（需先啟動 server 與 app preview）
cd app && node e2e/verify.mjs
```

---

## 已知限制（誠實揭露）

1. **iPhone / iOS PWA 背景定位受限**：iOS Safari 與主畫面 PWA 在**鎖定螢幕或切換至其他 App** 後，系統會暫停網頁執行與 GPS 回報，語音提醒亦可能中斷；若需穩定的背景定位與背景語音提醒，最終仍需要開發原生 iOS／Android App。
2. **政府開放資料更新延遲與待核點位**：部分官方 CSV 記錄僅填寫地標方向（例如「往市區方向」），本管線為避免錯誤提示一律排除於待核清單；且移動式測速與新設點位可能具時間差，**行車請務必以現場標誌與速限為準**。
3. **公共圖磚限流**：開發預設使用 OpenStreetMap 公共圖磚，多人車隊正式上線請務必依 `VITE_MAP_TILE_URL` 換成自有 API Key（MapTiler／Stadia）或自架 Protomaps 圖磚。

---

## 授權與資料出處

- **專案程式碼**：[MIT License](./LICENSE)
- **官方測速資料**：內政部警政署、國道公路警察局及各縣市警察局（政府資料開放平臺 `data.gov.tw`，依 [OGDL-Taiwan-1.0](https://data.gov.tw/license) 授權）
- **地圖底圖**：© OpenStreetMap contributors（依 [ODbL 1.0](https://www.openstreetmap.org/copyright) 授權）

更多細節請見 [docs/DATA_LICENSES.md](./docs/DATA_LICENSES.md) 與 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。
