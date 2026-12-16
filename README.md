# matcha-data
鈞鈞抹茶帳資料庫

## 上架通知
- `watch/watch.json`：追蹤清單
- `watch/status.json`：最新庫存狀態（GitHub Actions 自動更新，只在有變化時存檔）
- `push/subs.json`：手機的推播訂閱（App 裡按「開啟這台的通知」會自動寫入）
- `push/vapid.json`：推播用金鑰，只放在這個私人 repo，不要公開
- `.github/workflows/watch.yml`：每 10 分鐘檢查一次；Actions 頁可手動執行並發測試通知
