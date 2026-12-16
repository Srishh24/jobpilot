// Applications: pipeline board and the per-application workspace.

import { aiEnabled, chatPrompt, parseChatAnswer, addedSkills } from "./ai.js";
import { discard, onChange, refineApp, setStatus, TRACKED, undoRefine, changed } from "./actions.js";
import { coachHtml, mountCoach } from "./coach.js";
import { findJob } from "./jobs.js";
import { canAutoApply, detect, extInfo, startApplying, ZIP_URL } from "./ext.js";
import { pattern } from "./match.js";
import { resumeBlob } from "./pdf.js";
import * as editor from "./resume-editor.js";
import { store } from "./store.js";
import { chips, empty, ext, label, ring, statusPill } from "./ui.js";
import { ago, day, download, html, slug, toast } from "./util.js";

const COLUMNS = [
  ["draft", "📝 Ready to apply", ["draft"]],
  ["applied", "📤 Applied", ["applied"]],
  ["interview", "🎤 Interview", ["interview"]],
  ["offer", "🎉 Offer", ["offer"]],
  ["closed", "📁 Closed", ["rejected", "no_response", "withdrawn"]],
];
const pdfName = (a) => `${slug(a.resume.name)}_Resume_${slug(a.job.company || a.job.title)}.pdf`;

// ---- pipeline board -------------------------------------------------------------

function card(a) {
  const auto = a.status === "draft" && canAutoApply(a);
  return html`<li class="kcard" draggable="true" data-id="${a.id}">
    ${auto ? html`<label class="kpick" title="Include in auto-apply"><input type="checkbox" name="auto" value="${a.id}" checked></label>` : ""}
    <a href="#/app/${a.id}" class="row">${ring(a.ai_score, 36)}<div><b>${a.job.title}</b><div class="small muted">${a.job.company}</div>
      ${a.status === "draft" ? html`<span class="badge ${auto ? "ai" : ""}">${auto ? "⚡ auto-fill" : a.channel === "email" ? "✉ email" : "manual"}</span>` : ""}</div></a>
    <div class="row spread small"><span class="muted">${a.status === "draft" ? `tailored ${ago(a.updated_at)}` : `applied ${ago(a.applied_at)}`}</span>
      <select data-move="${a.id}" aria-label="Move to">${["draft", ...TRACKED].map((s) => html`<option value="${s}" ${a.status === s ? "selected" : ""}>${s === "draft" ? "Ready to apply" : label(s)}</option>`)}</select></div>
  </li>`;
}

