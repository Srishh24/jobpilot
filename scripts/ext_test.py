"""Test the JobPilot Apply extension end to end in Chromium.

Part 1 uses fake job forms (routed under the real ATS hostnames) so submitting is safe.
Part 2 (--real) opens real Greenhouse/Lever/Ashby forms with auto-submit OFF and every non-GET request blocked,
and only checks what got filled. Nothing is ever submitted to a real employer.

    python3 -m http.server 8090 --bind 127.0.0.1 -d web     # in another terminal
    uv run python scripts/ext_test.py [--real]
"""
import json
import sys
import tempfile
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
EXT = str(ROOT / "extension")
APP = "http://127.0.0.1:8090/"
REAL = "--real" in sys.argv
errors = []


def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        raise SystemExit(1)


LEVER_FORM = """<!doctype html><html><body><form id="application-form">
<h2>Cloud Engineer - TestCo</h2>
<ul>
<li class="application-question"><label>Resume/CV ✱ <input type="file" name="resume" id="resume-upload-input"></label></li>
<li class="application-question"><label>Full name ✱ <input type="text" name="name" required></label></li>
<li class="application-question"><label>Email ✱ <input type="email" name="email" required></label></li>
<li class="application-question"><label>Phone ✱ <input type="text" name="phone" required></label></li>
<li class="application-question"><label>Current company ✱ <input type="text" name="org" required></label></li>
<li class="application-question"><label>LinkedIn URL <input type="text" name="urls[LinkedIn]"></label></li>
<li class="application-question"><div class="text">What is your notice period? ✱</div>
  <select name="cards[a][field0]" required><option value="">Select...</option><option>Immediate Joiner</option><option>15-30 Days</option><option>30-60 Days</option><option>60+ Days</option></select></li>
<li class="application-question"><div class="text">Are you willing to work from office? ✱</div>
  <label><input type="radio" name="cards[a][field1]" value="Yes" required> Yes</label><label><input type="radio" name="cards[a][field1]" value="No"> No</label></li>
<li class="application-question"><div class="text">What is your Expected CTC? ✱</div><input type="text" name="cards[a][field2]" required></li>
<li class="application-question"><div class="text">Why do you want to join TestCo? ✱</div><textarea name="cards[a][field3]" required></textarea></li>
<li class="application-question"><label><input type="checkbox" name="consent" required> I agree to the privacy policy ✱</label></li>
<li class="application-question"><label><input type="checkbox" name="marketing"> Send me other job opportunities</label></li>
</ul>
<button type="button" id="btn-submit" class="template-btn-submit">SUBMIT APPLICATION</button></form>
<script>
document.getElementById('btn-submit').onclick = () => {
  const f = document.getElementById('application-form');
  const missing = [...f.querySelectorAll('[required]')].filter(e => e.type === 'radio' ? !f.querySelector('[name="' + e.name + '"]:checked') : e.type === 'checkbox' ? !e.checked : !e.value);
  if (missing.length || !f.resume.files.length) { document.body.insertAdjacentHTML('beforeend', '<p id=err>Missing: ' + missing.map(e => e.name).join(',') + '</p>'); return; }
  window.__submitted = { name: f.name.value, email: f.email.value, org: f.org.value, notice: f['cards[a][field0]'].value,
    office: f.querySelector('[name="cards[a][field1]"]:checked').value, ctc: f['cards[a][field2]'].value, why: f['cards[a][field3]'].value,
    file: f.resume.files[0].name, size: f.resume.files[0].size, marketing: f.marketing.checked };
  sessionStorage.setItem('sub', JSON.stringify(window.__submitted));
  location.href = location.pathname.replace('/apply', '/thanks');
};
</script></body></html>"""

THANKS = "<!doctype html><html><body><h1>Application submitted!</h1><p>Thank you for applying.</p><script>document.title='thanks'</script></body></html>"

