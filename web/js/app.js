// JobPilot web app: hash-routed pages, all state in localStorage.

import { aiEnabled, analyze, buildResume, chatPrompt, parseChatAnswer, parseResume, starterResume, tailor, addedSkills } from "./ai.js";
import { clearScores, findJob, liveSearch, loadJobs, loadMeta, makeJob, score, visible } from "./jobs.js";
import { resumeBlob } from "./pdf.js";
import * as editor from "./resume-editor.js";
import { SAMPLE_RESUME } from "./schemas.js";
import { store } from "./store.js";
import { ago, day, download, html, pool, safeUrl, slug, toast, uid } from "./util.js";

const root = document.getElementById("app");
const TRACKED = ["applied", "interview", "offer", "rejected", "no_response", "withdrawn"];
const label = (s) => s.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

// ---- shared bits ----------------------------------------------------------------

const scoreBadge = (v) => v === null || v === undefined ? html`<span class="score s-none">–</span>`
  : html`<span class="score ${v >= 70 ? "s-hi" : v >= 45 ? "s-mid" : "s-lo"}">${v}</span>`;
const tags = (items, cls = "") => (items || []).map((t) => html`<span class="tag ${cls}">${t}</span>`);
const statusPill = (s) => html`<span class="status st-${s}">${label(s)}</span>`;
const ext = (url, text, cls = "") => html`<a class="${cls}" href="${safeUrl(url)}" target="_blank" rel="noopener noreferrer">${text}</a>`;

function appFor(jobId) { return Object.values(store.apps).find((a) => a.job_id === jobId); }

function jobStatus(job, state, app) {
  if (app) return app.status === "draft" ? "queued" : "applied";
  return state?.status || "new";
}

function applyTarget(job, analysis) {
  const email = job.apply_email || analysis?.apply_email;
  if (email) return { channel: "email", target: email };
  const direct = (job.apply || []).find((o) => o.direct)?.link;
  return { channel: "assisted", target: direct || job.url || (job.apply || [])[0]?.link || "" };
}

function needProfile() {
  return html`<div class="alert info">First create your master resume on the <a href="#/resume">My resume</a> page.
    JobPilot matches jobs against its skills and tailors it for each application.</div>`;
}

// ---- background task (analysis / tailoring) -------------------------------------

const task = { running: false, label: "", done: 0, total: 0, lines: [] };

function renderTask() {
  const el = document.getElementById("task");
  if (!task.running && !task.lines.length) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = html`<div class="row spread"><b>${task.running ? "⏳ " : "✅ "}${task.label} ${task.total ? `(${task.done}/${task.total})` : ""}</b>
    ${task.running ? "" : html`<button type="button" class="link" id="task-close">Close</button>`}</div>
    <div class="small tasklog">${task.lines.slice(-6).map((l) => html`<div>${l}</div>`)}</div>`.s;
  document.getElementById("task-close")?.addEventListener("click", () => { task.lines = []; renderTask(); });
}

function log(line) { task.lines.push(line); renderTask(); }

/** Analyze jobs, then tailor the good ones (or all, if tailorAll) into the review queue. */
async function runPipeline(jobs, { tailorAll = false, analyzeOnly = false } = {}) {
  if (task.running) { toast("Another task is running. Wait for it to finish.", "warn"); return; }
  const resume = store.profile, settings = store.settings;
  if (!resume) { toast("Create your master resume first.", "warn"); location.hash = "#/resume"; return; }
  const ai = aiEnabled(settings);
  Object.assign(task, { running: true, label: ai ? `Analyzing with ${settings.analyzeModel}` : "Keyword analysis (no Claude key)", done: 0, total: jobs.length, lines: [] });
  renderTask();
  try {
    const results = {};
    await pool(jobs, 4, (j) => analyze(resume, j, settings), (i, res) => {
      const j = jobs[i];
      task.done++;
      if (res instanceof Error) { results[j.id] = { error: `Analysis failed: ${res.message}` }; log(`✖ ${j.title}: ${res.message}`); }
      else { results[j.id] = { analysis: res, ai_score: ai ? res.match_score : null, status: "analyzed", error: "" }; log(`${String(res.match_score).padStart(3)}  ${j.title} @ ${j.company}`); }
      renderTask();
    });
    store.patchJobStates(results);
    if (analyzeOnly) return;
    const toTailor = jobs.filter((j) => {
      const existing = appFor(j.id);
      if (!results[j.id]?.analysis || (existing && existing.status !== "draft")) return false; // already applied
      return tailorAll || (ai && results[j.id].ai_score >= settings.autoTailorScore);
    });
    if (!toTailor.length) {
      log(ai ? `No job reached your auto-tailor score (${settings.autoTailorScore}). Use “Tailor & queue” to queue any job.` : "Select jobs and press “Tailor & queue” to queue them.");
      return;
    }
    Object.assign(task, { label: ai ? `Tailoring with ${settings.tailorModel}` : "Preparing resumes (keyword mode)", done: 0, total: toTailor.length });
    renderTask();
    await pool(toTailor, 3, (j) => tailor(resume, j, results[j.id].analysis, settings), (i, res) => {
      const j = toTailor[i];
      task.done++;
      if (res instanceof Error) { store.setJobState(j.id, { error: `Tailoring failed: ${res.message}` }); log(`✖ ${j.title}: ${res.message}`); return; }
      const existing = appFor(j.id);
      const { channel, target } = applyTarget(j, results[j.id].analysis);
      const now = new Date().toISOString();
      store.saveApp({ id: existing?.id || uid(), job_id: j.id, job: { ...j }, analysis: results[j.id].analysis, ai_score: results[j.id].ai_score,
        resume: res.resume, added_skills: res.added, cover_letter: res.cover_letter, email_subject: res.email_subject, model: res.model,
        channel, apply_target: target, status: "draft", notes: existing?.notes || "", created_at: existing?.created_at || now, updated_at: now, applied_at: null });
      store.setJobState(j.id, { status: "queued", error: "" });
      log(`➜ queued: ${j.title} @ ${j.company} (${res.added.length} added skill(s))`);
      renderTask();
    });
  } finally {
    task.running = false;
    log("Done. Open the Review queue.");
    updateNav();
    if (location.hash.startsWith("#/jobs") || location.hash.startsWith("#/queue")) route();
  }
}

// ---- pages ----------------------------------------------------------------------

async function home() {
  if (store.profile) { location.replace("#/jobs"); return { html: html`` }; }
  const meta = await loadMeta();
  return { html: html`
    <h1>Welcome to JobPilot</h1>
    <p class="sub">Finds jobs from ${meta.boards || "dozens of"} company career sites and job portals, scores them against your skills,
      tailors your resume for each one, and keeps track of everything you apply to. Your data stays in this browser.</p>
    <div class="card"><ol class="steps">
      <li><b>Make your master resume.</b> Type your skills and experience, paste your existing resume, or start from a sample. <a class="btn primary" href="#/resume">Create my resume</a></li>
      <li><b>Optional: add a Claude API key</b> in <a href="#/settings">Settings</a> for AI scoring and real resume rewriting (about ₹4 per tailored resume, paid to Anthropic by you).</li>
      <li><b>Pick your cities</b> in Settings (Delhi NCR is selected by default).</li>
      <li><b>Open the Job feed</b>, tailor the jobs you like, review, apply, and track them.</li>
    </ol></div>
    <p class="small muted">Jobs update automatically about every 6 hours (${meta.updated_at ? `last update ${ago(meta.updated_at)}` : "first update pending"}). <a href="#/help">How it works</a></p>` };
}

