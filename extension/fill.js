// JobPilot form filler. Defines window.JobPilotFill = { fill(ctx), questions(), answer(list) }.
// Works on any form; apply.js adds the site-specific parts (submit button, success page).

(() => {
  if (window.JobPilotFill) return;
  const norm = (s) => String(s || "").toLowerCase().replace(/[\s\u00a0]+/g, " ").trim();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden"; };

  function labelOf(el) {
    const parts = [];
    if (el.labels?.length) parts.push(...[...el.labels].map((l) => l.innerText));
    for (const attr of ["aria-labelledby", "aria-describedby"]) {
      const ids = el.getAttribute(attr);
      if (ids) parts.push(...ids.split(/\s+/).map((id) => document.getElementById(id)?.innerText || ""));
    }
    parts.push(el.getAttribute("aria-label") || "");
    if (norm(parts.join(" ")).length < 3) {
      // No proper label: use the text of the nearest ancestor that has some (the question).
      let p = el.parentElement;
      for (let i = 0; p && i < 6; i++, p = p.parentElement) {
        const t = (p.innerText || "").trim();
        if (t.length >= 3 && t.length < 600) { parts.push(t); break; }
        if (t.length >= 600) break;
      }
    }
    // Placeholders like "Type your response" are not the question.
    const ph = el.placeholder || "";
    if (!/^(type|enter|write|add) (your|a|an|the)?\s*(response|answer|text|here)|^your answer|^select|^\.\.\.$/i.test(ph)) parts.push(ph);
    parts.push(el.name || "", el.id || "", el.getAttribute("autocomplete") || "");
    return norm(parts.join(" "));
  }

  // The question text for a group (radio/checkbox set): the fieldset legend or the nearest question container.
  function groupLabel(el) {
    const fs = el.closest("fieldset");
    if (fs?.querySelector("legend")) return norm(fs.querySelector("legend").innerText);
    const wrap = el.closest("li.application-question, .application-question, [class*='question'], [class*='field'], [class*='Field'], [role=radiogroup], [role=group], .form-group");
    return norm(wrap?.innerText?.slice(0, 300) || labelOf(el));
  }

  const isRequired = (el, label) => el.required || el.getAttribute("aria-required") === "true" || /\*\s*$|\*(?=\s)|required/.test(label);

  function setValue(el, value) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    el.focus({ preventScroll: true });
    setter ? setter.call(el, value) : (el.value = value);
    for (const t of ["input", "change"]) el.dispatchEvent(new Event(t, { bubbles: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true }));
  }

  const mark = (el, kind) => { el.style.outline = kind === "ok" ? "2px solid #16a34a" : kind === "ai" ? "2px solid #7c3aed" : "2px solid #f59e0b"; el.style.outlineOffset = "2px"; };

  // ---- what to put where ------------------------------------------------------------

  // Resumes often keep "[...]" around real details ("[+91-9876543210]"); only template placeholders are skipped.
  const unwrap = (v, ok) => { const t = String(v || "").trim(); const m = t.match(/^\[(.*)\]$/); const inner = (m ? m[1] : t).trim(); return inner && ok(inner) ? inner : ""; };
  const phoneOk = (x) => (x.match(/\d/g) || []).length >= 8 && !/x{3,}/i.test(x);
  const emailOk = (x) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x) && !/@example\.(com|org)$/i.test(x) && !/^(you|your|name|email)@/i.test(x);
  const urlOk = (x) => !/your[-_ ]?(profile|handle|name)|username|handle\]?$/i.test(x) && /\./.test(x);
  const urlOf = (v) => { const u = unwrap(v, urlOk); return !u ? "" : /^https?:\/\//.test(u) ? u : `https://${u}`; };
  const real = (v) => (v && !String(v).trim().startsWith("[") ? String(v).trim() : "");

  function textRules(ctx) {
    const p = ctx.profile || {}, c = p.contact || {}, a = ctx.answers || {}, job = (p.experience || [])[0] || {};
    const [first, ...rest] = (real(p.name) || "").split(/\s+/);
    const years = real(a.totalExperience);
    return [
      [/notice\s*period|how soon can you join|joining time|days.*join/, real(a.noticePeriod)],
      [/expected\s*(ctc|salary|compensation|pay)|salary expectation|desired salary/, real(a.expectedCtc)],
      [/current\s*(ctc|salary|compensation|pay)|present (ctc|salary)/, real(a.currentCtc)],
      [/(total|years of|relevant)\s*(work\s*)?experience|experience in years|years experience/, years],
      [/preferred[\s_-]*(first[\s_-]*)?name|chosen[\s_-]*name|nick ?name/, first],
      [/first[\s_-]*name|given[\s_-]*name|\bfname\b/, first],
      [/last[\s_-]*name|surname|family[\s_-]*name|\blname\b/, rest.join(" ")],
      [/full[\s_-]*name|^\W*name\W*$|^name\b|your name|_systemfield_name|legal name/, real(p.name), /company|employer|school|college|university|reference|emergency|manager|recruiter|referr?er/],
      [/e-?mail/, unwrap(c.email, emailOk)],
      [/phone|mobile|contact number|\btel\b/, unwrap(c.phone, phoneOk)],
      [/linked ?in/, urlOf(c.linkedin)],
      [/git ?hub/, urlOf(c.github)],
      [/portfolio|personal (web)?site|website|other (web)?site|blog/, urlOf(c.github)],
      [/current (company|employer|organi[sz]ation)|present employer|most recent (company|employer)|^\W*(company|org|organi[sz]ation)\W*$/, real(job.company)],
      [/current (job )?(title|role|designation|position)|^\W*(job title|designation)\W*$/, real(job.title)],
      [/current location|where are you (currently )?(based|located)|city of residence|^\W*(city|location)\W*$|location-input/, real(a.location) || real(c.location), /relocat|preferred|willing/],
      [/primary residence|where do you (live|reside)|place of residence|current city/, real(a.location) || real(c.location), /address|postal|pin ?code|zip|street/],
      [/how did you (hear|find|learn)|source of (this )?application|referral source/, real(a.howHeard)],
      [/earliest start|available to start|start date|date of joining/, real(a.earliestStart)],
      [/^\W*(country)\W*$|country of residence/, "India"],
    ];
  }

  // Answers for yes/no and choice questions: [question pattern, answer text]
  function choiceRules(ctx) {
    const a = ctx.answers || {};
    const heard = [a.howHeard, "Company website", "Careers", "Website", "Online", "Job board", "LinkedIn", "Internet", "Other"].filter(Boolean);
    return [
      // Must come before the authorisation rule: "require a work permit, visa or sponsorship?" is a different question.
      [/sponsor|(require|need)[^?]{0,70}(visa|work permit|work authori[sz]ation|immigration)/, a.needSponsorship || "No"],
      [/authori[sz]ed to work|legally (eligible|authori[sz]ed|allowed)|legal right to work|right to work|eligible to work|work permit/, ctx.jobInIndia === false ? "" : (a.authorizedIndia || "Yes")],
      [/relocat/, a.willingToRelocate || "Yes"],
      [/work(ing)? from (the )?office|on-?site|in-?office|hybrid|come to (the )?office/, a.willingOffice || "Yes"],
      [/notice\s*period|how soon can you join|joining/, a.noticePeriod],
      [/how did you (hear|find|learn)|source of (this )?(application|referral)|where did you (hear|find|learn)/, heard],
      [/previously (worked|been employed)|ever (worked|been employed) (at|for|with)|former employee|current employee of/, "No"],
      [/related to|relative|family member (works|employed)/, "No"],
      [/18 years|age of 18|at least 18|over 18|older than 18/, "Yes"],
      [/gender|sex\b/, a.gender || "Prefer not to say"],
      [/veteran|disabilit|race|ethnic|hispanic|latino|sexual orientation|transgender|pronoun/, "Decline"],
      [/country/, "India"],
      [/years of (relevant |work )?experience|experience level/, a.totalExperience],
    ];
  }

  const YES = /^(yes|y|true|i am|i do|i will|i can|agree)\b/, NO = /^(no|n|false|i am not|i do not|i don't|i will not)\b/;
  const DECLINE = /decline|prefer not|don'?t wish|do not wish|not to (say|disclose|answer)|rather not|choose not/;
  const daysOf = (s) => {
    s = norm(s);
    if (/immediate|right away|^now\b|^\s*0\s*days?\b/.test(s)) return 0;
    const m = s.match(/(\d+)\s*(?:\+|(?:-|–|to)\s*(\d+))?\s*(day|week|month)/);
    if (!m) return null;
    const n = m[2] ? (Number(m[1]) + Number(m[2])) / 2 : Number(m[1]);
    return n * (m[3] === "week" ? 7 : m[3] === "month" ? 30 : 1);
  };

  /** Pick the option that best matches an answer. options: [{text, el}] */
  function bestOption(options, answer) {
    if (Array.isArray(answer)) { for (const a of answer) { const o = bestOption(options, a); if (o) return o; } return null; }
    const want = norm(answer);
    if (!want) return null;
    const opts = options.filter((o) => norm(o.text) && !/^(select|choose|please select|--)/.test(norm(o.text)));
    const exact = opts.find((o) => norm(o.text) === want);
    if (exact) return exact;
    if (DECLINE.test(want) || want === "decline") return opts.find((o) => DECLINE.test(norm(o.text))) || null;
    if (YES.test(want)) return opts.find((o) => YES.test(norm(o.text))) || null;
    if (NO.test(want)) return opts.find((o) => NO.test(norm(o.text))) || null;
    const d = daysOf(want);
    if (d !== null) {
      let best = null, gap = Infinity;
      for (const o of opts) { const od = daysOf(o.text); if (od !== null && Math.abs(od - d) < gap) { best = o; gap = Math.abs(od - d); } }
      if (best) return best;
    }
    return opts.find((o) => norm(o.text).includes(want) || want.includes(norm(o.text))) || null;
  }

  const firstMatch = (rules, label) => rules.find(([re, v, not]) => v && re.test(label) && !(not && not.test(label)));

  // ---- the passes -------------------------------------------------------------------

  const toFile = (b64, name, type) => { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new File([u], name, { type }); };
  const putFile = (input, file) => { const dt = new DataTransfer(); dt.items.add(file); input.files = dt.files; for (const t of ["input", "change"]) input.dispatchEvent(new Event(t, { bubbles: true })); };
  const fileInputs = () => [...document.querySelectorAll("input[type=file]")];
  const pickResumeInput = (inputs) => inputs.find((i) => /resume|\bcv\b/.test(labelOf(i)) && !/cover/.test(labelOf(i))) || (inputs.length === 1 && !/cover/.test(labelOf(inputs[0])) ? inputs[0] : inputs.find((i) => !/cover/.test(labelOf(i))));

  // The form usually swaps the file input for the file's name once the upload works; some (Lever) keep the input.
  async function resumeLanded(input, name) {
    for (let t = 0; t < 9000; t += 250) {
      if ((document.body.innerText || "").includes(name)) return true;
      if (t >= 2500 && document.contains(input) && input.files?.length) return true; // Lever keeps the file in the input
      await sleep(250);
    }
    return document.contains(input) && !!input.files?.length;
  }

  async function attachFiles(ctx, report) {
    if (!ctx.pdf) return;
    const file = toFile(ctx.pdf, ctx.pdfName, "application/pdf");
    for (let attempt = 0; attempt < 2 && !report.resume; attempt++) {
      const input = pickResumeInput(fileInputs());
      if (!input) { if ((document.body.innerText || "").includes(ctx.pdfName)) report.resume = true; break; } // already attached
      if (input.files?.length) { report.resume = true; break; }
      putFile(input, file);
      report.resume = await resumeLanded(input, ctx.pdfName);
    }
    const cover = fileInputs().find((i) => /cover/.test(labelOf(i)));
    if (cover && ctx.coverLetter && !cover.files?.length) {
      putFile(cover, new File([ctx.coverLetter], ctx.pdfName.replace(/Resume/, "Cover_Letter").replace(/\.pdf$/, ".txt"), { type: "text/plain" }));
      report.filled.push("cover letter (file)");
    }
  }

  const isCombo = (el) => el.getAttribute("role") === "combobox" || el.hasAttribute("aria-autocomplete") || !!el.closest("[class*='select__control'], [class*='Select-control']");
  const controlOf = (input) => input.closest("[class*='select__control'], [class*='Select-control']");

  // The open menu's options for THIS dropdown only (pages also hide other lists, e.g. the phone-country picker).
  function comboOptions(input) {
    const box = controlOf(input);
    let opts = [];
    const lbId = input.getAttribute("aria-controls");
    const lb = lbId && document.getElementById(lbId);
    if (lb) opts = [...lb.querySelectorAll("[role=option]")];
    if (!opts.length && box?.parentElement) opts = [...box.parentElement.querySelectorAll("[role=option], [class*='select__option']")];
    if (!opts.length && !box) opts = [...document.querySelectorAll("[role=option]")].filter((o) => !o.closest("[class*='iti__']"));
    return opts.filter(visible);
  }
  async function waitOptions(input, ms) {
    for (let t = 0; t < ms; t += 100) { const o = comboOptions(input); if (o.length) return o; await sleep(100); }
    return [];
  }
  async function openCombo(input) {
    input.scrollIntoView({ block: "center" });
    input.focus({ preventScroll: true });
    // Keyboard open works for react-select; a plain mousedown does not always.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", keyCode: 40, which: 40, bubbles: true, cancelable: true }));
    let opts = await waitOptions(input, 700);
    if (!opts.length) {
      const c = controlOf(input) || input;
      for (const t of ["pointerdown", "mousedown", "mouseup", "click"]) c.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, button: 0 }));
      opts = await waitOptions(input, 700);
    }
    return opts;
  }
  const closeCombo = (input) => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true })); input.blur(); };

  async function pickCombo(input, answer) {
    const wants = [].concat(answer).filter(Boolean);
    if (!wants.length) return false;
    let options = await openCombo(input);
    const toOpts = (els) => els.map((el) => ({ text: el.innerText, el }));
    let opt = bestOption(toOpts(options), wants);
    if (!opt && (options.length > 12 || !options.length)) { // long list (countries) or search-as-you-type: narrow it by typing
      setValue(input, String(wants[0]).split(/[,(]/)[0].trim());
      await sleep(500);
      options = comboOptions(input);
      opt = bestOption(toOpts(options), wants) || (options.length === 1 ? { el: options[0] } : null);
    }
    if (!opt) { closeCombo(input); return false; }
    for (const t of ["pointerdown", "mousedown", "mouseup"]) opt.el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, button: 0 }));
    opt.el.click();
    await sleep(200);
    if (comboHasValue(input)) return true;
    closeCombo(input);
    return false;
  }

  const comboHasValue = (input) => {
    const box = input.closest("[class*='select__control'], [class*='Select-control']");
    return !!(box && box.querySelector("[class*='single-value'], [class*='multi-value'], [class*='singleValue']")) || !!input.value;
  };

  async function fill(ctx) {
    const report = { filled: [], todo: [], ai: [], resume: false, consent: [] };
    await attachFiles(ctx, report);
    const tr = textRules(ctx), cr = choiceRules(ctx);

    // Text inputs and textareas
    for (const el of document.querySelectorAll("input, textarea")) {
      const type = (el.type || "text").toLowerCase();
      if (["hidden", "submit", "button", "image", "reset", "password", "file", "checkbox", "radio", "search"].includes(type)) continue;
      if (el.disabled || el.readOnly || !visible(el) || /captcha/.test(el.name || "") || /requiredInput/.test(el.className || "")) continue;
      const label = labelOf(el);
      if (isCombo(el)) {
        if (comboHasValue(el)) continue;
        const rule = firstMatch(cr, label) || firstMatch(tr, label);
        if (rule && (await pickCombo(el, rule[1]))) { mark(el.closest("[class*='select__control']") || el, "ok"); report.filled.push(label.slice(0, 50)); }
        else if (isRequired(el, label)) { mark(el.closest("[class*='select__control']") || el, "todo"); report.todo.push(label.slice(0, 70)); }
        continue;
      }
      if (el.value && el.value.trim()) continue;
      let rule = firstMatch(tr, label);
      if (!rule && el.tagName === "TEXTAREA" && ctx.coverLetter && /cover letter|additional information|anything else|message to (the )?hiring/.test(label)) rule = [null, ctx.coverLetter];
      if (rule) { setValue(el, rule[1]); mark(el, "ok"); report.filled.push(label.slice(0, 50)); }
    }

    // Native selects
    for (const sel of document.querySelectorAll("select")) {
      if (sel.disabled || sel.value && sel.selectedIndex > 0) continue;
      const label = labelOf(sel);
      const rule = firstMatch(cr, label) || firstMatch(tr, label);
      const opt = rule && bestOption([...sel.options].map((o) => ({ text: o.text, el: o })), rule[1]);
      if (opt) { setValue(sel, opt.el.value); mark(sel, "ok"); report.filled.push(label.slice(0, 50)); }
      else if (isRequired(sel, label)) { mark(sel, "todo"); report.todo.push(label.slice(0, 70)); }
    }

    // Radio groups (yes/no questions and similar)
    const groups = new Map();
    for (const r of document.querySelectorAll("input[type=radio]")) { const k = r.name || r.closest("fieldset, [role=radiogroup]")?.id || ""; if (k) (groups.get(k) || groups.set(k, []).get(k)).push(r); }
    for (const radios of groups.values()) {
      if (radios.some((r) => r.checked)) continue;
      const q = groupLabel(radios[0]);
      const rule = firstMatch(cr, q);
      const opts = radios.map((r) => ({ text: r.labels?.[0]?.innerText || r.value || r.closest("label")?.innerText || "", el: r }));
      const opt = rule && bestOption(opts, rule[1]);
      if (opt) { (opt.el.labels?.[0] || opt.el).click(); report.filled.push(q.slice(0, 50)); }
      else if (radios.some((r) => isRequired(r, q))) { radios.forEach((r) => mark(r.closest("label") || r, "todo")); report.todo.push(q.slice(0, 70)); }
    }

    // Consent checkboxes ("I agree to the privacy policy")
    for (const cb of document.querySelectorAll("input[type=checkbox]")) {
      if (cb.checked || cb.disabled) continue;
      const label = labelOf(cb);
      if (ctx.options?.autoConsent && /privacy|terms|consent|i agree|i acknowledge|i confirm|i certify|data (protection|processing)|gdpr|information (provided|is) (true|accurate)/.test(label)
          && !/marketing|newsletter|text message|sms|whatsapp|other (job|opportunit)|future (job|opportunit)|job alerts?|talent (community|network)|demographic|diversity|eeo|self-identif|sensitive|special categor|race|ethnic|disabilit|veteran|gender/.test(label)) {
        (cb.labels?.[0] || cb).click(); report.consent.push(label.slice(0, 60));
      } else if (isRequired(cb, label)) { mark(cb.closest("label") || cb, "todo"); report.todo.push(label.slice(0, 70)); }
    }
    return report;
  }

  /** Empty free-text questions the AI should answer. */
  function questions() {
    const out = [];
    let n = 0;
    for (const el of document.querySelectorAll("textarea, input[type=text], input:not([type])")) {
      if (el.disabled || el.readOnly || !visible(el) || isCombo(el) || (el.value && el.value.trim()) || /captcha/.test(el.name || "") || /requiredInput|iti__/.test(el.className || "")) continue;
      const label = labelOf(el);
      const q = label.replace(/\s+\*$/, "");
      const open = el.tagName === "TEXTAREA" || /\?|describe|tell us|why|explain|what|how/.test(q);
      if (!open && !isRequired(el, label)) continue;
      if (q.length < 4 || /address line|street|zip|postal|pin ?code|passport|aadhaar|pan\b|date of birth|\bdob\b/.test(q)) continue;
      const id = el.dataset.jpq || (el.dataset.jpq = `q${++n}`);
      out.push({ id, question: q.slice(0, 300), kind: el.tagName === "TEXTAREA" ? "long" : "short", max_length: el.maxLength > 0 ? el.maxLength : el.tagName === "TEXTAREA" ? 2000 : 200 });
    }
    return out;
  }

  function answer(list) {
    const done = [];
    for (const { id, answer: text } of list || []) {
      const el = document.querySelector(`[data-jpq="${CSS.escape(id)}"]`);
      if (!el || !text || el.value) continue;
      setValue(el, el.maxLength > 0 ? text.slice(0, el.maxLength) : text);
      mark(el, "ai");
      done.push(id);
    }
    return done;
  }

  /** Required fields that are still empty. */
  function missingRequired() {
    const miss = [];
    for (const el of document.querySelectorAll("input, textarea, select")) {
      const type = (el.type || "").toLowerCase();
      if (["hidden", "submit", "button", "file", "search"].includes(type) || el.disabled || !visible(el) || /requiredInput|iti__/.test(el.className || "")) continue;
      const label = labelOf(el);
      if (!isRequired(el, label)) continue;
      if (type === "radio") { const g = document.querySelectorAll(`input[type=radio][name="${CSS.escape(el.name)}"]`); if (![...g].some((r) => r.checked)) miss.push(groupLabel(el)); continue; }
      if (type === "checkbox") { if (!el.checked) miss.push(label); continue; }
      if (isCombo(el)) { if (!comboHasValue(el)) miss.push(label); continue; }
      if (!String(el.value || "").trim()) miss.push(label);
    }
    return [...new Set(miss.map((m) => m.slice(0, 70)))];
  }

  window.JobPilotFill = { fill, questions, answer, missingRequired, labelOf };
})();