export function pipeline() {
  const apps = Object.values(store.apps).sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
  if (!apps.length) {
    return { html: html`<h1>Applications</h1>${empty("📋", "No applications yet",
      "When you tailor your resume for a job, it lands here. Move it along as you apply and interview.",
      html`<a class="btn primary" href="#/discover">Find a job to tailor for</a>`)}` };
  }
  const autoReady = apps.filter((a) => a.status === "draft" && canAutoApply(a));
  return { html: html`
    <div class="row spread"><div><h1>Applications</h1><p class="sub">Drag cards between columns, or use the menu on each card.</p></div>
      <a class="btn" href="#/discover">+ Tailor for another job</a></div>
    ${autoReady.length ? html`<div class="card autobar row spread"><div><b>⚡ ${autoReady.length} application${autoReady.length > 1 ? "s" : ""} ready to auto-fill</b>
      <div class="small muted" id="extstate">Checking for the JobPilot Apply extension…</div></div>
      <button class="primary big" id="autoapply">⚡ Apply with extension</button></div>` : ""}
    <div class="board">${COLUMNS.map(([id, title, statuses]) => {
      const list = apps.filter((a) => statuses.includes(a.status));
      return html`<section class="col" data-col="${id}"><h3>${title} <span class="count">${list.length}</span></h3>
        <ul class="klist">${list.map(card)}</ul>${list.length ? "" : html`<p class="small muted drop-hint">Drop here</p>`}</section>`;
    })}</div>`,
  mount(el) {
    detect().then((ok) => {
      const st = el.querySelector("#extstate");
      if (st) st.innerHTML = ok ? html`Extension connected (v${extInfo().version}). Ticked jobs open one by one; it fills them, the AI answers questions, and it submits when there's no captcha.`.s
        : html`The extension isn't installed in this browser yet. <a href="#/extension">Install it (2 minutes)</a>.`.s;
    });
    el.querySelector("#autoapply")?.addEventListener("click", async (ev) => {
      const ids = [...el.querySelectorAll("input[name=auto]:checked")].map((c) => c.value);
      if (!ids.length) { toast("Tick at least one ⚡ application.", "warn"); return; }
      ev.target.disabled = true;
      await startApplying(ids);
      ev.target.disabled = false;
    });
    el.addEventListener("change", (ev) => {
      const s = ev.target.closest("[data-move]");
      if (s) { setStatus(s.dataset.move, s.value); location.reload(); }
    });
    let dragId = null;
    el.addEventListener("dragstart", (ev) => { const c = ev.target.closest(".kcard"); if (c) { dragId = c.dataset.id; c.classList.add("dragging"); } });
    el.addEventListener("dragend", (ev) => ev.target.closest(".kcard")?.classList.remove("dragging"));
    el.querySelectorAll(".col").forEach((col) => {
      col.addEventListener("dragover", (ev) => { ev.preventDefault(); col.classList.add("over"); });
      col.addEventListener("dragleave", () => col.classList.remove("over"));
      col.addEventListener("drop", (ev) => {
        ev.preventDefault(); col.classList.remove("over");
        if (!dragId) return;
        const target = { draft: "draft", applied: "applied", interview: "interview", offer: "offer", closed: "rejected" }[col.dataset.col];
        if (store.apps[dragId]?.status !== target && !(col.dataset.col === "closed" && ["rejected", "no_response", "withdrawn"].includes(store.apps[dragId]?.status))) {
          setStatus(dragId, target);
          if (target === "offer") toast("Congratulations! 🎉", "ok");
          location.reload();
        }
      });
    });
  } };
}

// ---- workspace ------------------------------------------------------------------

const resumeText = (r) => [r.headline, r.summary, ...(r.skills || []).flatMap((g) => g.items), ...(r.experience || []).flatMap((e) => e.bullets),
  ...(r.projects || []).flatMap((p) => [p.tech, ...p.bullets])].join("\n").toLowerCase();

function coverage(resume, terms) {
  if (!terms.length) return 0;
  const t = resumeText(resume);
  return Math.round((terms.filter((x) => pattern(x.toLowerCase()).test(t)).length / terms.length) * 100);
}

function jdTerms(a) {
  const an = a.analysis || {};
  return [...new Set([...(an.required_skills || []), ...(an.nice_to_have || [])].map((s) => s.trim()).filter((s) => s && s.length < 40))];
}

const REFINE_CHIPS = ["Make it more concise", "Use more of the job's keywords", "Emphasize automation and AI work", "Make it sound more senior",
  "Focus on AWS and cloud operations", "Fit it on one page"];
const LETTER_CHIPS = ["Make the cover letter shorter", "Make the cover letter more formal", "Make the cover letter warmer and more enthusiastic",
  "Mention why I want to work at this company"];