async function jobsView(q) {
  const s = store.settings, resume = store.profile;
  const meta = await loadMeta();
  const regions = s.regions.length ? s.regions : ["ncr"];
  const all = await loadJobs(regions);
  const state = store.jobState, apps = Object.values(store.apps);
  const appBy = new Map(apps.map((a) => [a.job_id, a]));
  const show = q.get("show") || "open", text = (q.get("q") || "").toLowerCase(), src = q.get("src") || "", sort = q.get("sort") || "best";
  const limit = Number(q.get("limit")) || 150;
  const minKw = q.has("min") ? Number(q.get("min")) : s.minKeyword;

  let rows = all.filter((j) => visible(j, s)).map((j) => {
    const st = state[j.id] || {}, app = appBy.get(j.id), sc = score(j, resume, s);
    return { j, st, app, status: jobStatus(j, st, app), kw: sc.score, matched: sc.matched, ai: st.ai_score ?? null };
  });
  const counts = { open: 0, skipped: 0 };
  rows.forEach((r) => { if (r.status === "skipped") counts.skipped++; else if (["new", "analyzed"].includes(r.status) && r.kw >= minKw) counts.open++; });
  rows = rows.filter((r) => show === "all" || (show === "skipped" ? r.status === "skipped" : ["new", "analyzed"].includes(r.status)));
  if (show === "open") rows = rows.filter((r) => r.kw >= minKw);
  if (src) rows = rows.filter((r) => (src === "boards" ? !["jsearch", "adzuna", "jooble", "manual"].includes(r.j.source) : r.j.source === src));
  if (text) rows = rows.filter((r) => `${r.j.title} ${r.j.company} ${r.j.location}`.toLowerCase().includes(text) || (r.j.description || "").toLowerCase().includes(text));
  const by = { best: (a, b) => ((b.ai ?? -1) - (a.ai ?? -1)) || (b.kw - a.kw), newest: (a, b) => (b.j.first_seen || "").localeCompare(a.j.first_seen || ""),
    kw: (a, b) => b.kw - a.kw };
  rows.sort(by[sort] || by.best);
  const total = rows.length;
  rows = rows.slice(0, limit);
  const qs = (patch) => "#/jobs?" + new URLSearchParams({ ...Object.fromEntries(q), ...patch }).toString();
  const sources = Object.entries(meta.report?.by_source || {}).map(([k, v]) => `${k} ${v}`).join(" · ");

  return { html: html`
    <div class="row spread">
      <div><h1>Job feed</h1>
        <p class="sub">${all.length} jobs in ${regions.map((r) => meta.regions?.[r]?.name || r).join(", ")} ·
          ${meta.updated_at ? html`updated ${ago(meta.updated_at)}, refreshes automatically every ~6 h` : "no published jobs yet"}
          · <a href="#/settings">change cities</a></p></div>
      <div class="row"><a class="btn" href="#/add">+ Add a job by hand</a></div>
    </div>
    ${resume ? "" : needProfile()}
    ${aiEnabled(s) ? "" : html`<div class="alert info">No Claude API key: the <b>AI</b> column stays empty and “Tailor &amp; queue” uses keyword mode (reorders and adds skills, no rewriting).
      For a free full rewrite, use the ChatGPT/Gemini box on each application's review page, or add a key in <a href="#/settings">Settings</a>.</div>`}
    ${s.rapidapiKey ? html`<form id="live" class="card row">
        <b>Live search</b><span class="small muted">LinkedIn, Naukri, Indeed… via Google for Jobs, with your JSearch key (1 request each)</span>
        <input type="text" name="query" value="${(s.targetRoles[0] || "jobs")} jobs in ${meta.regions?.[regions[0]]?.name?.split(" (")[0] || "Delhi NCR"}" class="grow">
        <button class="primary">Search</button></form>` : ""}
    <form id="filter" class="row filters">
      <input type="search" name="q" value="${q.get("q") || ""}" placeholder="Filter by title, company, skill…" class="grow">
      <select name="show">${[["open", `Open (${counts.open})`], ["skipped", `Skipped (${counts.skipped})`], ["all", "All"]].map(([v, t]) => html`<option value="${v}" ${show === v ? "selected" : ""}>${t}</option>`)}</select>
      <select name="src"><option value="">All sources</option><option value="boards" ${src === "boards" ? "selected" : ""}>Company career sites</option>
        ${["jsearch", "adzuna", "jooble", "manual"].map((v) => html`<option value="${v}" ${src === v ? "selected" : ""}>${{ jsearch: "LinkedIn/Naukri/Indeed (JSearch)", adzuna: "Adzuna", jooble: "Jooble", manual: "Added by me" }[v]}</option>`)}</select>
      <select name="sort">${[["best", "Best match"], ["newest", "Newest"], ["kw", "KW score"]].map(([v, t]) => html`<option value="${v}" ${sort === v ? "selected" : ""}>${t}</option>`)}</select>
      <label class="inline small">Min KW <input type="number" name="min" value="${minKw}" min="0" max="100" class="w60"></label>
      <button>Filter</button>
    </form>
    <form id="bulk">
      <div class="row bulkbar"><span class="muted">Selected:</span>
        <button name="action" value="tailor" class="primary">Tailor &amp; queue</button>
        <button name="action" value="analyze">${aiEnabled(s) ? "Analyze with AI" : "Analyze"}</button>
        <button name="action" value="skip">Skip</button>
        <span class="small muted">KW = keyword match from your skills (free). AI = Claude's fit score. <a href="#/help">More</a></span></div>
      <table><thead><tr><th class="w28"><input type="checkbox" id="checkall"></th><th>AI</th><th>KW</th><th>Job</th><th>Location</th><th>Via</th><th>Your matching skills</th><th>Posted</th></tr></thead>
      <tbody>${rows.map(({ j, st, status, kw, matched, ai }) => html`<tr>
        <td><input type="checkbox" name="ids" value="${j.id}"></td><td>${scoreBadge(ai)}</td><td>${scoreBadge(kw)}</td>
        <td><a href="#/job/${j.id}"><b>${j.title}</b></a><br><span class="muted">${j.company}</span>
          ${j.apply_email ? html`<span class="tag">✉️ email apply</span>` : ""}${["new", "analyzed"].includes(status) ? "" : html`<span class="tag">${status}</span>`}
          ${st.error ? html`<br><span class="small danger">${st.error.slice(0, 140)}</span>` : ""}</td>
        <td class="small">${j.location}${j.remote ? " · remote" : ""}</td>
        <td class="small">${(j.publisher || j.source).replace(/ careers \((.*)\)/, " ($1)")}</td>
        <td class="small">${tags(matched.slice(0, 7))}${matched.length > 7 ? ` +${matched.length - 7}` : ""}</td>
        <td class="small muted">${day(j.posted_at || j.first_seen)}</td></tr>`)}
      ${rows.length ? "" : html`<tr><td colspan="8" class="muted">No jobs match. Lower “Min KW”, add skills to your resume, or pick more cities in Settings.</td></tr>`}
      </tbody></table>
      ${total > limit ? html`<p><a class="btn" href="${qs({ limit: limit + 150 })}">Show more (${total - limit} more)</a></p>` : ""}
    </form>
    <p class="small muted">Sources in this update: ${sources || "–"}.</p>`,
  mount(el) {
    el.querySelector("#filter").addEventListener("submit", (ev) => {
      ev.preventDefault();
      location.hash = "#/jobs?" + new URLSearchParams(new FormData(ev.target)).toString();
    });
    el.querySelector("#checkall").addEventListener("change", (ev) => el.querySelectorAll("input[name=ids]").forEach((c) => (c.checked = ev.target.checked)));
    el.querySelector("#bulk").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const action = ev.submitter?.value;
      const ids = [...el.querySelectorAll("input[name=ids]:checked")].map((c) => c.value);
      if (!ids.length) { toast("Select some jobs first.", "warn"); return; }
      if (action === "skip") { store.patchJobStates(Object.fromEntries(ids.map((id) => [id, { status: "skipped" }]))); route(); return; }
      const jobs = ids.map(findJob).filter(Boolean);
      if (action === "tailor" && jobs.length > 15 && !confirm(`Tailor ${jobs.length} resumes? With a Claude key that costs roughly ₹${jobs.length * 4}.`)) return;
      runPipeline(jobs, { tailorAll: action === "tailor", analyzeOnly: action === "analyze" });
    });
    el.querySelector("#live")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const query = new FormData(ev.target).get("query");
      const btn = ev.target.querySelector("button"); btn.disabled = true;
      try {
        const found = await liveSearch(query, store.settings);
        const extra = store.extraJobs, have = new Set(extra.map((j) => j.id));
        const fresh = found.filter((j) => !have.has(j.id));
        store.saveExtraJobs([...fresh, ...extra].slice(0, 500));
        toast(`${found.length} results, ${fresh.length} new.`, "ok");
        location.hash = "#/jobs?src=jsearch&sort=newest&min=0";
        route();
      } catch (e) { toast(e.message, "err"); } finally { btn.disabled = false; }
    });
  } };
}

async function jobView(id) {
  await loadJobs(store.settings.regions);
  const job = findJob(id);
  if (!job) return { html: html`<p><a href="#/jobs">← Job feed</a></p><div class="alert err">This job is no longer listed.</div>` };
  const st = store.jobState[id] || {}, a = st.analysis || {}, app = appFor(id), s = store.settings;
  const sc = score(job, store.profile, s);
  return { html: html`
    <p><a href="#/jobs">← Job feed</a></p>
    <div class="row spread"><div><h1>${job.title}</h1>
      <p class="sub">${job.company} · ${job.location} · via ${job.publisher || job.source}${job.salary ? ` · ${job.salary}` : ""}</p></div>
      <div class="row">
        ${app ? html`<a class="btn primary" href="${app.status === "draft" ? `#/review/${app.id}` : `#/tracked/${app.id}`}">${app.status === "draft" ? "Review application" : "View in tracker"}</a>`
              : html`<button class="primary" id="tailor">Tailor resume &amp; queue</button>`}
        ${!app ? html`<button id="skip">${st.status === "skipped" ? "Restore" : "Skip"}</button>` : ""}
        ${job.url ? ext(job.url, "Open posting ↗", "btn") : ""}
      </div></div>
    ${st.error ? html`<div class="alert err">${st.error}</div>` : ""}
    <div class="grid2">
      <div class="card"><h2 class="m0">Fit</h2><dl class="kv">
        <dt>AI match</dt><dd>${scoreBadge(st.ai_score ?? null)} ${a.match_reasons || (aiEnabled(s) ? "Not analyzed yet." : "Add a Claude key for AI scoring.")}</dd>
        <dt>KW match</dt><dd>${scoreBadge(sc.score)} ${sc.matched.length} of your skills appear in the description</dd>
        <dt>Your skills found</dt><dd>${tags(sc.matched)}</dd>
        ${a.missing_skills?.length ? html`<dt>You lack</dt><dd>${tags(a.missing_skills, "miss")}</dd>` : ""}
      </dl></div>
      <div class="card"><h2 class="m0">Requirements</h2><dl class="kv">
        ${a.summary ? html`<dt>Summary</dt><dd>${a.summary}</dd>` : ""}
        <dt>Required</dt><dd>${a.required_skills?.length ? tags(a.required_skills) : "–"}</dd>
        <dt>Nice to have</dt><dd>${a.nice_to_have?.length ? tags(a.nice_to_have) : "–"}</dd>
        <dt>Experience</dt><dd>${a.experience_required || "–"} ${a.seniority && a.seniority !== "unknown" ? html`<span class="muted">(${a.seniority})</span>` : ""}</dd>
        <dt>Apply by</dt><dd>${job.apply_email ? `✉️ ${job.apply_email}` : "Website / job portal"}</dd>
        ${job.apply?.length ? html`<dt>Apply links</dt><dd>${job.apply.map((o, i) => html`${i ? ", " : ""}${ext(o.link, o.publisher || "link")}`)}</dd>` : ""}
        <dt>Found</dt><dd>${day(job.first_seen)} · posted ${day(job.posted_at) || "–"}</dd>
      </dl></div>
    </div>
    <div class="card"><h2 class="m0">Job description</h2><div class="jd">${job.description || "(No description provided by this source. Open the posting.)"}</div></div>`,
  mount(el) {
    el.querySelector("#tailor")?.addEventListener("click", () => runPipeline([job], { tailorAll: true }));
    el.querySelector("#skip")?.addEventListener("click", () => { store.setJobState(id, { status: st.status === "skipped" ? (st.analysis ? "analyzed" : "new") : "skipped" }); route(); });
  } };
}

function addView() {
  return { html: html`
    <p><a href="#/jobs">← Job feed</a></p>
    <h1>Add a job by hand</h1>
    <p class="sub">Paste a posting from LinkedIn, Naukri, a WhatsApp group or anywhere else. It is analyzed, tailored and put in your review queue.</p>
    <form id="f" class="card">
      <div class="grid2">
        <div><label>Job title *</label><input type="text" name="title" required></div>
        <div><label>Company</label><input type="text" name="company"></div>
        <div><label>Location</label><input type="text" name="location" placeholder="Noida"></div>
        <div><label>Found on</label><input type="text" name="publisher" placeholder="LinkedIn, Naukri.com, referral…"></div>
        <div><label>Posting / apply URL</label><input type="url" name="url"></div>
        <div><label>Apply email (if the post gives one)</label><input type="email" name="apply_email"></div>
      </div>
      <label>Full job description *</label><textarea name="description" rows="14" class="prose" required></textarea>
      <p><button class="primary">Analyze, tailor &amp; queue</button></p>
    </form>`,
  mount(el) {
    el.querySelector("#f").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const d = Object.fromEntries(new FormData(ev.target));
      for (const k in d) d[k] = String(d[k]).trim();
      const job = await makeJob({ ...d, publisher: d.publisher || "Added by me", apply: d.url ? [{ publisher: d.publisher || "link", link: d.url, direct: true }] : [] });
      store.saveExtraJobs([job, ...store.extraJobs.filter((j) => j.id !== job.id)]);
      location.hash = "#/queue";
      runPipeline([job], { tailorAll: true });
    });
  } };
}

function queueView() {
  const apps = Object.values(store.apps).filter((a) => a.status === "draft").sort((a, b) => (b.ai_score ?? -1) - (a.ai_score ?? -1));
  return { html: html`
    <h1>Review queue</h1>
    <p class="sub">Tailored applications waiting for you. Nothing is sent until you send it.</p>
    <form id="bulk"><div class="row bulkbar"><span class="muted">Selected:</span><button name="action" value="applied">Mark as applied</button>
      <button name="action" value="discard" class="danger">Discard</button></div>
    <table><thead><tr><th class="w28"><input type="checkbox" id="checkall"></th><th>AI</th><th>Job</th><th>How to apply</th><th>Skills added for you to prepare</th><th></th></tr></thead><tbody>
    ${apps.map((a) => html`<tr><td><input type="checkbox" name="ids" value="${a.id}"></td><td>${scoreBadge(a.ai_score)}</td>
      <td><a href="#/review/${a.id}"><b>${a.job.title}</b></a><br><span class="muted">${a.job.company} · ${a.job.location}</span></td>
      <td class="small">${a.channel === "email" ? `✉️ ${a.apply_target}` : `🖱 ${a.job.publisher || "website"}`}</td>
      <td class="small">${a.added_skills?.length ? tags(a.added_skills, "add") : "–"}</td><td><a class="btn" href="#/review/${a.id}">Review</a></td></tr>`)}
    ${apps.length ? "" : html`<tr><td colspan="6" class="muted">Empty. Tailor jobs from the <a href="#/jobs">Job feed</a>.</td></tr>`}
    </tbody></table></form>`,
  mount(el) {
    el.querySelector("#checkall").addEventListener("change", (ev) => el.querySelectorAll("input[name=ids]").forEach((c) => (c.checked = ev.target.checked)));
    el.querySelector("#bulk").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const ids = [...el.querySelectorAll("input[name=ids]:checked")].map((c) => c.value);
      if (!ids.length) return;
      if (ev.submitter?.value === "discard") { if (!confirm(`Discard ${ids.length} application(s)?`)) return; ids.forEach(discard); }
      else ids.forEach(markApplied);
      route();
    });
  } };
}

function markApplied(appId) {
  const a = store.apps[appId];
  if (!a || a.status !== "draft") return;
  const now = new Date().toISOString();
  store.saveApp({ ...a, status: "applied", applied_at: now, updated_at: now });
  store.setJobState(a.job_id, { status: "applied" });
  updateNav();
}

function discard(appId) {
  const a = store.apps[appId];
  if (!a) return;
  store.deleteApp(appId);
  store.setJobState(a.job_id, { status: "skipped" });
  updateNav();
}

const pdfName = (a) => `${slug(a.resume.name)}_Resume_${slug(a.job.company || a.job.title)}.pdf`;

function reviewView(appId) {
  const a = store.apps[appId];
  if (!a) return { html: html`<p><a href="#/queue">← Review queue</a></p><div class="alert err">Application not found.</div>` };
  const an = a.analysis || {};
  const gmail = `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(a.apply_target)}&su=${encodeURIComponent(a.email_subject)}&body=${encodeURIComponent(a.cover_letter)}`;
  const mailto = `mailto:${encodeURIComponent(a.apply_target)}?subject=${encodeURIComponent(a.email_subject)}&body=${encodeURIComponent(a.cover_letter)}`;
  return { html: html`
    <p><a href="#/queue">← Review queue</a></p>
    <div class="row spread"><div><h1>${a.job.title} ${scoreBadge(a.ai_score)}</h1>
      <p class="sub">${a.job.company} · ${a.job.location} · via ${a.job.publisher || a.job.source} · <a href="#/job/${a.job_id}">job details</a>${a.job.url ? html` · ${ext(a.job.url, "posting ↗")}` : ""}</p></div>
      <button id="discard" class="danger">Discard</button></div>
    ${a.status !== "draft" ? html`<div class="alert info">Already applied. <a href="#/tracked/${a.id}">Open in tracker</a>.</div>` : ""}
    ${a.added_skills?.length ? html`<div class="alert info"><b>Skills added that are not in your master resume (prepare these before interviews):</b><br>${tags(a.added_skills, "add")}</div>` : ""}
    ${a.model === "keyword mode" || a.model === "keyword fallback" ? html`<div class="alert warn"><b>Keyword mode:</b> this version reorders your skills, bullets and projects around the job,
      updates the headline and summary, and adds the job's missing skills, but it does not rewrite your sentences.
      For a full rewrite in the job's wording, use the <b>free AI chat</b> box below, or add a Claude key in <a href="#/settings">Settings</a>.</div>` : ""}
    <details class="card" id="chatbox" ${a.model === "keyword mode" || a.model === "keyword fallback" ? "open" : ""}>
      <summary><b>✨ Rewrite for free with ChatGPT, Gemini or Claude.ai</b> <span class="small muted">(no API key needed)</span></summary>
      <ol class="steps">
        <li><button type="button" id="copyprompt" class="btn primary">📋 Copy the prompt</button>
          <span class="small muted">It contains your master resume and this job description.</span></li>
        <li>Open a free AI chat, paste the prompt and send it:
          ${ext("https://chatgpt.com/", "ChatGPT ↗", "btn")} ${ext("https://gemini.google.com/app", "Gemini ↗", "btn")} ${ext("https://claude.ai/new", "Claude.ai ↗", "btn")}</li>
        <li>Copy the chat's whole answer and paste it here:
          <textarea id="chatanswer" rows="6" placeholder='{ "headline": "…", "summary": "…", … }'></textarea></li>
        <li><button type="button" id="applychat" class="btn primary">Use this answer</button>
          <span class="small muted">Your employers, titles, dates, certifications and education always stay as in your master resume.</span></li>
      </ol>
    </details>
    <div class="card"><h2 class="m0">Apply</h2>
      ${a.channel === "email" ? html`<ol class="steps">
          <li><button id="dl" class="btn">⬇ Download tailored resume</button></li>
          <li>${ext(gmail, "✉️ Open Gmail draft ↗", "btn primary")} <span class="small muted">or ${ext(mailto, "other email app")}</span>. The address, subject and cover letter are filled in.</li>
          <li>Attach the downloaded PDF and press Send.</li>
          <li><button id="applied" class="primary" ${a.status !== "draft" ? "disabled" : ""}>✔ I sent it, move to tracker</button></li></ol>`
        : html`<ol class="steps">
          <li><button id="dl" class="btn">⬇ Download tailored resume</button></li>
          <li><button id="copy" class="btn">📋 Copy cover letter</button> <span class="small muted">if the form asks for one</span></li>
          <li>${ext(a.apply_target, "Open apply page ↗", "btn primary")} and submit with this resume.</li>
          <li><button id="applied" class="primary" ${a.status !== "draft" ? "disabled" : ""}>✔ I applied, move to tracker</button></li></ol>`}
    </div>
    <div class="grid2">
      <div><form id="edit" novalidate>
        <div class="card"><h2 class="m0">Application</h2>
          <div class="grid2"><div><label>Apply by</label><select name="channel">
              <option value="email" ${a.channel === "email" ? "selected" : ""}>Email</option>
              <option value="assisted" ${a.channel !== "email" ? "selected" : ""}>Website / portal</option></select></div>
            <div><label>Email address or apply URL</label><input type="text" name="apply_target" value="${a.apply_target}"></div></div>
          <label>Email subject</label><input type="text" name="email_subject" value="${a.email_subject}">
          <label>Cover letter / email body</label><textarea name="cover_letter" rows="10" class="prose">${a.cover_letter}</textarea>
        </div>
        <h2>Tailored resume</h2>
        <div data-editor id="ed">${editor.render(a.resume)}</div>
        <div class="row sticky"><button class="primary">Save &amp; refresh PDF</button>
          <button type="button" id="retailor">↻ Re-tailor from my master resume</button></div>
      </form>
      <div class="card"><h2 class="m0">What the job asks for</h2><dl class="kv">
        <dt>Required</dt><dd>${an.required_skills?.length ? tags(an.required_skills) : "–"}</dd>
        <dt>Nice to have</dt><dd>${an.nice_to_have?.length ? tags(an.nice_to_have) : "–"}</dd>
        <dt>Experience</dt><dd>${an.experience_required || "–"}</dd><dt>Why this score</dt><dd>${an.match_reasons || "–"}</dd></dl></div></div>
      <div><iframe class="pdf" id="pdf" title="Resume preview"></iframe><p class="small muted">Tailored by ${a.model} · ${day(a.updated_at)}</p></div>
    </div>`,
  async mount(el) {
    let url = "";
    const preview = async (resume) => {
      try {
        const blob = await resumeBlob(resume);
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(blob);
        el.querySelector("#pdf").src = url;
      } catch (e) { toast(e.message, "err"); }
    };
    preview(a.resume);
    const ed = el.querySelector("#ed");
    editor.mount(ed, (r) => { ed.innerHTML = editor.render(r).s; });
    el.querySelector("#dl")?.addEventListener("click", async () => download(await resumeBlob(store.apps[appId].resume), pdfName(store.apps[appId])));
    el.querySelector("#copy")?.addEventListener("click", async () => { await navigator.clipboard.writeText(store.apps[appId].cover_letter); toast("Cover letter copied.", "ok"); });
    el.querySelector("#applied")?.addEventListener("click", () => { markApplied(appId); location.hash = "#/queue"; });
    el.querySelector("#discard").addEventListener("click", () => { if (confirm("Discard this application?")) { discard(appId); location.hash = "#/queue"; } });
    el.querySelector("#copyprompt").addEventListener("click", async () => {
      const master = store.profile;
      if (!master) { toast("Create your master resume first.", "warn"); return; }
      const cur = store.apps[appId];
      const text = chatPrompt(master, findJob(cur.job_id) || cur.job, cur.analysis);
      try { await navigator.clipboard.writeText(text); toast("Prompt copied. Paste it into the chat.", "ok"); }
      catch { el.querySelector("#chatanswer").value = text; toast("Couldn't copy automatically: the prompt is in the box below; copy it from there, then replace it with the answer.", "warn", 8000); }
    });
    el.querySelector("#applychat").addEventListener("click", () => {
      const master = store.profile, cur = store.apps[appId];
      if (!master) { toast("Create your master resume first.", "warn"); return; }
      try {
        const res = parseChatAnswer(el.querySelector("#chatanswer").value, master);
        store.saveApp({ ...cur, resume: res.resume, added_skills: res.added, cover_letter: res.cover_letter || cur.cover_letter,
          email_subject: res.email_subject || cur.email_subject, model: "AI chat (pasted)", updated_at: new Date().toISOString() });
        toast("Tailored resume updated from the chat's answer.", "ok");
        route();
      } catch (e) { toast(e.message, "err", 9000); }
    });
    el.querySelector("#retailor").addEventListener("click", () => {
      const job = findJob(a.job_id) || a.job;
      runPipeline([job], { tailorAll: true }).then(() => route());
    });
    el.querySelector("#edit").addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const f = new FormData(ev.target), resume = editor.read(ed);
      const cur = store.apps[appId];
      const next = { ...cur, channel: f.get("channel") === "email" ? "email" : "assisted", apply_target: String(f.get("apply_target")).trim(),
        email_subject: String(f.get("email_subject")).trim(), cover_letter: String(f.get("cover_letter")).trim(), resume,
        added_skills: store.profile ? addedSkills(store.profile, resume, []) : cur.added_skills, updated_at: new Date().toISOString() };
      store.saveApp(next);
      toast("Saved.", "ok");
      if (next.channel !== cur.channel || next.apply_target !== cur.apply_target) route(); else preview(resume);
    });
  } };
}

function trackerView(q) {
  const status = q.get("status") || "", text = (q.get("q") || "").toLowerCase();
  const all = Object.values(store.apps).filter((a) => a.status !== "draft");
  const by = Object.fromEntries(TRACKED.map((s) => [s, all.filter((a) => a.status === s).length]));
  const rows = all.filter((a) => (!status || a.status === status) && (!text || `${a.job.title} ${a.job.company}`.toLowerCase().includes(text)))
    .sort((a, b) => (b.applied_at || "").localeCompare(a.applied_at || ""));
  return { html: html`
    <h1>Applied jobs</h1><p class="sub">Every application, with what the job asked for and the resume you sent.</p>
    <div class="stats"><a class="stat ${status ? "" : "on"}" href="#/tracker"><b>${all.length}</b>All</a>
      ${TRACKED.map((s) => html`<a class="stat ${status === s ? "on" : ""}" href="#/tracker?status=${s}"><b>${by[s]}</b>${label(s)}</a>`)}</div>
    <form id="f" class="row filters"><input type="search" name="q" value="${q.get("q") || ""}" placeholder="Search title or company" class="grow"><button>Search</button></form>
    <table><thead><tr><th>Applied</th><th>Job</th><th>Status</th><th>Match</th><th>Key requirements</th><th>Experience</th><th>Via</th><th>Resume</th></tr></thead><tbody>
    ${rows.map((a) => html`<tr><td class="small">${day(a.applied_at)}</td>
      <td><a href="#/tracked/${a.id}"><b>${a.job.title}</b></a><br><span class="muted">${a.job.company} · ${a.job.location}</span></td>
      <td>${statusPill(a.status)}</td><td>${scoreBadge(a.ai_score)}</td>
      <td class="small">${tags((a.analysis?.required_skills || []).slice(0, 6))}</td><td class="small">${a.analysis?.experience_required || "–"}</td>
      <td class="small">${a.channel === "email" ? `✉️ ${a.apply_target}` : a.job.publisher || "website"}</td>
      <td><button class="link" data-pdf="${a.id}">PDF</button></td></tr>`)}
    ${rows.length ? "" : html`<tr><td colspan="8" class="muted">No applications yet.</td></tr>`}</tbody></table>`,
  mount(el) {
    el.querySelector("#f").addEventListener("submit", (ev) => { ev.preventDefault(); location.hash = `#/tracker?status=${status}&q=${encodeURIComponent(new FormData(ev.target).get("q"))}`; });
    el.querySelectorAll("[data-pdf]").forEach((b) => b.addEventListener("click", async () => { const a = store.apps[b.dataset.pdf]; download(await resumeBlob(a.resume), pdfName(a)); }));
  } };
}

