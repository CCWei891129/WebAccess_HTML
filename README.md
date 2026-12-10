# WebAccess 警報看板

連接研華 WebAccess SCADA，把指定點位的警報即時顯示在看板上：平常輪播圖片／影片／PDF，有警報時跳到該樓層的平面圖、跑馬燈列出所有警報並播放警報音。

- 伺服器：Node.js + Express + Socket.IO，以 Windows 服務方式常駐（port 3005）
- 看板：任何瀏覽器或 BrightSign 播放器開啟 `http://<伺服器IP>:3005`

## 下載

| 下載方式 | 適用情況 |
|---|---|
| **[Releases](../../releases/latest) 的 `WebAccess_HTML-vX.X.X-full.zip`** | **案場電腦建議用這個**。已包含 `node_modules`，解壓縮後不需要網路就能安裝 |
| 頁面上方 **Code → Download ZIP**，或 `git clone` | 只有程式碼，需要在有網路的電腦上執行一次 `npm install` |

## 安裝步驟（Windows）

1. **解壓縮到固定的位置**，例如 `C:\WebAccess_HTML`。服務會綁定這個路徑，之後搬移或改名資料夾要重新安裝服務。
2. **修改 `server.js` 開頭的連線設定**（約第 15–19 行）：
   - `PROJECT_NAME`：WebAccess 專案名稱
   - `API_BASE`：`https://<WebAccess 主機 IP>/WaWebService/Json`
   - `USERNAME`、`PASSWORD`：WebAccess 帳號密碼
3. **放入樓層圖與輪播媒體**（見下方「檔案規則」）。
4. 對 **`install-service.bat`** 按右鍵 →「以系統管理員身分執行」。
   - 會自動開放防火牆 3005 port、安裝並啟動服務。
   - 電腦沒有 Node.js 時，需先安裝 Node.js 22（[nodejs.org](https://nodejs.org/)），再重新執行一次。
5. 在看板裝置的瀏覽器開啟 `http://<這台電腦的 IP>:3005`，按右上角齒輪勾選要監控的點位並保存。

服務管理：`start-service.bat`、`stop-service.bat`、`restart-service.bat`、`uninstall-service.bat`（都需要系統管理員權限）。日誌在 `daemon\` 資料夾。

## 檔案規則

### 樓層圖 `public/FP/`

警報跳圖時，從**點位說明（Description）**取出圖檔名稱：

- 說明裡有 `_`：取第一個 `_` 前面的文字，例如 `3F_火警` → `FP/3F.png`
- 說明裡沒有 `_`：用整個說明，例如 `水箱低水位` → `FP/水箱低水位.png`
- 支援 `.png`、`.jpg`（不支援 `.jpeg`）
- 找不到圖時，畫面中央以大字顯示警報名稱

### 輪播媒體 `public/media/`

檔名必須是**純數字**，依數字順序輪播：`1.png`、`2.pdf`、`3.mp4`…。警報音為 `alarm_sound.mp3`。

## 跳圖規則

- 點位出現在 WebAccess 警報清單中（不論是否已確認），且在設定畫面有勾選，就會跳圖並響警報音。
- 多筆警報時每 5 秒輪流顯示；**新警報會立刻插隊顯示**。
- 全部解除後顯示「已解除」3 秒，再回到媒體輪播。
- WebAccess 斷線、帳密或專案名稱錯誤、伺服器剛重啟時，畫面上方會顯示黃色提示橫幅。
