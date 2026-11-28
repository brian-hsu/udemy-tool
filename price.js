// 課程頁的「價格紀錄」：顯示這個瀏覽器在 Udemy 上看過的價格變化。
// 紀錄本身由 lib.js 在取得課程資料時自動累積，這裡只負責顯示。
(() => {
  const { formatPrice, priceSummary, readPriceHistory, loadCourse, localDate, daysBetween } = UCT;
  const title = "價格紀錄";
  const minTrackedDays = 7; // 紀錄少於這個天數時，提醒還看不出規律
  const waitMs = 10_000;
  const svgNs = "http://www.w3.org/2000/svg";
  let token = 0;

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content != null) node.textContent = content;
    return node;
  }

  function svg(tag, attributes, content) {
    const node = document.createElementNS(svgNs, tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    if (content != null) node.textContent = content;
    return node;
  }

  function row(label, value) {
    const line = element("div", "uct-trend-row");
    line.append(element("span", "uct-trend-label", label), element("span", "uct-trend-value", value));
    return line;
  }

  // 階梯折線：每段價格從開始日畫到最後看到的日子，兩段之間沿用前一段的價格。
  function chart(summary) {
    const width = 320;
    const height = 130;
    const pad = { left: 56, right: 10, top: 10, bottom: 24 };
    const fmt = (amount) => formatPrice(amount, summary.symbol);
    const span = Math.max(1, daysBetween(summary.since, summary.lastSeen));
    const x = (date) => pad.left + (daysBetween(summary.since, date) / span) * (width - pad.left - pad.right);
    const flat = summary.max === summary.min;
    const y = (price) => flat ? (pad.top + height - pad.bottom) / 2
      : pad.top + ((summary.max - price) / (summary.max - summary.min)) * (height - pad.top - pad.bottom);

    const points = [];
    summary.segments.forEach((segment, index) => {
      if (index) points.push([x(segment.from), y(summary.segments[index - 1].price)]);
      points.push([x(segment.from), y(segment.price)], [x(segment.to), y(segment.price)]);
    });
    const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, class: "uct-price-chart", role: "img",
      "aria-label": `價格從 ${summary.since} 到 ${summary.lastSeen}，最低 ${fmt(summary.min)}，最高 ${fmt(summary.max)}` });
    root.append(
      svg("line", { x1: pad.left, x2: width - pad.right, y1: y(summary.min), y2: y(summary.min), class: "uct-price-min" }),
      svg("text", { x: pad.left - 6, y: y(summary.max) + 4, "text-anchor": "end" }, fmt(summary.max)),
      svg("text", { x: width - pad.right, y: height - 6, "text-anchor": "end" }, summary.lastSeen),
      svg("text", { x: pad.left, y: height - 6 }, summary.since),
      svg("polyline", { points: points.map(([px, py]) => `${px.toFixed(1)},${py.toFixed(1)}`).join(" "), class: "uct-price-line" })
    );
    if (!flat) root.append(svg("text", { x: pad.left - 6, y: y(summary.min) + 4, "text-anchor": "end", class: "uct-price-min-label" }, fmt(summary.min)));
    const [lastX, lastY] = points.at(-1);
    root.append(svg("circle", { cx: lastX, cy: lastY, r: 3, class: "uct-price-dot" }));
    return root;
  }

  function verdict(summary) {
    const node = element("p", "uct-trend-verdict");
    const pct = summary.aboveMin == null ? "" : `${Math.round(summary.aboveMin * 100)}%`;
    if (summary.isLowest) {
      node.textContent = "目前是紀錄中的最低價";
      node.dataset.verdict = "improving";
    } else if (summary.max === summary.min) {
      node.textContent = "紀錄期間價格都沒有變";
    } else {
      node.textContent = `比紀錄中的最低價高 ${pct}`;
      node.dataset.verdict = "declining";
    }
    if (summary.trackedDays < minTrackedDays) {
      node.append(element("span", "uct-trend-basis", `只紀錄了 ${summary.trackedDays} 天，還看不出價格規律`));
    }
    return node;
  }

  function render(body, summary) {
    const fmt = (amount) => formatPrice(amount, summary.symbol);
    const discount = summary.list > summary.current
      ? `（原價 ${fmt(summary.list)}，折扣 ${Math.round((1 - summary.current / summary.list) * 100)}%）` : "";
    const lowest = summary.minFrom === summary.minTo ? summary.minFrom : `${summary.minFrom} ～ ${summary.minTo}`;
    body.replaceChildren(
      verdict(summary),
      row("目前價格", `${fmt(summary.current)}${discount}`),
      row("紀錄中最低", `${fmt(summary.min)}（${lowest}）`),
      row("紀錄中最高", fmt(summary.max)),
      row("開始紀錄", `${summary.since}（${summary.trackedDays} 天，變動 ${summary.changes} 次）`),
      row("最後看到", summary.lastSeen),
      chart(summary)
    );
    if (summary.segments.length > 1) {
      body.append(element("h3", "", "價格變動"));
      const list = element("ul", "uct-price-changes");
      for (const segment of [...summary.segments].reverse().slice(0, 12)) {
        const range = segment.from === segment.to ? segment.from : `${segment.from} ～ ${segment.to}`;
        const item = element("li");
        item.append(element("span", "", range), element("strong", "", fmt(segment.price)));
        list.append(item);
      }
      body.append(list);
    }
    body.append(element("p", "uct-trend-footer",
      "價格是這個瀏覽器在 Udemy 上看到的售價，可能因地區、登入狀態或優惠活動而不同。只有瀏覽到這門課（搜尋結果、課程頁或比較表更新）的日子才有紀錄。"));
  }

  // 等課程資料（以及當天的價格紀錄）準備好。
  async function waitForRecord(record) {
    const started = Date.now();
    while (record.state === "pending" || (record.state === "done" && !record.priceChecked)) {
      if (Date.now() - started > waitMs) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  async function open(slug) {
    if (!slug) return;
    const mine = ++token;
    const body = UCT.showPanel(title);
    body.append(element("p", "uct-trend-status", "讀取價格紀錄…"));
    const record = loadCourse(slug, { priority: true });
    await waitForRecord(record);
    const summary = record.price ?? priceSummary(await readPriceHistory(slug), localDate());
    // 等待期間使用者可能改開了別的面板
    if (mine !== token || !body.isConnected || body.closest(".uct-trend")?.getAttribute("aria-label") !== title) return;
    if (summary) render(body, summary);
    else {
      body.replaceChildren(element("p", "uct-trend-status", record.free
        ? "這門課是免費課程，沒有價格紀錄。"
        : "還沒有價格紀錄。開著 Udemy 瀏覽課程時會自動記錄。"));
    }
  }

  function createPriceButton() {
    const button = element("button", "uct-compare uct-price-button", "價格紀錄");
    button.type = "button";
    button.title = "查看這門課在這個瀏覽器看過的價格變化";
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      open(button.dataset.slug);
    });
    return button;
  }

  UCT.createPriceButton ??= createPriceButton;
})();