function trackedView(appId) {
  const a = store.apps[appId];
  if (!a) return { html: html`<p><a href="#/tracker">← Applied jobs</a></p><div class="alert err">Not found.</div>` };
  const an = a.analysis || {};
  return { html: html`
    <p><a href="#/tracker">← Applied jobs</a></p>
    <h1>${a.job.title} ${statusPill(a.status)}</h1>
    <p class="sub">${a.job.company} · ${a.job.location} · via ${a.job.publisher || a.job.source}${a.job.salary ? ` · ${a.job.salary}` : ""}${a.job.url ? html` · ${ext(a.job.url, "posting ↗")}` : ""}</p>
    <div class="grid2"><div>
      <form id="f" class="card"><h2 class="m0">Status &amp; notes</h2>
        <div class="row"><select name="status" class="w200">${TRACKED.map((s) => html`<option value="${s}" ${a.status === s ? "selected" : ""}>${label(s)}</option>`)}</select><button class="primary">Save</button></div>
        <label>Notes (recruiter, interview dates, feedback…)</label><textarea name="notes" rows="5" class="prose">${a.notes || ""}</textarea></form>
      <div class="card"><h2 class="m0">Application</h2><dl class="kv">
        <dt>Applied on</dt><dd>${day(a.applied_at)}</dd>
        <dt>Channel</dt><dd>${a.channel === "email" ? `✉️ Email to ${a.apply_target}` : html`🖱 ${ext(a.apply_target, "apply page")}`}</dd>
        <dt>Match</dt><dd>AI ${scoreBadge(a.ai_score)}</dd>
        <dt>Resume sent</dt><dd><button class="link" id="pdf">Download PDF</button></dd></dl></div>
      <div class="card"><h2 class="m0">Interview prep</h2><dl class="kv">
        <dt>Added to resume</dt><dd>${a.added_skills?.length ? tags(a.added_skills, "add") : "Nothing; every skill is from your master resume."}</dd>
        <dt>Missing from master</dt><dd>${an.missing_skills?.length ? tags(an.missing_skills, "miss") : "–"}</dd></dl></div>
      <div class="card"><h2 class="m0">What the job requires</h2><dl class="kv">
        ${an.summary ? html`<dt>Summary</dt><dd>${an.summary}</dd>` : ""}
        <dt>Required</dt><dd>${an.required_skills?.length ? tags(an.required_skills) : "–"}</dd>
        <dt>Nice to have</dt><dd>${an.nice_to_have?.length ? tags(an.nice_to_have) : "–"}</dd>
        <dt>Experience</dt><dd>${an.experience_required || "–"}</dd><dt>Salary</dt><dd>${a.job.salary || an.salary || "–"}</dd></dl></div>
      ${a.cover_letter ? html`<div class="card"><h2 class="m0">Cover letter sent</h2><div class="jd">${a.cover_letter}</div></div>` : ""}
    </div><div class="card"><h2 class="m0">Full job description</h2><div class="jd tall">${a.job.description}</div></div></div>`,
  mount(el) {
    el.querySelector("#f").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const f = new FormData(ev.target);
      if (!TRACKED.includes(f.get("status"))) return;
      store.saveApp({ ...store.apps[appId], status: f.get("status"), notes: String(f.get("notes")), updated_at: new Date().toISOString() });
      toast("Saved.", "ok"); route();
    });
    el.querySelector("#pdf").addEventListener("click", async () => download(await resumeBlob(a.resume), pdfName(a)));
  } };
}