function changesCard(a, master) {
  const ai = !/keyword/.test(a.model || "");
  const terms = jdTerms(a);
  const before = master ? coverage(master, terms) : 0, after = coverage(a.resume, terms);
  const rewritten = master ? a.resume.experience.reduce((n, e, i) => n + e.bullets.filter((b) => !(master.experience[i]?.bullets || []).includes(b)).length, 0) : 0;
  const total = a.resume.experience.reduce((n, e) => n + e.bullets.length, 0);
  return html`<div class="card changes">
    <div class="row spread"><h3 class="m0">${ai ? "✨ What the AI changed" : "What changed (keyword mode)"}</h3><span class="small muted">${a.model} · ${ago(a.updated_at)}</span></div>
    ${terms.length ? html`<div class="coverage"><div class="small">Job keywords covered by your resume</div>
      <div class="meter"><span class="before" style="width:${before}%"></span><span class="after" style="width:${after}%"></span></div>
      <div class="small"><span class="muted">Master resume ${before}%</span> → <b>Tailored ${after}%</b></div></div>` : ""}
    <ul class="small changes-list">
      <li><b>Headline:</b> ${master?.headline || "–"} → <b>${a.resume.headline}</b></li>
      <li><b>Bullets:</b> ${ai ? `${rewritten} of ${total} rewritten in the job's wording` : `${total} reordered by relevance`}</li>
      <li><b>Summary:</b> ${ai ? "rewritten for this role" : "now leads with the job's key skills"}</li>
      ${a.added_skills?.length ? html`<li><b>Added for you to prepare:</b> ${chips(a.added_skills, "add")}</li>` : ""}
    </ul>
    ${ai ? "" : html`<div class="callout">Keyword mode only reorders. <a href="#/settings?focus=ai">Connect a free AI</a> for a real rewrite, or use the ChatGPT option below.</div>`}
  </div>`;
}

function chatBox(open) {
  return html`<details class="card" id="chatbox" ${open ? "open" : ""}><summary><b>📋 Rewrite with ChatGPT, Gemini or Claude.ai</b>
      <span class="small muted">(free, no key · use it when the built-in AI is busy)</span></summary>
    <ol class="steps"><li><button type="button" id="copyprompt" class="btn primary">📋 Copy the prompt</button>
        <span class="small muted">It has your master resume, the job description and all the rules.</span></li>
      <li>Paste it into ${ext("https://chatgpt.com/", "ChatGPT")}, ${ext("https://gemini.google.com/app", "Gemini")} or ${ext("https://claude.ai/new", "Claude.ai")} and send.</li>
      <li>Paste the whole answer here:<textarea id="chatanswer" rows="5" placeholder='{ "headline": "…", … }'></textarea></li>
      <li><button type="button" id="applychat" class="btn primary">Use this answer</button></li></ol></details>`;
}

function refineCard(a, q) {
  const openChat = q.get("chat") === "1" || /keyword/.test(a.model || "");
  if (!aiEnabled(store.settings)) return chatBox(true);
  return html`${chatBox(openChat)}<div class="card refine"><h3 class="m0">💬 Refine with AI</h3>
    <p class="small muted">Tell the AI what to change. It revises this version and keeps your facts.</p>
    <div class="chip-row">${REFINE_CHIPS.map((c) => html`<button type="button" class="chip-btn" data-refine="${c}">${c}</button>`)}</div>
    <form id="refine" class="row"><input type="text" name="ins" class="grow" placeholder="e.g. “Mention my Bedrock chatbot project earlier”" autocomplete="off"><button class="primary">Apply</button></form>
    ${a.history?.length ? html`<p class="small">Last change: “${a.history.at(-1).instruction}” · <button type="button" class="link" id="undo">↶ Undo</button></p>` : ""}
  </div>`;
}

export function workspace(appId, q) {
  const a = store.apps[appId];
  if (!a) return { html: html`<a class="back" href="#/apps">← Applications</a>${empty("🤷", "Application not found", "It may have been discarded.")}` };
  const master = store.profile, job = findJob(a.job_id) || a.job;
  const tab = q.get("tab") || (a.status === "draft" ? "resume" : "apply");
  const tabs = [["resume", "1 · Resume"], ["letter", "2 · Cover letter"], ["apply", a.status === "draft" ? "3 · Apply" : "3 · Status"], ["coach", "4 · Prepare with AI"]];
  const gmail = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(a.apply_target)}&su=${encodeURIComponent(a.email_subject)}&body=${encodeURIComponent(a.cover_letter)}`;
  let body;
  if (tab === "resume") {
    body = html`<div class="ws">
      <div class="ws-left">${changesCard(a, master)}${refineCard(a, q)}
        <details class="card"><summary><b>✏️ Edit by hand</b></summary><form id="edit" novalidate><div data-editor id="ed">${editor.render(a.resume)}</div>
          <div class="row sticky"><button class="primary">Save changes</button></div></form></details></div>
      <div class="ws-right"><div class="row spread"><b>Preview</b><button class="btn primary" id="dl">⬇ Download PDF</button></div>
        <iframe class="pdf" id="pdf" title="Tailored resume preview"></iframe></div></div>`;
  } else if (tab === "letter") {
    body = html`<div class="card"><form id="letter">
      <label>Email subject</label><input type="text" name="email_subject" value="${a.email_subject}">
      <label>Cover letter</label><textarea name="cover_letter" rows="14" class="prose">${a.cover_letter}</textarea>
      <div class="row"><button class="primary">Save</button><button type="button" id="copyletter">📋 Copy</button></div></form>
      ${aiEnabled(store.settings) ? html`<div class="chip-row">${LETTER_CHIPS.map((c) => html`<button type="button" class="chip-btn" data-refine="${c}">✨ ${c.replace("the cover letter ", "")}</button>`)}</div>` : ""}</div>`;
  } else if (tab === "apply") {
    body = a.status === "draft" ? html`<div class="card"><h3 class="m0">${a.channel === "email" ? "✉️ Apply by email" : "🌐 Apply on the website"}</h3>
      <ol class="steps">
        <li><button class="btn" id="dl">⬇ Download your tailored resume</button></li>
        ${a.channel === "email"
          ? html`<li>${ext(gmail, "Open a ready-made Gmail draft ↗", "btn primary")} to <b>${a.apply_target}</b>. The subject and cover letter are filled in.</li><li>Attach the PDF and press Send.</li>`
          : canAutoApply(a) ? html`<li><button class="primary big" id="extapply">⚡ Apply with the extension</button>
                 <span class="small muted">It opens the form, fills everything, attaches this resume, lets the AI answer the questions and submits when there's no captcha.</span>
                 <div class="small" id="extstate"></div></li>
                 <li class="small muted">Or by hand: <button class="link" id="copyletter">copy the cover letter</button>, ${ext(a.apply_target || job.url, "open the apply page ↗")} and submit, then:</li>`
          : html`<li><button class="btn" id="copyletter">📋 Copy cover letter</button> in case the form asks for one.</li>
                 <li>${ext(a.apply_target || job.url, "Open the apply page ↗", "btn primary")} and submit with your tailored resume.</li>`}
        <li><button class="${canAutoApply(a) ? "" : "primary big"}" id="applied">✔ I've applied</button></li></ol>
      <details class="small"><summary>Change how to apply</summary><form id="how" class="row"><select name="channel"><option value="email" ${a.channel === "email" ? "selected" : ""}>Email</option>
        <option value="assisted" ${a.channel !== "email" ? "selected" : ""}>Website</option></select><input type="text" name="apply_target" value="${a.apply_target}" class="grow"><button>Save</button></form></details>
      <p class="small"><button class="link danger" id="discard">Discard this application</button></p></div>`
      : html`<div class="card"><h3 class="m0">Status</h3>
      <div class="status-steps">${["applied", "interview", "offer"].map((s) => html`<button class="${a.status === s ? "on" : ""}" data-status="${s}">${label(s)}</button>`)}
        <select id="closed"><option value="">Closed…</option>${["rejected", "no_response", "withdrawn"].map((s) => html`<option value="${s}" ${a.status === s ? "selected" : ""}>${label(s)}</option>`)}</select></div>
      <p class="small muted">Applied ${day(a.applied_at)} via ${a.channel === "email" ? `email to ${a.apply_target}` : a.job.publisher || "website"} · <button class="link" id="dl">Download the resume you sent</button></p>
      <form id="notes"><label>Notes (recruiter, interview dates, feedback…)</label><textarea name="notes" rows="5" class="prose">${a.notes || ""}</textarea><button class="primary">Save notes</button></form></div>`;
  } else {
    body = html`<div class="card"><h3 class="m0">🤖 Prepare with your AI coach</h3>
      ${a.added_skills?.length ? html`<p class="small">Skills added to this resume that you should prepare: ${chips(a.added_skills, "add")}</p>` : ""}
      ${coachHtml(job)}</div>`;
  }
  return { html: html`
    <a class="back" href="#/apps">← Applications</a>
    <div class="row spread ws-head"><div class="row">${ring(a.ai_score, 52)}<div><h1 class="m0">${a.job.title}</h1>
      <p class="sub m0">${a.job.company} · ${a.job.location} · ${statusPill(a.status)} · <a href="#/discover?job=${a.job_id}&show=all">job details</a></p></div></div></div>
    <nav class="tabs">${tabs.map(([t, l]) => html`<a href="#/app/${appId}?tab=${t}" class="${tab === t ? "on" : ""}">${l}</a>`)}</nav>
    ${body}`,
  async mount(el) {
    const cur = () => store.apps[appId];
    let url = "";
    const preview = async () => {
      const f = el.querySelector("#pdf");
      if (!f) return;
      try { const b = await resumeBlob(cur().resume); if (url) URL.revokeObjectURL(url); url = URL.createObjectURL(b); f.src = url; } catch (e) { toast(e.message, "err"); }
    };
    preview();
    el.querySelectorAll("#dl").forEach((b) => b.addEventListener("click", async () => download(await resumeBlob(cur().resume), pdfName(cur()))));
    el.querySelectorAll("#copyletter").forEach((b) => b.addEventListener("click", async () => { await navigator.clipboard.writeText(cur().cover_letter); toast("Cover letter copied.", "ok"); }));
    el.querySelectorAll("[data-refine]").forEach((b) => b.addEventListener("click", () => refineApp(appId, b.dataset.refine)));
    el.querySelector("#refine")?.addEventListener("submit", (ev) => { ev.preventDefault(); const v = ev.target.ins.value.trim(); if (v) { refineApp(appId, v); ev.target.ins.value = ""; } });
    el.querySelector("#undo")?.addEventListener("click", () => { undoRefine(appId); toast("Undone.", "ok"); });
    const ed = el.querySelector("#ed");
    if (ed) {
      editor.mount(ed, (r) => { ed.innerHTML = editor.render(r).s; });
      el.querySelector("#edit").addEventListener("submit", (ev) => {
        ev.preventDefault();
        const r = editor.read(ed);
        store.saveApp({ ...cur(), resume: r, added_skills: master ? addedSkills(master, r, []) : cur().added_skills, updated_at: new Date().toISOString() });
        toast("Saved.", "ok"); changed({ app: appId });
      });
    }
    el.querySelector("#letter")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      store.saveApp({ ...cur(), email_subject: ev.target.email_subject.value.trim(), cover_letter: ev.target.cover_letter.value.trim(), updated_at: new Date().toISOString() });
      toast("Saved.", "ok");
    });
    el.querySelector("#copyprompt")?.addEventListener("click", async () => {
      if (!master) { toast("Create your master resume first.", "warn"); return; }
      const text = chatPrompt(master, job, cur().analysis);
      try { await navigator.clipboard.writeText(text); toast("Prompt copied. Paste it into the chat.", "ok"); }
      catch { el.querySelector("#chatanswer").value = text; toast("Copy the prompt from the box, then replace it with the answer.", "warn", 8000); }
    });
    el.querySelector("#applychat")?.addEventListener("click", () => {
      try {
        const res = parseChatAnswer(el.querySelector("#chatanswer").value, master);
        store.saveApp({ ...cur(), resume: res.resume, added_skills: res.added, cover_letter: res.cover_letter || cur().cover_letter,
          email_subject: res.email_subject || cur().email_subject, model: "AI chat (pasted)", updated_at: new Date().toISOString() });
        toast("Tailored resume updated from the chat's answer.", "ok");
        if (location.hash.includes("chat=1")) location.hash = `#/app/${appId}`; else changed({ app: appId });
      } catch (e) { toast(e.message, "err", 9000); }
    });
    if (el.querySelector("#extapply")) {
      detect().then((ok) => { const st = el.querySelector("#extstate"); if (st) st.innerHTML = ok ? "" : html`Needs the JobPilot Apply extension: <a href="#/extension">install it</a>.`.s; });
      el.querySelector("#extapply").addEventListener("click", () => startApplying([appId]));
    }
    el.querySelector("#applied")?.addEventListener("click", () => { setStatus(appId, "applied"); toast("Moved to Applied. Good luck! 🍀", "ok"); location.hash = `#/app/${appId}?tab=coach`; });
    el.querySelector("#discard")?.addEventListener("click", () => { if (confirm("Discard this application?")) { discard(appId); location.hash = "#/apps"; } });
    el.querySelector("#how")?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      store.saveApp({ ...cur(), channel: ev.target.channel.value === "email" ? "email" : "assisted", apply_target: ev.target.apply_target.value.trim() });
      changed({ app: appId });
    });
    el.querySelectorAll("[data-status]").forEach((b) => b.addEventListener("click", () => { setStatus(appId, b.dataset.status); if (b.dataset.status === "offer") toast("Congratulations! 🎉", "ok"); }));
    el.querySelector("#closed")?.addEventListener("change", (ev) => { if (ev.target.value) setStatus(appId, ev.target.value); });
    el.querySelector("#notes")?.addEventListener("submit", (ev) => { ev.preventDefault(); store.saveApp({ ...cur(), notes: ev.target.notes.value, updated_at: new Date().toISOString() }); toast("Notes saved.", "ok"); });
    if (el.querySelector("[data-coach]")) mountCoach(el, job);
    // Re-render when this application changes (AI refine finished, status changed…).
    return onChange((w) => { if (w.app === appId) window.dispatchEvent(new HashChangeEvent("hashchange")); });
  } };
}

