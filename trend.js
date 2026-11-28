// 課程頁的「評價趨勢」：點按鈕才取得最新評價，在右下角的浮動面板顯示。
// 計算邏輯在 lib.js（computeTrend / loadTrend），這裡只負責介面。
(() => {
  const verdictText = {
    improving: "↗ 近期評價比整體好",
    stable: "→ 近期評價和整體差不多",
    declining: "↘ 近期評價下滑",
    unknown: "評價太少，無法判斷趨勢"
  };
  let panel;
  let currentSlug = "";
  let requestId = 0;

  const stars = (value) => value == null ? "—" : `★ ${value.toFixed(2)}`;
  const percent = (value) => value == null ? "—" : `${(value * 100).toFixed(value < 0.1 ? 1 : 0)}%`;
  const signed = (value) => value == null || Math.abs(value) < 0.005 ? "" : value > 0 ? ` ↑${value.toFixed(2)}` : ` ↓${(-value).toFixed(2)}`;

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content != null) node.textContent = content;
    return node;
  }

  // 右下角的浮動面板，評價趨勢和價格紀錄共用（同時只開一個）。
  function ensurePanel(title = "評價趨勢") {
    if (panel?.isConnected) {
      panel.setAttribute("aria-label", title);
      panel.querySelector("h2").textContent = title;
      return panel;
    }
    panel = element("section", "uct-trend");
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", title);
    const header = element("header", "uct-trend-header");
    const close = element("button", "uct-trend-close", "✕");
    close.type = "button";
    close.title = "關閉";
    close.addEventListener("click", () => panel.remove());
    header.append(element("h2", "", title), close);
    panel.append(header, element("div", "uct-trend-body"));
    document.body.append(panel);
    return panel;
  }

  function row(label, value, note) {
    const line = element("div", "uct-trend-row");
    line.append(element("span", "uct-trend-label", label), element("span", "uct-trend-value", value));
    if (note) line.title = note;
    return line;
  }

  function monthBars(months) {
    const list = element("div", "uct-trend-months");
    for (const { month, count, avg } of months) {
      const bar = element("div", "uct-trend-month");
      const track = element("span", "uct-trend-track");
      const fill = element("span", "uct-trend-fill");
      // 1 星到 5 星對應 0% 到 100%
      fill.style.width = `${Math.max(0, Math.min(1, (avg - 1) / 4)) * 100}%`;
      fill.dataset.level = avg >= 4.5 ? "high" : avg >= 4 ? "mid" : "low";
      track.append(fill);
      bar.append(element("span", "uct-trend-month-label", month), track,
        element("span", "uct-trend-month-value", `${avg.toFixed(2)}（${count} 則）`));
      list.append(bar);
    }
    return list;
  }

  function renderTrend(body, { trend, time }) {
    const verdict = element("p", "uct-trend-verdict", verdictText[trend.verdict] ?? verdictText.unknown);
    verdict.dataset.verdict = trend.verdict;
    if (trend.verdict !== "unknown" && trend.basisLabel) {
      verdict.append(element("span", "uct-trend-basis", `依${trend.basisLabel}判斷`));
    }
    body.replaceChildren(
      verdict,
      row("總評分", stars(trend.overall)),
      row(`最近 ${trend.sampleSize} 則`, `${stars(trend.sampleAvg)}${signed(trend.delta)}`,
        `從 ${trend.sampleSince} 起的最新評價平均，箭頭是和總評分的差距`),
      row("近 90 天", trend.recent90
        ? `${stars(trend.recent90.avg)}${signed(trend.overall == null ? null : trend.recent90.avg - trend.overall)}（${trend.recent90.count} 則）`
        : "沒有評價"),
      row("低分比例（3 星以下）", `最近 ${percent(trend.lowShareRecent)} · 整體 ${percent(trend.lowShareOverall)}`),
      row("最近一則 1–2 星評價", trend.latestNegativeDays == null ? "沒有" : `${trend.latestNegativeDays} 天前`)
    );
    if (trend.months.length > 1) {
      body.append(element("h3", "", "每月平均"), monthBars(trend.months));
    }
    if (trend.negatives.length) {
      body.append(element("h3", "", "最新的低分評價"));
      const list = element("ul", "uct-trend-negatives");
      for (const review of trend.negatives) {
        const item = element("li");
        item.append(element("span", "uct-trend-meta", `★ ${review.rating} · ${review.date}`), element("q", "", review.content));
        list.append(item);
      }
      body.append(list);
    }
    const footer = element("p", "uct-trend-footer", `資料取得於 ${new Date(time).toLocaleString("zh-TW")}`);
    const reload = element("button", "uct-trend-reload", "重新取得");
    reload.type = "button";
    reload.addEventListener("click", () => open(currentSlug, { force: true }));
    footer.append(" ", reload);
    body.append(footer);
  }

  async function open(slug, { force = false } = {}) {
    if (!slug) return;
    currentSlug = slug;
    const id = ++requestId;
    const body = ensurePanel("評價趨勢").querySelector(".uct-trend-body");
    body.replaceChildren(element("p", "uct-trend-status", "正在取得最新評價（最多約 120 則，需要幾秒鐘）…"));
    try {
      const result = await UCT.loadTrend(slug, { force });
      if (id === requestId && panel.isConnected && body.isConnected) renderTrend(body, result);
    } catch {
      if (id === requestId) body.replaceChildren(element("p", "uct-trend-status", "取得評價失敗，請稍後再試。"));
    }
  }

  function createTrendButton() {
    const button = element("button", "uct-compare uct-trend-button", "評價趨勢");
    button.type = "button";
    button.title = "查看最新評價的平均、低分比例和最近的負評";
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      open(button.dataset.slug);
    });
    return button;
  }

  // 給 price.js 用：開啟面板並回傳內容區；另一個功能的請求晚到時不會覆蓋。
  function showPanel(title) {
    requestId++;
    const body = ensurePanel(title).querySelector(".uct-trend-body");
    body.replaceChildren();
    return body;
  }

  UCT.createTrendButton ??= createTrendButton;
  UCT.showPanel ??= showPanel;
})();
