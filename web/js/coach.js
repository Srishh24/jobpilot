// The AI coach: a streamed chat about one job (fit, interview questions, prep plan, messages…).

import { aiEnabled, coach, COACH_PRESETS } from "./ai.js";
import { store } from "./store.js";
import { md } from "./ui.js";
import { html, toast } from "./util.js";

const chatOf = (jobId) => store.jobState[jobId]?.chat || [];
const saveChat = (jobId, chat) => store.setJobState(jobId, { chat: chat.slice(-30) });

export function coachHtml(job, { compact = false } = {}) {
  const s = store.settings;
  if (!aiEnabled(s)) {
    return html`<div class="coach off"><p>🤖 <b>Your AI coach</b> can explain why you fit, predict interview questions, plan your prep and draft recruiter messages.</p>
      <a class="btn primary" href="#/settings?focus=ai">Connect free AI (1 minute)</a></div>`;
  }
  const chat = chatOf(job.id);
  return html`<div class="coach" data-coach="${job.id}">
    <div class="coach-presets">${COACH_PRESETS.map(([id, label]) => html`<button type="button" class="chip-btn" data-preset="${id}">${label}</button>`)}</div>
    <div class="coach-log ${compact ? "compact" : ""}">${chat.map((m) => html`<div class="msg ${m.role}">${m.role === "user" ? m.text : md(m.text)}</div>`)}
      ${chat.length ? "" : html`<div class="msg hint">Ask anything about this job, or tap a suggestion above.</div>`}</div>
    <form class="coach-ask row"><input type="text" name="q" placeholder="Ask your coach… e.g. “How do I explain my lack of Kubernetes?”" class="grow" autocomplete="off">
      <button class="primary">Ask</button>${chat.length ? html`<button type="button" class="link small" data-clear>Clear</button>` : ""}</form>
  </div>`;
}

export function mountCoach(root, job) {
  const box = root.querySelector(`[data-coach="${CSS.escape(job.id)}"]`);
  if (!box) return;
  const log = box.querySelector(".coach-log");
  let busy = false;

  async function ask(question, shown = question) {
    if (busy) return;
    const resume = store.profile;
    if (!resume) { toast("Create your master resume first.", "warn"); return; }
    busy = true;
    box.querySelectorAll("button, input").forEach((b) => (b.disabled = true));
    const history = chatOf(job.id);
    log.querySelector(".hint")?.remove();
    log.insertAdjacentHTML("beforeend", html`<div class="msg user">${shown}</div>`.s);
    const out = document.createElement("div");
    out.className = "msg assistant streaming";
    out.innerHTML = '<span class="typing"><i></i><i></i><i></i></span> <span class="small muted thinking">Thinking…</span>';
    log.appendChild(out);
    out.scrollIntoView({ block: "nearest" });
    let thought = "";
    try {
      const answer = await coach(store.settings, {
        resume, job, history, message: question,
        onThought: (t) => { thought = (thought + t).slice(-200); const el = out.querySelector(".thinking"); if (el) el.textContent = `🧠 ${thought}`; },
        onStatus: (m) => { const el = out.querySelector(".thinking"); if (el) el.textContent = m; },
        onText: (_d, all) => { out.innerHTML = md(all).s; out.scrollIntoView({ block: "nearest" }); },
      });
      out.classList.remove("streaming");
      out.innerHTML = md(answer).s;
      saveChat(job.id, [...history, { role: "user", text: shown }, { role: "assistant", text: answer }]);
    } catch (e) {
      out.classList.remove("streaming");
      out.classList.add("error");
      out.textContent = e.message;
    } finally {
      busy = false;
      box.querySelectorAll("button, input").forEach((b) => (b.disabled = false));
    }
  }

  box.addEventListener("click", (ev) => {
    const p = ev.target.closest("[data-preset]");
    if (p) { const preset = COACH_PRESETS.find(([id]) => id === p.dataset.preset); if (preset) ask(preset[2], preset[1]); }
    if (ev.target.closest("[data-clear]")) { saveChat(job.id, []); log.innerHTML = html`<div class="msg hint">Ask anything about this job, or tap a suggestion above.</div>`.s; }
  });
  box.querySelector(".coach-ask").addEventListener("submit", (ev) => {
    ev.preventDefault();
    const q = ev.target.q.value.trim();
    if (q) { ev.target.q.value = ""; ask(q); }
  });
}
