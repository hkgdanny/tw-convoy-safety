# 資料來源與授權說明（Data Sources & Licenses）

## 1. 程式碼授權

本專案所有程式碼（`app/`、`server/`、`data-pipeline/`）皆以 **MIT License** 開源，歡迎個人與其他露營車隊自由修改與自架。詳見根目錄 [LICENSE](../LICENSE)。

## 2. 政府開放資料授權（OGDL-Taiwan-1.0）

測速執法設置點資料取自台灣政府資料開放平臺（`data.gov.tw`），依「[政府資料開放授權條款-第1版](https://data.gov.tw/license)（OGDL-Taiwan-1.0）」授權使用：

| 來源編號 | 資料集名稱 | 主管機關 | 官方網址 |
|---|---|---|---|
| `moi-npa-7320` | 測速執法設置點（含全國各縣市與國道公路警察局 169 筆固定／區間／科技執法／闖紅燈點位） | 內政部警政署 | https://data.gov.tw/dataset/7320 |
| `hpb-13940` | 國道公路固定式測速照相地點（支援官方 ZIP 匯入與自動比對去重） | 內政部警政署國道公路警察局 | https://data.gov.tw/dataset/13940 |

> 備註：所有缺乏座標、座標超出台灣範圍、或方向文字僅為地標無法可靠解析的資料點，一律列入 `data-pipeline/out/review_queue.json` 待核清單，不會納入正式測速提醒資料包。

## 3. 地圖圖磚授權（ODbL 1.0）

- 預設開發圖磚與地理底圖資料來自 **OpenStreetMap contributors**，依 **Open Database License (ODbL 1.0)** 授權（https://www.openstreetmap.org/copyright）。
- 前端畫面左下角與側邊欄皆保留 `© OpenStreetMap contributors (ODbL)` 版權標示；若自架時替換為 MapTiler／Stadia／Protomaps 等圖磚來源，請於 `VITE_MAP_ATTRIBUTION` 同步保留其要求之版權聲明。

## 4. 免責與行車安全聲明

- 本專案之目的僅為**行車安全提醒與朋友車隊集合**，絕不鼓勵超速。
- 官方開放資料之更新與現場實際執法設置可能存在時間差或遺漏，駕駛人務必遵守道路交通安全規則，並**以現場交通標誌、標線與速限規定為準**。