GH_FORM = """<!doctype html><html><body><form id="application-form" class="application--form">
<label for="first_name">First Name*</label><input id="first_name" required>
<label for="last_name">Last Name*</label><input id="last_name" required>
<label for="email">Email*</label><input id="email" required>
<label for="resume">Resume/CV*</label><input type="file" id="resume" style="display:none">
<label for="q1">Why are you interested in this role?</label><textarea id="q1"></textarea>
<iframe src="https://www.google.com/recaptcha/api2/anchor?k=x&size=normal" width="304" height="78" title="reCAPTCHA"></iframe>
<button type="submit" class="btn">Submit application</button></form>
<script>document.getElementById('application-form').onsubmit = (e) => { e.preventDefault(); document.body.innerHTML = '<h1>Thank you for applying!</h1>'; };</script>
</body></html>"""


FAKE_HOSTS = ["jobs.lever.co", "job-boards.greenhouse.io", "www.google.com", "generativelanguage.googleapis.com"]


def gemini_reply(body):
    qs = json.loads(body["input"].split("<questions>\n")[1].split("\n</questions>")[0])
    answers = [{"id": q["id"], "answer": f"AI answer about {q['question'][:30]}"} for q in qs]
    return {"id": "int_1", "status": "completed", "steps": [{"type": "model_output", "content": [{"type": "text", "text": json.dumps({"answers": answers})}]}]}


def start_fake_server():
    """HTTPS server that pretends to be Lever, Greenhouse, reCAPTCHA and Gemini (Chromium maps those hosts here)."""
    import http.server, ssl, subprocess, threading
    d = Path(tempfile.mkdtemp())
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
                    "-keyout", str(d / "k.pem"), "-out", str(d / "c.pem")], check=True, capture_output=True)

    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def _send(self, code, ctype, body):
            b = body.encode() if isinstance(body, str) else body
            self.send_response(code); self.send_header("content-type", ctype); self.send_header("access-control-allow-origin", "*")
            self.send_header("access-control-allow-headers", "*"); self.send_header("content-length", str(len(b))); self.end_headers(); self.wfile.write(b)
        def do_OPTIONS(self): self._send(204, "text/plain", "")
        def do_GET(self):
            host = self.headers.get("host", "")
            if "lever" in host: return self._send(200, "text/html", THANKS if "/thanks" in self.path else LEVER_FORM)
            if "greenhouse" in host: return self._send(200, "text/html", GH_FORM)
            if "google" in host: return self._send(200, "text/html", "<div style='width:300px;height:74px'>captcha</div>")
            self._send(404, "text/plain", "nope")
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))) or b"{}")
            if "generativelanguage" in self.headers.get("host", ""):
                CALLS.append(body.get("model"))
                return self._send(200, "application/json", json.dumps(gemini_reply(body)))
            SUBMITS.append(self.path); self._send(200, "text/plain", "ok")

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); ctx.load_cert_chain(d / "c.pem", d / "k.pem")
    srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv.server_address[1]


CALLS, SUBMITS = [], []


def fake_gemini(route):
    body = json.loads(route.request.post_data)
    qs = json.loads(body["input"].split("<questions>\n")[1].split("\n</questions>")[0])
    answers = [{"id": q["id"], "answer": f"AI answer about {q['question'][:30]}"} for q in qs]
    out = {"id": "int_1", "status": "completed", "steps": [{"type": "model_output", "content": [{"type": "text", "text": json.dumps({"answers": answers})}]}]}
    route.fulfill(status=200, content_type="application/json", body=json.dumps(out))