function resumeView(q) {
  const s = store.settings, tab = q.get("tab") || (store.profile ? "edit" : "quick");
  const profile = store.profile || editor.emptyResume();
  const ai = aiEnabled(s);
  const tabs = html`<div class="tabs">${[["quick", "Quick start: type your skills"], ["paste", "Paste my existing resume"], ["edit", "Edit my resume"]]
    .map(([t, l]) => html`<a href="#/resume?tab=${t}" class="${tab === t ? "on" : ""}">${l}</a>`)}</div>`;
  const aiNote = ai ? "" : html`<div class="alert info">Without a Claude API key you get a basic starter resume to edit by hand. Add a key in <a href="#/settings">Settings</a>
    and the AI writes the summary, groups your skills and drafts bullet points for you.</div>`;
  let body;
  if (tab === "quick") {
    body = html`${aiNote}<form id="quick" class="card">
      <p class="small muted">Fill in what you can. Missing details become [placeholders] you can edit later.</p>
      <div class="grid2">
        <div><label>Full name *</label><input type="text" name="name" required></div><div><label>Email</label><input type="email" name="email"></div>
        <div><label>Phone</label><input type="text" name="phone"></div><div><label>City</label><input type="text" name="location" placeholder="Noida"></div>
        <div><label>Current / target role *</label><input type="text" name="role" required placeholder="CloudOps Engineer"></div>
        <div><label>Current company</label><input type="text" name="company"></div>
        <div><label>Years of experience</label><input type="text" name="years" placeholder="3"></div>
        <div><label>LinkedIn</label><input type="text" name="linkedin"></div>
      </div>
      <label>Main areas (comma-separated)</label><input type="text" name="areas" placeholder="AWS, Automation, AI, Data analytics">
      <label>All your skills and tools *</label><textarea name="skills" rows="4" class="prose" required placeholder="AWS EC2, S3, Lambda, Python, Boto3, Terraform, Athena, Glue, QuickSight, Bedrock…"></textarea>
      <label>What you did at work (a few lines, rough notes are fine)</label><textarea name="work" rows="5" class="prose" placeholder="Automated EC2 start/stop with Lambda and EventBridge&#10;Built QuickSight cost dashboards from Athena&#10;…"></textarea>
      <div class="grid2"><div><label>Certifications</label><input type="text" name="certs" placeholder="AWS Cloud Practitioner, AWS AI Practitioner"></div>
        <div><label>Degree and college</label><input type="text" name="degree" placeholder="B.Tech CSE, XYZ University, 2021"></div></div>
      <label>Anything else (previous jobs with dates, projects, achievements)</label><textarea name="extra" rows="3" class="prose"></textarea>
      <p><button class="primary">${ai ? "✨ Create my master resume with AI" : "Create starter resume"}</button>
        ${store.profile ? html`<span class="small danger">This replaces your current master resume.</span>` : ""}</p></form>`;
  } else if (tab === "paste") {
    body = html`${ai ? "" : html`<div class="alert info">Converting a pasted resume needs a Claude API key (Settings). It costs well under ₹1.</div>`}
      <form id="paste" class="card"><label>Paste the text of your current resume (open the PDF/Word file, select all, copy)</label>
      <textarea name="text" rows="18" class="prose" required></textarea>
      <p><button class="primary" ${ai ? "" : "disabled"}>✨ Convert to my master resume</button>
      ${store.profile ? html`<span class="small danger">This replaces your current master resume.</span>` : ""}</p></form>`;
  } else {
    body = html`<form id="edit" novalidate><div data-editor id="ed">${editor.render(profile)}</div>
      <div class="row sticky"><button class="primary">Save master resume</button><button type="button" id="preview">Preview PDF</button>
        <button type="button" id="dl">⬇ Download PDF</button><button type="button" id="sample">Load sample CloudOps resume</button></div></form>
      <iframe class="pdf" id="pdf" hidden title="Resume preview"></iframe>`;
  }
  return { html: html`<h1>My master resume</h1>
    <p class="sub">Put everything you can do here. JobPilot tailors a copy of it for every job and may add the job's extra skills, which it lists for you to prepare.</p>
    ${profile.name && JSON.stringify(profile).includes("[") ? html`<div class="alert info">Your resume still has [placeholders]. Replace them with real details before applying.</div>` : ""}
    ${tabs}${body}`,
  mount(el) {
    const busy = (form, on) => form.querySelectorAll("button").forEach((b) => (b.disabled = on));
    el.querySelector("#quick")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const d = Object.fromEntries(new FormData(ev.target));
      busy(ev.target, true);
      try {
        let r;
        if (aiEnabled(store.settings)) {
          toast("Writing your resume… (about 30 seconds)");
          const notes = Object.entries(d).filter(([, v]) => String(v).trim()).map(([k, v]) => `${k}: ${v}`).join("\n");
          r = await buildResume(notes, store.settings);
          r.contact = { ...r.contact, email: d.email || r.contact.email, phone: d.phone || r.contact.phone, linkedin: d.linkedin || r.contact.linkedin };
        } else {
          const [degree, college] = String(d.degree || "").split(/,(.+)/);
          r = starterResume({ ...d, degree: degree?.trim(), college: college?.trim() });
        }
        store.saveProfile(r); clearScores();
        toast("Master resume created. Check it and fill in any [placeholders].", "ok");
        location.hash = "#/resume?tab=edit";
      } catch (e) { toast(e.message, "err"); } finally { busy(ev.target, false); }
    });
    el.querySelector("#paste")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      busy(ev.target, true);
      try {
        toast("Converting… (about 20 seconds)");
        store.saveProfile(await parseResume(String(new FormData(ev.target).get("text")), store.settings)); clearScores();
        toast("Imported. Check every section.", "ok");
        location.hash = "#/resume?tab=edit";
      } catch (e) { toast(e.message, "err"); } finally { busy(ev.target, false); }
    });
    const ed = el.querySelector("#ed");
    if (!ed) return;
    editor.mount(ed, (r) => { ed.innerHTML = editor.render(r).s; });
    const showPdf = async () => { const f = el.querySelector("#pdf"); f.hidden = false; f.src = URL.createObjectURL(await resumeBlob(editor.read(ed))); f.scrollIntoView({ behavior: "smooth" }); };
    el.querySelector("#edit").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const r = editor.read(ed);
      if (!r.name) { toast("Add your name.", "warn"); return; }
      store.saveProfile(r); clearScores(); toast("Saved.", "ok"); route();
    });
    el.querySelector("#preview").addEventListener("click", showPdf);
    el.querySelector("#dl").addEventListener("click", async () => { const r = editor.read(ed); download(await resumeBlob(r), `${slug(r.name)}_Resume.pdf`); });
    el.querySelector("#sample").addEventListener("click", () => {
      if (store.profile && !confirm("Replace your master resume with the sample?")) return;
      store.saveProfile(structuredClone(SAMPLE_RESUME)); clearScores(); route();
    });
  } };
}

