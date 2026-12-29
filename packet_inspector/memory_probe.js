// Executed only by the development desktop. Never read page text or request bodies.
(() => {
  const page = {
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
    session_rows: document.getElementById("session-list")?.childElementCount,
    list_reads: state.listRequest, detail_reads: state.detailRequest, token_cache: listTokenCache.size,
    body_nodes: requestBodyView?.nodes?.size || 0, input_labels: state.detail?.input_items?.length || 0,
    active_requests: state.status?.relay_active_requests ?? state.status?.active_requests,
    timers: document.querySelectorAll("[data-running-request]").length
  };
})()
