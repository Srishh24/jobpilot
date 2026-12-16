// My resume (studio), Settings, Help.

import { aiEnabled, buildResume, parseResume, parseResumeAnswer, resumeChatPrompt, reviewResume, starterResume } from "./ai.js";
import { changed } from "./actions.js";
import { clearScores, loadMeta } from "./jobs.js";
import { aiStatus, generate, PROVIDERS } from "./llm.js";
import { resumeBlob } from "./pdf.js";
import * as editor from "./resume-editor.js";
import { SAMPLE_RESUME } from "./schemas.js";
import { store } from "./store.js";
import { activity, empty, ext, md } from "./ui.js";
import { ACCEPT, fileToText } from "./fileimport.js";
import { parseResumeText } from "./resumeparse.js";
import { ago, download, html, slug, toast } from "./util.js";

// ---- My resume -------------------------------------------------------------------

export function resumeView(q) {
  const s = store.settings, ai = aiEnabled(s), st = aiStatus(s);
  const profile = store.profile;
  const tab = q.get("tab") || (profile ? "edit" : "import");
  const tabs = html`<nav class="tabs">${[["import", "⬆ Upload my resume"], ["build", "✨ Build from my skills"], ["edit", "✏️ Edit & preview"]]
    .map(([t, l]) => html`<a href="#/resume?tab=${t}" class="${tab === t ? "on" : ""}">${l}</a>`)}</nav>`;
  const placeholders = profile && JSON.stringify(profile).match(/\[[^\]]{1,40}\]/g);
  const aiCta = ai ? "" : html`<div class="callout">✨ <a href="#/settings?focus=ai">Connect a free AI</a> and it writes the summary, groups your skills and drafts
    achievement bullets for you. Without AI you get a simple starter version to edit.</div>`;
  let body;
  if (tab === "build") {
    body = html`${aiCta}<form id="build" class="card">
      <p class="small muted">Tell us about yourself in rough notes. Missing details become [placeholders] you can fill in later.</p>
      <div class="grid2">
        <div><label>Full name *</label><input type="text" name="name" required value="${profile?.name?.startsWith("[") ? "" : profile?.name || ""}"></div>
        <div><label>Current or target role *</label><input type="text" name="role" required placeholder="CloudOps Engineer"></div>
        <div><label>Years of experience</label><input type="text" name="years" placeholder="3"></div>
        <div><label>City</label><input type="text" name="location" placeholder="Noida"></div>
        <div><label>Email</label><input type="email" name="email"></div><div><label>Phone</label><input type="text" name="phone"></div>
      </div>
      <label>All your skills and tools *</label><textarea name="skills" rows="3" class="prose" required placeholder="AWS EC2, S3, Lambda, Python, Boto3, Terraform, Athena, Glue, QuickSight, Bedrock…"></textarea>
      <label>Your jobs: company, title, dates and what you did (rough notes are fine)</label>
      <textarea name="work" rows="6" class="prose" placeholder="ABC Tech, CloudOps Engineer, Jan 2023 – now&#10;- automated EC2 start/stop with Lambda&#10;- built QuickSight cost dashboards from Athena&#10;&#10;XYZ Ltd, Associate Cloud Engineer, 2021 – 2022&#10;- L1/L2 AWS support…"></textarea>
      <div class="grid2"><div><label>Certifications</label><input type="text" name="certs" placeholder="AWS Cloud Practitioner, AWS AI Practitioner"></div>
        <div><label>Education</label><input type="text" name="degree" placeholder="B.Tech CSE, XYZ University, 2021"></div></div>
      <label>Projects, achievements, anything else</label><textarea name="extra" rows="3" class="prose"></textarea>
      <p class="row"><button class="primary big">${ai ? `✨ Write my master resume with ${st.name.split(" ").pop()}` : "Create starter resume"}</button>
        ${profile ? html`<span class="small danger">Replaces your current master resume.</span>` : ""}
        <button type="button" id="sample" class="link">or start from a sample CloudOps resume</button></p></form>`;
  } else if (tab === "import") {
    body = html`${ai ? "" : html`<div class="callout">No AI connected: JobPilot imports your resume by recognising its sections (summary, skills, experience…).
        Check each section afterwards. <a href="#/settings?focus=ai">Connect a free AI</a> for a more accurate import.</div>`}
      <form id="import" class="card">
        <label class="drop" id="drop" for="resfile">
          <span class="drop-icon">📄</span>
          <b>Choose your resume file</b> <span class="muted">or drag it here</span>
          <span class="small muted">PDF, Word (.docx) or text · read in your browser, not uploaded to any server</span>
          <input type="file" id="resfile" accept="${ACCEPT}">
        </label>
        <div id="filestatus" class="small"></div>
        <details id="textbox" ${profile ? "" : ""}><summary class="small">…or paste the text instead</summary>
          <textarea name="text" rows="14" class="prose" placeholder="Paste your resume text here"></textarea></details>
        <p class="row"><button class="primary big" id="importbtn">${ai ? "✨ Import my resume" : "Import my resume"}</button>
          ${profile ? html`<span class="small danger">Replaces your current master resume.</span>` : ""}</p></form>
      <details class="card" id="importchat"><summary><b>📋 Import with ChatGPT, Gemini or Claude.ai instead</b>
          <span class="small muted">(free, no key · use it when the built-in AI is busy)</span></summary>
        <ol class="steps"><li>Choose your file or paste your resume above, then <button type="button" id="copyimport" class="btn primary">📋 Copy the prompt</button></li>
          <li>Paste it into ${ext("https://chatgpt.com/", "ChatGPT")}, ${ext("https://gemini.google.com/app", "Gemini")} or ${ext("https://claude.ai/new", "Claude.ai")} and send.</li>
          <li>Paste the whole answer here:<textarea id="importanswer" rows="5" placeholder='{ "name": "…", … }'></textarea></li>
          <li><button type="button" id="useimport" class="btn primary">Use this answer</button>
            ${profile ? html`<span class="small danger">Replaces your current master resume.</span>` : ""}</li></ol></details>`;
  } else if (!profile) {
    body = html`<div class="card">${empty("📄", "No resume yet", "Build one from your skills, import your existing resume, or start from the sample.",
      html`<a class="btn primary" href="#/resume?tab=import">Upload my resume</a> <a class="btn" href="#/resume?tab=build">Build from my skills</a> <button id="sample" class="btn">Use the sample</button>`)}</div>`;
  } else {
    body = html`<div class="ws">
      <div class="ws-left">
        ${ai ? html`<div class="card"><div class="row spread"><h3 class="m0">✨ AI resume review</h3><button id="review" class="primary small">Review my resume</button></div>
          <div id="reviewout" class="small muted">Get specific suggestions to make your master resume stronger for ${s.targetRoles.slice(0, 2).join(" and ")} roles.</div></div>` : ""}
        <form id="edit" novalidate><div data-editor id="ed">${editor.render(profile)}</div>
          <div class="row sticky"><button class="primary">Save master resume</button><button type="button" id="dl">⬇ PDF</button>
            <button type="button" id="sample" class="link">Load sample</button></div></form></div>
      <div class="ws-right"><div class="row spread"><b>Preview</b><span class="small muted">updates when you save</span></div><iframe class="pdf" id="pdf" title="Resume preview"></iframe></div>
    </div>`;
  }
  return { html: html`<h1>My master resume</h1>
    <p class="sub">Everything you can do, in one place. The AI tailors a copy of it for every job.</p>
    ${placeholders ? html`<div class="callout warn">Fill in ${placeholders.length} placeholder${placeholders.length > 1 ? "s" : ""} like <code>${placeholders[0]}</code> before applying. They appear in your PDFs.</div>` : ""}
    ${tabs}${body}`,
  mount(el) {
    const busy = (form, on) => form.querySelectorAll("button").forEach((b) => (b.disabled = on));
    const saved = (r, msg) => { store.saveProfile(r); clearScores(); changed({ profile: true }); toast(msg, "ok"); location.hash = "#/resume?tab=edit"; };
    el.querySelectorAll("#sample").forEach((b) => b.addEventListener("click", () => {
      if (store.profile && !confirm("Replace your master resume with the sample?")) return;
      saved(structuredClone(SAMPLE_RESUME), "Sample loaded. Replace the [placeholders] with your details.");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    }));
    el.querySelector("#build")?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const f = ev.target, d = Object.fromEntries(new FormData(f));
      if (!aiEnabled(store.settings)) {
        const [degree, college] = String(d.degree || "").split(/,(.+)/);
        saved(starterResume({ ...d, degree: degree?.trim(), college: college?.trim() }), "Starter resume created.");
        return;
      }
      busy(f, true);
      const act = activity("Writing your master resume", { cancellable: true });
      act.step("Organising your skills and drafting achievement bullets…");
      try {
        const notes = Object.entries(d).filter(([, v]) => String(v).trim()).map(([k, v]) => `${k}: ${v}`).join("\n");
        const r = await buildResume(notes, store.settings, { onThought: (t) => act.thought(t), onStatus: (m) => act.step(m), signal: act.signal });
        r.contact = { ...(r.contact || {}), email: d.email || r.contact?.email || "", phone: d.phone || r.contact?.phone || "" };
        act.done("Your master resume is ready.");
        saved(r, "Master resume created. Check it and fill in any [placeholders].");
      } catch (e) { act.fail(e.message); } finally { busy(f, false); }
    });
    const importForm = el.querySelector("#import");
    if (importForm) {
      const status = el.querySelector("#filestatus"), drop = el.querySelector("#drop");
      const readFile = async (file) => {
        status.innerHTML = html`<span class="spinner"></span> Reading <b>${file.name}</b>…`.s;
        try {
          const text = await fileToText(file);
          importForm.text.value = text;
          el.querySelector("#textbox").open = true;
          const words = text.split(/\s+/).length;
          if (store.profile) {
            status.innerHTML = html`✅ Read <b>${file.name}</b> (${words} words). Press <b>Import my resume</b> to replace your current master resume with it.`.s;
          } else {
            status.innerHTML = html`✅ Read <b>${file.name}</b> (${words} words). Importing…`.s;
            importForm.requestSubmit();
          }
        } catch (e) {
          status.innerHTML = html`<span class="danger">❌ ${e.message}</span>`.s;
          el.querySelector("#textbox").open = true;
        }
      };
      el.querySelector("#resfile").addEventListener("change", (ev) => { const f = ev.target.files[0]; if (f) readFile(f); ev.target.value = ""; });
      ["dragenter", "dragover"].forEach((t) => drop.addEventListener(t, (ev) => { ev.preventDefault(); drop.classList.add("over"); }));
      ["dragleave", "drop"].forEach((t) => drop.addEventListener(t, () => drop.classList.remove("over")));
      drop.addEventListener("drop", (ev) => { ev.preventDefault(); const f = ev.dataTransfer.files[0]; if (f) readFile(f); });
    }
    importForm?.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const f = ev.target;
      if (f.text.value.trim().length < 60) { toast("Choose your resume file, or paste its text, first.", "warn"); return; }
      if (!aiEnabled(store.settings)) {
        const { resume, notes, headingsFound } = parseResumeText(f.text.value);
        if (!headingsFound && !resume.skills.length) {
          toast("Couldn't find the usual sections (Experience, Skills, Education…). Connect a free AI in Settings to import this resume.", "warn", 9000);
          return;
        }
        const missing = notes.filter((n) => !n.startsWith("other"));
        saved(resume, missing.length ? `Imported. Couldn't find: ${missing.join(", ")}. Please add them below.`
          : "Imported. Check each section below; the AI importer is more accurate.");
        return;
      }
      busy(f, true);
      const act = activity("Importing your resume", { cancellable: true });
      act.step("Reading your resume…");
      try {
        const r = await parseResume(f.text.value, store.settings, { onThought: (t) => act.thought(t), onStatus: (m) => act.step(m), signal: act.signal });
        act.done("Imported.");
        saved(r, "Imported. Check every section.");
      } catch (e) {
        act.fail(e.name === "AbortError" ? "Stopped." : `${e.message} You can import with ChatGPT instead (below).`);
        const box = el.querySelector("#importchat");
        if (box && e.name !== "AbortError") { box.open = true; box.scrollIntoView({ behavior: "smooth", block: "center" }); }
      } finally { busy(f, false); }
    });
    el.querySelector("#copyimport")?.addEventListener("click", async () => {
      const text = importForm.text.value.trim();
      if (text.length < 60) { toast("Choose your resume file, or paste its text above, first.", "warn"); return; }
      const prompt = resumeChatPrompt(text);
      try { await navigator.clipboard.writeText(prompt); toast("Prompt copied. Paste it into the chat.", "ok"); }
      catch { el.querySelector("#importanswer").value = prompt; toast("Copy the prompt from the box, then replace it with the answer.", "warn", 8000); }
    });
    el.querySelector("#useimport")?.addEventListener("click", () => {
      if (store.profile && !confirm("Replace your master resume with this one?")) return;
      try { saved(parseResumeAnswer(el.querySelector("#importanswer").value), "Imported from the chat's answer. Check every section."); }
      catch (e) { toast(e.message, "err", 9000); }
    });
    const ed = el.querySelector("#ed");
    if (!ed) return;
    let url = "";
    const preview = async (r) => {
      try { const b = await resumeBlob(r, { onePage: false }); if (url) URL.revokeObjectURL(url); url = URL.createObjectURL(b); el.querySelector("#pdf").src = url; } catch (e) { toast(e.message, "err"); }
    };
    preview(store.profile);
    editor.mount(ed, (r) => { ed.innerHTML = editor.render(r).s; });
    el.querySelector("#edit").addEventListener("submit", (ev) => {
      ev.preventDefault();
      const r = editor.read(ed);
      if (!r.name) { toast("Add your name.", "warn"); return; }
      store.saveProfile(r); clearScores(); changed({ profile: true }); toast("Saved.", "ok"); preview(r);
    });
    el.querySelector("#dl").addEventListener("click", async () => { const r = editor.read(ed); download(await resumeBlob(r, { onePage: false }), `${slug(r.name)}_Resume.pdf`); });
    el.querySelector("#review")?.addEventListener("click", async (ev) => {
      const out = el.querySelector("#reviewout");
      ev.target.disabled = true;
      out.className = "md";
      out.innerHTML = '<span class="typing"><i></i><i></i><i></i></span> <span class="small muted thinking">Reading your resume…</span>';
      let thought = "";
      try {
        const text = await reviewResume(store.profile, store.settings, {
          onThought: (t) => { thought = (thought + t).slice(-200); const e2 = out.querySelector(".thinking"); if (e2) e2.textContent = `🧠 ${thought}`; },
          onText: (_d, all) => { out.innerHTML = md(all).s; },
        });
        out.innerHTML = md(text).s;
      } catch (e) { out.innerHTML = html`<p class="danger">${e.message}</p>`.s; } finally { ev.target.disabled = false; }
    });
  } };
}

