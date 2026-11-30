// Shared UI pieces: score rings, chips, links, Markdown, empty states, the AI activity panel.

import { esc, html, raw, safeUrl } from "./util.js";

export const label = (s) => String(s || "").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

export function ring(v, size = 44, title = "") {
  if (v === null || v === undefined) return html`<span class="ring none" style="--s:${size}px" title="${title || "Not scored yet"}">–</span>`;
  const n = Math.max(0, Math.min(100, Math.round(v)));
  const cls = n >= 70 ? "hi" : n >= 45 ? "mid" : "lo";
  return html`<span class="ring ${cls}" style="--s:${size}px;--p:${n}" title="${title}">${n}</span>`;
}

export const chips = (items, cls = "") => (items || []).map((t) => html`<span class="chip ${cls}">${t}</span>`);
export const statusPill = (s) => html`<span class="status st-${s}">${label(s)}</span>`;
export const ext = (url, text, cls = "") => html`<a class="${cls}" href="${safeUrl(url)}" target="_blank" rel="noopener noreferrer">${text}</a>`;

export function empty(icon, title, body, action = "") {
  return html`<div class="empty"><div class="empty-icon">${icon}</div><h3>${title}</h3><p>${body}</p>${action}</div>`;
}

/** Tiny, safe Markdown: headings, **bold**, *italic*, `code`, bullet/numbered lists, paragraphs. */
export function md(text) {
  const inline = (s) => esc(s)
    .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^*])\*(?!\s)(.+?)\*(?!\*)/g, "$1<i>$2</i>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
  const out = [];
  let list = null;
  const close = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of String(text || "").split(/\r?\n/)) {
    const t = line.trim();
    let m;
    if (!t) { close(); continue; }
    if ((m = t.match(/^(#{1,4})\s+(.*)$/))) { close(); out.push(`<h4>${inline(m[2])}</h4>`); continue; }
    if ((m = t.match(/^[-*•]\s+(.*)$/))) { if (list !== "ul") { close(); out.push("<ul>"); list = "ul"; } out.push(`<li>${inline(m[1])}</li>`); continue; }
    if ((m = t.match(/^\d+[.)]\s+(.*)$/))) { if (list !== "ol") { close(); out.push("<ol>"); list = "ol"; } out.push(`<li>${inline(m[1])}</li>`); continue; }
    close();
    out.push(`<p>${inline(t)}</p>`);
  }
  close();
  return raw(out.join(""));
}

/** Highlight JD keywords inside already-escaped text. */
export function highlight(text, terms) {
  let s = esc(text);
  const list = [...new Set((terms || []).filter((t) => t && t.length > 1))].sort((a, b) => b.length - a.length).slice(0, 40);
  if (!list.length) return raw(s);
  const re = new RegExp(`(?<![A-Za-z0-9])(${list.map((t) => esc(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![A-Za-z0-9])`, "gi");
  return raw(s.replace(re, "<mark>$1</mark>"));
}

// ---- AI activity panel ------------------------------------------------------------
// A floating card that shows what the AI is doing right now, including its live thoughts.

const panel = { el: null, tasks: new Map(), seq: 0 };

function ensurePanel() {
  if (panel.el) return panel.el;
  panel.el = document.createElement("aside");
  panel.el.id = "activity";
  panel.el.setAttribute("aria-live", "polite");
  document.body.appendChild(panel.el);
  panel.el.addEventListener("click", (ev) => {
    const b = ev.target.closest("[data-act]");
    if (!b) return;
    const t = panel.tasks.get(Number(b.dataset.id));
    if (b.dataset.act === "close") { panel.tasks.delete(Number(b.dataset.id)); paint(); }
    if (b.dataset.act === "cancel") t?.abort?.abort();
    if (b.dataset.act === "go" && t?.link) { location.hash = t.link; panel.tasks.delete(t.id); paint(); }
  });
  return panel.el;
}

function paint() {
  const el = ensurePanel();
  const tasks = [...panel.tasks.values()].slice(-3);
  el.hidden = !tasks.length;
  el.innerHTML = tasks.map((t) => html`<div class="act ${t.state}">
    <div class="act-head">
      <span class="act-icon">${t.state === "running" ? raw('<span class="spinner"></span>') : t.state === "done" ? "✅" : "⚠️"}</span>
      <b>${t.title}</b>
      ${t.state === "running" && t.abort ? html`<button class="link small" data-act="cancel" data-id="${t.id}">Stop</button>` : ""}
      ${t.state !== "running" ? html`<button class="link small" data-act="close" data-id="${t.id}" aria-label="Close">✕</button>` : ""}
    </div>
    ${t.progress ? html`<div class="bar"><span style="width:${Math.round(t.progress * 100)}%"></span></div>` : ""}
    <div class="act-step">${t.step}</div>
    ${t.thought ? html`<div class="act-thought">🧠 ${t.thought.slice(-260)}</div>` : ""}
    ${t.state === "done" && t.link ? html`<button class="btn primary small" data-act="go" data-id="${t.id}">${t.linkText || "Open"}</button>` : ""}
  </div>`).join("");
}

/** Start a visible AI task. Returns a handle: step(text), thought(text), progress(0-1), done(text, link, linkText), fail(msg). */
export function activity(title, { cancellable = false } = {}) {
  const t = { id: ++panel.seq, title, step: "Starting…", thought: "", state: "running", progress: 0,
    abort: cancellable ? new AbortController() : null };
  panel.tasks.set(t.id, t);
  paint();
  let pending = false;
  const repaint = () => { if (!pending) { pending = true; requestAnimationFrame(() => { pending = false; paint(); }); } };
  return {
    signal: t.abort?.signal,
    step(s) { t.step = s; t.thought = ""; repaint(); },
    thought(s) { t.thought = (t.thought + s).replace(/\s+/g, " "); repaint(); },
    progress(p) { t.progress = p; repaint(); },
    done(s, link = "", linkText = "") {
      Object.assign(t, { state: "done", step: s, thought: "", link, linkText, progress: 0 }); paint();
      if (!link) setTimeout(() => { if (panel.tasks.get(t.id)?.state === "done") { panel.tasks.delete(t.id); paint(); } }, 6000);
    },
    fail(s) { Object.assign(t, { state: "error", step: s, thought: "", progress: 0 }); paint(); },
  };
}

export const busyTasks = () => [...panel.tasks.values()].some((t) => t.state === "running");
