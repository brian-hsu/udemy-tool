// 擴充功能的單元測試。執行方式（專案根目錄）：node --test
//
// 以最小的瀏覽器替身（document、location、chrome.storage、fetch 等）依序載入 lib.js、refine.js、content.js、search.js，
// 並把 IIFE 內部的函式掛出來測試。fetch 是假的，不會連線到 Udemy；
// 假資料的形狀依照 2026-11 實際觀察到的 Udemy API 回應。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { test } from "node:test";

const dir = process.env.TARGET_DIR ?? fileURLToPath(new URL("..", import.meta.url));
const read = (name) => readFileSync(`${dir}/${name}`, "utf8");
const noop = () => {};
const fetchCalls = [];
let activeFetches = 0;
let maxActiveFetches = 0;
const store = {};

// 評價趨勢的假 API：形狀和真實回應相同（半顆星、帶時區的時間、跨頁重複、後面的頁數不存在）
const trendCalls = [];
const day = 86_400_000;
const iso = (time) => new Date(time - 8 * 3600_000).toISOString().slice(0, 19) + "-08:00"; // 真實資料是太平洋時間
function trendReviews(slug, page) {
  if (slug === "trend-course") {
    if (page >= 4) return null; // 第 4 頁 404
    // 每兩天一則；最新的 12 則偏低分
    const list = Array.from({ length: 12 }, (_, i) => {
      const n = (page - 1) * 12 + i;
      return { id: 1000 - n, rating: n < 12 ? (n % 3 === 0 ? 1.5 : 3.5) : 5, created: iso(Date.now() - n * 2 * day), content: "" };
    });
    if (page === 2) list.unshift({ id: 1000 - 11, rating: 3.5, created: iso(Date.now() - 22 * day), content: "" }); // 和第 1 頁重複
    return list;
  }
  if (slug === "old-course") {
    // 每 40 天一則，第 1 頁就超過一年，應該不再往下翻
    return Array.from({ length: 12 }, (_, i) => ({ id: 500 - i, rating: 4.5, created: iso(Date.now() - (page - 1) * 480 * day - i * 40 * day), content: "" }));
  }
  return [];
}
function trendRoute(url) {
  const course = url.match(/courses\/([^/]+)\/\?fields\[course\]=id,avg_rating/);
  const reviews = url.match(/courses\/(\d+)\/reviews\/.*?(?:&page=(\d+)|&rating=(\d))/);
  if (!course && !reviews) return null;
  trendCalls.push(url);
  const json = (body) => ({ ok: true, json: async () => body });
  if (course) {
    const id = { "trend-course": 777, "old-course": 888 }[course[1]];
    return json({ id, avg_rating: 4.6, num_reviews: 1000,
      rating_distribution: [{ rating: 1, count: 10 }, { rating: 2, count: 10 }, { rating: 3, count: 30 }, { rating: 4, count: 150 }, { rating: 5, count: 800 }] });
  }
  const slug = { 777: "trend-course", 888: "old-course" }[reviews[1]];
  if (reviews[3]) {
    const rating = Number(reviews[3]);
    return json({ results: slug === "trend-course" ? [
      { id: 1, rating: rating === 1 ? 1.5 : 2, created: iso(Date.now() - 3 * day), content: rating === 1 ? "Outdated, uses old React" : "" },
      { id: 2, rating, created: iso(Date.now() - 9 * day), content: "x".repeat(500) }
    ] : [] });
  }
  const results = trendReviews(slug, Number(reviews[2]));
  return results ? json({ results }) : { ok: false, status: 404 };
}
// 整理搜尋結果的假 GraphQL：形狀依照 2026-12 實際觀察到的 courseSearch 回應（每頁 24 門、page 從 0 起算）。
// 共 58 門、3 頁；第 2 頁第一門和第 1 頁最後一門重複；第 1 頁第 6 門沒有發布日期。
const searchCalls = [];
const publishedCalls = [];
const searchCourse = (prefix, i) => ({
  id: `${prefix}-${i}`, title: `Docker course ${i}`, headline: "Learn containers",
  publishedOn: `2024-01-${String(1 + (i % 28)).padStart(2, "0")}`, updatedOn: "2026-03-08", locale: "en-US",
  level: "ALL_LEVELS", durationInSeconds: 3600, urlCourseLanding: `https://www.udemy.com/course/${prefix}-${i}`,
  rating: { average: 4.5, count: 100 }, enrollments: { count: 1000 }, instructors: [{ id: "1", name: "Someone" }]
});
function searchRoute(url, init) {
  const published = url.match(/courses\/([^/]+)\/\?fields\[course\]=published_time$/);
  if (published) {
    publishedCalls.push(published[1]);
    return { ok: true, json: async () => ({ published_time: "2021-06-01T10:00:00Z" }) };
  }
  if (!url.endsWith("/api/2024-01/graphql/")) return null;
  const { query, variables } = JSON.parse(init.body);
  searchCalls.push({ query, variables });
  const reply = (status, body) => ({ ok: status === 200, status, json: async () => body });
  const { query: keyword, page } = variables;
  if (keyword === "renamed" && query.includes("publishedOn")) {
    return reply(400, { errors: [{ message: 'Cannot query field "publishedOn" on type "Course".', extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] });
  }
  if (keyword === "broken" || (keyword === "flaky" && page === 1)) return reply(500, null);
  const results = Array.from({ length: page === 2 ? 10 : 24 }, (_, i) => ({ course: searchCourse(keyword, page * 24 + i) }));
  if (page === 1) results[0] = { course: searchCourse(keyword, 23) };
  if (page === 0) results[5].course.publishedOn = null;
  if (!query.includes("publishedOn")) for (const result of results) delete result.course.publishedOn;
  return reply(200, { data: { courseSearch: { count: 58, pageCount: 3, page, results } } });
}

Object.assign(globalThis, {
  document: { addEventListener: noop, querySelectorAll: () => [], readyState: "loading", body: {} },
  window: { addEventListener: noop },
  location: { pathname: "/course/x/", hash: "", href: "https://www.udemy.com/course/x/", origin: "https://www.udemy.com", hostname: "www.udemy.com" },
  PerformanceObserver: class { observe() {} },
  MutationObserver: class { observe() {} },
  IntersectionObserver: class { observe() {} unobserve() {} },
  requestAnimationFrame: noop,
  setInterval: noop,
  NodeFilter: { SHOW_TEXT: 4 },
  // 假的 chrome.storage.local
  chrome: {
    runtime: { id: "test" },
    storage: {
      local: {
        get: async (key) => key === null ? { ...store } : { [key]: store[key] },
        set: async (items) => { Object.assign(store, items); },
        remove: async (keys) => { for (const key of keys) delete store[key]; }
      },
      onChanged: { addListener: noop }
    }
  },
  // 假的 API：每個請求延遲 20ms，回傳以 slug 決定的字幕資料
  fetch: async (url, init) => {
    const routed = trendRoute(String(url)) ?? searchRoute(String(url), init);
    if (routed) return routed;
    fetchCalls.push(String(url));
    activeFetches++;
    maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
    await new Promise((resolve) => setTimeout(resolve, 20));
    activeFetches--;
    const slug = String(url).match(/courses\/([^/]+)\//)[1];
    if (slug === "broken") return { ok: false, status: 500 };
    const price = slug.startsWith("priced") ? {
      price_detail: { amount: 450, currency: "TWD", currency_symbol: "NT$", price_string: "NT$450" },
      discount: { price: { amount: 360, currency: "TWD", currency_symbol: "NT$", price_string: "NT$360" } }
    } : { price_detail: null, discount: null };
    return { ok: true, json: async () => ({ last_update_date: "2025-01-15", caption_languages: slug.startsWith("auto") ? ["English [Auto]"] : ["English"], ...price }) };
  }
});
new Function(read("lib.js"))();
new Function(read("refine.js"))();
new Function(read("content.js").replace("(() => {", "(() => { globalThis.__content = () => ({ playerNames });"))();
new Function(read("search.js").replace("(() => {", "(() => { globalThis.__search = () => ({ verdict, filterValue, setSettings: (value) => { settings = { ...defaults, ...value }; } });"))();
const t = { ...UCT, ...globalThis.__content() };
const s = globalThis.__search();
const r = globalThis.UCTRefine;

test("parseDate 各語系", () => {
  assert.deepEqual(t.parseDate("Last updated 11/2025"), { year: 2025, month: 11, day: 0, lastDay: 30 });
  assert.equal(t.parseDate("最近更新日期：2025年11月").month, 11);
  assert.equal(t.parseDate("Última actualización: 11/2025").year, 2025);
  assert.equal(t.parseDate("Dernière mise à jour : 3/2024").month, 3);
  assert.equal(t.parseDate("최근 업데이트 2025. 11.").month, 11);
  assert.equal(t.parseDate("最終更新日 2025/11").month, 11);
  assert.deepEqual(t.parseDate("2025-11-20T10:00:00Z"), { year: 2025, month: 11, day: 20, lastDay: 30 });
  assert.equal(t.parseDate("Last updated"), null);
  assert.equal(t.parseDate("13/2025"), null);
});

test("formatDays 整年", () => {
  assert.equal(t.formatDays(100), "100 天");
  assert.equal(t.formatDays(365), "365 天");
  assert.equal(t.formatDays(366), "1 年又 1 天");
  assert.equal(t.formatDays(730), "2 年");
});

test("englishCaptionStatus", () => {
  assert.equal(t.englishCaptionStatus(["English [Auto], Spanish"]), "sub:auto");
  assert.equal(t.englishCaptionStatus(["English, French"]), "sub:cc");
  assert.equal(t.englishCaptionStatus(["英文 [自動]"]), "sub:auto");
  assert.equal(t.englishCaptionStatus(["Spanish"]), "");
});

// 假的 video 元素
function fakeVideo(textTracks, elements = []) {
  return { textTracks, querySelectorAll: () => elements };
}
const track = (language, label, mode = "disabled") => ({ kind: "subtitles", language, label, mode });

test("沒有英文字幕時不會標成 sub:cc", () => {
  const es = track("es_ES", "Español");
  const result = t.playerNames(fakeVideo([es]), [], { captions: [{ language: "es_ES", label: "Español", name: "es.vtt" }] });
  assert.equal(result.captionStatus, "無英文字幕（sub:X）");
  assert.equal(result.captionName, "es.vtt");
});

test("開中文字幕時顯示語言而非 sub:cc", () => {
  const zh = track("zh_TW", "中文（繁體）", "showing");
  const en = track("en_US", "English");
  const result = t.playerNames(fakeVideo([en, zh]), [], {
    captions: [{ language: "en_US", label: "English", name: "en.vtt" }, { language: "zh_TW", label: "中文（繁體）", name: "zh.vtt" }]
  });
  assert.equal(result.captionStatus, "zh-TW · 人工");
  assert.equal(result.captionName, "zh.vtt");
});

test("沒開字幕時依英文字幕判斷", () => {
  const result = t.playerNames(fakeVideo([track("es", "Español"), track("en_US", "English [Auto]")]), [], {
    captions: [{ language: "en_US", label: "English [Auto]", name: "en.vtt" }]
  });
  assert.equal(result.captionStatus, "sub:auto");
  assert.equal(result.captionName, "en.vtt");
});

test("開英文人工字幕", () => {
  const result = t.playerNames(fakeVideo([track("en", "English", "showing")]), [], undefined);
  assert.equal(result.captionStatus, "sub:cc");
});

test("空字幕清單 → 無字幕", () => {
  const result = t.playerNames(fakeVideo([]), [], { captions: [] });
  assert.equal(result.noCaptions, true);
});

test("apiCaptionStatus（Accept-Language: en-US 的回應格式）", () => {
  const en = [{ locale: "en_US" }];
  assert.equal(t.apiCaptionStatus({ caption_languages: ["English", "Arabic [Auto]"], caption_locales: en }), "sub:cc");
  assert.equal(t.apiCaptionStatus({ caption_languages: ["English [Auto]", "Spanish [Auto]"], caption_locales: en }), "sub:auto");
  assert.equal(t.apiCaptionStatus({ caption_languages: ["Chinese (Traditional) [Auto]"], caption_locales: [{ locale: "zh_TW" }] }), "sub:X");
  assert.equal(t.apiCaptionStatus({ caption_languages: [], caption_locales: [] }), "sub:X");
  // 中文介面的標籤（沒帶 Accept-Language 時）也能判斷
  assert.equal(t.apiCaptionStatus({ caption_languages: ["簡體中文 [自動]", "英語"], caption_locales: en }), "sub:cc");
  // 語系代碼有英文、標籤卻認不出來：交給畫面判斷
  assert.equal(t.apiCaptionStatus({ caption_languages: ["Inglés"], caption_locales: en }), "");
  assert.equal(t.apiCaptionStatus({}), "");
});

test("courseSlug", () => {
  location.pathname = "/course/python-master/learn/lecture/123";
  assert.equal(t.courseSlug(), "python-master");
  location.pathname = "/course/the-complete-web-development-bootcamp/";
  assert.equal(t.courseSlug(), "the-complete-web-development-bootcamp");
  location.pathname = "/courses/search/";
  assert.equal(t.courseSlug(), "");
});

test("loadCourse：併發上限、記憶體快取、chrome.storage 快取、失敗", async () => {
  const slugs = Array.from({ length: 10 }, (_, i) => `course-${i}`);
  const records = slugs.map((slug) => t.loadCourse(slug));
  assert.ok(records.every((record) => record.state === "pending"));
  assert.equal(t.loadCourse("course-0"), records[0], "同一門課回傳同一筆紀錄");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(records.every((record) => record.state === "done"));
  assert.equal(fetchCalls.length, 10, "每門課只請求一次");
  assert.ok(maxActiveFetches <= 4, `同時請求數 ${maxActiveFetches} 超過上限`);
  assert.equal(records[0].status, "sub:cc");
  assert.deepEqual(records[0].date, { year: 2025, month: 1, day: 15, lastDay: 31 });
  assert.ok(store["course:www.udemy.com:course-0"], "寫入 chrome.storage");

  // 已在 chrome.storage 的課程不再呼叫 API
  store["course:www.udemy.com:cached-one"] = { time: Date.now(), date: "2024-06-01", status: "sub:auto", price: null };
  // 過期的快取要重新請求
  store["course:www.udemy.com:auto-stale"] = { time: Date.now() - 2 * 86_400_000, date: "2020-01-01", status: "sub:X", price: null };
  const cached = t.loadCourse("cached-one");
  const stale = t.loadCourse("auto-stale");
  const broken = t.loadCourse("broken");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(cached.state, "done");
  assert.equal(cached.status, "sub:auto");
  assert.ok(!fetchCalls.some((url) => url.includes("cached-one")));
  assert.equal(stale.status, "sub:auto", "過期快取改用新資料");
  assert.equal(broken.state, "failed");
  assert.ok(!store["course:www.udemy.com:broken"], "失敗不寫入快取");
  assert.ok(fetchCalls.every((url) => url.startsWith("https://www.udemy.com/api-2.0/courses/")));
});

test("search.js 篩選判斷", () => {
  const daysAgo = (n) => {
    const d = new Date(Date.now() - n * 86_400_000);
    return t.parseDate(`${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`);
  };
  const record = (days, status) => ({ state: "done", date: days == null ? null : daysAgo(days), status });

  s.setSettings({});
  assert.equal(s.verdict({ state: "pending" }), "pass", "沒有條件時一律符合");

  s.setSettings({ age: "365" });
  assert.equal(s.verdict(record(100, "sub:X")), "pass");
  assert.equal(s.verdict(record(400, "sub:cc")), "fail");
  assert.equal(s.verdict(record(null, "sub:cc")), "unknown");
  assert.equal(s.verdict({ state: "pending" }), "unknown");
  assert.equal(s.verdict({ state: "failed" }), "unknown");

  s.setSettings({ subs: "en" });
  assert.equal(s.verdict(record(10, "sub:auto")), "pass");
  assert.equal(s.verdict(record(10, "sub:X")), "fail");
  assert.equal(s.verdict(record(10, "")), "unknown");

  s.setSettings({ subs: "cc", age: "180" });
  assert.equal(s.verdict(record(10, "sub:cc")), "pass");
  assert.equal(s.verdict(record(10, "sub:auto")), "fail");
  assert.equal(s.verdict(record(200, "sub:cc")), "fail");
  assert.equal(s.verdict(record(200, "")), "fail", "任一條件不符合就是不符合");
});

test("search.js 比較過的課程淡化或隱藏", () => {
  s.setSettings({});
  assert.equal(s.filterValue("pass", true), "", "預設照常顯示");
  assert.equal(s.filterValue("fail", false), "dim");

  s.setSettings({ seen: "dim" });
  assert.equal(s.filterValue("pass", true), "dim");
  assert.equal(s.filterValue("unknown", true), "dim", "不需要課程資料就能判斷");
  assert.equal(s.filterValue("pass", false), "");

  s.setSettings({ seen: "hide", mode: "dim" });
  assert.equal(s.filterValue("fail", true), "hide", "兩者都有時取隱藏");
  assert.equal(s.filterValue("fail", false), "dim");

  s.setSettings({ seen: "dim", mode: "hide" });
  assert.equal(s.filterValue("fail", true), "hide");
  s.setSettings({});
});

test("compareSnapshot 整理 API 欄位", () => {
  const data = {
    title: "React - The Complete Guide", url: "/course/react-the-complete-guide-incl-redux/", headline: "Dive in",
    image_240x135: "https://img-c.udemycdn.com/course/240x135/1362070_b9a1_2.jpg",
    visible_instructors: [{ title: "Academind" }, { title: "Maximilian" }],
    avg_rating: 4.57, avg_rating_recent: 4.56, num_reviews: 242849, num_subscribers: 1048892,
    content_length_video: 254747, num_published_lectures: 727, num_quizzes: 47, num_published_practice_tests: 1,
    instructional_level: "All Levels", locale: { simple_english_title: "English" },
    price_detail: { amount: 450, currency: "TWD", price_string: "NT$450" },
    discount: { price: { amount: 360, currency: "TWD", price_string: "NT$360" } },
    published_time: "2017-10-24T22:03:07Z", last_update_date: "2026-01-16",
    caption_languages: ["English", "Arabic [Auto]"], caption_locales: [{ locale: "en_US" }]
  };
  const snap = t.compareSnapshot(data);
  assert.equal(snap.price, "NT$360");
  assert.equal(snap.listPrice, "NT$450");
  assert.equal(snap.priceAmount, 360);
  assert.equal(snap.quizzes, 48);
  assert.deepEqual(snap.instructors, ["Academind", "Maximilian"]);
  assert.equal(snap.published, "2017-10-24");
  assert.equal(snap.captions, "sub:cc");
  assert.equal(snap.language, "English");
  // 沒有折扣時不顯示原價；可疑的網址與圖片不採用
  const plain = t.compareSnapshot({ ...data, discount: null, url: "javascript:alert(1)", image_240x135: "http://x/y.jpg", avg_rating: "4.5" });
  assert.equal(plain.price, "NT$450");
  assert.equal(plain.listPrice, "");
  assert.equal(plain.url, "");
  assert.equal(plain.image, "");
  assert.equal(plain.rating, null);
  assert.deepEqual(t.compareSnapshot({}).instructors, []);
});

test("比較清單：加入、重複、上限、移除、失敗", async () => {
  const button = () => ({ dataset: {}, textContent: "", title: "", disabled: false });
  location.pathname = "/course/x/";
  await t.addToCompare("compare-a");
  assert.ok(t.isCompared("compare-a"));
  assert.equal(store.compareList.length, 1);
  assert.equal(store.compareList[0].host, "www.udemy.com");
  await t.addToCompare("compare-a");
  assert.equal(store.compareList.length, 1, "不會重複加入");

  const b = button();
  t.renderCompareButton(b, "compare-a");
  assert.equal(b.dataset.state, "added");
  t.renderCompareButton(b, "compare-new");
  assert.equal(b.dataset.state, "idle");

  await t.addToCompare("broken");
  t.renderCompareButton(b, "broken");
  assert.equal(b.dataset.state, "failed");
  assert.ok(!t.isCompared("broken"));

  for (let i = 0; store.compareList.length < t.maxCompare; i++) await t.addToCompare(`fill-${i}`);
  t.renderCompareButton(b, "one-more");
  assert.equal(b.dataset.state, "full");
  assert.equal(b.disabled, true);
  await t.addToCompare("one-more");
  assert.equal(store.compareList.length, t.maxCompare, "超過上限不加入");

  await t.mutateCompare(() => []);
  assert.equal(t.compareList().length, 0);
  assert.ok(!t.isCompared("compare-a"));
});

test("比較過：移除後標示，重新加入後恢復「比較中」", async () => {
  const b = { dataset: {}, textContent: "", title: "", disabled: false };
  await t.mutateCompare(() => []);
  await t.addToCompare("seen-a");
  await t.addToCompare("seen-b");
  t.renderCompareButton(b, "seen-a");
  assert.equal(b.dataset.state, "added");
  assert.ok(!("seen" in b.dataset));

  await t.mutateCompare((list) => list.filter((item) => item.slug !== "seen-a"));
  assert.ok(Number.isFinite(store.compareHistory["www.udemy.com:seen-a"]), "移除時寫入紀錄");
  assert.ok(!("www.udemy.com:seen-b" in store.compareHistory), "仍在清單的課程不記錄");
  assert.ok(t.comparedAt("seen-a") !== null);
  assert.equal(t.comparedAt("seen-b"), null);
  assert.equal(t.comparedAt("never-added"), null);
  t.renderCompareButton(b, "seen-a");
  assert.equal(b.dataset.state, "idle");
  assert.equal(b.textContent, "比較過 ＋");
  assert.ok("seen" in b.dataset);
  assert.match(b.title, /從比較清單移除/);

  await t.addToCompare("seen-a");
  t.renderCompareButton(b, "seen-a");
  assert.equal(b.dataset.state, "added");
  assert.equal(b.textContent, "✓ 比較中");
  assert.ok(!("seen" in b.dataset));

  await t.mutateCompare(() => []);
  assert.ok(t.comparedAt("seen-b") !== null, "清空也算比較過");
});


test("computeTrend：真實資料的數值（react-the-complete-guide，2026-11-28 錄製的摘要）", () => {
  // 120 則平均 4.5292、低分 3.33%，整體低分 (1666+2110)/242833 = 1.55%，差距 -0.04 → 持平
  const reviews = [...Array(116).fill(4.6), 2.5, 1, 1, 1].map((rating, i) => ({ id: i, rating, created: iso(Date.now() - i * 2 * 3600_000), content: "" }));
  const avg = reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length;
  const trend = t.computeTrend(reviews, { avg_rating: 4.5700846,
    rating_distribution: [{ rating: 1, count: 1666 }, { rating: 2, count: 2110 }, { rating: 3, count: 13461 }, { rating: 4, count: 70265 }, { rating: 5, count: 155331 }] });
  assert.equal(trend.sampleSize, 120);
  assert.ok(Math.abs(trend.sampleAvg - avg) < 1e-9);
  assert.ok(Math.abs(trend.lowShareRecent - 4 / 120) < 1e-9);
  assert.ok(Math.abs(trend.lowShareOverall - 3776 / 242833) < 1e-9); // 分母是評分分布的總和，比 num_reviews 少 16
  assert.equal(trend.verdict, "stable");
});

test("loadTrend：翻頁、去除重複、404 停止、負評、下滑判斷", async () => {
  const { trend } = await t.loadTrend("trend-course");
  // 3 頁 × 12 則，第 2 頁有一則重複 → 36 則
  assert.equal(trend.sampleSize, 36);
  assert.ok(trendCalls.some((url) => url.includes("&page=4")), "有嘗試第 4 頁");
  assert.ok(!trendCalls.some((url) => url.includes("&page=5")), "404 後停止");
  assert.ok(trendCalls.every((url) => !/reviews\/\?.*page_size/.test(url)));
  // 最新 12 則：4 則 1.5 星、8 則 3.5 星；其餘 24 則 5 星
  assert.ok(Math.abs(trend.sampleAvg - (4 * 1.5 + 8 * 3.5 + 24 * 5) / 36) < 1e-9);
  assert.equal(trend.verdict, "declining");
  assert.ok(Math.abs(trend.lowShareRecent - 4 / 36) < 1e-9);
  assert.ok(Math.abs(trend.lowShareOverall - 20 / 1000) < 1e-9);
  assert.equal(trend.latestNegativeDays, 3);
  assert.equal(trend.negatives[0].content, "Outdated, uses old React", "最新的有內文負評排第一");
  assert.ok(trend.negatives.every((review) => review.content.length <= 401), "內文截斷");
  assert.ok(trend.months.length >= 2);
  assert.ok(store["trend:www.udemy.com:trend-course"], "寫入快取");

  // 第二次讀取走快取，不再呼叫 API
  const before = trendCalls.length;
  await t.loadTrend("trend-course");
  assert.equal(trendCalls.length, before);
  // force 會重新取得
  await t.loadTrend("trend-course", { force: true });
  assert.ok(trendCalls.length > before);

  // 第 1 頁就超過一年 → 只取 1 頁；評價全是 4.5 → 進步（高於總評分 4.6? 否）→ 持平以下
  const callsBefore = trendCalls.length;
  const old = (await t.loadTrend("old-course")).trend;
  const oldCalls = trendCalls.slice(callsBefore);
  assert.equal(oldCalls.filter((url) => url.includes("&page=")).length, 1, "超過一年就不再翻頁");
  assert.equal(old.verdict, "unknown", "少於 20 則不判斷");
  assert.equal(old.latestNegativeDays, null);
});

test("比較清單加入後補上評價趨勢摘要", async () => {
  await t.mutateCompare(() => []);
  await t.addToCompare("trend-course");
  const item = t.compareList().find((entry) => entry.slug === "trend-course");
  assert.ok(item.trend, "有趨勢摘要");
  assert.equal(item.trend.verdict, "declining");
  assert.equal(item.trend.negatives, undefined, "不存評價內文");
  assert.equal(item.trend.months, undefined);
  assert.ok(item.trendTime);
  await t.mutateCompare(() => []);
});

test("computeTrend：近 90 天夠多時以近 90 天判斷，避免舊高分掩蓋下滑", () => {
  // 每 3 天一則：最近 30 則（90 天內）平均 3.4，之前 90 則平均 4.7；總評分 4.52
  const reviews = Array.from({ length: 120 }, (_, n) => ({ id: n, rating: n < 30 ? [3, 4, 2, 4.5, 3.5][n % 5] : [5, 4.5, 5, 4, 5][n % 5],
    created: iso(Date.now() - (n * 3 + 1) * day), content: "" }));
  const trend = t.computeTrend(reviews, { avg_rating: 4.52, rating_distribution: [{ rating: 5, count: 100 }] });
  assert.ok(trend.delta > -0.15, "整份樣本的差距不到門檻");
  assert.equal(trend.recent90.count, 30);
  assert.equal(trend.verdict, "declining");
  assert.equal(trend.basisLabel, "近 90 天 30 則");
  // 近 90 天不足 20 則時改用整份樣本
  const sparse = t.computeTrend(reviews.slice(10).map((r, i) => ({ ...r, created: iso(Date.now() - (i * 10 + 1) * day) })), { avg_rating: 4.52 });
  assert.equal(sparse.basisLabel, `最近 ${sparse.sampleSize} 則`);
});


test("priceOf：售價、原價、免費課程", () => {
  assert.deepEqual(t.priceOf({ price_detail: { amount: 450, currency: "TWD", currency_symbol: "NT$" },
    discount: { price: { amount: 360, currency: "TWD", currency_symbol: "NT$" } } }),
    { amount: 360, list: 450, currency: "TWD", symbol: "NT$" });
  assert.deepEqual(t.priceOf({ price_detail: { amount: 450, currency: "TWD", currency_symbol: "NT$" }, discount: null }),
    { amount: 450, list: 450, currency: "TWD", symbol: "NT$" });
  assert.equal(t.priceOf({ price_detail: null, discount: null, is_paid: false, price: "Free" }), null);
  assert.equal(t.formatPrice(1299.5, "$"), "$1,299.5");
  assert.equal(t.formatPrice(null), "—");
  assert.equal(t.daysBetween("2026-02-27", "2026-03-01"), 2);
});

test("recordPrice：同價延長、變價新增、換幣別重來、價格摘要", async () => {
  const price = (amount, list = 450, currency = "TWD") => ({ amount, list, currency, symbol: "NT$" });
  const key = "price:www.udemy.com:p-course";
  delete store[key];
  await t.recordPrice("p-course", price(450), undefined, "2026-09-01");
  await t.recordPrice("p-course", price(450), undefined, "2026-09-01"); // 同一天重複
  await t.recordPrice("p-course", price(450), undefined, "2026-09-05");
  await t.recordPrice("p-course", price(310), undefined, "2026-10-02");
  await t.recordPrice("p-course", price(310), undefined, "2026-10-04");
  let history = await t.recordPrice("p-course", price(360), undefined, "2026-11-28");
  assert.deepEqual(history.segments, [
    { from: "2026-09-01", to: "2026-09-05", price: 450, list: 450, days: 2 },
    { from: "2026-10-02", to: "2026-10-04", price: 310, list: 450, days: 2 },
    { from: "2026-11-28", to: "2026-11-28", price: 360, list: 450, days: 1 }
  ]);
  let summary = t.priceSummary(history, "2026-11-28");
  assert.equal(summary.min, 310);
  assert.equal(summary.minFrom, "2026-10-02");
  assert.equal(summary.minTo, "2026-10-04");
  assert.equal(summary.max, 450);
  assert.equal(summary.trackedDays, 89);
  assert.equal(summary.changes, 2);
  assert.equal(summary.isLowest, false);
  assert.ok(Math.abs(summary.aboveMin - 50 / 310) < 1e-9);

  history = await t.recordPrice("p-course", price(300), undefined, "2026-11-29");
  assert.equal(t.priceSummary(history, "2026-11-29").isLowest, true);
  // 原價改變也算新的一段
  history = await t.recordPrice("p-course", price(300, 500), undefined, "2026-11-30");
  assert.equal(history.segments.length, 5);
  // 換幣別重新開始
  history = await t.recordPrice("p-course", price(12.99, 19.99, "USD"), undefined, "2026-12-01");
  assert.equal(history.currency, "USD");
  assert.equal(history.segments.length, 1);
  // 一直同價不算「最低價」
  const flat = t.priceSummary({ symbol: "NT$", segments: [{ from: "2026-01-01", to: "2026-03-01", price: 390, list: 390, days: 5 }] }, "2026-03-01");
  assert.equal(flat.isLowest, false);
  assert.equal(flat.aboveMin, 0);
  assert.equal(t.priceSummary(null), null);
  delete store[key];
});

test("loadCourse 自動記錄價格；免費課程不記錄", async () => {
  const paid = t.loadCourse("priced-course");
  const free = t.loadCourse("free-course");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(paid.priceChecked, true);
  assert.equal(paid.price.current, 360);
  assert.equal(paid.price.list, 450);
  assert.ok(store["price:www.udemy.com:priced-course"]);
  assert.equal(free.free, true);
  assert.equal(free.price, null);
  assert.ok(!store["price:www.udemy.com:free-course"]);
  // 舊版（沒有 price 欄位）的快取視為過期，重新取得
  store["course:www.udemy.com:priced-old"] = { time: Date.now(), date: "2024-06-01", status: "sub:cc" };
  const old = t.loadCourse("priced-old");
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.ok(fetchCalls.some((url) => url.includes("/priced-old/")));
  assert.equal(old.price.current, 360);
});

test("整理搜尋結果：拆解關鍵字", () => {
  assert.deepEqual(r.searchTerms("Docker for Beginners"), ["docker", "beginners"], "去掉虛詞");
  assert.deepEqual(r.searchTerms("the"), ["the"], "整串都是虛詞時保留");
  assert.deepEqual(r.searchTerms("C++ / C#"), ["c++", "c#"]);
  assert.deepEqual(r.searchTerms("Node.js, .NET"), ["node.js", ".net"]);
  assert.deepEqual(r.searchTerms("Ｄｏｃｋｅｒ　入門 docker"), ["docker", "入門"], "全形轉半形、去除重複");
  assert.deepEqual(r.searchTerms(""), []);
});

test("整理搜尋結果：關聯程度", () => {
  const level = (title, query, headline = "") => r.relevance({ title, headline }, r.matchers(query));
  assert.equal(level("Java Programming Masterclass", "java"), 3);
  assert.equal(level("Modern JavaScript From The Beginning", "java", "Learn JavaScript"), 0, "java 不算出現在 javascript 裡");
  assert.equal(level("Docker Containers in Depth", "container"), 3, "允許複數");
  assert.equal(level("Next.js 15 & React", "nextjs"), 3);
  assert.equal(level("NextJS Complete Guide", "next.js"), 3);
  assert.equal(level("Node.js Bootcamp", "node"), 3);
  assert.equal(level("C++ Programming", "c++"), 3);
  assert.equal(level("Python 機器學習入門", "機器學習"), 3, "中文直接比對子字串");
  assert.equal(level("Kubernetes for Developers", "docker kubernetes", "Deploy Docker apps"), 2, "關鍵字分散在標題和簡介");
  assert.equal(level("Kubernetes for Developers", "docker kubernetes", "CKA exam"), 1);
  assert.equal(level("Anything", ""), 3, "沒有關鍵字時不過濾");
});

test("整理搜尋結果：過濾與排序", () => {
  const now = Date.parse("2026-12-07T00:00:00Z");
  const course = (rank, title, extra = {}) => ({ rank, title, headline: "", published: "", updated: "", locale: "en-US",
    rating: null, reviews: null, students: null, ...extra });
  const list = [
    course(1, "Docker Mastery", { published: "2017-05-01", rating: 4.7, reviews: 50000 }),
    course(2, "AWS Certified Solutions Architect", { headline: "Pass the exam", published: "2026-06-01" }),
    course(3, "DevOps Bootcamp", { headline: "Docker, Kubernetes, Terraform", published: "2025-09-01", rating: 4.5, reviews: 200 }),
    course(4, "Docker 入門", { locale: "ja-JP" }),
    course(5, "Docker for Java Developers", { published: "2025-09-01", rating: 4.9, reviews: 5 })
  ];
  const run = (options) => r.refine(list, "docker", { level: "text", sort: "published", ...options }, now);
  const kept = (result) => result.items.filter((item) => !item.reasons.length).map((item) => item.course.rank);
  const reasonOf = (result, rank) => result.items.find((item) => item.course.rank === rank).reasons.join("；");

  const base = run({});
  assert.deepEqual(kept(base), [3, 5, 1, 4], "依發布日期新到舊；同日期依原本順序；沒有日期的排最後");
  assert.deepEqual(base.levels, [1, 0, 1, 3]);
  assert.match(reasonOf(base, 2), /標題和簡介沒有「docker」/);
  assert.deepEqual([...base.languages], [["en", 4], ["ja", 1]]);

  const titleOnly = run({ level: "title" });
  assert.deepEqual(kept(titleOnly), [5, 1, 4]);
  assert.match(reasonOf(titleOnly, 3), /標題沒有「docker」/);
  assert.deepEqual(kept(run({ level: "any" })), [2, 3, 5, 1, 4]);

  assert.deepEqual(kept(run({ exclude: "java" })), [3, 1, 4], "排除詞也用完整的詞比對");
  assert.match(reasonOf(run({ exclude: "java" }), 5), /含排除詞「java」/);
  assert.deepEqual(kept(run({ include: "kubernetes" })), [3]);
  const recent = run({ published: "1095" });
  assert.deepEqual(kept(recent), [3, 5, 4], "沒有發布日期的課程不因發布時間排除");
  assert.match(reasonOf(recent, 1), /發布超過 3 年/);
  assert.deepEqual(kept(run({ language: "ja" })), [4]);

  assert.deepEqual(kept(run({ sort: "rating" })), [1, 3, 5, 4], "評價太少的高分課程排在後面");
  assert.deepEqual(kept(run({ sort: "rank" })), [1, 3, 4, 5]);
});

test("整理搜尋結果：取得多頁、去除重複、補上發布日期", async () => {
  searchCalls.length = 0;
  publishedCalls.length = 0;
  const progress = [];
  const result = await r.fetchSearch("docker", 10, { onProgress: (value) => progress.push(value) });
  assert.equal(searchCalls.length, 3, "依 pageCount 只取到第 3 頁");
  assert.deepEqual(searchCalls.map((call) => call.variables.page).sort(), [0, 1, 2]);
  assert.ok(searchCalls.every(({ variables }) => variables.pageSize === 24 && variables.sortOrder === "RELEVANCE"
    && variables.query === "docker" && variables.context.triggerType === "USER_QUERY"));
  assert.ok(searchCalls[0].query.includes("publishedOn"));
  assert.equal(result.total, 58);
  assert.equal(result.pages, 3);
  assert.deepEqual(result.failedPages, []);
  assert.equal(result.courses.length, 57, "重複的課程只留一次");
  assert.deepEqual(result.courses.slice(23, 25).map((course) => [course.slug, course.rank]), [["docker-23", 24], ["docker-25", 26]]);
  assert.deepEqual(publishedCalls, ["docker-5"], "只替缺發布日期的課程呼叫課程 API");
  assert.equal(result.courses[5].published, "2021-06-01");
  assert.equal(result.courses[0].published, "2024-01-01");
  assert.deepEqual(result.courses[0], {
    id: "docker-0", slug: "docker-0", rank: 1, title: "Docker course 0", headline: "Learn containers",
    published: "2024-01-01", updated: "2026-03-08", locale: "en-US", level: "ALL_LEVELS",
    rating: 4.5, reviews: 100, students: 1000, seconds: 3600, instructors: ["Someone"]
  });
  assert.deepEqual(progress.at(-1), { filled: 1, missing: 1 });
  assert.ok(progress.some((value) => value.page === 3 && value.pages === 3));
});

test("整理搜尋結果：欄位改名時改用課程 API、部分頁面失敗", async () => {
  searchCalls.length = 0;
  publishedCalls.length = 0;
  const renamed = await r.fetchSearch("renamed", 1);
  assert.equal(searchCalls.length, 2, "查詢被拒後不取發布日期再試一次");
  assert.ok(!searchCalls[1].query.includes("publishedOn"));
  assert.equal(renamed.courses.length, 24);
  assert.equal(publishedCalls.length, 24);
  assert.ok(renamed.courses.every((course) => course.published === "2021-06-01"));

  const flaky = await r.fetchSearch("flaky", 3);
  assert.deepEqual(flaky.failedPages, [2], "其他頁照常顯示");
  assert.equal(flaky.courses.length, 34);

  await assert.rejects(r.fetchSearch("broken", 3), /HTTP 500/, "第 1 頁失敗時整個失敗");
});