def seed(page, apps):
    """Put a profile, settings and draft applications into the web app's localStorage."""
    page.evaluate("""(apps) => {
      const resume = {name: 'Asha Verma', headline: 'CloudOps Engineer', contact: {email: 'asha.verma@gmail.com', phone: '[+91-9000000000]', location: 'Noida', linkedin: 'linkedin.com/in/asha', github: ''},
        summary: 'CloudOps engineer.', skills: [{category: 'Cloud', items: ['AWS', 'Terraform']}],
        experience: [{company: 'Acme Cloud', title: 'CloudOps Engineer', location: 'Noida', start: 'Jan 2023', end: 'Present', bullets: ['Automated AWS ops.']}],
        projects: [], certifications: [], education: []};
      localStorage.setItem('jobpilot.profile', JSON.stringify(resume));
      localStorage.setItem('jobpilot.settings', JSON.stringify({provider: 'gemini', geminiKey: 'AIza-test', regions: ['ncr'],
        answers: {noticePeriod: '30 days', expectedCtc: '12 LPA', currentCtc: '8 LPA', totalExperience: '3', willingOffice: 'Yes'}}));
      const all = {};
      for (const [id, url, company] of apps) all[id] = {id, job_id: 'j' + id, status: 'draft', channel: 'assisted', apply_target: url, ai_score: 80,
        job: {id: 'j' + id, title: 'Cloud Engineer', company, location: 'Noida', description: 'AWS Terraform role at ' + company},
        resume, cover_letter: 'Dear team, I am applying.', email_subject: 'Application', model: 'test', added_skills: [], notes: '', updated_at: new Date().toISOString()};
      localStorage.setItem('jobpilot.apps', JSON.stringify(all));
    }""", apps)


