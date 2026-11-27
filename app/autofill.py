"""Open a job's application form in a visible Chrome window and fill it in.

JobPilot attaches the tailored resume and types your contact details, links,
cover letter and saved answers (notice period, CTC, ...). It never clicks
Submit: you check the form, answer dropdowns and custom questions, complete any
captcha, and submit it yourself. Greenhouse, Lever and Ashby forms all use
captchas, so a human has to finish the submission anyway.

Login-walled job sites (LinkedIn, Naukri, Indeed, ...) are not automated; their
terms forbid it and accounts get restricted.
"""
from __future__ import annotations

import logging
import re
import threading
import time
from pathlib import Path
from urllib.parse import urlparse

from .config import DATA_DIR
from .profile import Preferences
from .schemas import Resume

log = logging.getLogger(__name__)

BLOCKED_HOSTS = ("linkedin.com", "naukri.com", "indeed.", "glassdoor.", "foundit.in", "monster", "instahyre.com",
                 "iimjobs.com", "hirist.", "shine.com", "timesjobs.com", "apna.co", "wellfound.com")
KNOWN_ATS = {"greenhouse.io": "Greenhouse", "lever.co": "Lever", "ashbyhq.com": "Ashby"}
MAX_WAIT_SECONDS = 45 * 60

_lock = threading.Lock()
_status: dict[int, dict] = {}


def ats_name(url: str) -> str:
    host = urlparse(url or "").netloc.lower()
    return next((v for k, v in KNOWN_ATS.items() if host.endswith(k)), "")


def supported(url: str) -> bool:
    p = urlparse(url or "")
    return p.scheme in ("http", "https") and not any(b in p.netloc.lower() for b in BLOCKED_HOSTS)


def status(app_id: int) -> dict | None:
    return _status.get(app_id)


def busy() -> bool:
    return _lock.locked()


# ---- field rules ------------------------------------------------------------

def _url(v: str) -> str:
    v = (v or "").strip()
    if not v or v.startswith("["):
        return ""
    return v if v.startswith("http") else f"https://{v}"


def build_rules(resume: Resume, cover_letter: str, prefs: Preferences) -> list[dict]:
    """Ordered rules: the first rule whose pattern matches a field's label text fills it.

    p = regex on the label/name/id/placeholder text, v = value, x = exclude regex,
    ta = textarea only.
    """
    first, _, last = resume.name.strip().partition(" ")
    current = resume.experience[0] if resume.experience else None
    rules: list[dict] = []
    for key, value in prefs.application_answers.items():
        if value and key.strip():
            words = [re.escape(w) for w in key.lower().split()]
            rules.append({"p": r"[\s_-]*".join(words), "v": value})
    rules += [
        {"p": r"first[\s_-]*name|given[\s_-]*name|\bfname\b|preferred[\s_-]*(first[\s_-]*)?name|chosen[\s_-]*name", "v": first},
        {"p": r"last[\s_-]*name|surname|family[\s_-]*name|\blname\b", "v": last},
        {"p": r"e-?mail", "v": resume.contact.email},
        {"p": r"phone|mobile|\btel\b|contact[\s_-]*number", "v": resume.contact.phone},
        {"p": r"linked[\s_-]*in", "v": _url(resume.contact.linkedin)},
        {"p": r"git[\s_-]*hub", "v": _url(resume.contact.github)},
        {"p": r"current[\s_-]*(company|employer|organi[sz]ation)|present[\s_-]*employer|\borg\b",
         "v": current.company if current else ""},
        {"p": r"current[\s_-]*(job[\s_-]*)?(title|role|designation)|^\W*designation", "v": current.title if current else ""},
        {"p": r"current[\s_-]*location|\bcity\b|^\W*location\b|location[\s_-]*input", "v": resume.contact.location,
         "x": r"preferred|relocat|willing"},
        {"p": r"full[\s_-]*name|your[\s_-]*name|_systemfield_name|^\W*name\W*$|^\W*name\b",
         "v": resume.name, "x": r"employee|refer|company|school|college|university|manager|emergency|reference"},
        {"p": r"cover[\s_-]*letter|additional[\s_-]*information|why[^?]{0,60}(interested|join|work|apply)|tell us about yourself",
         "v": cover_letter, "ta": True},
    ]
    # Don't type template placeholders like "[30 days]" into real forms.
    return [r for r in rules if r["v"] and not str(r["v"]).strip().startswith("[")]