async function settingsView() {
  const s = store.settings, meta = await loadMeta();
  const regions = Object.entries(meta.regions || {});
  return { html: html`<h1>Settings</h1><p class="sub">Saved only in this browser. Keys are sent only to the service they belong to.</p>
    <form id="f">
    <div class="card"><h2 class="m0">AI (optional, recommended)</h2>
      <label>Claude API key</label><input type="password" name="anthropicKey" value="${s.anthropicKey}" placeholder="sk-ant-…" autocomplete="off">
      <p class="small muted">Create one at ${ext("https://platform.claude.com/settings/keys", "platform.claude.com")} and add a few dollars of credit.
        Scoring a job costs about ₹0.1 (Claude Haiku); tailoring a resume about ₹4 (Claude Sonnet).</p>
      <div class="grid2"><div><label>Model for scoring jobs</label><input type="text" name="analyzeModel" value="${s.analyzeModel}"></div>
        <div><label>Model for writing resumes</label><input type="text" name="tailorModel" value="${s.tailorModel}"></div></div>
      <label>Auto-tailor jobs with AI score ≥</label><input type="number" name="autoTailorScore" value="${s.autoTailorScore}" min="0" max="101" class="w100">
      <span class="small muted">After “Analyze with AI”, jobs at or above this are tailored and queued. 101 turns it off.</span>
    </div>
    <div class="card"><h2 class="m0">Where to look</h2>
      <label>Cities / regions</label>
      <div class="checks">${regions.map(([id, r]) => html`<label class="inline"><input type="checkbox" name="regions" value="${id}" ${s.regions.includes(id) ? "checked" : ""}> ${r.name} <span class="muted small">(${r.count})</span></label>`)}
        ${regions.length ? "" : html`<span class="muted">Job data not published yet.</span>`}</div>
      <label>Target roles (one per line; titles matching these get a KW bonus)</label><textarea name="targetRoles" rows="5" class="prose">${s.targetRoles.join("\n")}</textarea>
      <label>Hide jobs whose title contains (comma-separated)</label><input type="text" name="excludeTitle" value="${s.excludeTitle.join(", ")}">
      <div class="grid2"><div><label>Minimum KW score to show</label><input type="number" name="minKeyword" value="${s.minKeyword}" min="0" max="100"></div>
        <div><label>Only jobs posted in the last N days (0 = any)</label><input type="number" name="postedWithinDays" value="${s.postedWithinDays}" min="0"></div></div>
    </div>
    <div class="card"><h2 class="m0">Live search (optional)</h2>
      <label>JSearch (RapidAPI) key</label><input type="password" name="rapidapiKey" value="${s.rapidapiKey}" autocomplete="off">
      <p class="small muted">Adds a search box to the Job feed that queries Google for Jobs (LinkedIn, Naukri, Indeed, Glassdoor…) for any role and city.
        Free key: ${ext("https://rapidapi.com/letscrape-6bRBa3QguO5/api/jsearch", "JSearch on RapidAPI")} (about 200 searches a month).</p>
    </div>
    <div class="row sticky"><button class="primary">Save settings</button></div></form>
    <div class="card"><h2 class="m0">Backup</h2>
      <p class="small">Your resume, applications and tracker live only in this browser (${store.usageKB()} KB used). Export a backup now and then, or to move to another computer. Keys are not included.</p>
      <div class="row"><button id="export">⬇ Export backup</button><label class="btn">⬆ Import backup<input type="file" id="import" accept="application/json" hidden></label>
        <button id="clear" class="danger">Delete all my data</button></div></div>`,
  mount(el) {
    el.querySelector("#f").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const f = new FormData(ev.target), cur = store.settings;
      const list = (v, sep) => String(v || "").split(sep).map((x) => x.trim()).filter(Boolean);
      store.saveSettings({ ...cur, anthropicKey: String(f.get("anthropicKey")).trim(), rapidapiKey: String(f.get("rapidapiKey")).trim(),
        analyzeModel: String(f.get("analyzeModel")).trim() || cur.analyzeModel, tailorModel: String(f.get("tailorModel")).trim() || cur.tailorModel,
        autoTailorScore: Number(f.get("autoTailorScore")), regions: f.getAll("regions").map(String), targetRoles: list(f.get("targetRoles"), "\n"),
        excludeTitle: list(f.get("excludeTitle"), ","), minKeyword: Number(f.get("minKeyword")), postedWithinDays: Number(f.get("postedWithinDays")) });
      clearScores(); toast("Settings saved.", "ok"); route();
    });
    el.querySelector("#export").addEventListener("click", () =>
      download(new Blob([JSON.stringify(store.exportAll(), null, 1)], { type: "application/json" }), `jobpilot-backup-${new Date().toISOString().slice(0, 10)}.json`));
    el.querySelector("#import").addEventListener("change", async (ev) => {
      try { store.importAll(JSON.parse(await ev.target.files[0].text())); clearScores(); toast("Backup imported.", "ok"); route(); }
      catch (e) { toast(e.message, "err"); }
    });
    el.querySelector("#clear").addEventListener("click", () => {
      if (confirm("Delete your resume, applications, tracker and keys from this browser? Export a backup first if you need it.")) { store.clearAll(); clearScores(); location.hash = "#/"; route(); }
    });
  } };
}

