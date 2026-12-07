// 課程卡片：在搜尋結果、分類頁、主題頁，以及首頁和課程頁的推薦區，
// 為每張課程卡片加上更新天數和英文字幕標記；在列表頁（/courses/、/topic/）另外提供篩選工具列。
(() => {
  const { ageDisplay, ageDays, courseSlug, loadCourse, subscribe, compareList, comparedAt, openComparePanel,
    createCompareButton, renderCompareButton, formatPrice } = UCT;
  const linkSelector = 'h2 a[href*="/course/"], h3 a[href*="/course/"], h4 a[href*="/course/"]';
  const updateGapMs = 300; // 兩次更新之間的最短間隔
  const heartbeatMs = 3000; // 沒有 DOM 變動時的保底檢查間隔
  const lazyMargin = "600px 200px"; // 非列表頁：卡片接近畫面時才請求資料
  const minCardWidth = 50; // 比這窄的卡片是 Udemy 預先渲染、看不到的複本
  const maxCardHeight = 1200; // 往上找卡片容器時的高度上限，避免整頁只有一門課時把整頁當成卡片
  const settingsKey = "filters";
  const defaults = { age: "any", subs: "any", mode: "dim", seen: "show", collapsed: false };
  const statusMeaning = {
    "sub:cc": "有非自動英文字幕",
    "sub:auto": "英文字幕標示為自動",
    "sub:X": "沒有英文字幕"
  };

  let settings = { ...defaults };
  const cardOfLink = new WeakMap(); // 標題連結 → 卡片容器
  const infoOfCard = new WeakMap(); // 卡片容器 → 我們加上的資訊列
  const activated = new WeakSet(); // 已開始取資料的卡片
  const filteredCards = new Set(); // 目前被淡化或隱藏的卡片，設定改變時要能還原
  let toolbar;
  let scheduled = false;
  let lastUpdate = -Infinity;

  const isListPage = () => /^\/(?:courses|topic)\//.test(location.pathname);
  // 搜尋頁的關鍵字；其他列表頁回傳空字串。
  const searchQuery = () => location.pathname.startsWith("/courses/search")
    ? new URLSearchParams(location.search).get("q")?.trim() ?? "" : "";
  // 這些網址參數不是篩選條件，其他參數（語言、評分等）在「整理搜尋結果」不會套用。
  const plainParams = new Set(["q", "p", "sort", "src", "kw"]);

  function slugOf(link) {
    try {
      return courseSlug(new URL(link.href).pathname);
    } catch {
      return "";
    }
  }

  // 卡片容器：從標題連結往上，取「只連到這門課」的最大祖先元素。
  function cardOf(link) {
    const cached = cardOfLink.get(link);
    if (cached?.isConnected && cached.contains(link)) return cached;
    const slug = slugOf(link);
    let card = link;
    for (let node = link.parentElement; node && node !== document.body; node = node.parentElement) {
      if ([...node.querySelectorAll('a[href*="/course/"]')].some((other) => slugOf(other) !== slug)) break;
      if (node.getBoundingClientRect().height > maxCardHeight) break;
      card = node;
    }
    cardOfLink.set(link, card);
    return card;
  }

  // 只在內容不同時才寫入，避免觸發 MutationObserver 形成更新迴圈。
  function setText(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }

  const lazyObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      lazyObserver.unobserve(entry.target);
      activated.add(entry.target);
      schedule();
    }
  }, { rootMargin: lazyMargin });

  function renderInfo(card, link, record) {
    let info = infoOfCard.get(card);
    if (!info) {
      info = document.createElement("div");
      info.className = "uct-card-info";
      const age = document.createElement("span");
      age.className = "uct-age";
      const badge = document.createElement("span");
      badge.className = "uct-badge";
      const lowest = document.createElement("span");
      lowest.className = "uct-lowest";
      lowest.textContent = "最低價";
      info.append(age, badge, lowest, createCompareButton());
      infoOfCard.set(card, info);
    }
    const heading = link.closest("h2, h3, h4");
    if (heading && info.previousElementSibling !== heading) heading.after(info);

    const [ageNode, badge, lowest, compareButton] = info.children;
    const done = record?.state === "done";
    const age = done && record.date ? ageDisplay(record.date) : null;
    setText(ageNode, age ? age.text : record?.state === "pending" ? "載入中…" : "");
    ageNode.dataset.ageBand = age?.band ?? "";
    ageNode.title = age && record.date.day ? `更新日期 ${record.date.year}/${record.date.month}/${record.date.day}` : "";

    const status = done ? record.status : "";
    setText(badge, status);
    badge.hidden = !status;
    badge.classList.toggle("uct-missing", status === "sub:X");
    badge.classList.toggle("uct-auto", status === "sub:auto");
    badge.title = statusMeaning[status] ?? "";
    // 目前價格是這個瀏覽器紀錄過的最低價（而且曾經比較貴）時標示。
    const price = done ? record.price : null;
    lowest.hidden = !price?.isLowest;
    lowest.title = price?.isLowest
      ? `目前 ${formatPrice(price.current, price.symbol)} 是 ${price.since} 起紀錄中的最低價（最高曾是 ${formatPrice(price.max, price.symbol)}）` : "";
    renderCompareButton(compareButton, slugOf(link));
  }

  // 每個篩選條件回傳 true（符合）、false（不符合）或 null（資料不足）。
  function matchAge(record) {
    if (settings.age === "any") return true;
    const days = record.date ? ageDays(record.date)?.oldest : null;
    return days == null ? null : days <= Number(settings.age);
  }

  function matchSubs(record) {
    if (settings.subs === "any") return true;
    if (!record.status) return null;
    return settings.subs === "cc" ? record.status === "sub:cc" : record.status !== "sub:X";
  }

  function verdict(record) {
    if (settings.age === "any" && settings.subs === "any") return "pass";
    if (record?.state !== "done") return "unknown";
    const results = [matchAge(record), matchSubs(record)];
    if (results.includes(false)) return "fail";
    return results.includes(null) ? "unknown" : "pass";
  }

  // 卡片要套用的效果：不符合條件時依 mode；比較過的課程依 seen。兩者都有時取較強的隱藏。
  function filterValue(result, seen) {
    const effects = [result === "fail" ? settings.mode : "", seen && settings.seen !== "show" ? settings.seen : ""];
    return effects.includes("hide") ? "hide" : effects.includes("dim") ? "dim" : "";
  }

  function applyFilter(card, value) {
    if ((card.dataset.uctFilter ?? "") !== value) {
      if (value) card.dataset.uctFilter = value;
      else delete card.dataset.uctFilter;
    }
    if (value) filteredCards.add(card);
    else filteredCards.delete(card);
  }

  function buildToolbar() {
    const root = document.createElement("div");
    root.className = "uct-toolbar";
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "Udemy 課程分析篩選");

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "uct-toolbar-toggle";
    toggle.addEventListener("click", () => saveSettings({ collapsed: !settings.collapsed }));

    const body = document.createElement("div");
    body.className = "uct-toolbar-body";
    const field = (label, key, options) => {
      const wrapper = document.createElement("label");
      const select = document.createElement("select");
      select.dataset.key = key;
      for (const [value, text] of options) select.append(new Option(text, value));
      select.addEventListener("change", () => saveSettings({ [key]: select.value }));
      wrapper.append(label, select);
      return wrapper;
    };
    const count = document.createElement("div");
    count.className = "uct-toolbar-count";
    const refine = document.createElement("button");
    refine.type = "button";
    refine.className = "uct-toolbar-refine";
    refine.textContent = "整理搜尋結果…";
    refine.title = "取得前幾頁「最相關」的結果，過濾關聯性低的課程，再依發布日期排序";
    refine.addEventListener("click", () => {
      const filtered = [...new URLSearchParams(location.search).keys()].some((key) => !plainParams.has(key));
      UCTRefine.open(searchQuery(), { note: filtered ? "Udemy 頁面上的篩選條件（語言、評分等）不會套用" : "" });
    });
    const open = document.createElement("button");
    open.type = "button";
    open.className = "uct-toolbar-open";
    open.addEventListener("click", async () => {
      if (!await openComparePanel()) setText(open, "請點瀏覽器工具列的擴充圖示開啟");
    });
    body.append(
      field("更新", "age", [["any", "不限"], ["90", "90 天內"], ["180", "180 天內"], ["365", "1 年內"], ["730", "2 年內"]]),
      field("英文字幕", "subs", [["any", "不限"], ["en", "有英文（含自動）"], ["cc", "只要人工英文"]]),
      field("不符合的課程", "mode", [["dim", "淡化"], ["hide", "隱藏"]]),
      field("比較過的課程", "seen", [["show", "照常顯示"], ["dim", "淡化"], ["hide", "隱藏"]]),
      refine,
      count,
      open
    );
    root.append(toggle, body);
    return root;
  }

  function updateToolbar(counts) {
    toolbar ??= buildToolbar();
    if (!toolbar.isConnected) document.body.append(toolbar);
    const [toggle, body] = toolbar.children;
    const active = settings.age !== "any" || settings.subs !== "any";
    const seenActive = settings.seen !== "show";
    setText(toggle, `課程篩選${active || seenActive ? "（啟用中）" : ""} ${settings.collapsed ? "▴" : "▾"}`);
    toggle.setAttribute("aria-expanded", String(!settings.collapsed));
    body.hidden = settings.collapsed;
    for (const select of body.querySelectorAll("select")) {
      if (select.value !== settings[select.dataset.key]) select.value = settings[select.dataset.key];
    }
    const parts = [`共 ${counts.total} 門`];
    if (active) parts.push(`符合 ${counts.pass}`, `不符合 ${counts.fail}`);
    if (counts.unknown) parts.push(`${active ? "無法判斷" : "載入中"} ${counts.unknown}`);
    if (seenActive && counts.seen) parts.push(`比較過 ${counts.seen}`);
    const [refine, count, open] = [...body.children].slice(-3);
    refine.hidden = !searchQuery();
    setText(count, parts.join(" · "));
    if (!open.textContent.startsWith("請點")) setText(open, `開啟比較表（${compareList().length}）`);
  }

  function update() {
    scheduled = false;
    lastUpdate = performance.now();
    const current = courseSlug();
    const listPage = isListPage();

    // 先讀取版面（找卡片、量寬度），再一次寫入，避免讀寫交錯造成重複排版。
    const cards = new Map();
    for (const link of document.querySelectorAll(linkSelector)) {
      if (link.closest(".uct-toolbar, .uct-card-info, .uct-refine")) continue;
      const slug = slugOf(link);
      if (!slug || slug === current) continue;
      const card = cardOf(link);
      if (cards.has(card)) continue;
      // 被我們隱藏的卡片寬度是 0，仍要納入，設定改變時才能還原。
      if (card.dataset.uctFilter !== "hide" && card.getBoundingClientRect().width < minCardWidth) continue;
      cards.set(card, { link, slug });
    }

    const counts = { total: 0, pass: 0, fail: 0, unknown: 0, seen: 0 };
    for (const [card, { link, slug }] of cards) {
      if (!activated.has(card)) {
        if (listPage) activated.add(card);
        else lazyObserver.observe(card);
      }
      const record = activated.has(card) ? loadCourse(slug) : null;
      renderInfo(card, link, record);
      if (!listPage) continue;
      const result = verdict(record);
      const seen = comparedAt(slug) !== null;
      applyFilter(card, filterValue(result, seen));
      counts.total++;
      counts[result]++;
      if (seen) counts.seen++;
    }

    // 不在本次清單裡的卡片（例如離開列表頁）一律還原。
    for (const card of filteredCards) {
      if (!cards.has(card) || !listPage) applyFilter(card, "");
    }
    if (listPage) updateToolbar(counts);
    else toolbar?.remove();
  }

  function schedule() {
    if (scheduled) return;
    scheduled = true;
    const wait = lastUpdate + updateGapMs - performance.now();
    if (wait > 0) setTimeout(() => requestAnimationFrame(update), wait);
    else requestAnimationFrame(update);
  }

  function storageArea() {
    try {
      return globalThis.chrome?.runtime?.id ? chrome.storage?.local ?? null : null;
    } catch {
      return null;
    }
  }

  function saveSettings(change) {
    settings = { ...settings, ...change };
    schedule();
    try {
      storageArea()?.set({ [settingsKey]: settings }).catch(() => {});
    } catch {
      // 設定存不進去時，本頁仍會套用。
    }
  }

  function loadSettings() {
    const area = storageArea();
    if (!area) return;
    area.get(settingsKey).then((saved) => {
      settings = { ...defaults, ...saved[settingsKey] };
      schedule();
    }).catch(() => {});
    // 其他分頁改了設定時同步過來。
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes[settingsKey]) return;
      settings = { ...defaults, ...changes[settingsKey].newValue };
      schedule();
    });
  }

  loadSettings();
  subscribe(schedule);
  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  window.addEventListener("popstate", schedule);
  setInterval(schedule, heartbeatMs);
  schedule();
})();