// ---- Settings ----------------------------------------------------------------------

function providerCard(id, s, st) {
  const p = PROVIDERS[id], key = id === "gemini" ? s.geminiKey : s.anthropicKey, active = st.on && st.id === id;
  return html`<div class="pcard ${active ? "active" : ""}">
    <div class="row spread"><b>${p.name}</b>${p.free ? html`<span class="badge ok">Free</span>` : html`<span class="badge">Paid</span>`}</div>
    <p class="small muted">${p.note}</p>
    ${id === "gemini" ? html`<ol class="small steps"><li>${ext(p.keyUrl, "Open Google AI Studio ↗")} and sign in with any Google account.</li>
      <li>Click <b>Create API key</b> and copy it.</li><li>Paste it below and press <b>Connect</b>.</li></ol>`
      : html`<p class="small">${ext(p.keyUrl, "Create a key at platform.claude.com ↗")} and add a few dollars of credit.</p>`}
    <div class="row"><input type="password" name="${id}Key" value="${key}" placeholder="${id === "gemini" ? "AIza…" : "sk-ant-…"}" autocomplete="off" class="grow">
      <button type="button" class="primary" data-test="${id}">${key ? "Test" : "Connect"}</button></div>
    <div class="small" data-result="${id}">${active ? html`✅ Connected · using <code>${st.fast}</code> and <code>${st.smart}</code>` : key ? "Saved, not active." : ""}</div>
  </div>`;
}

