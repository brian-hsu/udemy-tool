(() => {
  const dateSelector = [
    '[data-purpose="lead-course-last-update"]',
    '[data-purpose="last-update-date"]',
    '[class*="last-updated--"]',
    '[class$="__last-updated"]',
    '[class*="__last-updated "]'
  ].join(", ");
  const languageSelector = '[data-purpose="course-language"], [data-purpose="lead-course-locale"], [data-purpose="lead-course-language"], .clp-lead__locale';
  const captionSelector = '[data-purpose*="caption"], [class*="clp-lead__caption"], [class*="caption-languages"]';
  const learningCaptionSelector = `${captionSelector}, [data-purpose*="subtitle"], [data-caption-languages], [class*="--captions"], [class*="__captions"], [class*="--subtitles"], [class*="__subtitles"]`;
  const captionIconSelector = 'use[href*="caption"], use[xlink\\:href*="caption"], svg[aria-label*="caption" i], svg[aria-label*="字幕"]';
  const playerContainerSelector = '[data-purpose="video-player-container"], [class*="video-player--container--"]';
  const { autoCaption, parseDate, ageDisplay, isEnglish, englishCaptionStatus, courseSlug, loadCourse, subscribe,
    createCompareButton, renderCompareButton, createTrendButton, createPriceButton } = UCT;
  const dateLabel = /^(?:last updated|(?:最近|上次|最後|最后)更新(?:日期|時間|时间|於|于)?|最終更新日?|최근 업데이트|última (?:actualización|atualização)|dernière mise à jour|zuletzt aktualisiert|ultimo aggiornamento)\s*[:：]?\s*(?=\d)/i;
  const moreLanguages = /\bmore\b|另外\s*\d|其他\s*\d|還有\s*\d|还有\s*\d|\d+\s*(?:種|种|個|个)(?:語言|语言|字幕)?|\+\s*\d/i;
  const updateGapMs = 250; // 兩次更新之間的最短間隔
  const heartbeatMs = 2000; // 沒有 DOM 變動時的保底檢查間隔
  const captionGuessDelayMs = 2500; // 頁面載入多久後，才推測沒有字幕（sub:?）
  const routeLeadMs = 600; // 換頁前不久送出的請求，仍算新頁面的資源
  const sourceSwitchLeadMs = 1200; // 同一頁切換影片來源時，往回採計資源的時間
  const scanBackoffMinMs = 1000; // 找不到日期列時，全範圍掃描的最短重試間隔
  const scanBackoffMaxMs = 8000; // 全範圍掃描的最長重試間隔
  const maxLessons = 30;
  const maxMediaEntries = 60;
  const sourceName = { api: "資料來源：Udemy API", page: "資料來源：頁面內容" };
  const initialMetadata = new WeakMap();
  let courseMetadata = {};
  const lessons = new Map();
  let path = location.pathname;
  let routeStarted = performance.now();
  let dateRow;
  let dateDetails;
  let compareButton;
  let trendButton;
  let priceButton;
  let dateAge;
  let badge;
  let mediaPanel;
  let currentVideo;
  let currentSource;
  let mediaStarted = 0;
  let lastPlaybackRoute = "";
  let lastMedia = [];
  let scheduled = false;
  let lastUpdate = -Infinity;
  let scanScope;
  let scanRetryAt = 0;
  let scanBackoff = scanBackoffMinMs;
  let anchorCache = {};
  const watchedTrackLists = new WeakSet();

  function learningOverviewScope() {
    if (location.hash && location.hash !== "#overview") return null;
    const tab = [...document.querySelectorAll('[role="tab"]')].find((node) =>
      node.getClientRects().length && /^(?:overview|總覽|总览|概覽|概览)$/i.test(node.textContent.trim()));
    if (tab?.getAttribute("aria-selected") === "false") return null;
    const panelId = tab?.getAttribute("aria-controls");
    return (panelId && document.getElementById(panelId))
      || document.querySelector('[data-purpose="course-overview"], [data-purpose="overview-tab-content"], #overview')
      || document.querySelector('main, [role="main"]') || document;
  }

  function findDateRow(scope) {
    const direct = [...(scope ?? document).querySelectorAll(dateSelector)].find((node) =>
      node.getClientRects().length && parseDate(node.textContent));
    if (direct) return direct;

    if (!scope) {
      const heading = document.querySelector('h1[data-purpose="lead-title"], main h1, h1');
      // 從父元素開始找：標題自己的 class 也含 course-lede-module，直接 closest 會停在標題上。
      scope = heading?.parentElement?.closest('[class*="course-lede-module"], [class*="clp-lead"], [data-purpose="lead"], header')
        ?? document.querySelector('main, [role="main"]');
    }
    if (!scope) return null;

    // 全範圍掃描比較耗時；找不到時逐步拉長重試間隔，換範圍或換頁時重設。
    const now = performance.now();
    if (scope !== scanScope) {
      scanScope = scope;
      scanBackoff = scanBackoffMinMs;
      scanRetryAt = 0;
    }
    if (now < scanRetryAt) return null;

    const isDate = (node) => {
      const text = node.textContent.trim();
      return text.length < 80 && dateLabel.test(text) && node.getClientRects().length && parseDate(text);
    };
    // 只從含有四位數年份的文字節點往上找，取最小的符合元素，不必檢查每個 div。
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      if (!/\d{4}/.test(walker.currentNode.nodeValue)) continue;
      for (let node = walker.currentNode.parentElement, depth = 0; node && depth < 4; node = node.parentElement, depth++) {
        if (node.matches("div, span, time, p") && isDate(node)) {
          scanBackoff = scanBackoffMinMs;
          return node;
        }
        if (node === scope) break;
      }
    }
    scanRetryAt = now + scanBackoff;
    scanBackoff = Math.min(scanBackoff * 2, scanBackoffMaxMs);
    return null;
  }

  function embeddedCourseDate(visibleDate) {
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      if (!initialMetadata.has(script)) {
        const dates = [];
        try {
          const json = JSON.parse(script.textContent);
          const nodes = (Array.isArray(json) ? json : [json]).flatMap((node) => [node, ...(node?.["@graph"] ?? [])]);
          for (const node of nodes) {
            if ([node?.["@type"]].flat().includes("Course")) dates.push(parseDate(node.dateModified));
          }
        } catch {
          // Some landing pages only expose the month in the visible header.
        }
        initialMetadata.set(script, dates);
      }
      const exact = initialMetadata.get(script).find((date) =>
        date?.day && date.year === visibleDate.year && date.month === visibleDate.month);
      if (exact) return exact;
    }
    return null;
  }

  function captionText(node) {
    const text = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const fragments = [];
    while (text.nextNode()) fragments.push(text.currentNode.nodeValue);
    return fragments.join(" ").trim();
  }

  function adjacentLearningCaptions(row, scope) {
    for (let node = row; node && node !== scope && node !== document.body; node = node.parentElement) {
      const next = node.nextElementSibling;
      if (!next?.getClientRects().length) continue;
      const named = [next, ...next.querySelectorAll(learningCaptionSelector)].find((candidate) =>
        candidate.matches(learningCaptionSelector) && (captionText(candidate) || candidate.hasAttribute("data-caption-languages")));
      if (named) return named;

      const icon = next.querySelector(captionIconSelector)?.closest("svg");
      const iconRow = icon?.parentElement;
      if (iconRow && iconRow !== next && captionText(iconRow)) return iconRow;

      if (autoCaption.test(next.textContent)) {
        const list = [next, ...next.querySelectorAll("div, span, p")].findLast((candidate) => {
          const value = captionText(candidate);
          return autoCaption.test(value) && /[,，、]\s*[\p{L}]/u.test(value);
        });
        if (list) return list;
      }
      if (iconRow && captionText(iconRow)) return iconRow;
    }
    return null;
  }

  function courseCaptionBadge(row, scope) {
    const group = row.closest('[class*="__last-updated-languages-container"], [class*="clp-lead"], [data-purpose="lead"], header')
      ?? row.parentElement?.parentElement;
    const language = group?.querySelector(languageSelector) ?? (scope ?? document).querySelector(languageSelector);
    const selector = scope ? learningCaptionSelector : captionSelector;
    const captionNodes = new Set(group ? [...group.querySelectorAll(selector)].filter((node) => !node.closest(dateSelector)) : []);
    if (scope) {
      const captions = adjacentLearningCaptions(row, scope);
      if (captions) captionNodes.add(captions);
    }
    if (language?.nextElementSibling?.matches('.clp-lead__element-item, [data-purpose="lead-course-caption"]')) {
      captionNodes.add(language.nextElementSibling);
    }

    const labels = new Set();
    const details = new Set();
    for (const node of captionNodes) {
      if (node === language || node.contains(language)) continue;
      labels.add(captionText(node));
      for (const child of [node, ...node.querySelectorAll("[title], [aria-label], [data-caption-languages], [aria-describedby], [aria-controls]")]) {
        for (const attr of ["title", "aria-label", "data-caption-languages"]) {
          details.add(child.getAttribute(attr));
        }
        for (const attr of ["aria-describedby", "aria-controls"]) {
          for (const id of (child.getAttribute(attr) ?? "").split(/\s+/)) {
            const target = id && document.getElementById(id);
            if (target) details.add(captionText(target));
          }
        }
      }
    }

    const metadata = Array.isArray(courseMetadata.captions) ? courseMetadata.captions.map((caption) => {
      if (typeof caption === "string") return caption;
      const label = caption?.label ?? "";
      if (isEnglish(caption?.language) && !isEnglish(label)) {
        return `${caption.language} ${label.match(autoCaption)?.[0] ?? ""}`.trim();
      }
      return label || caption?.language || "";
    }) : null;
    const descriptions = [...labels, ...details].filter(Boolean);
    const explicitlyMissing = descriptions.some((value) => /no (?:english )?(?:subtitles|captions)|(?:無|没有|沒有)(?:可用)?(?:英文|英语|英語)?字幕/i.test(value));
    if (explicitlyMissing) return "sub:X";
    const status = englishCaptionStatus(labels) || englishCaptionStatus([...details].filter(Boolean))
      || englishCaptionStatus(metadata ?? []);
    if (status) return status;
    if (metadata?.every((value) => typeof value === "string" && value.trim() && !moreLanguages.test(value))) return "sub:X";
    if (descriptions.some((value) => moreLanguages.test(value))) return "";
    if (descriptions.some((value) => /[\p{L}]/u.test(value) && !/^(?:subtitles?|captions?|closed captions?|字幕)$/i.test(value))) return "sub:X";

    const hasCaptionNotice = (scope ?? document).querySelector('[data-purpose*="caption"], [aria-label*="Closed captions" i]');
    const hasGenericCaptionBenefit = [...document.querySelectorAll('main li, [data-purpose="course-includes"] li')]
      .some((node) => /^(?:closed captions|隱藏(?:式)?字幕|隐藏(?:式)?字幕)$/i.test(node.textContent.trim()));
    // 頁面完全沒有列出字幕語言：只能推測沒有英文字幕，用 sub:? 和確定的 sub:X 區分。
    if (!captionNodes.size && language?.textContent.trim() && !hasCaptionNotice && !hasGenericCaptionBenefit
        && document.readyState === "complete" && performance.now() - routeStarted > captionGuessDelayMs) return "sub:?";
    return "";
  }

  function updateOverview(scope) {
    if (!dateRow?.isConnected || !dateRow.getClientRects().length || (scope && !scope.contains(dateRow))) {
      clearOverview();
      dateRow = findDateRow(scope);
    }
    if (!dateRow) return;

    const shown = parseDate(dateRow.textContent.replace(dateDetails?.textContent.trim() ?? "", ""));
    if (!shown) {
      clearOverview();
      return;
    }

    const suppliedDate = parseDate(dateRow.querySelector("time[datetime]")?.dateTime
      ?? dateRow.getAttribute("datetime") ?? courseMetadata.date);
    const api = loadCourse(courseSlug(), { priority: true });
    const apiDone = api?.state === "done";
    let date;
    let source = "page";
    if (apiDone && api.date?.day) {
      // API 的日期精確到日，以它為準。
      date = api.date;
      source = "api";
    } else {
      const exact = suppliedDate?.day && suppliedDate.year === shown.year && suppliedDate.month === shown.month
        ? suppliedDate : embeddedCourseDate(shown);
      date = shown.day ? shown : exact ?? shown;
    }
    const age = ageDisplay(date);
    const label = age?.label ?? "";
    // API 還在載入時先不顯示標記，避免先出現畫面推測的結果再跳動。
    const status = apiDone && api.status ? api.status
      : api?.state === "pending" ? "" : courseCaptionBadge(dateRow, scope);
    const statusSource = apiDone && api.status ? "api" : "page";

    if (!dateRow.contains(dateDetails)) {
      const dateText = [...dateRow.children].find((child) => child.matches("span") && parseDate(child.textContent));
      dateDetails = document.createElement("span");
      dateAge = document.createElement("span");
      dateAge.className = "uct-age";
      badge = document.createElement("span");
      badge.className = "uct-badge";
      compareButton = createCompareButton();
      trendButton = createTrendButton();
      priceButton = createPriceButton();
      dateDetails.append(dateAge, " ", badge, " ", compareButton, " ", trendButton, " ", priceButton);
      (dateText ?? dateRow).append(dateDetails);
    }
    if (dateAge.textContent !== label) dateAge.textContent = label;
    dateAge.dataset.ageBand = age?.band ?? "";
    dateAge.dataset.source = source;
    dateAge.title = date.day ? `更新日期 ${date.year}/${date.month}/${date.day}（${sourceName[source]}）` : `只知道年月（${sourceName[source]}）`;
    if (badge.textContent !== status) badge.textContent = status;
    badge.hidden = !status;
    badge.classList.toggle("uct-missing", status === "sub:X");
    badge.classList.toggle("uct-auto", status === "sub:auto");
    badge.classList.toggle("uct-guess", status === "sub:?");
    const meaning = {
      "sub:cc": "有非自動英文字幕",
      "sub:auto": "英文字幕標示為自動",
      "sub:X": "沒有英文字幕",
      "sub:?": "推測沒有英文字幕：頁面沒有列出字幕語言，請自行確認"
    }[status];
    badge.dataset.source = statusSource;
    badge.title = meaning ? `${meaning}（${sourceName[statusSource]}）` : "";
    renderCompareButton(compareButton, courseSlug());
    trendButton.dataset.slug = priceButton.dataset.slug = courseSlug();
  }

  function clearOverview() {
    dateDetails?.remove();
    dateRow = dateDetails = dateAge = badge = compareButton = trendButton = priceButton = null;
  }

  // 從網址取出檔名。page-media.js 另有一份 fileName()，負責 API 欄位裡的純檔名字串。
  function urlFileName(value) {
    if (!value || /^(blob|data):/i.test(value)) return "";
    try {
      const name = new URL(value, location.href).pathname.split("/").pop();
      try {
        return decodeURIComponent(name);
      } catch {
        return name;
      }
    } catch {
      return "";
    }
  }

  function rememberResources(entries) {
    for (const entry of entries) {
      const name = urlFileName(entry.name);
      if (/\.(?:m3u8|mpd|mp4|webm|m4v|vtt|srt|ttml)(?:$|;)/i.test(name)) {
        lastMedia.push({ name, time: entry.startTime });
      }
    }
    if (lastMedia.length > maxMediaEntries) lastMedia = lastMedia.slice(-maxMediaEntries);
  }

  new PerformanceObserver((list) => rememberResources(list.getEntries()))
    .observe({ type: "resource", buffered: true });

  function findVideo() {
    let largest = 0;
    let selected;
    for (const video of document.querySelectorAll("video")) {
      const rect = video.getBoundingClientRect();
      const area = rect.width * rect.height;
      if (area <= largest || getComputedStyle(video).visibility === "hidden" || video.closest("[hidden], [aria-hidden=true]")) continue;
      largest = area;
      selected = video;
    }
    return selected;
  }

  function languageCode(value) {
    return String(value ?? "").trim().replace(/_/g, "-");
  }

  function isEnglishCaption(caption) {
    return isEnglish(caption?.language) || isEnglish(caption?.label);
  }

  function playerNames(video, media, lesson) {
    const isCaptionTrack = (track) => /^(captions|subtitles)$/i.test(track.kind);
    const trackElements = [...video.querySelectorAll("track")].filter(isCaptionTrack);
    const textTracks = [...(video.textTracks ?? [])].filter(isCaptionTrack);
    const captions = lesson?.captions ?? [];
    const selected = textTracks.find((track) => track.mode === "showing");
    const englishMetadata = captions.find(isEnglishCaption);
    // 沒有開字幕時，只用英文字幕判斷狀態，避免把其他語言誤標成 sub:cc。
    const displayTrack = selected ?? textTracks.find(isEnglishCaption);
    const displayLabel = displayTrack?.label.replace(autoCaption, "").trim();
    const displayLanguage = languageCode(displayTrack?.language).toLowerCase();
    const displayMetadata = displayTrack
      ? captions.find((track) => track.label && track.label === displayTrack.label)
        ?? captions.find((track) => displayLabel && track.label?.replace(autoCaption, "").trim() === displayLabel)
        ?? captions.find((track) => displayLanguage && languageCode(track.language).toLowerCase() === displayLanguage)
      : englishMetadata;
    const displayElement = trackElements.find((track) => track.track === displayTrack);
    const fallbackElement = trackElements.find((track) => track.default) ?? trackElements[0];
    const loadedCaption = media.findLast(({ name }) => /\.(?:vtt|srt|ttml)$/i.test(name));
    const shownName = selected ? urlFileName(displayElement?.getAttribute("src")) || displayMetadata?.name : "";
    const captionName = shownName || loadedCaption?.name || urlFileName(displayElement?.getAttribute("src"))
      || displayMetadata?.name || urlFileName(fallbackElement?.getAttribute("src")) || captions[0]?.name || "";

    let captionStatus = "";
    let noCaptions = false;
    if (displayTrack || displayMetadata) {
      const auto = autoCaption.test(displayTrack?.label ?? "") || autoCaption.test(displayMetadata?.label ?? "");
      if (isEnglishCaption(displayTrack) || isEnglishCaption(displayMetadata)) {
        captionStatus = auto ? "sub:auto" : "sub:cc";
      } else {
        const language = languageCode(displayTrack?.language || displayMetadata?.language)
          || (displayTrack?.label || displayMetadata?.label || "").replace(autoCaption, "").trim() || "非英文";
        captionStatus = `${language} · ${auto ? "自動" : "人工"}`;
      }
    } else if (captions.length) {
      // 課堂資料列出了字幕，但沒有任何英文字幕。
      captionStatus = "無英文字幕（sub:X）";
    } else if (!captionName && lesson?.captions?.length === 0) {
      noCaptions = true;
    }
    const stream = media.findLast(({ name }) => /\.(?:m3u8|mpd|mp4|webm|m4v)$/i.test(name));
    const videoName = lesson?.video || urlFileName(currentSource) || stream?.name;
    return { captionName, captionStatus, noCaptions, videoName };
  }

  function playerAnchor(video) {
    let player = video.closest(playerContainerSelector) ?? video.closest('[data-purpose="video-player"]') ?? video;
    for (let parent = player.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const bounds = player.getBoundingClientRect();
      const rect = parent.getBoundingClientRect();
      if (Math.abs(rect.left - bounds.left) > 1 || Math.abs(rect.right - bounds.right) > 1) break;

      const fillsParent = Math.abs(rect.top - bounds.top) <= 1 && Math.abs(rect.bottom - bounds.bottom) <= 1;
      const position = getComputedStyle(player).position;
      const overflow = getComputedStyle(parent).overflowY;
      const clipsPlayer = parent.childElementCount === 1 && (overflow === "hidden" || overflow === "clip");
      if (!fillsParent && position !== "absolute" && position !== "fixed" && !clipsPlayer) break;
      player = parent;
    }
    return player;
  }

  // playerAnchor 每一層都要計算樣式；影片元素和尺寸沒變時沿用上次結果。
  function cachedPlayerAnchor(video) {
    const { width, height } = video.getBoundingClientRect();
    if (anchorCache.video !== video || anchorCache.width !== width || anchorCache.height !== height
        || !anchorCache.anchor?.isConnected) {
      anchorCache = { video, width, height, anchor: playerAnchor(video) };
    }
    return anchorCache.anchor;
  }

  function updateMediaPanel(video, { videoName, captionName, captionStatus, noCaptions }) {
    if (!mediaPanel) {
      mediaPanel = document.createElement("div");
      mediaPanel.className = "uct-media-panel";
      mediaPanel.append(document.createElement("div"), document.createElement("div"));
    }

    const [movie, caption] = mediaPanel.children;
    const videoText = `影片：${videoName || "檔名未公開"}`;
    const captionText = noCaptions ? "字幕：無字幕（sub:X）"
      : `字幕：${captionName || "檔名未公開"}${captionStatus ? ` · ${captionStatus}` : ""}`;
    if (movie.textContent !== videoText) movie.textContent = movie.title = videoText;
    if (caption.textContent !== captionText) caption.textContent = captionText;
    caption.title = captionStatus === "sub:auto" ? `${captionText}（自動字幕）` : captionText;

    const anchor = cachedPlayerAnchor(video);
    if (mediaPanel.nextElementSibling !== anchor) anchor.before(mediaPanel);
  }

  function updatePlayer() {
    const video = findVideo();
    if (!video) {
      mediaPanel?.remove();
      currentVideo = currentSource = null;
      return;
    }

    const lessonId = path.match(/\/lecture\/(\d+)(?:\/|$)/)?.[1];
    const source = video.currentSrc || video.getAttribute("src") || video.querySelector("source")?.getAttribute("src");
    // 切換字幕只會改變 textTracks，不一定會改動 DOM，所以另外監聽。
    if (video.textTracks && !watchedTrackLists.has(video.textTracks)) {
      watchedTrackLists.add(video.textTracks);
      video.textTracks.addEventListener("change", schedule);
      video.textTracks.addEventListener("addtrack", schedule);
    }
    if (currentVideo !== video || currentSource !== source) {
      if (currentVideo && currentSource && source && lastPlaybackRoute === path) mediaStarted = performance.now() - sourceSwitchLeadMs;
      currentVideo = video;
      currentSource = source;
      lastPlaybackRoute = path;
    }
    if (document.fullscreenElement?.contains(video)) {
      mediaPanel?.remove();
      return;
    }

    const media = lastMedia.filter((entry) => entry.time >= Math.max(routeStarted, mediaStarted));
    updateMediaPanel(video, playerNames(video, media, lessons.get(lessonId)));
  }

  function syncRoute() {
    if (path !== location.pathname) {
      path = location.pathname;
      routeStarted = performance.now() - routeLeadMs;
      courseMetadata = {};
      clearOverview();
      scanScope = null;
      currentVideo = currentSource = null;
      mediaStarted = 0;
    }
  }

  function update() {
    scheduled = false;
    lastUpdate = performance.now();
    syncRoute();
    const scope = path.includes("/learn/") ? learningOverviewScope() : undefined;
    if (scope === null) clearOverview();
    else {
      loadCourse(courseSlug(), { priority: true }); // 換頁後立刻開始請求，不必等到找到日期列
      updateOverview(scope);
    }
    updatePlayer();
  }

  // 合併短時間內的多次觸發：最多每 updateGapMs 更新一次，並對齊下一個畫面。
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    const wait = lastUpdate + updateGapMs - performance.now();
    if (wait > 0) setTimeout(() => requestAnimationFrame(update), wait);
    else requestAnimationFrame(update);
  }

  document.addEventListener("udemy-course-analysis:metadata", (event) => {
    try {
      const record = JSON.parse(event.detail);
      syncRoute();
      if (record.type === "lecture" && /^\d+$/.test(record.id) && (record.captions == null || Array.isArray(record.captions))) {
        const previous = lessons.get(record.id);
        lessons.set(record.id, {
          video: record.video || previous?.video,
          captions: record.captions ?? previous?.captions
        });
        if (lessons.size > maxLessons) lessons.delete(lessons.keys().next().value);
      }
      if (record.type === "course" && record.path === location.pathname) {
        courseMetadata = {
          date: record.date || courseMetadata.date,
          captions: record.captions ?? courseMetadata.captions
        };
      }
      schedule();
    } catch {
      // Metadata is optional for both page types.
    }
  });

  subscribe(schedule); // API 或快取資料到齊時重新整理
  document.addEventListener("fullscreenchange", schedule);
  window.addEventListener("hashchange", schedule);
  document.addEventListener("loadedmetadata", schedule, true);
  document.addEventListener("playing", schedule, true);
  document.addEventListener("DOMContentLoaded", schedule, { once: true });
  // Udemy 是單頁應用，換頁和載入內容都會改動 DOM；只觀察節點增減，不觀察屬性，避免自己的更新觸發迴圈。
  new MutationObserver(schedule).observe(document, { childList: true, subtree: true });
  // 保底檢查：處理沒有 DOM 變動、但需要隨時間重新判斷的情況（例如 sub:? 的等待時間）。
  setInterval(schedule, heartbeatMs);
  schedule();
})();
