// Runs on application forms (Greenhouse, Lever, Ashby). If this tab is the extension's apply tab:
// fill the form, let the AI answer open questions, then submit (or wait for you), and report the result.

(async () => {
  if (window.__jobpilotApply) return;
  window.__jobpilotApply = true;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (m) => chrome.runtime.sendMessage(m).catch(() => ({}));
  const me = await send({ type: "whoami" });
  if (!me?.active) return;
  const { item, options } = me;

  const SUCCESS = /thank you for (applying|your application|your interest)|application (has been |was )?(successfully )?(submitted|received|sent)|we('ve| have) received your application|successfully (submitted|applied)|application submitted|thanks for applying/i;
  const SITE = location.hostname.includes("lever.co") ? "lever" : location.hostname.includes("ashbyhq") ? "ashby" : "greenhouse";
  const isSuccess = () => /\/thanks|\/confirmation|application_confirmation/.test(location.pathname + location.search) ||
    (SUCCESS.test(document.body?.innerText?.slice(0, 4000) || "") && !document.querySelector("input[type=file], textarea"));

  // ---- panel -----------------------------------------------------------------------
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;right:16px;bottom:16px;z-index:2147483647;";
  const root = host.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>
    .p{width:330px;font:13px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;color:#e2e8f0;background:#0f172a;border-radius:14px;padding:12px 14px;box-shadow:0 10px 30px rgba(0,0,0,.4);border:1.5px solid #6d28d9}
    .h{display:flex;justify-content:space-between;align-items:center;font-weight:700}.h small{color:#94a3b8;font-weight:500}
    .t{margin:4px 0 8px;color:#cbd5e1}.s{margin:6px 0;min-height:18px}.todo{color:#fbbf24;font-size:12px;max-height:80px;overflow:auto}
    .row{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}button{font:inherit;font-weight:600;border-radius:8px;padding:6px 10px;border:1px solid #334155;background:#1e293b;color:#e2e8f0;cursor:pointer}
    button.go{background:#4f46e5;border-color:#4f46e5}button:hover{filter:brightness(1.15)}.ok{color:#86efac}.warn{color:#fbbf24}.min{float:right;background:none;border:0;color:#94a3b8;padding:0}
  </style><div class="p"><div class="h"><span>🧭 JobPilot Apply</span><small id="pos"></small></div><div class="t" id="job"></div>
    <div class="s" id="status">Getting the form ready…</div><div class="todo" id="todo"></div>
    <div class="row" id="btns"><button id="skip">Skip this job</button><button id="pause">Pause</button></div></div>`;
  const $ = (id) => root.getElementById(id);
  $("pos").textContent = `${me.pos} of ${me.total}`;
  $("job").textContent = `${item.title} · ${item.company}`;
  const status = (html, cls = "") => { $("status").className = `s ${cls}`; $("status").textContent = html; };
  $("skip").onclick = () => { cancelAuto(); status("Skipping…"); send({ type: "skip" }); };
  $("pause").onclick = () => { cancelAuto(); send({ type: "pause" }); status("Paused. Use the JobPilot button in your toolbar to resume.", "warn"); };
  const mount = () => document.body && !host.isConnected && document.body.appendChild(host);

  // ---- success detection -----------------------------------------------------------
  let reported = false, submittedByUs = false;
  async function reportSuccess(auto) {
    if (reported) return;
    reported = true;
    const r = await send({ type: "submitted", appId: item.appId, auto });
    status(r?.last ? "✅ Applied! That was the last one. Your tracker is updated." : "✅ Applied! Opening the next job…", "ok");
    $("btns").hidden = true;
  }
  if (isSuccess()) { mount(); reportSuccess(false); return; }
  new MutationObserver(() => { if (!reported && isSuccess()) reportSuccess(submittedByUs); }).observe(document.documentElement, { childList: true, subtree: true });

  // ---- wait for the form ------------------------------------------------------------
  const submitButton = () => [...document.querySelectorAll("button, input[type=submit]")]
    .find((b) => /submit|apply now|send application/i.test(b.innerText || b.value || "") && !/linkedin|indeed|with /i.test(b.innerText || "") && b.offsetParent !== null);
  for (let i = 0; i < 40 && !(submitButton() && document.querySelector("input, textarea")); i++) await sleep(500);
  mount();
  const btn = submitButton();
  if (!btn) { status("Couldn't find the application form on this page. Apply here yourself, or Skip.", "warn"); return; }

  btn.addEventListener("click", () => setTimeout(watchAfterSubmit, 500), { capture: true });

  // ---- fill ---------------------------------------------------------------------
  // These forms are drawn on the server first and only become interactive once their scripts have run.
  // Filling earlier can be ignored or wiped, so wait until the page's resources stop loading.
  status("Waiting for the form to finish loading…");
  {
    const t0 = Date.now();
    while (document.readyState !== "complete" && Date.now() - t0 < 10000) await sleep(200);
    let last = performance.getEntriesByType("resource").length, quiet = 0;
    while (quiet < 6 && Date.now() - t0 < 12000) { await sleep(250); const n = performance.getEntriesByType("resource").length; if (n === last) quiet++; else { quiet = 0; last = n; } }
  }
  status("Filling in your details…");
  const F = window.JobPilotFill;
  const jobInIndia = !item.location || /india|noida|gurgaon|gurugram|delhi|ncr|bengaluru|bangalore|hyderabad|pune|mumbai|chennai|kolkata|ahmedabad|chandigarh|mohali|jaipur|remote/i.test(item.location);
  const fillCtx = { ...me, coverLetter: item.coverLetter, pdf: item.pdf, pdfName: item.pdfName, jobInIndia };
  const report = await F.fill(fillCtx);
  // Second pass: put back anything the page reset while it was finishing loading (already-filled fields are skipped).
  await sleep(1500);
  const again = await F.fill(fillCtx);
  report.filled.push(...again.filled);
  report.resume = report.resume || again.resume;
  report.todo = again.todo;
  if (SITE !== "greenhouse") await sleep(800);
  let aiNote = "";
  const qs = F.questions();
  if (qs.length && me.hasAI) {
    status(`✨ The AI is answering ${qs.length} question${qs.length > 1 ? "s" : ""}…`);
    const r = await send({ type: "answers", questions: qs });
    const done = F.answer(r?.answers);
    aiNote = r?.error ? ` · AI couldn't answer (${r.error.slice(0, 60)})` : done.length ? ` · AI wrote ${done.length} answer${done.length > 1 ? "s" : ""}` : "";
  } else if (qs.length) aiNote = ` · ${qs.length} question(s) for you (connect AI in JobPilot to answer them)`;

  const summary = `Filled ${report.filled.length} field${report.filled.length === 1 ? "" : "s"}${report.resume ? " · resume attached" : " · ⚠ attach your resume"}${aiNote}`;

  // ---- decide: auto-submit, or hand over ---------------------------------------------
  function captchaVisible() {
    return [...document.querySelectorAll("iframe")].some((f) => {
      if (!/recaptcha|hcaptcha|turnstile|challenges\.cloudflare/.test(f.src)) return false;
      if (/size=invisible/.test(f.src) && !/bframe/.test(f.src)) return false;
      const r = f.getBoundingClientRect();
      return r.width > 60 && r.height > 60 && getComputedStyle(f).visibility !== "hidden";
    });
  }

  let timer = null;
  function cancelAuto() { if (timer) { clearInterval(timer); timer = null; } }

  function watchAfterSubmit() {
    let n = 0;
    const iv = setInterval(() => {
      n++;
      if (reported) { clearInterval(iv); return; }
      if (captchaVisible()) { clearInterval(iv); status("A captcha appeared. Solve it, then press Submit again.", "warn"); return; }
      if (n > 24) { clearInterval(iv); const miss = F.missingRequired(); status(miss.length ? "Not submitted yet: some answers are missing (see below)." : "Waiting for the confirmation page… If nothing happens, check the form for errors.", "warn"); showTodo(miss); }
    }, 500);
  }

  function showTodo(list) { $("todo").textContent = list.length ? `Needs you: ${list.slice(0, 6).join(" · ")}` : ""; }

  function ready() {
    const miss = F.missingRequired();
    showTodo(miss);
    return { miss, ok: !miss.length && (report.resume || !document.querySelector("input[type=file]")) && !captchaVisible() };
  }

  const r0 = ready();
  if (options.autoSubmit && r0.ok) {
    let left = options.delaySeconds ?? 5;
    status(`${summary}. Submitting in ${left} s…`, "ok");
    const cancel = document.createElement("button"); cancel.textContent = "Cancel"; cancel.className = "go";
    cancel.onclick = () => { cancelAuto(); cancel.remove(); status(`${summary}. Auto-submit cancelled. Check the form and press Submit.`); };
    $("btns").prepend(cancel);
    timer = setInterval(async () => {
      left--;
      if (left > 0) { status(`${summary}. Submitting in ${left} s…`, "ok"); return; }
      cancelAuto(); cancel.remove();
      const again = ready();
      if (!again.ok) { status(`${summary}. Stopped: ${captchaVisible() ? "a captcha appeared" : "something still needs you"}. Finish and press Submit.`, "warn"); return; }
      submittedByUs = true;
      await send({ type: "autoclick" });
      status("Submitting…");
      submitButton()?.click();
      watchAfterSubmit();
    }, 1000);
  } else {
    const why = !options.autoSubmit ? "" : captchaVisible() ? " Solve the captcha, then" : r0.miss.length ? " Fill the orange fields, then" : !report.resume ? " Attach your resume, then" : "";
    status(`${summary}.${why} press Submit when you're happy.`, r0.miss.length || !report.resume ? "warn" : "ok");
  }
})();
