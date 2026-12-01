// Runs on the JobPilot web app. Passes messages between the page and the extension.
// The page talks to us with window.postMessage({source: "jobpilot-app", ...}); we answer with source "jobpilot-ext".

(() => {
  const send = (msg) => window.postMessage({ source: "jobpilot-ext", ...msg }, location.origin);
  const hello = () => chrome.runtime.sendMessage({ type: "status" }).then((st) => send({ type: "hello", ...st })).catch(() => {});

  window.addEventListener("message", async (ev) => {
    if (ev.source !== window || ev.origin !== location.origin) return;
    const m = ev.data;
    if (!m || m.source !== "jobpilot-app") return;
    try {
      if (m.type === "ping") hello();
      else if (m.type === "start") send({ type: "started", ...(await chrome.runtime.sendMessage({ type: "start", queue: m.queue, profile: m.profile, answers: m.answers, ai: m.ai })) });
      else if (m.type === "pull") send({ type: "results", ...(await chrome.runtime.sendMessage({ type: "pull" })) });
      else if (m.type === "ack") await chrome.runtime.sendMessage({ type: "ack", appIds: m.appIds });
      else if (m.type === "stop") await chrome.runtime.sendMessage({ type: "stop" });
    } catch (e) {
      send({ type: "error", message: String(e?.message || e) });
    }
  });

  chrome.runtime.onMessage.addListener((m) => { if (m.type === "results") send({ type: "results", results: m.results }); });

  // Announce ourselves once the page is ready.
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", hello); else hello();
})();