export async function settingsView(q) {
  const s = store.settings, meta = await loadMeta(), st = aiStatus(s);
  const regions = Object.entries(meta.regions || {});
  return { html: html`<h1>Settings</h1><p class="sub">Saved only in this browser. Keys go only to the service they belong to.</p>
    <form id="f">
    <section class="card ${q.get("focus") === "ai" ? "focus" : ""}" id="ai"><h2 class="m0">✨ AI</h2>
      <p class="small">The AI scores jobs, rewrites your resume, writes cover letters and coaches you for interviews. Connect one. <b>Gemini is free.</b></p>
      <div class="grid2">${providerCard("gemini", s, st)}${providerCard("claude", s, st)}</div>
      <div class="grid2"><div><label>Use</label><select name="provider">
        ${[["auto", "Whichever is connected (Gemini first)"], ["gemini", "Google Gemini"], ["claude", "Anthropic Claude"], ["none", "No AI (keyword mode)"]]
          .map(([v, t]) => html`<option value="${v}" ${s.provider === v ? "selected" : ""}>${t}</option>`)}</select></div>
        <div><label class="inline"><input type="checkbox" name="autoPicks" ${s.autoPicks ? "checked" : ""}> Let the AI score my top matches automatically</label></div></div>
      <details class="small"><summary>Advanced: model names</summary><div class="grid2">
        ${["geminiFast", "geminiSmart", "claudeFast", "claudeSmart"].map((k) => html`<div><label>${k.replace(/(Fast|Smart)$/, " $1").replace("gemini", "Gemini").replace("claude", "Claude")}</label>
          <input type="text" name="${k}" value="${s[k]}" placeholder="${PROVIDERS[k.startsWith("gemini") ? "gemini" : "claude"][k.endsWith("Fast") ? "fast" : "smart"]}"></div>`)}</div></details>
    </section>
    <section class="card ${q.get("focus") === "where" ? "focus" : ""}" id="where"><h2 class="m0">📍 What and where</h2>
      <label>Cities</label>
      <div class="chip-row">${regions.map(([id, r]) => html`<label class="chip-check"><input type="checkbox" name="regions" value="${id}" ${s.regions.includes(id) ? "checked" : ""}><span>${r.name.split(" (")[0]} <small>${r.count}</small></span></label>`)}
        ${regions.length ? "" : html`<span class="muted">Job data not published yet.</span>`}</div>
      <label>Roles you're targeting (one per line)</label><textarea name="targetRoles" rows="4" class="prose">${s.targetRoles.join("\n")}</textarea>
      <div class="grid2"><div><label>Hide titles containing</label><input type="text" name="excludeTitle" value="${s.excludeTitle.join(", ")}"></div>
        <div class="grid2"><div><label>Min keyword match</label><input type="number" name="minKeyword" value="${s.minKeyword}" min="0" max="100"></div>
          <div><label>Posted within (days)</label><input type="number" name="postedWithinDays" value="${s.postedWithinDays}" min="0"></div></div></div>
    </section>
    <section class="card ${q.get("focus") === "answers" ? "focus" : ""}" id="answers"><h2 class="m0">⚡ Application answers</h2>
      <p class="small">The <a href="#/extension">JobPilot Apply extension</a> uses these to answer common form questions. Leave blank anything you'd rather answer yourself.</p>
      <div class="grid2">
        ${[["noticePeriod", "Notice period", "30 days"], ["totalExperience", "Total experience (years)", "3"], ["currentCtc", "Current CTC", "8 LPA"],
           ["expectedCtc", "Expected CTC", "12 LPA"], ["location", "Current location", "Noida, Uttar Pradesh"], ["earliestStart", "Earliest start date", "Immediately / 1 Jan 2027"],
           ["howHeard", "How did you hear about us?", "Company website"], ["gender", "Gender (diversity questions)", "Prefer not to say"]]
          .map(([k, l, ph]) => html`<div><label>${l}</label><input type="text" name="ans_${k}" value="${s.answers[k] || ""}" placeholder="${ph}"></div>`)}
        ${[["authorizedIndia", "Authorised to work in India?"], ["needSponsorship", "Need visa sponsorship?"], ["willingToRelocate", "Willing to relocate?"], ["willingOffice", "OK to work from the office?"]]
          .map(([k, l]) => html`<div><label>${l}</label><select name="ans_${k}">${["Yes", "No", ""].map((v) => html`<option value="${v}" ${(s.answers[k] || "") === v ? "selected" : ""}>${v || "Ask me"}</option>`)}</select></div>`)}
      </div></section>
    <section class="card"><h2 class="m0">🔴 Live search (optional)</h2>
      <p class="small">Search LinkedIn, Naukri, Indeed and Glassdoor listings for any role and city, any time, through Google for Jobs. Shared jobs already include a daily search; this is for your own extra searches.</p>
      <label>JSearch key (${ext("https://rapidapi.com/letscrape-6bRBa3QguO5/api/jsearch", "free at RapidAPI")}, about 200 searches/month)</label>
      <input type="password" name="rapidapiKey" value="${s.rapidapiKey}" autocomplete="off"></section>
    <div class="row sticky"><button class="primary">Save settings</button></div></form>
    <section class="card"><h2 class="m0">💾 Backup</h2>
      <p class="small">This is for JobPilot backup files only. To add your resume, use <a href="#/resume?tab=import">My resume → Upload</a>.</p>
      <p class="small">Your resume and applications live only in this browser (${store.usageKB()} KB). Export a backup now and then. Keys are not included.</p>
      <div class="row"><button id="export">⬇ Export backup</button><label class="btn">⬆ Restore a JobPilot backup (.json)<input type="file" id="restore" accept=".json,application/json" hidden></label>
        <button id="clear" class="danger">Delete all my data</button></div></section>`,
  mount(el) {
    if (q.get("focus")) el.querySelector(`#${q.get("focus")}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    const f = el.querySelector("#f");
    const collect = () => {
      const d = new FormData(f), cur = store.settings;
      const list = (v, sep) => String(v || "").split(sep).map((x) => x.trim()).filter(Boolean);
      return { ...cur, provider: String(d.get("provider")), geminiKey: String(d.get("geminiKey")).trim(), anthropicKey: String(d.get("claudeKey")).trim(),
        rapidapiKey: String(d.get("rapidapiKey")).trim(), autoPicks: d.get("autoPicks") === "on",
        ...Object.fromEntries(["geminiFast", "geminiSmart", "claudeFast", "claudeSmart"].map((k) => [k, String(d.get(k) || "").trim()])),
        regions: d.getAll("regions").map(String), targetRoles: list(d.get("targetRoles"), "\n"), excludeTitle: list(d.get("excludeTitle"), ","),
        minKeyword: Number(d.get("minKeyword")), postedWithinDays: Number(d.get("postedWithinDays")),
        answers: Object.fromEntries(Object.keys(cur.answers).map((k) => [k, String(d.get(`ans_${k}`) ?? cur.answers[k]).trim()])) };
    };
    f.addEventListener("submit", (ev) => { ev.preventDefault(); store.saveSettings(collect()); clearScores(); changed({ settings: true }); toast("Settings saved.", "ok"); window.dispatchEvent(new HashChangeEvent("hashchange")); });
    el.querySelectorAll("[data-test]").forEach((b) => b.addEventListener("click", async () => {
      const id = b.dataset.test, out = el.querySelector(`[data-result="${id}"]`);
      const next = { ...collect(), provider: id };
      if (!(id === "gemini" ? next.geminiKey : next.anthropicKey)) { out.textContent = "Paste a key first."; return; }
      b.disabled = true; out.innerHTML = '<span class="spinner"></span> Testing…';
      try {
        const reply = await generate(next, { tier: "fast", input: "Reply with exactly: Connected", maxTokens: 50 });
        const keep = collect();
        store.saveSettings({ ...keep, provider: keep.provider === "none" ? "auto" : keep.provider });
        out.innerHTML = html`✅ Works! The AI said “${reply.trim().slice(0, 40)}”. Saved.`.s;
        toast(`${PROVIDERS[id].name} connected. AI features are on.`, "ok");
        changed({ settings: true });
        document.dispatchEvent(new Event("jobpilot:ai"));
      } catch (e) { out.innerHTML = html`<span class="danger">❌ ${e.message}</span>`.s; } finally { b.disabled = false; }
    }));
    el.querySelector("#export").addEventListener("click", () =>
      download(new Blob([JSON.stringify(store.exportAll(), null, 1)], { type: "application/json" }), `jobpilot-backup-${new Date().toISOString().slice(0, 10)}.json`));
    el.querySelector("#restore").addEventListener("change", async (ev) => {
      try { store.importAll(JSON.parse(await ev.target.files[0].text())); clearScores(); changed({ profile: true }); toast("Backup imported.", "ok"); window.dispatchEvent(new HashChangeEvent("hashchange")); }
      catch (e) { toast(e.message, "err"); }
    });
    el.querySelector("#clear").addEventListener("click", () => {
      if (confirm("Delete your resume, applications and keys from this browser? Export a backup first if you need it.")) { store.clearAll(); location.hash = "#/"; location.reload(); }
    });
  } };
}

// ---- Help ------------------------------------------------------------------------

export async function helpView() {
  const meta = await loadMeta();
  return { html: html`<h1>How JobPilot works</h1>
    <div class="grid2">
    <section class="card"><h2 class="m0">🔎 Where jobs come from</h2>
      <p>New jobs are collected automatically about every 6 hours (last update ${meta.updated_at ? ago(meta.updated_at) : "pending"}):</p>
      <ul><li><b>${meta.boards || "70+"} company career sites</b> (Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Workday), straight from the employer.</li>
        <li><b>LinkedIn, Naukri, Indeed, Glassdoor, foundit…</b> through Google for Jobs, once a day.</li>
        <li><b>JoinDevOps</b> (jobs.joindevops.com): curated DevOps and cloud jobs in India.</li>
        <li><b>Anything else:</b> paste it with <a href="#/add">Add a job</a>.</li></ul>
      <p class="small muted">JobPilot doesn't log in to LinkedIn or Naukri (their terms forbid it), so keep their own job alerts on and paste good finds in.</p></section>
    <section class="card"><h2 class="m0">✨ What the AI does</h2><ul>
      <li><b>Scores</b> your best matches and explains the fit, the requirements and what you're missing.</li>
      <li><b>Rewrites</b> your resume in each job's wording, adds the job's extra skills (listed for you to prepare) and writes a cover letter.</li>
      <li><b>Refines</b> on request: “more concise”, “emphasize Terraform”…</li>
      <li><b>Coaches</b> you: likely interview questions, a 7-day prep plan, recruiter messages, salary ranges.</li></ul>
      <p class="small">Free with a Google Gemini key, or use Claude (paid). Without AI, JobPilot still works in keyword mode.</p></section>
    <section class="card"><h2 class="m0">📊 The scores</h2><dl class="kv">
      <dt>Keyword match</dt><dd>Free, in your browser: 8 points per resume skill found in the job, +20 for a related title (max 100). Decides what shows up in your feed.</dd>
      <dt>✨ AI match</dt><dd>The AI reads the whole job and your whole resume and scores the real fit from 0 to 100.</dd></dl></section>
    <section class="card"><h2 class="m0">🔒 Privacy</h2><p>Your resume, applications and keys stay in this browser. There is no JobPilot server.
      Job and resume text go to the AI provider you connect, under its terms (Google may use free-tier Gemini prompts to improve its products).</p></section>
    </div>` };
}