FILL_JS = r"""
(d) => {
  const norm = s => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const labelOf = el => {
    const lab = [];
    if (el.labels && el.labels.length) lab.push(...[...el.labels].map(l => l.innerText));
    const lb = el.getAttribute('aria-labelledby');
    if (lb) lab.push(...lb.split(/\s+/).map(id => (document.getElementById(id) || {}).innerText || ''));
    lab.push(el.getAttribute('aria-label') || '');
    const t = [...lab, el.placeholder || '', el.name || '', el.id || '', el.getAttribute('autocomplete') || ''];
    if (norm(lab.join(' ')).length < 4) {
      // No usable <label>: use the nearest small container's text (the question).
      for (const sel of ['li.application-question', '.application-question', '[class*="question"]', '[class*="field"]', 'label']) {
        const wrap = el.closest(sel);
        if (wrap && wrap.innerText && wrap.innerText.length < 400) { t.push(wrap.innerText); break; }
      }
    }
    return norm(t.join(' '));
  };
  const setVal = (el, v) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    for (const ev of ['input', 'change', 'blur']) el.dispatchEvent(new Event(ev, { bubbles: true }));
  };
  const isCombo = el => el.getAttribute('role') === 'combobox' || el.hasAttribute('aria-autocomplete')
    || el.getAttribute('aria-haspopup') === 'listbox' || !!el.closest('[class*="select__"], [class*="Select-"]');
  const filled = [], todo = [], seenGroups = new Set();
  for (const el of document.querySelectorAll('input, textarea')) {
    const type = (el.type || 'text').toLowerCase();
    if (['hidden', 'submit', 'button', 'image', 'reset', 'password', 'file', 'search'].includes(type)) continue;
    if (el.disabled || el.readOnly || el.offsetParent === null) continue;
    if (el.name === 'g-recaptcha-response' || el.name === 'h-captcha-response') continue;
    const key = labelOf(el);
    const required = el.required || el.getAttribute('aria-required') === 'true' || /\*/.test(key);
    if (['checkbox', 'radio'].includes(type) || isCombo(el)) {
      const group = el.name || el.id;
      if (required && !(group && seenGroups.has(group))) {
        if (group) seenGroups.add(group);
        const q = el.closest('fieldset, li.application-question, .application-question, [class*="question"], [class*="field"]');
        const text = q && q.innerText && q.innerText.length < 400 ? norm(q.innerText) : key;
        el.style.outline = '2px solid #e69500'; todo.push(text.slice(0, 60));
      }
      continue;
    }
    if (el.value && el.value.trim()) { continue; }
    let done = false;
    for (const r of d.rules) {
      if (r.ta && el.tagName !== 'TEXTAREA') continue;
      if (!new RegExp(r.p, 'i').test(key)) continue;
      if (r.x && new RegExp(r.x, 'i').test(key)) continue;
      setVal(el, r.v); el.style.outline = '2px solid #1b8a4b'; filled.push(key.slice(0, 60)); done = true; break;
    }
    if (!done && required) { el.style.outline = '2px solid #e69500'; todo.push(key.slice(0, 60)); }
  }
  for (const el of document.querySelectorAll('select')) {
    const key = labelOf(el);
    if ((el.required || /\*/.test(key)) && !el.value) { el.style.outline = '2px solid #e69500'; todo.push(key.slice(0, 60)); }
  }
  return { filled, todo };
}
"""

FILES_JS = r"""
() => [...document.querySelectorAll('input[type=file]')].map(el => {
  const t = [el.name, el.id, el.getAttribute('aria-label') || '', ...(el.labels ? [...el.labels].map(l => l.innerText) : [])];
  const wrap = el.closest('label, .application-question, [class*="field"], [class*="upload"], [class*="question"]');
  if (wrap) t.push(wrap.innerText.slice(0, 120));
  return t.join(' ').toLowerCase();
})
"""

BANNER_JS = r"""
(msg) => {
  const id = 'jobpilot-banner'; let b = document.getElementById(id);
  if (!b) { b = document.createElement('div'); b.id = id; document.body.appendChild(b); }
  b.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483647;background:#14243a;color:#fff;' +
    'font:14px/1.45 -apple-system,Segoe UI,sans-serif;padding:12px 16px;border-radius:8px;box-shadow:0 4px 18px rgba(0,0,0,.3)';
  b.textContent = msg;
  b.onclick = () => b.remove();
}
"""


