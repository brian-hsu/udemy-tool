// 點瀏覽器工具列上的擴充圖示時開啟比較表（Side Panel）。
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

// Udemy 頁面上的「✓ 比較中」或「開啟比較表」按鈕會送訊息過來。
// sidePanel.open() 必須在使用者操作的當下同步呼叫，所以不能先 await 其他東西。
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "uct:open-side-panel" || !sender.tab) return;
  chrome.sidePanel.open({ windowId: sender.tab.windowId }).then(
    () => sendResponse({ ok: true }),
    (error) => sendResponse({ ok: false, error: String(error?.message ?? error) })
  );
  return true;
});
