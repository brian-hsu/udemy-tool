// 整理搜尋結果：依 Udemy「最相關」的順序取得前幾頁搜尋結果，
// 過濾掉標題和簡介沒有搜尋關鍵字的課程，再依發布日期等欄位重新排序，在浮動面板顯示。
// 取得、比對、排序是純函式（也供測試使用）；介面在 open() 時才建立。
globalThis.UCTRefine ??= (() => {
  const { parseDate, ageDisplay, courseSlug, queued, apiJson, subscribe, createCompareButton, renderCompareButton,
    maxCompare, compareList, isCompared, addToCompareBatch } = UCT;
  const graphqlPath = "/api/2024-01/graphql/"; // Udemy 搜尋頁自己使用的 GraphQL 端點
  const pageSize = 24; // 和 Udemy 搜尋頁相同，每頁 24 門
  const searchTimeoutMs = 15000;
  const dayMs = 86_400_000;
  const minRatingReviews = 10; // 依評分排序時，評價少於這個數量的課程排在後面
  const settingsKey = "refine";
  const defaults = { pages: 10, level: "text", published: "any", language: "any", sort: "published" };
  const pageChoices = [5, 10, 20];
  const stopWords = new Set(["a", "an", "and", "the", "for", "of", "to", "in", "on", "with", "from", "by", "or", "vs"]);
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  const levelNeeded = { title: 3, text: 2, any: 0 };
  const levelLabel = ["不相符", "部分相符", "簡介相符", "標題相符"];
  const levelNote = [
    "標題和簡介都沒有搜尋關鍵字",
    "標題和簡介只有部分搜尋關鍵字",
    "所有搜尋關鍵字都出現在標題或簡介",
    "所有搜尋關鍵字都出現在標題"
  ];

  const finite = (value) => Number.isFinite(value) ? value : null;
  const text = (value) => typeof value === "string" ? value : "";
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 拿掉字母或數字之間的點：next.js 和 nextjs、node.js 和 nodejs 都比對得到
  const undot = (value) => value.replace(/(?<=[\p{L}\p{N}])\.(?=[\p{L}\p{N}])/gu, "");
  const normalize = (value) => text(value).normalize("NFKC").toLowerCase();
  // 原文和去掉點的版本用換行接起來；換行不是字母，不會產生跨越兩段的比對。
  const prepare = (value) => {
    const plain = normalize(value);
    return `${plain}\n${undot(plain)}`;
  };

  function isoDay(value) {
    const raw = text(value);
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
    const time = Date.parse(raw);
    return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : "";
  }

  // ---- 關鍵字比對 ----

  // 把搜尋字串拆成關鍵字：不分大小寫與全形半形，去掉前後的標點，保留 c++、c#、.net、node.js 這類寫法。
  // 去掉 for、the 這類虛詞；整串都是虛詞時保留。
  function searchTerms(input) {
    const words = normalize(input).split(/[\s,，、;；|/]+/)
      .map((word) => word.replace(/^[^\p{L}\p{N}.]+|[^\p{L}\p{N}+#]+$/gu, ""))
      .filter(Boolean);
    const kept = words.filter((word) => !stopWords.has(word));
    return [...new Set(kept.length ? kept : words)];
  }

  // 英數關鍵字要比對到完整的詞：java 不算出現在 javascript 裡；允許複數（container → containers）。
  // 中日韓文字沒有空格分詞，直接比對子字串。傳入的文字要先經過 prepare()。
  function termMatcher(term) {
    if (cjk.test(term)) return (value) => value.includes(term);
    const variants = [...new Set([term, undot(term)])].map(escape).join("|");
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${variants})(?:e?s)?(?![\\p{L}\\p{N}])`, "u");
    return (value) => pattern.test(value);
  }

  const matchers = (input) => searchTerms(input).map((term) => ({ term, test: termMatcher(term) }));
  const missing = (list, value) => list.filter(({ test }) => !test(value)).map(({ term }) => term);
  const languageOf = (course) => course.locale.split(/[-_]/)[0].toLowerCase();

  // 關聯程度：3 所有關鍵字都在標題；2 都在標題或簡介；1 只有部分；0 都沒有。沒有關鍵字時視為 3。
  function relevance(course, terms) {
    if (!terms.length) return 3;
    const title = prepare(course.title);
    const all = `${title}\n${prepare(course.headline)}`;
    if (!missing(terms, title).length) return 3;
    const absent = missing(terms, all).length;
    return absent === 0 ? 2 : absent < terms.length ? 1 : 0;
  }

  const sortKeys = {
    published: (course) => [course.published ? -Date.parse(course.published) : null],
    updated: (course) => [course.updated ? -Date.parse(course.updated) : null],
    rating: (course) => course.rating == null ? [null] : [(course.reviews ?? 0) >= minRatingReviews ? 0 : 1, -course.rating],
    reviews: (course) => [course.reviews == null ? null : -course.reviews],
    students: (course) => [course.students == null ? null : -course.students],
    rank: () => []
  };

  // 依排序鍵由小到大，沒有資料的排最後；相同時維持 Udemy 的相關性順序。
  function comparator(sort) {
    const key = sortKeys[sort] ?? sortKeys.published;
    return (a, b) => {
      const x = key(a.course);
      const y = key(b.course);
      for (let i = 0; i < x.length; i++) {
        if (x[i] === y[i]) continue;
        if (x[i] == null) return 1;
        if (y[i] == null) return -1;
        return x[i] - y[i];
      }
      return a.course.rank - b.course.rank;
    };
  }

  // 依設定判斷每門課是否保留並排序。被排除的課程附上原因（reasons 為空代表保留）。
  function refine(courses, query, options = {}, now = Date.now()) {
    const terms = matchers(query);
    const includes = matchers(options.include);
    const excludes = matchers(options.exclude);
    const minLevel = levelNeeded[options.level] ?? levelNeeded.text;
    const maxDays = Number(options.published) || Infinity;
    const language = options.language && options.language !== "any" ? options.language : "";
    const levels = [0, 0, 0, 0];
    const languages = new Map();

    const items = courses.map((course) => {
      const title = prepare(course.title);
      const all = `${title}\n${prepare(course.headline)}`;
      const level = relevance(course, terms);
      levels[level]++;
      const lang = languageOf(course);
      if (lang) languages.set(lang, (languages.get(lang) ?? 0) + 1);

      const reasons = [];
      if (level < minLevel) {
        const where = minLevel === 3 ? "標題" : "標題和簡介";
        reasons.push(`${where}沒有「${missing(terms, minLevel === 3 ? title : all).join("、")}」`);
      }
      const lacking = missing(includes, all);
      if (lacking.length) reasons.push(`沒有「${lacking.join("、")}」`);
      const hits = excludes.filter(({ test }) => test(all)).map(({ term }) => term);
      if (hits.length) reasons.push(`含排除詞「${hits.join("、")}」`);
      // 沒有發布日期的課程不因發布時間排除，排序時排在最後。
      if (course.published && (now - Date.parse(course.published)) / dayMs > maxDays) {
        reasons.push(`發布超過 ${Math.round(maxDays / 365)} 年`);
      }
      if (language && lang !== language) reasons.push("語言不符");
      return { course, level, reasons };
    });
    items.sort(comparator(options.sort));
    return { items, levels, languages, terms: terms.map(({ term }) => term) };
  }

  // ---- 取得搜尋結果 ----

  // 和 Udemy 搜尋頁送出的 courseSearch 查詢參數相同，只取需要的欄位。
  function searchQuery(withPublished) {
    return `query UctCourseSearch($query: String!, $page: NonNegativeInt!, $pageSize: MaxResultsPerPage!, $sortOrder: CourseSearchSortType, $context: CourseSearchContext!) {
  courseSearch(query: $query, page: $page, pageSize: $pageSize, sortOrder: $sortOrder, context: $context) {
    count
    pageCount
    results {
      course {
        id title headline ${withPublished ? "publishedOn " : ""}updatedOn locale level durationInSeconds urlCourseLanding
        rating { average count }
        enrollments { count }
        instructors { name }
      }
    }
  }
}`;
  }

  // page 從 0 起算（Udemy 網址的 p=2 是 page 1）。
  async function postSearch(query, page, withPublished) {
    const response = await fetch(new URL(graphqlPath, location.origin), {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: searchQuery(withPublished),
        variables: { query, page, pageSize, sortOrder: "RELEVANCE", context: { triggerType: "USER_QUERY" } }
      }),
      signal: AbortSignal.timeout(searchTimeoutMs)
    });
    const json = await response.json().catch(() => null);
    const data = json?.data?.courseSearch;
    if (!response.ok || !Array.isArray(data?.results)) {
      const errors = Array.isArray(json?.errors) ? json.errors : [];
      const error = new Error(text(errors[0]?.message) || `HTTP ${response.status}`);
      error.invalidQuery = errors.some((item) => item?.extensions?.code === "GRAPHQL_VALIDATION_FAILED");
      throw error;
    }
    return data;
  }

  function normalizeCourse(course, rank) {
    let slug = "";
    try {
      slug = courseSlug(new URL(text(course?.urlCourseLanding), location.origin).pathname);
    } catch {
      // 網址格式不對的結果略過
    }
    if (!slug || !text(course?.title)) return null;
    return {
      id: String(course.id ?? slug),
      slug,
      rank,
      title: course.title,
      headline: text(course.headline),
      published: isoDay(course.publishedOn),
      updated: isoDay(course.updatedOn),
      locale: text(course.locale),
      level: text(course.level),
      rating: finite(course.rating?.average),
      reviews: finite(course.rating?.count),
      students: finite(course.enrollments?.count),
      seconds: finite(course.durationInSeconds),
      instructors: Array.isArray(course.instructors) ? course.instructors.map((person) => text(person?.name)).filter(Boolean) : []
    };
  }

  // 發布日期在同一門課不會變，記在這個頁面裡，重新取得時不必再查。
  const publishedCache = new Map();

  // 搜尋結果沒有發布日期的課程，改用課程 API 的 published_time 補上。
  async function fillPublished(courses, onProgress) {
    const targets = courses.filter((course) => !course.published);
    let done = 0;
    await Promise.all(targets.map(async (course) => {
      try {
        if (!publishedCache.has(course.slug)) {
          const data = await queued(() => apiJson(`/api-2.0/courses/${course.slug}/?fields[course]=published_time`));
          publishedCache.set(course.slug, isoDay(data?.published_time));
        }
        course.published = publishedCache.get(course.slug);
      } catch {
        // 查不到的課程沒有發布日期，排序時排在最後。
      }
      onProgress({ filled: ++done, missing: targets.length });
    }));
  }

  // 依 Udemy 的相關性順序取得前 pages 頁。rank 是課程在搜尋結果中的名次（從 1 起算），重複的課程只留第一次出現的。
  async function fetchSearch(query, pages, { onProgress = () => {} } = {}) {
    let withPublished = true;
    let first;
    try {
      first = await queued(() => postSearch(query, 0, withPublished), true);
    } catch (error) {
      // Udemy 改了欄位名稱時，先不取發布日期，之後再用課程 API 補。
      if (!error.invalidQuery) throw error;
      withPublished = false;
      first = await queued(() => postSearch(query, 0, withPublished), true);
    }
    const total = finite(first.count);
    const last = Math.max(1, Math.min(pages, Number.isFinite(first.pageCount) ? first.pageCount : pages));
    let fetched = 1;
    onProgress({ page: fetched, pages: last });
    const rest = await Promise.allSettled(Array.from({ length: Math.max(0, last - 1) }, (_, i) =>
      queued(() => postSearch(query, i + 1, withPublished), true).finally(() => onProgress({ page: ++fetched, pages: last }))));

    const courses = [];
    const seen = new Set();
    const failedPages = [];
    [{ status: "fulfilled", value: first }, ...rest].forEach((outcome, page) => {
      if (outcome.status !== "fulfilled") {
        failedPages.push(page + 1);
        return;
      }
      outcome.value.results.forEach((result, index) => {
        const course = normalizeCourse(result?.course, page * pageSize + index + 1);
        if (!course || seen.has(course.id)) return;
        seen.add(course.id);
        courses.push(course);
      });
    });
    await fillPublished(courses, onProgress);
    return { courses, total, pages: last, failedPages, time: Date.now() };
  }

  // ---- 介面 ----

  let settings = { ...defaults };
  let settingsLoaded = false;
  let panel;
  let controls = {};
  let state = { query: "", result: null, loading: false, progress: "", error: "", note: "" };
  let filters = { include: "", exclude: "", showExcluded: false };
  let requestId = 0;
  let compareButtons = [];
  let batchAdding = false;
  const results = new Map(); // 網域、關鍵字、頁數 → 取得的結果，同一個頁面內重開面板不必重新取得
  const numberFormat = new Intl.NumberFormat("zh-TW");

  function languageName(code) {
    try {
      return new Intl.DisplayNames(["zh-TW"], { type: "language" }).of(code) ?? code;
    } catch {
      return code;
    }
  }

  function element(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content != null) node.textContent = content;
    return node;
  }

  function storageArea() {
    try {
      return globalThis.chrome?.runtime?.id ? chrome.storage?.local ?? null : null;
    } catch {
      return null;
    }
  }

  async function loadSettings() {
    if (settingsLoaded) return;
    settingsLoaded = true;
    try {
      const saved = (await storageArea()?.get(settingsKey))?.[settingsKey];
      settings = { ...defaults, ...saved };
      if (!pageChoices.includes(settings.pages)) settings.pages = defaults.pages;
    } catch {
      // 讀不到設定時用預設值
    }
  }

  function saveSettings(change) {
    settings = { ...settings, ...change };
    try {
      storageArea()?.set({ [settingsKey]: settings }).catch(() => {});
    } catch {
      // 存不進去時，本頁仍會套用。
    }
  }

  function setOptions(select, options, value) {
    const signature = JSON.stringify(options);
    if (select.dataset.options !== signature) {
      select.dataset.options = signature;
      select.replaceChildren(...options.map(([optionValue, label]) => new Option(label, optionValue)));
    }
    if (select.value !== value) select.value = value;
  }

  function buildPanel() {
    const root = element("section", "uct-refine");
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-label", "整理搜尋結果");
    // 避免在輸入框打字時觸發 Udemy 頁面的快捷鍵。
    root.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") closePanel();
    });

    const header = element("header", "uct-refine-header");
    const close = element("button", "uct-refine-close", "✕");
    close.type = "button";
    close.title = "關閉";
    close.addEventListener("click", closePanel);
    header.append(element("h2"), close);

    const form = element("div", "uct-refine-controls");
    const field = (label, control, note) => {
      const wrapper = element("label");
      if (note) wrapper.title = note;
      wrapper.append(label, control);
      return wrapper;
    };
    const select = (key, onChange) => {
      const node = element("select");
      node.addEventListener("change", () => {
        saveSettings({ [key]: key === "pages" ? Number(node.value) : node.value });
        onChange();
      });
      controls[key] = node;
      return node;
    };
    const input = (key, placeholder) => {
      const node = element("input");
      node.type = "search";
      node.placeholder = placeholder;
      node.addEventListener("input", () => {
        filters[key] = node.value;
        render();
      });
      controls[key] = node;
      return node;
    };
    const reload = element("button", "uct-refine-reload", "重新取得");
    reload.type = "button";
    reload.addEventListener("click", () => load(true));
    controls.reload = reload;
    const showExcluded = element("input");
    showExcluded.type = "checkbox";
    showExcluded.addEventListener("change", () => {
      filters.showExcluded = showExcluded.checked;
      render();
    });
    controls.showExcluded = showExcluded;
    const toggle = element("label", "uct-refine-check");
    toggle.append(showExcluded, element("span"));
    const compareAll = element("button", "uct-refine-compare-all", "一鍵加入比較");
    compareAll.type = "button";
    compareAll.addEventListener("click", addShownToCompare);
    const compareStatus = element("span", "uct-refine-compare-status");
    compareStatus.setAttribute("role", "status");
    controls.compareAll = compareAll;
    controls.compareStatus = compareStatus;

    form.append(
      field("取得", select("pages", () => load()), "依 Udemy「最相關」的順序取得前幾頁（每頁 24 門）"),
      reload,
      field("關聯性", select("level", render),
        "依搜尋關鍵字是否出現在課程標題或簡介判斷。英文以完整的詞比對：java 不會比對到 javascript，但 container 會比對到 containers。"),
      field("發布", select("published", render)),
      field("語言", select("language", render)),
      field("排序", select("sort", render)),
      field("必須包含", input("include", "以空格分隔"), "標題或簡介必須包含所有這些詞"),
      field("排除", input("exclude", "以空格分隔"), "標題或簡介含有任一個詞就排除"),
      toggle,
      compareAll,
      compareStatus
    );
    root.append(header, form, element("p", "uct-refine-status"), element("ol", "uct-refine-list"));
    return root;
  }

  // 關閉時不中斷進行中的請求：結果仍會記住，重新開啟就能直接看到。
  function closePanel() {
    panel?.remove();
    compareButtons = [];
  }

  function renderBatchCompareButton() {
    const button = controls.compareAll;
    const full = compareList().length >= maxCompare;
    const hasCandidate = compareButtons.slice(0, maxCompare).some(([, slug]) => !isCompared(slug));
    button.disabled = batchAdding || state.loading || full || !hasCandidate;
    button.textContent = batchAdding ? "加入中…" : "一鍵加入比較";
    button.title = full ? `比較清單已滿（${maxCompare} 門）`
      : `依顯示順序取前 ${maxCompare} 門，不重複加入，並保留比較清單內的課程`;
  }

  async function addShownToCompare() {
    const slugs = compareButtons.slice(0, maxCompare).map(([, slug]) => slug);
    batchAdding = true;
    controls.compareStatus.textContent = "";
    renderBatchCompareButton();
    const { added, failed } = await addToCompareBatch(slugs);
    batchAdding = false;
    controls.compareStatus.textContent = `已加入 ${added} 門${failed ? `，${failed} 門加入失敗` : ""}`;
    renderBatchCompareButton();
  }

  function metaItem(parent, content, className = "") {
    const node = element("span", className, content);
    parent.append(node);
    return node;
  }

  function courseRow({ course, level, reasons }) {
    const item = element("li", "uct-refine-item");
    if (reasons.length) item.dataset.excluded = "";

    const head = element("div", "uct-refine-head");
    const rank = element("span", "uct-refine-rank", `#${course.rank}`);
    rank.title = "在 Udemy「最相關」排序中的名次";
    const link = element("a", "uct-refine-title", course.title);
    link.href = `/course/${course.slug}/`;
    link.target = "_blank";
    link.rel = "noopener";
    const button = createCompareButton();
    renderCompareButton(button, course.slug);
    compareButtons.push([button, course.slug]);
    head.append(rank, link, button);

    const meta = element("div", "uct-refine-meta");
    const tag = metaItem(meta, levelLabel[level], "uct-refine-level");
    tag.dataset.level = String(level);
    tag.title = levelNote[level];
    metaItem(meta, `發布 ${course.published || "—"}`, "uct-refine-published");
    if (course.updated) {
      const updated = metaItem(meta, `更新 ${course.updated}`);
      const age = ageDisplay(parseDate(course.updated));
      if (age) {
        const ageTag = metaItem(updated, ` ${age.text}`, "uct-age");
        ageTag.dataset.ageBand = age.band;
      }
    }
    if (course.rating != null) {
      metaItem(meta, `★ ${course.rating.toFixed(1)}${course.reviews != null ? `（${numberFormat.format(course.reviews)}）` : ""}`);
    }
    if (course.students != null) metaItem(meta, `${numberFormat.format(course.students)} 位學生`);
    if (course.seconds) metaItem(meta, `${(course.seconds / 3600).toFixed(1)} 小時`);
    if (course.locale) metaItem(meta, languageName(languageOf(course)));

    item.append(head);
    if (course.headline) item.append(element("p", "uct-refine-headline", course.headline));
    item.append(meta);
    if (reasons.length) item.append(element("p", "uct-refine-reason", `排除：${reasons.join("；")}`));
    return item;
  }

  function renderStatus(refined) {
    const status = panel.querySelector(".uct-refine-status");
    const { result } = state;
    const parts = [];
    if (state.error) {
      parts.push(`無法取得搜尋結果（${state.error}）。Udemy 可能改了搜尋方式，請重新整理頁面後再試。`);
    } else if (state.loading) {
      parts.push(state.progress);
    }
    if (result && refined) {
      const kept = refined.items.filter((item) => !item.reasons.length).length;
      parts.push(`Udemy 共 ${result.total == null ? "?" : numberFormat.format(result.total)} 門，已取得前 ${result.pages} 頁的 ${result.courses.length} 門`);
      parts.push(`顯示 ${kept} 門，排除 ${result.courses.length - kept} 門`);
      if (result.failedPages.length) parts.push(`第 ${result.failedPages.join("、")} 頁取得失敗`);
      if (refined.terms.length) parts.push(`關鍵字：${refined.terms.join("、")}`);
    }
    if (state.note) parts.push(state.note);
    status.textContent = parts.join(" · ");
    status.dataset.error = state.error ? "true" : "";
  }

  function render() {
    if (!panel?.isConnected) return;
    panel.querySelector("h2").textContent = `整理搜尋結果：${state.query}`;
    const { result } = state;
    const refined = result ? refine(result.courses, state.query, { ...settings, ...filters }) : null;
    const total = result?.courses.length ?? 0;
    const levels = refined?.levels ?? [0, 0, 0, 0];
    const count = (value) => result ? `（${value}）` : "";

    setOptions(controls.pages, pageChoices.map((value) => [String(value), `前 ${value} 頁`]), String(settings.pages));
    setOptions(controls.level, [
      ["title", `標題含所有關鍵字${count(levels[3])}`],
      ["text", `標題或簡介含所有關鍵字${count(levels[3] + levels[2])}`],
      ["any", `不過濾${count(total)}`]
    ], settings.level);
    setOptions(controls.published, [["any", "不限"], ["365", "1 年內"], ["730", "2 年內"], ["1095", "3 年內"], ["1825", "5 年內"]], settings.published);
    const languages = [...(refined?.languages ?? new Map())].sort((a, b) => b[1] - a[1]);
    if (settings.language !== "any" && !languages.some(([code]) => code === settings.language)) languages.push([settings.language, 0]);
    setOptions(controls.language, [["any", "不限"], ...languages.map(([code, n]) => [code, `${languageName(code)}${count(n)}`])], settings.language);
    setOptions(controls.sort, [
      ["published", "發布日期（新到舊）"],
      ["updated", "最近更新"],
      ["rating", `評分（${minRatingReviews} 則評價以上優先）`],
      ["reviews", "評價數"],
      ["students", "學生數"],
      ["rank", "Udemy 原本的順序"]
    ], settings.sort);
    for (const key of ["include", "exclude"]) {
      if (controls[key].value !== filters[key]) controls[key].value = filters[key];
    }
    controls.showExcluded.checked = filters.showExcluded;
    const excluded = refined ? refined.items.filter((item) => item.reasons.length).length : 0;
    controls.showExcluded.nextElementSibling.textContent = `顯示被排除的 ${excluded} 門`;
    controls.reload.disabled = state.loading;
    controls.pages.disabled = state.loading;

    renderStatus(refined);
    const list = panel.querySelector(".uct-refine-list");
    compareButtons = [];
    const kept = refined?.items.filter((item) => !item.reasons.length) ?? [];
    const shown = filters.showExcluded && refined ? [...kept, ...refined.items.filter((item) => item.reasons.length)] : kept;
    list.replaceChildren(...shown.map(courseRow));
    renderBatchCompareButton();
  }

  async function load(force = false) {
    const id = ++requestId;
    const key = `${location.hostname}\n${state.query}\n${settings.pages}`;
    if (!force && results.has(key)) {
      state = { ...state, result: results.get(key), loading: false, error: "" };
      render();
      return;
    }
    state = { ...state, loading: true, error: "", progress: "取得搜尋結果中…" };
    render();
    try {
      const result = await fetchSearch(state.query, settings.pages, {
        onProgress: (progress) => {
          if (id !== requestId || !panel?.isConnected) return;
          state.progress = progress.missing
            ? `補齊發布日期 ${progress.filled}／${progress.missing}…`
            : `取得搜尋結果 第 ${progress.page}／${progress.pages} 頁…`;
          renderStatus(null);
        }
      });
      if (id !== requestId) return;
      results.set(key, result);
      state.result = result;
    } catch (error) {
      if (id !== requestId) return;
      state.error = error?.name === "TimeoutError" ? "逾時" : text(error?.message) || "未知錯誤";
    }
    state.loading = false;
    render();
  }

  // 開啟面板。note 是要附在狀態列的說明（例如 Udemy 頁面上的篩選條件不會套用）。
  async function open(query, { note = "" } = {}) {
    await loadSettings();
    if (!panel?.isConnected) {
      panel ??= buildPanel();
      document.body.append(panel);
    }
    if (query !== state.query) {
      state = { query, result: null, loading: false, progress: "", error: "", note };
      filters = { include: "", exclude: "", showExcluded: false };
    }
    state.note = note;
    render();
    panel.querySelector(".uct-refine-close").focus();
    if ((!state.result || state.error) && !state.loading) load();
  }

  subscribe(() => {
    if (!panel?.isConnected) return;
    for (const [button, slug] of compareButtons) renderCompareButton(button, slug);
    renderBatchCompareButton();
  });

  return { open, searchTerms, termMatcher, matchers, relevance, refine, fetchSearch, normalizeCourse };
})();