def fill_page(page, resume: Resume, pdf: Path, cover_letter: str, prefs: Preferences) -> dict:
    """Fill every frame of an open Playwright page. Returns a report."""
    rules = build_rules(resume, cover_letter, prefs)
    report = {"filled": [], "todo": [], "resume_attached": False}

    # Attach the resume first: Lever and Ashby parse it and prefill fields, and
    # the text pass below never overwrites a field that already has a value.
    for frame in page.frames:
        try:
            keys = frame.evaluate(FILES_JS)
        except Exception:  # noqa: BLE001 - cross-origin or detached frame
            continue
        if not keys:
            continue
        idx = next((i for i, k in enumerate(keys) if re.search(r"resume|\bcv\b", k) and "cover" not in k), None)
        if idx is None and len(keys) == 1 and "cover" not in keys[0]:
            idx = 0
        if idx is not None:
            frame.locator("input[type=file]").nth(idx).set_input_files(str(pdf))
            report["resume_attached"] = True
            page.wait_for_timeout(3000)
            break

    for frame in page.frames:
        try:
            r = frame.evaluate(FILL_JS, {"rules": rules})
        except Exception:  # noqa: BLE001
            continue
        report["filled"] += r["filled"]
        report["todo"] += r["todo"]
    report["todo"] = list(dict.fromkeys(report["todo"]))
    return report


def _banner(report: dict) -> str:
    parts = [f"JobPilot filled {len(report['filled'])} field(s)"]
    parts.append("and attached your tailored resume." if report["resume_attached"] else
                 "but found no resume upload field, so attach the PDF yourself.")
    if report["todo"]:
        parts.append(f"{len(report['todo'])} required field(s) need you (orange outline).")
    parts.append("Check everything, complete the captcha, press Submit, then close this window "
                 "and click 'I applied' in JobPilot. (Click to hide.)")
    return " ".join(parts)


def _run(app_id: int, url: str, resume: Resume, pdf: Path, cover_letter: str, prefs: Preferences) -> None:
    from playwright.sync_api import sync_playwright

    try:
        with sync_playwright() as p:
            ctx = p.chromium.launch_persistent_context(
                str(DATA_DIR / "browser"), headless=False, viewport=None, args=["--start-maximized"])
            page = ctx.pages[0] if ctx.pages else ctx.new_page()
            _status[app_id] = {"state": "loading", "message": f"Opening {url}"}
            page.goto(url, wait_until="load", timeout=60000)
            page.wait_for_timeout(2500)
            report = fill_page(page, resume, pdf, cover_letter, prefs)
            try:
                page.evaluate(BANNER_JS, _banner(report))
            except Exception:  # noqa: BLE001
                pass
            page.bring_to_front()
            _status[app_id] = {"state": "filled", "message": _banner(report).replace(" (Click to hide.)", ""),
                               "report": report}
            # Keep the browser open until you close the window (or 45 minutes pass).
            deadline = time.time() + MAX_WAIT_SECONDS
            while time.time() < deadline and any(not pg.is_closed() for pg in ctx.pages):
                try:
                    next(pg for pg in ctx.pages if not pg.is_closed()).wait_for_timeout(1000)
                except Exception:  # noqa: BLE001 - window closed between checks
                    break
            try:
                ctx.close()
            except Exception:  # noqa: BLE001
                pass
            _status[app_id] = {**_status[app_id], "state": "closed"}
    except Exception as exc:  # noqa: BLE001
        log.exception("autofill failed")
        msg = str(exc).splitlines()[0][:300]
        if "Executable doesn't exist" in str(exc):
            msg = "Chromium for Playwright is not installed. Run: uv run playwright install chromium"
        _status[app_id] = {"state": "error", "message": f"Autofill failed: {msg}"}
    finally:
        _lock.release()


def start(app_id: int, url: str, resume: Resume, pdf: Path, cover_letter: str, prefs: Preferences) -> None:
    if not supported(url):
        raise RuntimeError("Autofill doesn't run on login-walled job sites (LinkedIn, Naukri, Indeed, ...). "
                           "Open the page and apply there yourself.")
    if not _lock.acquire(blocking=False):
        raise RuntimeError("An autofill window is already open. Close it first.")
    _status[app_id] = {"state": "starting", "message": "Starting browser…"}
    threading.Thread(target=_run, args=(app_id, url, resume, pdf, cover_letter, prefs), daemon=True).start()
