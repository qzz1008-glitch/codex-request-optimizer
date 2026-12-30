// Executed only by the development desktop. Never read page text or request bodies.
(() => {
  // Capture short-lived work between desktop samples. Keep only numbers and
  // fixed bucket names. No per-request entries, identifiers or event history.
  function observeWork() {
    const routes = new Map([
      ["/api/status", "status"], ["/api/session-summaries", "sessions"],
      ["/api/packets", "packets"], ["/api/tray-status", "tray"], ["/api/packet-filters", "filters"]
    ]);
    const counts = {ring_transitions: 0, bar_transitions: 0}, totals = {};
    for (const name of [...routes.values(), "details", "other", "long_tasks"]) {
      counts[name + "_count"] = counts[name + "_ms"] = counts[name + "_max_ms"] = 0;
      if (name !== "long_tasks") totals[name + "_decoded_bytes_total"] = 0;
    }
    if (typeof PerformanceObserver !== "undefined") {
      const observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          let name;
          if (entry.entryType === "longtask") name = "long_tasks";
          else if (entry.initiatorType === "fetch") {
            const url = new URL(entry.name);
            const detail = /^\/api\/packets\/[^/]+$/.test(url.pathname) && url.searchParams.get("view") !== "title";
            name = routes.get(url.pathname) || (detail ? "details" : "other");
            totals[name + "_decoded_bytes_total"] += entry.decodedBodySize || 0;
          }
          if (!name) continue;
          counts[name + "_count"]++;
          counts[name + "_ms"] += entry.duration;
          counts[name + "_max_ms"] = Math.max(counts[name + "_max_ms"], entry.duration);
        }
      });
      observer.observe({entryTypes: ["resource", "longtask"].filter(type => PerformanceObserver.supportedEntryTypes.includes(type))});
    }
    document.addEventListener("transitionrun", event => {
      if (event.propertyName === "stroke-dasharray" && event.target.matches(".session-token circle+circle")) counts.ring_transitions++;
      if (event.propertyName === "transform" && event.target.matches(".session-size-fill")) counts.bar_transitions++;
    }, true);
    let start = performance.now();
    return () => {
      const now = performance.now(), result = {...totals, page_age_ms: Math.round(now), interval_ms: Math.round(now - start)};
      start = now;
      for (const key in counts) {
        result[key] = Math.round(counts[key]);
        counts[key] = 0;
      }
      return result;
    };
  }
  globalThis.inspectorMemoryMetrics ??= observeWork();
  const page = {
    ...globalThis.inspectorMemoryMetrics(),
    hidden: document.hidden,
    elements: document.getElementsByTagName("*").length,
    images: document.images.length,
    animations: document.getAnimations().filter(a => a.playState === "running").length,
    dialogs: document.querySelectorAll("dialog[open]").length
  };
  if (typeof workspaceView === "undefined" || typeof state === "undefined") return page;
  return {
    ...page, view: workspaceView, tab: workspaceView === "records" ? state.tab : null,
    packet_rows: document.getElementById("packet-rows")?.childElementCount,
    session_rows: document.querySelectorAll("#session-list .session-items > .session-row").length,
    list_reads: state.listRequest, detail_reads: state.detailRequest, token_cache: listTokenCache.size,
    body_nodes: requestBodyView?.nodes?.size || 0, input_labels: state.detail?.input_items?.length || 0,
    active_requests: state.status?.relay_active_requests ?? state.status?.active_requests,
    timers: document.querySelectorAll("#request-duration-value[data-pending-request], #overflow-round-clock").length
  };
})()