// ---- extension install page ---------------------------------------------------------

export async function extensionView() {
  const ok = await detect(1200);
  const isEdge = /Edg\//.test(navigator.userAgent), isChromium = /Chrome\//.test(navigator.userAgent);
  const page = isEdge ? "edge://extensions" : "chrome://extensions";
  return { html: html`<h1>⚡ JobPilot Apply extension</h1>
    <p class="sub">Fills job application forms for you: your details, the tailored resume, and AI-written answers. It submits automatically when there's
      no captcha; otherwise you solve the captcha and click Submit. Works on Greenhouse, Lever and Ashby forms (about 40% of the jobs here). For other sites (LinkedIn, Workday, SmartRecruiters…) download your tailored resume and apply on the site yourself.</p>
    ${ok ? html`<div class="callout">✅ Installed and connected (version ${extInfo().version}). Go to <a href="#/apps">Applications</a> and press <b>⚡ Apply with extension</b>.</div>`
         : !isChromium ? html`<div class="callout warn">This extension works in <b>Google Chrome</b> or <b>Microsoft Edge</b> on a computer. Open JobPilot there to install it.</div>` : ""}
    <div class="card"><h2 class="m0">Install (about 2 minutes)</h2><ol class="steps">
      <li><a class="btn primary" href="${ZIP_URL}" download>⬇ Download the extension (.zip)</a> and unzip it (double-click the file). You get a folder called <code>jobpilot-extension</code>.</li>
      <li>Open <code>${page}</code> in a new tab (copy it into the address bar).</li>
      <li>Switch on <b>Developer mode</b> (top right).</li>
      <li>Click <b>Load unpacked</b> and choose the <code>jobpilot-extension</code> folder.</li>
      <li>Click the puzzle icon 🧩 in the toolbar and pin <b>JobPilot Apply</b>. Then reload this page.</li></ol>
      <p class="small muted">Chrome may show a “Developer mode extensions” notice at startup; that's normal for extensions installed this way. To update later, download the new zip,
        replace the folder, and press ↻ on the extension card.</p></div>
    <div class="card"><h2 class="m0">Before your first run</h2><ul>
      <li>Fill in <a href="#/settings?focus=answers">Settings → Application answers</a> (notice period, CTC, work authorisation…). The extension uses them for form questions.</li>
      <li>Connect an AI in <a href="#/settings?focus=ai">Settings</a> so it can answer questions like “Why do you want to join us?”.</li>
      <li>Auto-submit is on by default. Turn it off any time in the extension's toolbar popup.</li></ul></div>` };
}
