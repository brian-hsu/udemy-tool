// 課程頁（content.js）和課程列表（search.js）共用的判斷邏輯、Udemy API 存取與快取。
// 同一個擴充的內容腳本都跑在同一個 isolated world，所以掛在 globalThis 上就能共用；
// 多個 content_scripts 項目都載入本檔時，只會建立一次。
globalThis.UCT ??= (() => {
  const english = /\bEnglish\b|(?:英文|英[語语])(?:字幕)?/i;
  const autoCaption = /[\[［(（]\s*(?:auto|自[動动])\s*[\]］)）]/i;
  const autoEnglish = new RegExp(`(?:${english.source})\\s*(?:\\([^()]+\\)\\s*)?${autoCaption.source}`, "gi");
  const dayMs = 86_400_000;
  const daysPerYear = 365;

  // price_detail 是原價、discount.price 是目前售價；免費課程兩者都是 null。
  const apiFields = "last_update_date,caption_languages,caption_locales,price_detail,discount";
  const apiTimeoutMs = 8000; // API 逾時後改用頁面判斷
  const maxConcurrent = 4; // 同時進行的 API 請求上限，避免列表頁一次送出大量請求
  const cacheTtlMs = 24 * 60 * 60 * 1000; // chrome.storage 快取保留一天
  const cachePrefix = "course:";
  const maxMemoryRecords = 300;

  const compareKey = "compareList"; // chrome.storage 裡的比較清單
  const maxCompare = 20;
  const historyKey = "compareHistory"; // 曾在比較清單、後來被移除的課程：compareId → 移除時間
  const maxHistory = 500;
  const compareRefreshMs = 12 * 60 * 60 * 1000; // 開著 Udemy 頁面時，自動更新超過這個時間的比較資料
  const autoRefreshLimit = 5; // 每次載入頁面最多自動更新幾門
  const compareFields = [
    "title", "url", "headline", "image_240x135", "visible_instructors", "avg_rating", "avg_rating_recent",
    "num_reviews", "num_subscribers", "content_length_video", "num_published_lectures", "num_quizzes",
    "num_published_practice_tests", "instructional_level", "locale", "price_detail", "discount",
    "published_time", "last_update_date", "caption_languages", "caption_locales"
  ].join(",");

  const trendPrefix = "trend:";
  const trendPages = 10; // 最多取幾頁最新評價（每頁約 12 則）
  const trendHorizonDays = 365; // 評價早於這個天數就停止往前翻
  const lowRating = 3; // 低於 3 星算低分
  const trendMinSample = 20; // 少於這個數量不判斷趨勢

  const pricePrefix = "price:";
  const maxPriceSegments = 200; // 每門課最多保留幾段價格
  const priceKeepDays = 400; // 超過這麼久沒再看到的課程，刪除價格紀錄

  const finite = (value) => Number.isFinite(value) ? value : null;
  const text = (value) => typeof value === "string" ? value : "";

  const records = new Map(); // 快取鍵 → { state: "pending" | "done" | "failed", date, status, price }
  const listeners = new Set();
  const queue = [];
  let active = 0;
  let pruned = false;
  let compareList = [];
  let compareHistory = {};
  let compareWrite = Promise.resolve();
  const compareBusy = new Set(); // 正在加入的課程
  const compareFailed = new Set(); // 加入失敗的課程
  const trendPromises = new Map(); // 快取鍵 → 進行中的評價趨勢請求

  function parseDate(raw) {
    if (typeof raw !== "string") return null;
    // 去掉日期前的任何語言標籤（例如「Last updated」「Última actualización」），以及韓文日期結尾的句點。
    const value = raw.replace(/^\D+/, "").replace(/\s+/g, "").replace(/[.。]$/, "");
    const yearFirst = value.match(/^(\d{4})(?:[-/.年])(\d{1,2})(?:[-/.月](\d{1,2})(?:日)?(?=T|$))?(?:月)?(?=T|$)/);
    const monthFirst = value.match(/^(\d{1,2})(?:\/(\d{1,2}))?\/(\d{4})$/);
    const [year, month, day] = yearFirst
      ? [Number(yearFirst[1]), Number(yearFirst[2]), Number(yearFirst[3] ?? 0)]
      : monthFirst ? [Number(monthFirst[3]), Number(monthFirst[1]), Number(monthFirst[2] ?? 0)] : [];
    if (!year || month < 1 || month > 12) return null;
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day < 0 || day > lastDay) return null;
    return { year, month, day, lastDay };
  }

  function dayNumber(year, month, day) {
    return Date.UTC(year, month - 1, day) / dayMs;
  }

  function formatDays(days) {
    if (days <= daysPerYear) return `${days} 天`;
    const years = Math.floor(days / daysPerYear);
    const rest = days % daysPerYear;
    return rest ? `${years} 年又 ${rest} 天` : `${years} 年`;
  }

  // 距今天數。只有年月時，oldest 是該月第一天、newest 是該月最後一天。
  function ageDays(date) {
    const now = new Date();
    const today = dayNumber(now.getFullYear(), now.getMonth() + 1, now.getDate());
    const oldest = today - dayNumber(date.year, date.month, date.day || 1);
    if (oldest < 0) return null;
    const newest = date.day ? oldest : Math.max(0, today - dayNumber(date.year, date.month, date.lastDay));
    return { oldest, newest };
  }

  function ageDisplay(date) {
    const days = ageDays(date);
    if (!days) return null;
    const { oldest, newest } = days;
    let duration = formatDays(oldest);
    if (newest !== oldest) {
      duration = oldest <= daysPerYear ? `${newest}–${oldest} 天` : `${formatDays(newest)}–${duration}`;
    }
    const text = `${date.day ? "距今" : "距今約"} ${duration}`;
    const band = oldest < 180 ? "recent" : oldest <= daysPerYear ? "medium" : "old";
    return { label: `(${text})`, text, band, days: oldest };
  }

  function isEnglish(value) {
    return typeof value === "string" && (english.test(value) || /^en(?:g|[-_][a-z0-9]+)*$/i.test(value.trim()));
  }

  function englishCaptionStatus(labels) {
    let status = "";
    for (const value of labels) {
      for (const label of value.split(/[,，、;；\n]+/)) {
        const unmarked = label.replace(autoEnglish, "");
        if (isEnglish(unmarked)) return "sub:cc";
        if (unmarked !== label || isEnglish(label.replace(autoCaption, ""))) status = "sub:auto";
      }
    }
    return status;
  }

  // 依 API 的 caption_languages 判斷英文字幕狀態。
  // 回傳空字串代表資料不足或矛盾，交給頁面判斷。
  function apiCaptionStatus(data) {
    const labels = data?.caption_languages;
    if (!Array.isArray(labels)) return "";
    const status = englishCaptionStatus(labels.filter((label) => typeof label === "string"));
    if (status) return status;
    const locales = Array.isArray(data.caption_locales) ? data.caption_locales : [];
    if (locales.some((locale) => /^en(?:[-_]|$)/i.test(locale?.locale ?? ""))) return "";
    return "sub:X";
  }

  function courseSlug(pathname = location.pathname) {
    return pathname.match(/^\/course\/([^/]+)/)?.[1] ?? "";
  }

  // 擴充重新載入後，舊頁面上的 chrome.storage 會失效；這時只用記憶體快取。
  function storageArea() {
    try {
      return globalThis.chrome?.runtime?.id ? globalThis.chrome.storage?.local ?? null : null;
    } catch {
      return null;
    }
  }

  function notify() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // 單一監聽者出錯不影響其他頁面元件。
      }
    }
  }

  function subscribe(listener) {
    listeners.add(listener);
  }

  function pruneCache(area) {
    if (pruned) return;
    pruned = true;
    area.get(null).then((all) => {
      const now = Date.now();
      const expired = Object.keys(all).filter((key) => {
        if (key.startsWith(cachePrefix) || key.startsWith(trendPrefix)) return !(now - all[key]?.time < cacheTtlMs);
        if (key.startsWith(pricePrefix)) return !(daysBetween(all[key]?.segments?.at(-1)?.to, localDate()) < priceKeepDays);
        return false;
      });
      if (expired.length) return area.remove(expired);
    }).catch(() => {});
  }

  async function readCache(key) {
    const area = storageArea();
    if (!area) return null;
    try {
      pruneCache(area);
      const value = (await area.get(key))[key];
      return value && Date.now() - value.time < cacheTtlMs ? value : null;
    } catch {
      return null;
    }
  }

  function writeCache(key, value) {
    try {
      storageArea()?.set({ [key]: value }).catch(() => {});
    } catch {
      // 快取寫不進去也不影響顯示。
    }
  }

  // ---- 價格紀錄 ----
  // 只記錄價格變動：每一段是「從哪天到哪天都是這個價格」，同價格只延長日期。

  function localDate(time = Date.now()) {
    const date = new Date(time);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  function daysBetween(from, to) {
    const parse = (value) => {
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? "");
      return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : NaN;
    };
    return Math.round((parse(to) - parse(from)) / dayMs);
  }

  function priceOf(data) {
    const list = data?.price_detail;
    const sale = data?.discount?.price ?? list;
    if (finite(sale?.amount) == null) return null;
    return {
      amount: sale.amount,
      list: finite(list?.amount) ?? sale.amount,
      currency: text(sale.currency),
      symbol: text(sale.currency_symbol)
    };
  }

  function formatPrice(amount, symbol = "") {
    return amount == null ? "—" : `${symbol}${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  }

  const priceKey = (slug, host) => `${pricePrefix}${host}:${slug}`;

  // 加入一次觀察到的價格，回傳更新後的紀錄。幣別改變時（例如換了地區）重新開始。
  async function recordPrice(slug, price, host = location.hostname, today = localDate()) {
    const area = storageArea();
    if (!area || !price) return null;
    const key = priceKey(slug, host);
    try {
      let history = (await area.get(key))[key];
      if (!Array.isArray(history?.segments) || history.currency !== price.currency) {
        history = { currency: price.currency, symbol: price.symbol, segments: [] };
      }
      history.symbol = price.symbol || history.symbol;
      const last = history.segments.at(-1);
      if (last && last.price === price.amount && last.list === price.list) {
        if (last.to !== today) {
          last.to = today;
          last.days = (last.days ?? 1) + 1;
        }
      } else {
        history.segments.push({ from: today, to: today, price: price.amount, list: price.list, days: 1 });
        history.segments = history.segments.slice(-maxPriceSegments);
      }
      await area.set({ [key]: history });
      return history;
    } catch {
      return null;
    }
  }

  async function readPriceHistory(slug, host = location.hostname) {
    const area = storageArea();
    if (!area) return null;
    try {
      return (await area.get(priceKey(slug, host)))[priceKey(slug, host)] ?? null;
    } catch {
      return null;
    }
  }

  function priceSummary(history, today = localDate()) {
    const segments = Array.isArray(history?.segments) ? history.segments : [];
    if (!segments.length) return null;
    const last = segments.at(-1);
    const prices = segments.map((segment) => segment.price);
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const lowest = segments.findLast((segment) => segment.price === min);
    return {
      currency: history.currency,
      symbol: history.symbol,
      current: last.price,
      list: last.list,
      lastSeen: last.to,
      min,
      minFrom: lowest.from,
      minTo: lowest.to,
      max,
      since: segments[0].from,
      trackedDays: daysBetween(segments[0].from, today) + 1,
      changes: segments.length - 1,
      // 曾經有過更高的價格，而目前是最低價，才算「最低價」；一直同價不算。
      isLowest: last.price === min && max > min,
      aboveMin: min > 0 ? (last.price - min) / min : null,
      segments
    };
  }

  async function trackPrice(record, slug, price) {
    const history = price ? await recordPrice(slug, price) : await readPriceHistory(slug);
    record.price = priceSummary(history);
    record.priceChecked = true;
    notify();
  }

  function settle(record, value) {
    Object.assign(record, { state: "done", date: parseDate(value.date), status: value.status ?? "", free: value.price === null });
    notify();
  }

  function drain() {
    while (active < maxConcurrent && queue.length) {
      const task = queue.shift();
      active++;
      task().finally(() => {
        active--;
        drain();
      });
    }
  }

  // 把一個請求排進共用佇列，遵守同時請求數上限。
  function queued(run, priority = false) {
    return new Promise((resolve, reject) => {
      const task = () => run().then(resolve, reject);
      if (priority) queue.unshift(task);
      else queue.push(task);
      drain();
    });
  }

  async function apiJson(path) {
    const response = await fetch(new URL(path, location.origin), {
      credentials: "same-origin",
      headers: { "Accept-Language": "en-US" },
      signal: AbortSignal.timeout(apiTimeoutMs)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  async function fetchCourse(slug, key, record) {
    try {
      // 指定 Accept-Language: en-US，字幕標籤一律是「English」「Arabic [Auto]」，不受介面語言影響。
      const response = await fetch(new URL(`/api-2.0/courses/${slug}/?fields[course]=${apiFields}`, location.origin), {
        credentials: "same-origin",
        headers: { "Accept-Language": "en-US" },
        signal: AbortSignal.timeout(apiTimeoutMs)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      const value = {
        time: Date.now(),
        date: typeof data?.last_update_date === "string" ? data.last_update_date : "",
        status: apiCaptionStatus(data),
        price: priceOf(data)
      };
      settle(record, value);
      writeCache(key, value);
      await trackPrice(record, slug, value.price);
    } catch {
      record.state = "failed";
      notify();
    }
  }

  // 取得課程資料：先查記憶體，再查 chrome.storage，最後才排隊呼叫 API。
  // 立即回傳紀錄物件；資料到齊時透過 subscribe() 的監聽者通知。
  function loadCourse(slug, { priority = false } = {}) {
    if (!slug) return null;
    const key = `${cachePrefix}${location.hostname}:${slug}`;
    let record = records.get(key);
    if (record) return record;

    record = { state: "pending" };
    records.set(key, record);
    if (records.size > maxMemoryRecords) records.delete(records.keys().next().value);
    readCache(key).then((cached) => {
      // 1.3 以前的快取沒有價格欄位，視為過期，讓價格紀錄能開始累積。
      if (cached && "price" in cached) {
        settle(record, cached);
        trackPrice(record, slug, null);
        return;
      }
      const task = () => fetchCourse(slug, key, record);
      if (priority) queue.unshift(task);
      else queue.push(task);
      drain();
    });
    return record;
  }

  // ---- 評價趨勢 ----

  const average = (list) => list.length ? list.reduce((sum, review) => sum + review.rating, 0) / list.length : null;

  // reviews：最新評價（新到舊）；course：含 avg_rating 與 rating_distribution；negatives：1–2 星的最新評價。
  function computeTrend(reviews, course, negatives = [], now = Date.now()) {
    const normalize = (list) => {
      const seen = new Set();
      return (Array.isArray(list) ? list : []).flatMap((review) => {
        const time = Date.parse(review?.created);
        if (!Number.isFinite(review?.rating) || !Number.isFinite(time) || seen.has(review.id ?? time)) return [];
        seen.add(review.id ?? time);
        return [{ rating: review.rating, time, date: review.created.slice(0, 10), content: text(review.content).trim() }];
      }).sort((a, b) => b.time - a.time);
    };
    const sample = normalize(reviews);
    const lows = normalize(negatives);
    const sampleAvg = average(sample);
    const overall = finite(course?.avg_rating);
    const recent = sample.filter((review) => now - review.time <= 90 * dayMs);

    const months = new Map();
    for (const review of sample) {
      const key = review.date.slice(0, 7);
      if (!months.has(key)) months.set(key, []);
      months.get(key).push(review);
    }

    const distribution = Array.isArray(course?.rating_distribution) ? course.rating_distribution : [];
    const total = distribution.reduce((sum, bucket) => sum + (finite(bucket?.count) ?? 0), 0);
    const low = distribution.reduce((sum, bucket) => sum + (bucket?.rating < lowRating ? finite(bucket.count) ?? 0 : 0), 0);
    const lowShare = (list) => list.length ? list.filter((review) => review.rating < lowRating).length / list.length : null;
    const lowShareRecent = lowShare(sample);
    const lowShareOverall = total ? low / total : null;
    const delta = sampleAvg != null && overall != null ? sampleAvg - overall : null;

    // 判斷依據：近 90 天評價夠多就用近 90 天，否則用整份樣本。
    // 只用整份樣本時，評價少的課程會混入幾個月前的高分，掩蓋最近的下滑。
    const basis = recent.length >= trendMinSample ? recent : sample;
    const basisLabel = basis === recent ? `近 90 天 ${recent.length} 則` : `最近 ${sample.length} 則`;
    // 近期平均明顯低於總評分，或低分比例明顯升高，視為下滑。
    let verdict = "unknown";
    if (basis.length >= trendMinSample && overall != null) {
      const basisDelta = average(basis) - overall;
      const basisLow = lowShare(basis);
      const lowJump = lowShareOverall != null && basisLow - lowShareOverall >= 0.03 && basisLow >= lowShareOverall * 2;
      verdict = basisDelta <= -0.15 || lowJump ? "declining" : basisDelta >= 0.1 ? "improving" : "stable";
    }

    return {
      sampleSize: sample.length,
      sampleSince: sample.at(-1)?.date ?? "",
      sampleAvg,
      overall,
      delta,
      recent90: recent.length ? { count: recent.length, avg: average(recent) } : null,
      months: [...months].slice(0, 12).map(([month, list]) => ({ month, count: list.length, avg: average(list) })),
      lowShareRecent,
      lowShareOverall,
      verdict,
      basisLabel,
      latestNegativeDays: lows.length ? Math.floor((now - lows[0].time) / dayMs) : null,
      negatives: lows.filter((review) => review.content).slice(0, 5)
        .map(({ rating, date, content }) => ({ rating, date, content: content.length > 400 ? `${content.slice(0, 400)}…` : content }))
    };
  }

  async function fetchTrend(slug, priority) {
    const course = await queued(() => apiJson(`/api-2.0/courses/${slug}/?fields[course]=id,avg_rating,num_reviews,rating_distribution`), priority);
    if (!Number.isInteger(course?.id)) throw new Error("course id unavailable");
    // 評價 API 只接受數字 ID；page_size 固定約 12 則，只能逐頁往前翻。
    const base = `/api-2.0/courses/${course.id}/reviews/?ordering=-created&fields[course_review]=id,rating,created,content`;
    const negatives = Promise.all([1, 2].map((rating) =>
      queued(() => apiJson(`${base}&rating=${rating}`), priority).then((data) => data?.results ?? [], () => [])));
    const reviews = [];
    for (let page = 1; page <= trendPages; page++) {
      let results;
      try {
        results = (await queued(() => apiJson(`${base}&page=${page}`), priority))?.results;
      } catch (error) {
        if (page === 1) throw error;
        break; // 評價較少的課程，後面的頁數可能不存在
      }
      if (!Array.isArray(results) || !results.length) break;
      reviews.push(...results);
      if (!(Date.now() - Date.parse(results.at(-1).created) < trendHorizonDays * dayMs)) break;
    }
    return computeTrend(reviews, course, (await negatives).flat());
  }

  // 取得評價趨勢：一天內用 chrome.storage 快取；同一門課同時只送一組請求。
  function loadTrend(slug, { force = false, priority = true } = {}) {
    const key = `${trendPrefix}${location.hostname}:${slug}`;
    if (!force && trendPromises.has(key)) return trendPromises.get(key);
    const promise = (async () => {
      const cached = force ? null : await readCache(key);
      if (cached?.trend) return cached;
      const value = { time: Date.now(), trend: await fetchTrend(slug, priority) };
      writeCache(key, value);
      return value;
    })();
    trendPromises.set(key, promise);
    promise.catch(() => trendPromises.delete(key));
    return promise;
  }

  // 比較表只需要摘要，不存評價內文。
  function trendSummary(trend) {
    if (!trend) return null;
    const { negatives, months, ...summary } = trend;
    return summary;
  }

  // ---- 比較清單 ----


  // 從 API 回應整理出比較表需要的欄位，只保留確定型別的值。
  function compareSnapshot(data) {
    const listPrice = data?.price_detail;
    const salePrice = data?.discount?.price;
    const price = salePrice ?? listPrice;
    return {
      title: text(data?.title),
      url: /^\/course\/[^/]+\/?$/.test(data?.url ?? "") ? data.url : "",
      headline: text(data?.headline),
      image: /^https:\/\//.test(data?.image_240x135 ?? "") ? data.image_240x135 : "",
      instructors: Array.isArray(data?.visible_instructors)
        ? data.visible_instructors.map((person) => text(person?.title)).filter(Boolean) : [],
      rating: finite(data?.avg_rating),
      ratingRecent: finite(data?.avg_rating_recent),
      reviews: finite(data?.num_reviews),
      students: finite(data?.num_subscribers),
      videoSeconds: finite(data?.content_length_video),
      lectures: finite(data?.num_published_lectures),
      quizzes: (finite(data?.num_quizzes) ?? 0) + (finite(data?.num_published_practice_tests) ?? 0),
      level: text(data?.instructional_level),
      language: text(data?.locale?.simple_english_title || data?.locale?.title),
      price: text(price?.price_string),
      priceAmount: finite(price?.amount),
      listPrice: salePrice ? text(listPrice?.price_string) : "",
      currency: text(price?.currency),
      published: text(data?.published_time).slice(0, 10),
      updated: text(data?.last_update_date),
      captions: apiCaptionStatus(data)
    };
  }

  function compareId(slug, host = location.hostname) {
    return `${host}:${slug}`;
  }

  function isCompared(slug) {
    const id = compareId(slug);
    return compareList.some((item) => compareId(item.slug, item.host) === id);
  }

  function validHistory(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }

  // 曾在比較清單、目前已移除的課程，回傳移除時間；否則回傳 null。
  function comparedAt(slug) {
    if (isCompared(slug)) return null;
    return finite(compareHistory[compareId(slug)]);
  }

  // 記下被移除的課程，只保留最近的 maxHistory 門。
  function rememberRemoved(history, removed, time) {
    const next = { ...validHistory(history) };
    for (const item of removed) next[compareId(item.slug, item.host)] = time;
    return Object.fromEntries(Object.entries(next)
      .filter(([, value]) => Number.isFinite(value))
      .sort((a, b) => b[1] - a[1])
      .slice(0, maxHistory));
  }

  async function fetchCompareData(slug) {
    const response = await fetch(new URL(`/api-2.0/courses/${slug}/?fields[course]=${compareFields}`, location.origin), {
      credentials: "same-origin",
      headers: { "Accept-Language": "en-US" },
      signal: AbortSignal.timeout(apiTimeoutMs)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    await recordPrice(slug, priceOf(data));
    return compareSnapshot(data);
  }

  function mutateCompare(change) {
    const write = compareWrite.then(() => writeCompare(change));
    compareWrite = write.catch(() => {});
    return write;
  }

  // 讀取最新的清單、修改、寫回。每次都重新讀取，避免覆蓋其他分頁剛做的修改。
  async function writeCompare(change) {
    const area = storageArea();
    if (!area) throw new Error("storage unavailable");
    const saved = (await area.get(compareKey))[compareKey];
    const current = Array.isArray(saved) ? saved : [];
    const next = change(current);
    const kept = new Set(next.map((item) => compareId(item.slug, item.host)));
    const removed = current.filter((item) => !kept.has(compareId(item.slug, item.host)));
    const changes = { [compareKey]: next };
    if (removed.length) {
      // 移除（含清空）的課程記為「比較過」，之後在課程頁和卡片上標示。
      compareHistory = rememberRemoved((await area.get(historyKey))[historyKey], removed, Date.now());
      changes[historyKey] = compareHistory;
    }
    await area.set(changes);
    compareList = next;
    notify();
  }

  async function saveCompareCourses(slugs) {
    const host = location.hostname;
    const slots = maxCompare - compareList.length;
    const targets = [];
    for (let i = 0; i < Math.min(slugs.length, maxCompare) && targets.length < slots; i++) {
      const slug = slugs[i];
      const id = compareId(slug, host);
      if (!slug || compareBusy.has(id) || isCompared(slug)) continue;
      targets.push(slug);
      compareBusy.add(id);
      compareFailed.delete(id);
    }
    const added = [];
    if (!targets.length) return { added, failed: 0 };
    notify();
    try {
      const entries = await Promise.all(targets.map(async (slug) => {
        try {
          const data = await queued(() => fetchCompareData(slug));
          const now = Date.now();
          return { host, slug, addedAt: now, time: now, data };
        } catch {
          compareFailed.add(compareId(slug, host));
          return null;
        }
      }));
      const ready = entries.filter(Boolean);
      if (ready.length) {
        await mutateCompare((list) => {
          const existing = new Set(list.map((item) => compareId(item.slug, item.host)));
          for (const entry of ready) {
            if (list.length + added.length >= maxCompare) break;
            if (!existing.has(compareId(entry.slug, host))) added.push(entry);
          }
          return added.length ? [...list, ...added] : list;
        });
      }
      return { added, failed: targets.length - ready.length };
    } catch {
      for (const slug of targets) compareFailed.add(compareId(slug, host));
      return { added: [], failed: targets.length };
    } finally {
      for (const slug of targets) compareBusy.delete(compareId(slug, host));
      notify();
    }
  }

  async function addToCompare(slug) {
    const { added } = await saveCompareCourses([slug]);
    if (added.length) await attachTrend(slug, compareId(slug), { priority: false });
  }

  async function addToCompareBatch(slugs) {
    const { added, failed } = await saveCompareCourses(slugs);
    loadCompareTrends(added);
    return { added: added.length, failed };
  }

  async function loadCompareTrends(entries) {
    for (const { slug, host } of entries) {
      await attachTrend(slug, compareId(slug, host), { priority: false });
    }
  }

  // 評價趨勢需要十幾個請求，課程先出現在比較表，趨勢到了再補上。
  async function attachTrend(slug, id, options) {
    try {
      const { trend, time } = await loadTrend(slug, options);
      await mutateCompare((list) => list.map((entry) =>
        compareId(entry.slug, entry.host) === id ? { ...entry, trend: trendSummary(trend), trendTime: time } : entry));
      return true;
    } catch {
      return false;
    }
  }

  // 重新取得比較清單的資料。只能更新目前網域的課程（API 依網域而定）。
  async function refreshCompare({ force = false, limit = Infinity } = {}) {
    const now = Date.now();
    const targets = compareList
      .filter((item) => item.host === location.hostname && (force || !(now - item.time < compareRefreshMs)))
      .slice(0, limit);
    let refreshed = 0;
    for (const item of targets) {
      try {
        const data = await fetchCompareData(item.slug);
        const time = Date.now();
        const id = compareId(item.slug, item.host);
        await mutateCompare((list) => list.map((entry) => compareId(entry.slug, entry.host) === id ? { ...entry, time, data } : entry));
        if (force || !item.trend) await attachTrend(item.slug, id, { force, priority: false });
        refreshed++;
      } catch {
        // 單一課程失敗時保留舊資料，繼續更新其他課程。
      }
    }
    return { refreshed, total: targets.length };
  }

  async function openComparePanel() {
    try {
      const response = await chrome.runtime.sendMessage({ type: "uct:open-side-panel" });
      return Boolean(response?.ok);
    } catch {
      return false;
    }
  }

  function startCompare() {
    const area = storageArea();
    if (!area) return;
    area.get(compareKey).then((saved) => {
      compareList = Array.isArray(saved[compareKey]) ? saved[compareKey] : [];
      notify();
      // 只在 Udemy 頁面上自動更新；擴充功能自己的頁面（Side Panel）沒辦法呼叫 Udemy API。
      if (location.protocol === "https:") refreshCompare({ limit: autoRefreshLimit });
    }).catch(() => {});
    area.get(historyKey).then((saved) => {
      compareHistory = validHistory(saved[historyKey]);
      notify();
    }).catch(() => {});
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !(changes[compareKey] || changes[historyKey])) return;
      if (changes[compareKey]) compareList = Array.isArray(changes[compareKey].newValue) ? changes[compareKey].newValue : [];
      if (changes[historyKey]) compareHistory = validHistory(changes[historyKey].newValue);
      notify();
    });
    if (location.protocol === "https:") {
      // Side Panel 的「重新整理」按鈕會請目前的 Udemy 分頁代為更新。
      chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
        if (message?.type !== "uct:refresh-compare") return;
        refreshCompare({ force: true }).then(sendResponse, () => sendResponse({ refreshed: 0, total: 0 }));
        return true;
      });
    }
  }

  // 「＋比較」按鈕：課程頁和課程卡片共用。
  function createCompareButton() {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "uct-compare";
    button.addEventListener("click", async (event) => {
      // 卡片標題常用整張卡片可點的連結，避免點按鈕時跟著換頁。
      event.preventDefault();
      event.stopPropagation();
      const slug = button.dataset.slug;
      if (!isCompared(slug)) {
        addToCompare(slug);
        return;
      }
      if (!await openComparePanel()) {
        button.dataset.state = "hint";
        button.textContent = "請點工具列的擴充圖示";
        setTimeout(() => {
          delete button.dataset.state;
          notify();
        }, 3000);
      }
    });
    return button;
  }

  function renderCompareButton(button, slug) {
    const id = compareId(slug);
    button.dataset.slug = slug;
    if (button.dataset.state === "hint") return;
    const state = compareBusy.has(id) ? "busy" : isCompared(slug) ? "added"
      : compareList.length >= maxCompare ? "full" : compareFailed.has(id) ? "failed" : "idle";
    const removedAt = state === "idle" || state === "full" ? comparedAt(slug) : null;
    const label = removedAt !== null ? (state === "full" ? "比較過" : "比較過 ＋")
      : { busy: "加入中…", added: "✓ 比較中", full: "＋比較", failed: "重試加入", idle: "＋比較" }[state];
    if (button.textContent !== label) button.textContent = label;
    button.title = {
      busy: "正在取得課程資料",
      added: "已在比較清單，點一下開啟比較表",
      full: `比較清單已滿（${maxCompare} 門），請先在比較表移除課程`,
      failed: "取得課程資料失敗，點一下重試",
      idle: removedAt !== null ? "點一下重新加入比較清單" : "加入比較清單"
    }[state] + (removedAt !== null ? `\n已在 ${localDate(removedAt)} 從比較清單移除` : "");
    if (removedAt !== null) button.dataset.seen = "";
    else delete button.dataset.seen;
    button.disabled = state === "busy" || state === "full";
    button.dataset.state = state;
  }

  startCompare();

  return {
    compareKey,
    maxCompare,
    compareSnapshot,
    localDate,
    daysBetween,
    priceOf,
    formatPrice,
    recordPrice,
    readPriceHistory,
    priceSummary,
    pricePrefix,
    compareList: () => compareList,
    comparedAt,
    computeTrend,
    loadTrend,
    compareId,
    mutateCompare,
    isCompared,
    addToCompare,
    addToCompareBatch,
    openComparePanel,
    createCompareButton,
    renderCompareButton,
    autoCaption,
    parseDate,
    formatDays,
    ageDays,
    ageDisplay,
    isEnglish,
    englishCaptionStatus,
    apiCaptionStatus,
    courseSlug,
    loadCourse,
    queued,
    apiJson,
    subscribe
  };
})();