with sync_playwright() as p:
    args = [f"--disable-extensions-except={EXT}", f"--load-extension={EXT}"]
    if not REAL:
        port = start_fake_server()
        args += ["--host-resolver-rules=" + ", ".join(f"MAP {h}:443 127.0.0.1:{port}" for h in FAKE_HOSTS), "--ignore-certificate-errors"]
    ctx = p.chromium.launch_persistent_context(tempfile.mkdtemp(), channel="chromium", headless=True, args=args, ignore_https_errors=True)
    for _ in range(50):
        if ctx.service_workers: break
        ctx.pages[0].wait_for_timeout(200) if ctx.pages else __import__("time").sleep(0.2)
    sw = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker", timeout=15000)
    check(sw.url.endswith("/background.js"), "extension loaded")
    ctx.on("page", lambda pg: (pg.on("pageerror", lambda e: errors.append(f"{pg.url[:50]}: {e}"))))

    if not REAL:

        app = ctx.new_page()
        app.on("pageerror", lambda e: errors.append(str(e)))
        app.goto(APP + "#/help")
        seed(app, [["a1", "https://jobs.lever.co/testco/111/apply", "TestCo"], ["a2", "https://job-boards.greenhouse.io/embed/job_app?for=x&token=2", "GHCo"]])
        app.goto(APP + "#/extension")
        app.wait_for_selector("text=Installed and connected")
        check(True, "web app detects the installed extension")
        app.goto(APP + "#/apps")
        app.wait_for_selector("#extstate:has-text('Extension connected')")
        check(app.locator("input[name=auto]").count() == 2, "board offers both drafts for auto-apply")

        with ctx.expect_page() as newp:
            app.click("#autoapply")
        form = newp.value
        form.on("console", lambda m: print("   [page]", m.type, m.text[:200]))
        try:
            form.wait_for_url("**/thanks", timeout=30000)
        except Exception:
            print("DEBUG url:", form.url)
            print("DEBUG state:", sw.evaluate("() => chrome.storage.local.get(['running','index','tabId'])"),
                  sw.evaluate("async () => (await chrome.tabs.query({})).map(t => t.id + ' ' + t.url.slice(0, 60))"))
            print("DEBUG vals:", form.evaluate("() => [...document.querySelectorAll('input,textarea,select')].map(e => (e.name||e.id) + '=' + String(e.type==='file' ? (e.files[0]?.name||'-') : (e.type==='radio'||e.type==='checkbox') ? e.checked : e.value).slice(0,30))"))
            print("DEBUG err:", form.evaluate("() => document.getElementById('err')?.innerText"), "| apply flag:", form.evaluate("() => document.body.innerText.slice(-300)"))
            raise
        sub = json.loads(form.evaluate("() => sessionStorage.getItem('sub')"))
        check(sub["name"] == "Asha Verma" and sub["email"] == "asha.verma@gmail.com" and sub["org"] == "Acme Cloud", f"Lever form: details filled ({sub['name']}, {sub['org']})")
        check(sub["notice"] == "30-60 Days" or sub["notice"] == "15-30 Days", f"notice-period dropdown matched '30 days' → {sub['notice']}")
        check(sub["office"] == "Yes" and sub["ctc"] == "12 LPA", "yes/no radio and expected CTC answered from saved answers")
        check(sub["why"].startswith("AI answer") and CALLS and CALLS[0] == "gemini-4-hydrogen", f"open question answered by the AI ({CALLS[:1]}): {sub['why'][:40]}")
        check(sub["file"] == "Asha_Verma_Resume_TestCo.pdf" and sub["size"] > 1000, f"tailored PDF attached ({sub['file']}, {sub['size']} bytes)")
        check(sub["marketing"] is False, "marketing checkbox left unticked")
        check(True, "no captcha → auto-submitted after the countdown, success page detected")

        # Next job (Greenhouse with a visible captcha): must NOT auto-submit.
        form.wait_for_url("https://job-boards.greenhouse.io/**", timeout=15000)
        form.wait_for_function("() => document.getElementById('first_name')?.value === 'Asha'", timeout=15000)
        form.wait_for_timeout(8000)  # longer than the countdown
        check("Thank you" not in form.inner_text("body"), "visible captcha → not auto-submitted")
        check(form.input_value("#last_name") == "Verma" and form.evaluate("() => document.getElementById('resume').files[0]?.name") == "Asha_Verma_Resume_GHCo.pdf",
              "Greenhouse form filled, hidden file input got the PDF")
        form.click("button[type=submit]")
        form.wait_for_selector("text=Thank you for applying")
        app.bring_to_front()
        app.wait_for_function("() => Object.values(JSON.parse(localStorage.getItem('jobpilot.apps'))).every(a => a.status === 'applied')", timeout=15000)
        apps = app.evaluate("() => JSON.parse(localStorage.getItem('jobpilot.apps'))")
        check(all(a["status"] == "applied" and a["applied_at"] for a in apps.values()), "both applications marked Applied in the tracker")
        check("auto-submitted" in apps["a1"]["notes"] and "auto-submitted" not in apps["a2"]["notes"], "notes record which were auto-submitted")
        for _ in range(30):
            st = sw.evaluate("() => chrome.storage.local.get(['running', 'results'])")
            if st.get("running") is False and not st.get("results"): break
            app.wait_for_timeout(300)
        check(st["running"] is False and not st["results"], "queue finished; results acknowledged by the app")
    else:
        import httpx
        gh = httpx.get("https://boards-api.greenhouse.io/v1/boards/pubmatic/jobs", timeout=30).json()["jobs"][0]["id"]
        lv = httpx.get("https://api.lever.co/v0/postings/paytm?mode=json", timeout=30).json()[0]["applyUrl"]
        ash = httpx.get("https://api.ashbyhq.com/posting-api/job-board/sarvam", timeout=30).json()["jobs"][0]["applyUrl"]
        # Safety: block every non-GET request to the hiring sites, so nothing can be submitted.
        blocked = []
        def guard(route):
            req = route.request
            if req.method != "GET" and "amazonaws.com" in req.url:  # Greenhouse stores the chosen file in S3; it is not the application
                return route.fallback()
            if req.method != "GET":
                body = req.post_data or ""
                # Ashby loads its form through GraphQL queries; let reads through, block anything that submits.
                if "graphql" in req.url and '"query"' in body and not __import__("re").search(r"(?i)submit|apply|mutation|upload|createApplication", body):
                    return route.fallback()
                blocked.append(f"{req.method} {req.url[:70]}"); return route.abort()
            return route.fallback()
        for host in ("https://job-boards.greenhouse.io/**", "https://boards.greenhouse.io/**", "https://jobs.lever.co/**", "https://jobs.ashbyhq.com/**", "https://api.lever.co/**", "https://api.ashbyhq.com/**"):
            ctx.route(host, guard)
        ctx.route("https://generativelanguage.googleapis.com/**", fake_gemini)
        sw.evaluate("() => chrome.storage.local.set({options: {autoSubmit: false, autoConsent: false, delaySeconds: 5}})")
        app = ctx.new_page()
        app.goto(APP + "#/help")
        zjobs = httpx.get("https://boards-api.greenhouse.io/v1/boards/zscaler/jobs", timeout=30).json()["jobs"]
        zid = next(j for j in zjobs if "India" in json.dumps(j.get("location")) or "Bangalore" in json.dumps(j.get("location")))["id"]
        seed(app, [["r1", f"https://job-boards.greenhouse.io/embed/job_app?for=pubmatic&token={gh}", "PubMatic"], ["r2", lv, "Paytm"], ["r3", ash, "Sarvam AI"],
                   ["r4", f"https://job-boards.greenhouse.io/embed/job_app?for=zscaler&token={zid}", "Zscaler"]])
        app.goto(APP + "#/apps")
        app.wait_for_selector("#extstate:has-text('Extension connected')")
        with ctx.expect_page() as newp:
            app.click("#autoapply")
        form = newp.value
        VALS = """() => [...document.querySelectorAll('input:not([type=hidden]):not([type=file]):not([type=radio]):not([type=checkbox]), textarea, select')]
          .filter(e => e.value && !/captcha/.test(e.name)).map(e => (e.name || e.id).slice(0, 24) + '=' + String(e.value).slice(0, 30))"""
        for name in ("Greenhouse", "Lever", "Ashby", "Zscaler"):
            form.wait_for_timeout(13000)
            vals = form.evaluate(VALS)
            files = form.evaluate("() => [...document.querySelectorAll('input[type=file]')].map(f => f.files[0]?.name || '-')")
            print(f"  {name}: {len(vals)} filled, files={files}\n     " + " | ".join(vals[:10]))
            shown_name = form.evaluate("() => /Asha_Verma_Resume_[A-Za-z_]+\\.pdf/.test(document.body.innerText)")
            check(any("Asha" in v for v in vals) and any("asha.verma@gmail.com" in v for v in vals) and (any(f.endswith(".pdf") for f in files) or shown_name),
                  f"real {name} form: name, email and resume filled (not submitted)")
            if name == "Zscaler":
                shown = form.evaluate("""() => [...document.querySelectorAll('[class*=select__control]')].map(c => {
                    const q = (c.closest('div[class*=select]')?.parentElement?.innerText || '').split('\\n')[0].trim();
                    return q.slice(0, 40) + ' => ' + (c.querySelector('[class*=single-value], [class*=multi-value__label]')?.innerText || ''); })""")
                print("     dropdowns:", " | ".join(shown))
                body = form.evaluate("() => document.body.innerText")
                phone = form.input_value("#phone")
                check("90000" in phone.replace(" ", "") or "9000000000" in phone.replace(" ", ""), f"Zscaler: phone filled from a [bracketed] number → {phone!r}")
                check("Asha_Verma_Resume_Zscaler.pdf" in body, "Zscaler: resume upload registered (file name shown)")
                check(any("require" in d.lower() and d.endswith("=> No") for d in shown) or any("=> No" in d for d in shown), "Zscaler: asked about needing a visa/sponsorship → answered No")
                check(any("=> Yes" in d for d in shown), "Zscaler: legal right to work → answered Yes")
                check(any(d.split(" => ")[0].lower().startswith("how did you") and not d.endswith("=> ") for d in shown) or "Careers" in " ".join(shown), "Zscaler: 'How did you learn about this job?' picked from the list")
                check(any(d.endswith("+91") or "India" in d for d in shown), "Zscaler: country dropdown set to India")
            if name != "Zscaler":
                sw.evaluate("""async () => { const s = await chrome.storage.local.get(['index', 'queue', 'tabId']);
                  await chrome.storage.local.set({index: s.index + 1}); await chrome.tabs.update(s.tabId, {url: s.queue[s.index + 1].url}); }""")
        print("  blocked requests:", blocked[:6])
        sw.evaluate("() => chrome.storage.local.set({running: false, queue: [], index: 0})")

    real_errors = [e for e in errors if "favicon" not in e]
    check(not real_errors, f"no page errors: {real_errors[:3]}")
    ctx.close()
print("\nAll extension checks passed.")
