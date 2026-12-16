# matcha-data
鈞鈞抹茶帳資料庫

## 上架通知（在家裡的 QNAP NAS 上執行）
- `nas/docker-compose.yml`：貼到 QNAP Container Station 建立應用程式（填入 GH_TOKEN）
- `nas/watch.mjs`：檢查程式；日本平日 9:00–18:00 每 5 分鐘、其他時間每 20 分鐘讀一次丸久抹茶列表頁
- `watch/watch.json`：追蹤清單（id、name、商品網址、until 追蹤到哪天）
- `watch/status.json`：最新庫存狀態（只在有變化時更新）
- `push/subs.json`：手機的推播訂閱（App 裡按「開啟這台的通知」會自動寫入）
- `push/vapid.json`：推播用金鑰，只放在這個私人 repo，不要公開
- 丸久官網會擋雲端主機（GitHub Actions 回 403），所以改由家裡網路執行