async function helpView() {
  const meta = await loadMeta();
  return { html: html`<h1>How JobPilot works</h1>
    <div class="card"><h2 class="m0">Where jobs come from</h2>
      <p>A scheduled job on GitHub collects openings about every 6 hours (last run: ${meta.updated_at ? `${ago(meta.updated_at)}` : "not yet"}), so the feed updates on its own:</p>
      <ul><li><b>${meta.boards || "70+"} company career sites</b> (Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Workday): full job descriptions, straight from the employer.</li>
        <li><b>LinkedIn, Naukri, Indeed, Glassdoor, foundit…</b> through Google for Jobs (JSearch), once a day, when the site owner has set up a key. With your own JSearch key you can also live-search any role and city.</li>
        <li><b>Adzuna and Jooble</b> job search APIs, when configured.</li>
        <li><b>Anything else</b>: paste it with “Add a job by hand”.</li></ul>
      <p class="small muted">JobPilot does not scrape LinkedIn or Naukri directly; their terms forbid it. Jobs that appear only on Naukri and are not indexed by Google can be missed, so keep Naukri's own job alerts on and paste good ones in.</p></div>
    <div class="card"><h2 class="m0">The two scores</h2><dl class="kv">
      <dt>KW (keyword)</dt><dd>Free, calculated in your browser: 8 points for each of your resume skills found in the job description, plus 20 if the title is related to your target roles (max 100). It decides which jobs show up in your feed.</dd>
      <dt>AI</dt><dd>Claude reads the whole job description and your resume and scores the fit from 0 to 100, also listing the requirements, experience asked for and the skills you lack. Needs your Claude key.</dd></dl></div>
    <div class="card"><h2 class="m0">Privacy</h2><p>Your resume, applications, notes and keys are stored only in this browser (localStorage). The website itself is static: there is no JobPilot server. Job descriptions are sent to Claude only when you analyze or tailor them, using your key.</p></div>` };
}

