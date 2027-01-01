# 架構設計與硬規則說明（Architecture）

本專案採用四層模組分離架構，將「資料管線」「前端行車 PWA」「即時房間伺服器」與「文件」清楚切分，所有核心安全與私隱規則皆實作於程式碼與自動化測試中。

```
tw-convoy-safety/
├── data-pipeline/   # Python 官方開放資料抓取、方向標準化、待核篩選、去重與版本化輸出
├── server/          # Node.js + TypeScript 純記憶體 WebSocket 房間轉發伺服器
├── app/             # Vite + TypeScript + MapLibre GL JS PWA 前端（行車 HUD＋車隊定位）
└── docs/            # 架構、自架部署與開放資料授權說明
```

## 1. 官方測速資料管線 (`data-pipeline/`)

- **來源優先順序**：以政府資料開放平臺（`data.gov.tw`）官方開放資料為主（內政部警政署 dataset `7320`、國道公路警察局 dataset `13940` 與可擴充之縣市警察局科技執法／區間測速資料集）。
- **不可猜測硬規則 (`pipeline/direction.py`, `pipeline/cleaner.py`)**：
  - 缺座標、非數值座標、或超出台灣本島與離島 WGS84 範圍之點位 → 標記 `missing_coordinates` / `suspicious_coordinates` 並移入 `review_queue.json`，**絕不進入正式提醒包**。
  - 僅有地標名稱而無法確定羅盤航向之方向文字（例如「往桃園市區方向」「三民路上往龜山」「單向」「往下山」）→ 標記 `unparseable_direction` 並移入 `review_queue.json`，**絕不自行猜測**；亦特別防範路名／地名誤判（例如「往南崁方向」「往環南路」「西濱路」不會誤讀為南向／西向）。
- **去重硬規則 (`pipeline/dedup.py`)**：
  - 必須同時滿足「位置距離 ≤ 25m」「方向相同（同為雙向，或航向差 ≤ 20°）」「種類相同（固定／區間／科技執法／闖紅燈）」三條件才合併，並完整保留 `sources` 來源清單。
- **輕量版本化輸出 (`pipeline/build.py`)**：
  - 輸出 `cameras.min.json`（約 600 KB，gzip 約 110 KB）與 `cameras.geojson`，內含 `version`、`updated_date`、`source_registry` 與 OGDL／ODbL 授權標示。

## 2. 前方走廊防誤報演算法 (`app/src/core/corridor.ts`)

對每個 GPS 定位點 `(lat, lon, heading)`，將候選測速點投影至車輛航向射線，同時驗證三項條件：

1. **前方距離 (`alongTrackM`)**：須落於 `[5m, 1150m]` 內，排除已通過之後方測速點。
2. **橫向垂直偏移 (`|crossTrackM|`)**：預設須 `≤ 40m`（規格 30–50m），避免平行平面道路、側車道或鄰近高架道路誤報。
3. **航向角誤差 (`headingDeltaDeg`)**：對單向測速點，須滿足車輛航向與執法方向差 `≤ 40°`（規格 ±35°–45°），徹底排除高速公路對面線（差約 180°）與垂直橫向道路（差約 90°）。

## 3. 提醒邏輯、區間容錯與行車安全 (`app/src/core/`)

- **三段距離提醒 (`alerts.ts`)**：`1000m` → `500m` → `200m`，每個階段於同次接近僅播報一次；若車速超過速限則啟動紅色視覺閃爍與加強語音警告。
- **區間測速容錯 (`alerts.ts`)**：僅在官方資料明確提供「起點＋終點」配對座標 (`section_end`) 時，才計算入段後平均速率與剩餘距離；單點資料一律視為一般前方提醒。若於隧道中 GPS 訊號中斷（逾時 > 12 秒或精度 > 150m），立即暫停均速計算並顯示「訊號遺失，暫停計算均速」，絕不輸出異常數字。
- **防熄屏與語音解鎖 (`wakeLock.ts`, `voice.ts`)**：使用者點擊「開始駕駛／啟用提醒」大按鈕時，於使用者手勢內同時觸發 Screen Wake Lock API（不支援裝置顯示手動常亮提示）與短語音測試以解鎖手機瀏覽器音效播放。
- **行車安全模式 (`drivingSafety.ts`)**：車速 `≥ 25 km/h` 時自動鎖定文字輸入與複雜設定，僅保留大按鈕與語音，並提示由副駕操作。
- **輕量快取與離線降級 (`public/sw.js`, `cameraStore.ts`)**：Service Worker 僅對用戶「已瀏覽過」的圖磚作 180 張上限的 LRU Runtime Cache；測速點 JSON 於啟動時自動本機快取，即使圖磚全部載入失敗變空白，測速提醒與語音依然完整運作。

## 4. 車隊私隱與記憶體轉發設計 (`server/src/`)

- **免註冊、無資料庫、無歷史軌跡**：使用隨機 `deviceId`＋自訂暱稱＋6 位數字房間碼；伺服器 `RoomStore` 只保存每位成員「單一最新座標快照」，不寫入磁碟亦不保留軌跡陣列。
- **明確同意與即時清除**：建立／加入房間須 `consentLocationShare === true`；成員按下「暫停分享」或離開房間時，伺服器立刻將記憶體中座標設為 `null`／移除成員並即時廣播給同房隊友。
- **自動過期**：預設 `ROOM_TTL_MS = 86400000`（24 小時，可由環境變數縮短作測試）；到期後自動刪除房間與所有位置並通知用戶端 `room_expired`。
- **防暴力列舉**：對加入／建立房間請求依 IP 套用滑動視窗限流 (`JoinRateLimiter`)。
- **連線韌性**：支援 `ws://` 與 `wss://`，具 WebSocket ping/pong 心跳與前端指數退避自動重連（1s → 2s → 4s → 8s → 上限 15s），因應國道切換基地台與隧道斷訊。
