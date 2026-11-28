(() => {
  const eventName = "udemy-course-analysis:metadata";

  function requestInfo(url) {
    try {
      const target = new URL(url, location.href);
      if (target.origin !== location.origin) return null;
      const lesson = target.pathname.match(/^\/api-2\.0\/.+\/lectures\/(\d+)\/?$/);
      if (lesson) return { type: "lecture", id: lesson[1] };
      if ((/^\/api-2\.0\/course-landing-components(?:\/|$)/.test(target.pathname)
          || /^\/api-2\.0\/courses\/[^/]+\/?$/.test(target.pathname))
          && !location.pathname.includes("/learn/")) return { type: "course" };
    } catch {
      return null;
    }
    return null;
  }

  function fileName(value) {
    if (typeof value !== "string" || !value.trim() || /^(blob|data):/i.test(value)) return "";
    const name = value.split(/[?#]/, 1)[0].split(/[/\\]/).pop();
    try {
      return decodeURIComponent(name);
    } catch {
      return name;
    }
  }

  function captionDetails(caption) {
    if (typeof caption === "string") return { label: caption };
    return {
      language: caption?.locale_id ?? caption?.locale?.locale ?? caption?.language ?? "",
      label: caption?.video_label || caption?.label || caption?.title || caption?.locale?.title || ""
    };
  }

  function lectureMetadata(data) {
    const asset = data?.asset ?? data?.lecture?.asset ?? data;
    if (!asset || typeof asset !== "object") return null;
    const captions = Array.isArray(asset.captions) ? asset.captions.flatMap((caption) => {
      const details = captionDetails(caption);
      const name = fileName(caption?.filename || caption?.file_name || caption?.url || caption?.src);
      return name || details.language || details.label ? [{ ...details, name }] : [];
    }) : undefined;
    return {
      video: fileName(asset.filename ?? asset.file_name),
      captions: captions?.length || asset.captions?.length === 0 ? captions : undefined
    };
  }

  function courseMetadata(data) {
    const parts = [data?.course, data?.data?.course, data?.data, data, data?.caption, data?.captions,
      data?.caption_languages, data?.components?.caption, data?.components?.captions,
      data?.components?.caption_languages, data?.components?.incentives, data?.incentives];
    const metadata = {};
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      metadata.date ||= part.last_update_date ?? part.lastUpdateDate ?? part.dateModified;
      const captions = part.caption_languages ?? part.captionLanguages ?? part.captions;
      if (Array.isArray(captions) && !metadata.captions) {
        metadata.captions = captions.map(captionDetails);
      }
    }
    return metadata;
  }

  function publish(request, data) {
    const metadata = request.type === "lecture" ? lectureMetadata(data) : courseMetadata(data);
    if (!metadata || (!metadata.video && !metadata.captions && !metadata.date)) return;
    document.dispatchEvent(new CustomEvent(eventName, {
      detail: JSON.stringify({ ...request, ...metadata })
    }));
  }

  const originalFetch = window.fetch;
  window.fetch = function (...args) {
    const request = requestInfo(args[0]?.url ?? args[0]);
    const result = Reflect.apply(originalFetch, this, args);
    if (request) {
      request.path = location.pathname;
      result.then((response) => {
        if (response.ok && response.headers.get("content-type")?.includes("json")) {
          return response.clone().json().then((data) => publish(request, data));
        }
      }).catch(() => {});
    }
    return result;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  const requests = new WeakMap();

  XMLHttpRequest.prototype.open = function (...args) {
    const result = Reflect.apply(originalOpen, this, args);
    const request = requestInfo(args[1]);
    if (request) {
      request.path = location.pathname;
      requests.set(this, request);
    } else {
      requests.delete(this);
    }
    return result;
  };

  XMLHttpRequest.prototype.send = function (...args) {
    const request = requests.get(this);
    if (request) {
      this.addEventListener("loadend", () => {
        if (this.status < 200 || this.status >= 300) return;
        try {
          if (this.responseType === "json") publish(request, this.response);
          else if (!this.responseType || this.responseType === "text") {
            publish(request, JSON.parse(this.responseText));
          }
        } catch {
          // An unreadable response leaves the DOM-based display available.
        }
      }, { once: true });
    }
    return Reflect.apply(originalSend, this, args);
  };
})();
