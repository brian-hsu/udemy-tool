# 開源與發布規劃

| 階段 | 目標 |
| --- | --- |
| 目前：`1.6.0` | 在 GitHub 公開 Chrome 擴充功能與既有單元測試，採 [MIT](LICENSE) 授權。用 GitHub Releases 提供解壓後可載入的 ZIP；首版在真實頁面驗收完成前標示為預發布版。 |
| 下一步：穩定發行 | 用 Chrome 檢查課程頁、列表篩選、影片與字幕標記、比較側欄和 CSV 匯出；覆測評價趨勢、跨日價格紀錄及搜尋結果整理。優先修正影響安裝、資料正確性或隱私的問題。 |
| 後續維護 | Udemy 可能改動頁面或 API。依 Issues 優先處理相容性與回歸問題，並將常見案例轉成不連網的測試；評估是否有需求另行上架 Chrome 線上應用程式商店。 |

## 維護方式

- 一般建議與錯誤用 GitHub Issues；變更透過 Pull Request，先通過 GitHub Actions 測試。安全與隱私問題走[私密回報](SECURITY.md)。
- 以 `manifest.json` 的版本為準，標籤使用 `vX.Y.Z`：相容修正加 `Z`，相容新功能加 `Y`，不相容變更加 `X`。若預發布版的程式碼需要修正，使用新版本，不覆蓋既有標籤。
- 發布前跑 `node --test`，在 Chrome 載入解壓後的 ZIP 驗證，確認未包含鑰匙、私有資料或未授權素材。發布說明應記錄變更與尚未驗證的項目。ZIP 只放執行所需檔案與說明文件，不包含測試或開發工具。
- 目前僅透過 GitHub 發布，沒有商店安裝或自動更新。若考慮上架，先驗證 Chrome Web Store 政策、隱私揭露及 Udemy 使用條款。

## 製作發行附件

確認標籤的版本與 `manifest.json` 一致後，在本機開發環境的專案根目錄執行（以下以 `v1.6.0` 為例）：

```bash
tag=v1.6.0
mkdir -p dist
git archive --format=zip --output="dist/udemy-tool-$tag.zip" "$tag" -- \
manifest.json background.js content.css content.js lib.js page-media.js \
price.js refine.js search.js sidepanel.css sidepanel.html sidepanel.js trend.js \
LICENSE README.md PRIVACY.md SECURITY.md CONTRIBUTING.md ROADMAP.md
```

解壓後應能直接選取含 `manifest.json` 的資料夾來安裝。驗證後把 ZIP 附到對應標籤的 GitHub Release。