// ---- router -----------------------------------------------------------------------

const routes = [
  [/^#?\/?$/, home], [/^#\/jobs$/, jobsView], [/^#\/job\/([\w-]+)$/, jobView], [/^#\/add$/, addView],
  [/^#\/queue$/, queueView], [/^#\/review\/([\w-]+)$/, reviewView], [/^#\/tracker$/, trackerView],
  [/^#\/tracked\/([\w-]+)$/, trackedView], [/^#\/resume$/, resumeView], [/^#\/settings$/, settingsView], [/^#\/help$/, helpView],
];

function updateNav() {
  const apps = Object.values(store.apps);
  document.getElementById("n-queue").textContent = apps.filter((a) => a.status === "draft").length;
  document.getElementById("n-tracked").textContent = apps.filter((a) => a.status !== "draft").length;
  const page = (location.hash.split("?")[0].match(/^#\/(\w+)/) || [])[1] || "";
  const group = { job: "jobs", add: "jobs", review: "queue", tracked: "tracker" }[page] || page;
  document.querySelectorAll("header nav a").forEach((a) => a.classList.toggle("on", a.dataset.nav === group));
}

let seq = 0;
async function route() {
  const my = ++seq;
  const [path, query] = (location.hash || "#/").split("?");
  const params = new URLSearchParams(query || "");
  for (const [re, view] of routes) {
    const m = path.match(re);
    if (!m) continue;
    try {
      const out = await view(...m.slice(1), params);
      if (my !== seq || !out) return;
      root.innerHTML = out.html.s;
      updateNav();
      await out.mount?.(root);
    } catch (e) {
      console.error(e);
      root.innerHTML = html`<div class="alert err">Something went wrong: ${e.message}</div>`.s;
    }
    if (!location.hash.includes("limit=")) window.scrollTo(0, 0);
    return;
  }
  root.innerHTML = html`<div class="alert err">Page not found. <a href="#/">Home</a></div>`.s;
}

window.addEventListener("hashchange", route);
window.addEventListener("beforeunload", (ev) => { if (task.running) { ev.preventDefault(); ev.returnValue = ""; } });
route();
