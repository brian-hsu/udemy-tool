// 比較表（Side Panel）：課程為欄、比較項目為列，窄面板也容易左右對照。
// 資料來自 chrome.storage 的比較清單，加入時由 Udemy 頁面取得；這裡只負責顯示、排序、移除和匯出。
(() => {
  const { parseDate, ageDisplay, ageDays, compareList, compareId, mutateCompare, subscribe, maxCompare,
    formatPrice, priceSummary, pricePrefix } = UCT;
  const monthMs = 30.44 * 86_400_000;
  const captionRank = { "sub:cc": 2, "sub:auto": 1, "sub:X": 0 };
  const captionMeaning = { "sub:cc": "有人工英文字幕", "sub:auto": "只有自動英文字幕", "sub:X": "沒有英文字幕" };
  const verdictRank = { improving: 2, stable: 1, declining: 0 };
  const verdictLabel = { improving: "↗ 變好", stable: "→ 持平", declining: "↘ 下滑" };
  const $ = (id) => document.getElementById(id);

  let sort = null; // { row: 列索引, direction: 1 | -1 }
  let prices = new Map(); // compareId → 價格紀錄摘要（另外存放，見 loadPrices）
  const priceOfItem = (item) => prices.get(compareId(item.slug, item.host)) ?? null;
  let clearArmed = 0;

  const integer = (value) => Math.round(value).toLocaleString("zh-TW");
  const percent = (value) => value == null ? "—" : `${(value * 100).toFixed(value < 0.1 ? 1 : 0)}%`;
  const trend = (value) => value == null || Math.abs(value) < 0.005 ? "" : value > 0 ? ` ↑${value.toFixed(2)}` : ` ↓${(-value).toFixed(2)}`;
  const monthsSince = (iso) => {
    const time = Date.parse(iso);
    return Number.isFinite(time) ? Math.max(1, (Date.now() - time) / monthMs) : null;
  };
  const updateDays = (data) => {
    const date = parseDate(data.updated);
    return date ? ageDays(date)?.oldest ?? null : null;
  };
  const relativeTime = (time) => {
    const hours = (Date.now() - time) / 3_600_000;
    if (!(hours >= 1)) return "1 小時內";
    return hours < 24 ? `${Math.floor(hours)} 小時前` : `${Math.floor(hours / 24)} 天前`;
  };

  // value 回傳用來排序和比較的值（null 代表沒有資料），render 負責顯示。
  // best：該列「最好」是最大值還是最小值；沒有 best 的列不標示。
  const rows = [
    {
      label: "講師",
      value: (data) => data.instructors.join("、") || null
    },
    {
      label: "評價數",
      value: (data) => data.reviews,
      render: integer,
      best: "max"
    },
    {
      label: "評價趨勢",
      note: "依最新評價平均和低分比例判斷；評價少於 20 則時不判斷",
      trend: true,
      value: (data, item) => verdictRank[item.trend?.verdict] ?? null,
      render: (value, data, item) => verdictLabel[item.trend.verdict],
      best: "max"
    },
    {
      label: "每月新增評價",
      note: "評價數除以發布至今的月數，可以看出課程現在的熱門程度",
      value: (data) => {
        const months = monthsSince(data.published);
        return data.reviews != null && months ? data.reviews / months : null;
      },
      render: integer,
      best: "max"
    },
    {
      label: "影片時數",
      value: (data) => data.videoSeconds == null ? null : data.videoSeconds / 3600,
      render: (value) => `${value.toFixed(1)} 小時`
    },
    {
      label: "發布日期",
      value: (data) => Date.parse(data.published) || null,
      render: (value, data) => data.published
    },
    {
      label: "最近更新",
      value: updateDays,
      cell: (cell, value, data) => {
        const date = parseDate(data.updated);
        const age = date && ageDisplay(date);
        cell.append(data.updated);
        if (age) {
          const tag = document.createElement("span");
          tag.className = "age";
          tag.dataset.ageBand = age.band;
          tag.textContent = age.text;
          cell.append(document.createElement("br"), tag);
        }
      },
      best: "min"
    },
    {
      label: "評分",
      value: (data) => data.rating,
      render: (value) => `★ ${value.toFixed(2)}`,
      best: "max"
    },
    {
      label: "近期評分",
      note: "Udemy 依近期評價算出的評分；比總評分低，代表最近的學生比較不滿意",
      value: (data) => data.ratingRecent,
      render: (value, data) => {
        const delta = data.rating == null ? 0 : value - data.rating;
        const trend = Math.abs(delta) < 0.005 ? "" : delta > 0 ? ` ↑${delta.toFixed(2)}` : ` ↓${(-delta).toFixed(2)}`;
        return `★ ${value.toFixed(2)}${trend}`;
      },
      best: "max"
    },
    {
      label: "最新評價平均",
      note: "最新約 120 則評價（最多往前一年）的平均，箭頭是和總評分的差距",
      trend: true,
      value: (data, item) => item.trend?.sampleAvg ?? null,
      render: (value, data, item) => `★ ${value.toFixed(2)}${trend(item.trend.delta)}（${item.trend.sampleSize} 則）`,
      best: "max"
    },
    {
      label: "低分比例",
      note: "3 星以下評價的比例：最新評價和全部評價相比，最新的明顯較高代表品質可能在下滑",
      trend: true,
      value: (data, item) => item.trend?.lowShareRecent ?? null,
      render: (value, data, item) => `最近 ${percent(value)}（整體 ${percent(item.trend.lowShareOverall)}）`,
      best: "min"
    },
    {
      label: "學生數",
      value: (data) => data.students,
      render: integer,
      best: "max"
    },
    {
      label: "講座數",
      value: (data) => data.lectures,
      render: integer
    },
    {
      label: "測驗與練習",
      value: (data) => data.quizzes,
      render: integer
    },
    {
      label: "級別",
      value: (data) => data.level || null
    },
    {
      label: "授課語言",
      value: (data) => data.language || null
    },
    {
      label: "英文字幕",
      value: (data) => captionRank[data.captions] ?? null,
      cell: (cell, value, data) => {
        const badge = document.createElement("span");
        badge.className = `badge ${data.captions === "sub:X" ? "missing" : data.captions === "sub:auto" ? "auto" : ""}`;
        badge.textContent = data.captions;
        badge.title = captionMeaning[data.captions] ?? "";
        cell.append(badge);
      },
      best: "max"
    },
    {
      label: "價格",
      note: "加入或重新整理時的價格；不同幣別時不標示最低價",
      value: (data) => data.priceAmount,
      render: (value, data) => data.listPrice ? `${data.price}（原價 ${data.listPrice}）` : data.price,
      best: "min",
      sameCurrency: true
    },
    {
      label: "紀錄中最低價",
      note: "這個瀏覽器看過的最低售價；只有瀏覽到這門課的日子才有紀錄",
      value: (data, item) => priceOfItem(item)?.min ?? null,
      render: (value, data, item) => {
        const price = priceOfItem(item);
        return `${formatPrice(value, price.symbol)}（${price.minFrom}）`;
      },
      best: "min",
      sameCurrency: true
    },
    {
      label: "目前比最低價",
      note: "目前售價比紀錄中最低價高多少",
      value: (data, item) => priceOfItem(item)?.aboveMin ?? null,
      render: (value, data, item) => {
        const price = priceOfItem(item);
        if (price.isLowest) return "就是最低價";
        if (price.max === price.min) return `沒變過（${price.trackedDays} 天）`;
        return `高 ${Math.round(value * 100)}%`;
      },
      best: "min"
    },
    {
      label: "資料時間",
      value: (data, item) => item.time,
      render: (value) => relativeTime(value)
    }
  ];

  function orderedItems() {
    const items = [...compareList()];
    if (!sort) return items;
    const row = rows[sort.row];
    const key = (item) => row.value(item.data, item);
    return items.sort((a, b) => {
      const [x, y] = [key(a), key(b)];
      if (x == null || y == null) return (x == null) - (y == null); // 沒有資料的排最後
      const order = typeof x === "string" ? x.localeCompare(y, "zh-Hant") : x - y;
      return order * sort.direction;
    });
  }

  // 找出該列最好的值；至少兩門課有資料、而且不是全部相同時才標示。
  function bestValue(row, items) {
    if (!row.best) return null;
    if (row.sameCurrency && new Set(items.map((item) => item.data.currency)).size > 1) return null;
    const values = items.map((item) => row.value(item.data, item)).filter((value) => typeof value === "number");
    if (values.length < 2 || values.every((value) => value === values[0])) return null;
    return row.best === "max" ? Math.max(...values) : Math.min(...values);
  }

  function courseHeader(item) {
    const th = document.createElement("th");
    th.scope = "col";
    th.className = "course";
    const { data } = item;
    if (data.image) {
      const image = document.createElement("img");
      image.src = data.image;
      image.alt = "";
      image.loading = "lazy";
      th.append(image);
    }
    const link = document.createElement("a");
    link.textContent = data.title || item.slug;
    link.href = `https://${item.host}${data.url || `/course/${item.slug}/`}`;
    link.target = "_blank";
    link.rel = "noopener";
    link.title = data.headline;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "remove";
    remove.textContent = "移除";
    remove.title = `從比較清單移除「${data.title || item.slug}」`;
    remove.addEventListener("click", () => {
      const id = compareId(item.slug, item.host);
      mutateCompare((list) => list.filter((entry) => compareId(entry.slug, entry.host) !== id)).catch(() => {});
    });
    th.append(link, remove);
    return th;
  }

  function render() {
    const items = orderedItems();
    $("count").textContent = `${items.length} / ${maxCompare}`;
    $("empty").hidden = items.length > 0;
    $("export").disabled = $("clear").disabled = items.length === 0;

    const table = document.createElement("table");
    if (items.length) {
      const head = table.createTHead().insertRow();
      const corner = document.createElement("th");
      corner.className = "corner";
      corner.textContent = "項目";
      head.append(corner, ...items.map(courseHeader));

      const body = table.createTBody();
      rows.forEach((row, index) => {
        const tr = body.insertRow();
        const label = document.createElement("th");
        label.scope = "row";
        const button = document.createElement("button");
        button.type = "button";
        button.className = "sort";
        const arrow = sort?.row === index ? (sort.direction > 0 ? " ▲" : " ▼") : "";
        button.textContent = `${row.label}${arrow}`;
        button.title = row.note ? `${row.note}。點一下依此項排序` : "點一下依此項排序";
        button.setAttribute("aria-sort", sort?.row === index ? (sort.direction > 0 ? "ascending" : "descending") : "none");
        button.addEventListener("click", () => {
          // 第一次點：數值大的（或日期近的）在前；最小值較好的列則小的在前。
          const first = row.best === "min" ? 1 : typeof row.value(items[0].data, items[0]) === "string" ? 1 : -1;
          sort = sort?.row === index ? { row: index, direction: -sort.direction } : { row: index, direction: first };
          render();
        });
        label.append(button);
        tr.append(label);

        const best = bestValue(row, items);
        for (const item of items) {
          const cell = tr.insertCell();
          const value = row.value(item.data, item);
          if (value == null) {
            cell.textContent = row.trend && !item.trendTime ? "取得中…" : "—";
            if (row.trend && !item.trendTime) cell.title = "評價趨勢需要讀取最新評價，加入後約十秒會補上；若一直沒有，請按「重新整理資料」";
            cell.className = "missing";
            continue;
          }
          if (row.cell) row.cell(cell, value, item.data, item);
          else cell.textContent = row.render ? row.render(value, item.data, item) : String(value);
          if (best != null && value === best) cell.classList.add("best");
        }
      });
    }
    $("table-wrap").replaceChildren(table);
  }

  function setStatus(message) {
    $("status").textContent = message;
  }

  function csvCell(value) {
    const text = value == null ? "" : String(value);
    return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  function exportCsv() {
    const header = ["課程", "網址", "講師", "評分", "近期評分", "最新評價平均", "最新評價則數", "最新低分比例", "整體低分比例", "評價趨勢", "評價數", "每月新增評價", "學生數", "影片時數",
      "講座數", "測驗與練習", "級別", "授課語言", "英文字幕", "最近更新", "距今天數", "發布日期", "價格", "原價",
      "紀錄中最低價", "最低價日期", "價格紀錄起始", "資料時間"];
    const lines = orderedItems().map((item) => {
      const { data } = item;
      const months = monthsSince(data.published);
      return [
        data.title, `https://${item.host}${data.url || `/course/${item.slug}/`}`, data.instructors.join("、"),
        data.rating?.toFixed(2), data.ratingRecent?.toFixed(2), item.trend?.sampleAvg?.toFixed(2), item.trend?.sampleSize,
        percent(item.trend?.lowShareRecent ?? null).replace("—", ""), percent(item.trend?.lowShareOverall ?? null).replace("—", ""),
        verdictLabel[item.trend?.verdict] ?? "", data.reviews,
        data.reviews != null && months ? Math.round(data.reviews / months) : "", data.students,
        data.videoSeconds == null ? "" : (data.videoSeconds / 3600).toFixed(1), data.lectures, data.quizzes,
        data.level, data.language, data.captions, data.updated, updateDays(data), data.published,
        data.price, data.listPrice,
        priceOfItem(item) ? formatPrice(priceOfItem(item).min, priceOfItem(item).symbol) : "",
        priceOfItem(item)?.minFrom ?? "", priceOfItem(item)?.since ?? "",
        new Date(item.time).toLocaleString("zh-TW")
      ].map(csvCell).join(",");
    });
    // 加上 BOM，Excel 才會用 UTF-8 開啟中文。
    const blob = new Blob(["﻿", [header.join(","), ...lines].join("\r\n")], { type: "text/csv;charset=utf-8" });
    const link = document.createElement("a");
    const today = new Date();
    const stamp = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, "0")}${String(today.getDate()).padStart(2, "0")}`;
    link.href = URL.createObjectURL(blob);
    link.download = `udemy-課程比較-${stamp}.csv`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  async function refresh() {
    const button = $("refresh");
    button.disabled = true;
    setStatus("更新中…");
    try {
      // Side Panel 不能直接呼叫 Udemy API，請目前分頁上的擴充內容腳本代為更新。
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const result = await chrome.tabs.sendMessage(tab.id, { type: "uct:refresh-compare" });
      const others = compareList().length - result.total;
      setStatus(`已更新 ${result.refreshed} / ${result.total} 門${others > 0 ? `；另有 ${others} 門屬於其他 Udemy 網域，請到該網域的頁面更新` : ""}。`);
    } catch {
      setStatus("請先切換到任一 Udemy 頁面（例如搜尋結果或課程頁），再按重新整理。");
    } finally {
      button.disabled = false;
    }
  }

  function clearAll() {
    const button = $("clear");
    if (Date.now() - clearArmed > 3000) {
      clearArmed = Date.now();
      button.textContent = "確定清空？";
      setTimeout(() => {
        button.textContent = "清空";
      }, 3000);
      return;
    }
    clearArmed = 0;
    button.textContent = "清空";
    mutateCompare(() => []).catch(() => {});
    setStatus("已清空比較清單。");
  }

  $("refresh").addEventListener("click", refresh);
  $("export").addEventListener("click", exportCsv);
  $("clear").addEventListener("click", clearAll);
  // 價格紀錄存在各自的 price: 鍵，比較清單或價格紀錄改變時重新讀取。
  async function loadPrices() {
    const items = compareList();
    const keys = items.map((item) => `${pricePrefix}${item.host}:${item.slug}`);
    try {
      const stored = keys.length ? await chrome.storage.local.get(keys) : {};
      prices = new Map(items.map((item, index) => [compareId(item.slug, item.host), priceSummary(stored[keys[index]])]));
    } catch {
      prices = new Map();
    }
    render();
  }

  subscribe(loadPrices);
  try {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === "local" && Object.keys(changes).some((key) => key.startsWith(pricePrefix))) loadPrices();
    });
  } catch {
    // 沒有 chrome.storage 時只顯示比較清單本身。
  }
  render();
  loadPrices();
  // 「資料時間」是相對時間，定期重畫。
  setInterval(render, 60_000);
})();
