# 如何貢獻

- **問題與建議**：請先搜尋 [Issues](https://github.com/brian-hsu/udemy-tool/issues)。回報功能異常時，附上擴充版本、Chrome 版本、Udemy 介面語言、頁面類型、重現步驟及預期／實際結果。較大的變更請先開 Issue 討論。安全或隱私漏洞請依 [SECURITY.md](SECURITY.md) 私下回報。
- **保護資料**：不要提交 Cookie、權杖、帳號資料、公司專屬 Udemy 網域、影片或字幕連結、私有課程內容，或未遮蔽的截圖與網路記錄。需要測試資料時，請用合成資料。
- **提交變更**：Fork 後另開分支，將改動及對應測試放在同一個 PR，說明改了什麼、如何測試，以及是否涉及 Chrome 權限或新的網路請求。提交的內容須有權以 [MIT](LICENSE) 授權。

## 開發與驗證

在本機開發環境的專案根目錄（Node.js 18 以上，建議使用仍受支援的 LTS）執行：

```bash
node --test tests/
```

不需安裝套件或執行建置。若更動頁面互動、API 或權限，再依 [README](README.md#安裝) 載入修改後的擴充功能，用 Chrome 驗證受影響的流程。
