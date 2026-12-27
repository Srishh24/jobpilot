"""Discover with AI on: jobs are checked in batches, stuck errors are retried, and a busy AI never leaves the page empty.
Gemini is mocked (1.5 s per request). No real AI or job APIs are called.
    python3 -m http.server 8090 --bind 127.0.0.1 -d web     # in another terminal
    uv run python scripts/discover_test.py resume.json [--shots]
"""
import json
import re
import sys
import time

from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8090/"
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
R = json.load(open(ARGS[0] if ARGS else "/tmp/r.json"))  # a master resume as JSON
errors, calls = [], []
mode = {"busy": False, "mangle": False, "broken": 0}
SHOTS = "--shots" in sys.argv  # save screenshots to /tmp/discover-*.png


def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        raise SystemExit(1)


def sse(text):
    ev = [("step.delta", {"index": 0, "delta": {"type": "text", "text": text}, "event_type": "step.delta"}),
          ("interaction.completed", {"interaction": {"id": "i", "status": "completed"}, "event_type": "interaction.completed"})]
    return "".join(f"event: {e}\ndata: {json.dumps(d)}\n\n" for e, d in ev)


def gemini(route):
    body = json.loads(route.request.post_data)
    ids = re.findall(r'<job id="([^"]+)">', body["input"])
    calls.append(len(ids))
    time.sleep(1.5)
    if mode["broken"] and len(ids) > 4:  # an answer cut off half-way (only for big batches)
        mode["broken"] -= 1
        return route.fulfill(status=200, headers={"content-type": "text/event-stream"}, body=sse('{"results": [{"id": "'))
    if mode["busy"]:
        return route.fulfill(status=503, headers={"content-type": "application/json"},
                             body=json.dumps({"error": {"code": 503, "message": "The model is overloaded.", "status": "UNAVAILABLE"}}))
    # Every other job is a good fit, so some pass and some don't.
    res = [{"id": (f' "{i.upper()}"' if mode["mangle"] else i), "match_score": 72 if n % 2 == 0 else 30, "match_reasons": "Python and LLM evaluation overlap.", "experience_required": "0-2 years",
            "seniority": "junior", "required_skills": ["Python"], "missing_skills": ["Docker"]} for n, i in enumerate(ids)]
    route.fulfill(status=200, headers={"content-type": "text/event-stream"}, body=sse(json.dumps({"results": res})))


with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page(viewport={"width": 1366, "height": 900})
    pg.on("pageerror", lambda e: errors.append(str(e)))
    # Log when the page starts each AI request (Playwright answers mocked requests one at a time, the page doesn't wait).
    pg.add_init_script("""const f = window.fetch; window.__ai = []; window.fetch = (u, o) => { if (String(u).includes('generativelanguage')) window.__ai.push(performance.now()); return f(u, o); };
      new MutationObserver(() => { if (!window.__card && document.querySelector('.jcard')) window.__card = performance.now(); }).observe(document, { childList: true, subtree: true });""")
    pg.route("https://generativelanguage.googleapis.com/**", gemini)
    pg.goto(BASE)
    settings = {"geminiKey": "AIza-test", "regions": ["ncr", "remote", "india", "bengaluru"], "postedWithinDays": 0,
                "targetRoles": ["AI Engineer", "Python Developer", "Data Analyst"]}
    pg.evaluate("""([r, s]) => { localStorage.setItem('jobpilot.profile', JSON.stringify(r)); localStorage.setItem('jobpilot.settings', JSON.stringify(s)); }""", [R, settings])

    # Old failures saved without a time (as before this fix) used to hide jobs forever.
    pg.goto(BASE + "#/help")
    pg.wait_for_selector("main h1")
    ids = pg.evaluate("""async () => { const m = await import('./js/jobs.js'); const s = JSON.parse(localStorage.getItem('jobpilot.settings'));
      const jobs = await m.loadJobs(s.regions); return jobs.map((j) => j.id); }""")
    check(len(ids) > 40, f"{len(ids)} jobs in the chosen regions")
    pg.evaluate("""(ids) => { const st = {}; for (const id of ids) st[id] = { error: 'Gemini error 503: The model is overloaded.' };
      localStorage.setItem('jobpilot.jobstate', JSON.stringify(st)); }""", ids)
    calls.clear()

    pg.evaluate("history.replaceState(null, '', '#/discover')")  # open Discover fresh, without mounting it first
    pg.reload()
    pg.wait_for_selector("#gatestatus .spinner", timeout=10000)
    check("checking 16 jobs" in pg.inner_text("#gatestatus"), "status says the AI is checking 16 jobs")
    if SHOTS: pg.screenshot(path="/tmp/discover-1-checking.png")
    pg.wait_for_selector(".jcard", timeout=30000)
    first = pg.evaluate("window.__card") / 1000
    starts = pg.evaluate("window.__ai")
    check(len(starts) >= 2 and starts[1] - starts[0] < 500, f"the first 2 requests of 8 jobs are sent together ({[round(x) for x in starts[:2]]} ms)")
    # The mock answers one request at a time (2 x 1.5 s); real requests run side by side.
    check(first * 1000 - starts[0] < 4000, f"first AI-rated jobs appear {first:.1f} s after the page opens, as soon as the first 16 are checked "
          f"(AI requests at {[round(x) for x in starts[:4]]} ms)")
    pg.wait_for_function("() => !document.querySelector('#gatestatus .spinner')", timeout=60000)
    n = pg.locator(".jcard").count()
    check(n >= 10, f"{n} jobs rated 55+ are listed (old stuck errors were retried)")
    check(all(c <= 8 for c in calls) and len(calls) <= 4, f"{sum(calls)} jobs checked in {len(calls)} requests: {calls}")
    scores = pg.evaluate("() => [...document.querySelectorAll('.jcard .ring')].map((r) => r.innerText)")
    check(all("72" in s for s in scores), f"only AI-rated 55+ jobs are listed ({set(scores)})")
    st = pg.inner_text("#gatestatus")
    check("Showing only jobs the AI rated 55+" in st and "checking" not in st, f"status after checking: {st!r}")
    if SHOTS: pg.screenshot(path="/tmp/discover-2-done.png")
    # Opening a listed job shows the same score, with no new AI call.
    k = len(calls)
    pg.locator(".jcard a.jlink").first.click()
    pg.wait_for_selector(".detail .insight")
    check("72" in pg.inner_text(".detail .insight") and len(calls) == k, "opening a job shows the same AI score without another AI call")
    more = pg.locator("#scoreall")
    check(more.is_visible() and "Check 16 more" in more.inner_text(), "'Check 16 more with AI' is offered")

    # New jobs get published while 10+ jobs already pass: opening Discover checks the new ones first.
    NEW = {"on": False}
    def jobs_route(route):
        r = route.fetch()
        data = r.json()
        if NEW["on"]:
            new = dict(data[0], id="newjob000001", key="new|job|noida", title="AI Engineer (Fresher)", company="NewCo",
                       description="Python, LLM evaluation, prompt engineering, 0-2 years experience.", first_seen=time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime()))
            data = [new, *data]
        route.fulfill(response=r, body=json.dumps(data))
    def meta_route(route):
        r = route.fetch()
        m = r.json()
        if NEW["on"]:
            m["updated_at"] = "2099-01-01T00:00:00+00:00"
        route.fulfill(response=r, body=json.dumps(m))
    pg.route("**/data/jobs-ncr.json", jobs_route)
    pg.route("**/data/meta.json", meta_route)
    pg.evaluate("() => { window.__ai = []; }")
    NEW["on"] = True
    sent = []
    pg.on("request", lambda req: "generativelanguage" in req.url and sent.append(json.loads(req.post_data or "{}").get("input", "")))
    pg.evaluate("history.replaceState(null, '', '#/discover')")
    pg.reload()
    pg.wait_for_selector(".jcard[data-id=newjob000001]", timeout=30000)
    check(bool(sent) and re.findall(r'<job id="([^"]+)">', sent[0])[0] == 'newjob000001', "a newly published job is checked first when Discover opens, even with 10+ jobs already listed")
    check(len(sent) == 2, f"only one round (2 requests) when the list is already full ({len(sent)} requests)")
    # A tab left open picks up newly published jobs (job data is re-checked every 10 minutes).
    NEW["on"] = False
    got = pg.evaluate("""async () => {
      const jobs = await import('./js/jobs.js'); const real = Date.now;
      const before = (await jobs.loadJobs(['ncr'])).some((j) => j.id === 'newjob000001');
      Date.now = () => real() + 11 * 60 * 1000;
      const after = (await jobs.loadJobs(['ncr'])).some((j) => j.id === 'newjob000001');
      Date.now = real; return [before, after]; }""")
    check(got == [True, False], f"an open tab re-reads job data after 10 minutes (new job present before/after re-publish: {got})")
    pg.unroute("**/data/jobs-ncr.json"); pg.unroute("**/data/meta.json")

    # Every job was checked earlier and all scored below 55 (what a fresher sees for senior-heavy cities): the page explains why
    # and offers a way forward instead of a bare "no jobs".
    jobs_now = pg.evaluate("""async () => { const m = await import('./js/jobs.js'); const s = JSON.parse(localStorage.getItem('jobpilot.settings'));
      return (await m.loadJobs(s.regions)).map((j) => j.id); }""")
    pg.evaluate("""(ids) => { const st = {}; ids.forEach((id, n) => { st[id] = n % 10 === 0
        ? { error: 'Gemini error 400: bad request', error_at: Date.now() }
        : { status: 'analyzed', ai_score: 30 + (n % 19), analysis: { match_score: 30 + (n % 19), match_reasons: 'Asks for more experience.',
            required_skills: [], missing_skills: [], experience_required: '5+ years', seniority: 'senior', screened: true } }; });
      localStorage.setItem('jobpilot.jobstate', JSON.stringify(st)); }""", jobs_now)
    sent.clear()
    pg.evaluate("history.replaceState(null, '', '#/discover')")
    pg.reload()
    pg.wait_for_selector("#gatestatus #showlower", timeout=20000)
    help_text = pg.inner_text("#gatestatus")
    if SHOTS: pg.screenshot(path="/tmp/discover-4-empty.png")
    check("best scored 48" in help_text and "couldn't be checked" in help_text and "Other cities have more jobs" in help_text,
          f"empty list explains why: {help_text[:300]!r}")
    check(not sent, "no AI calls when there is nothing new to check")
    pg.click("#showlower")
    pg.wait_for_selector(".jcard", timeout=15000)
    check("min=45" in pg.url and pg.locator(".jcard").count() > 5, f"'Show the … rated 45+' lists them ({pg.locator('.jcard').count()} jobs)")
    pg.evaluate("history.replaceState(null, '', '#/discover')"); pg.reload()
    pg.wait_for_selector("#gatestatus #retryfailed", timeout=20000)
    mode["mangle"] = True
    pg.click("#retryfailed")
    pg.wait_for_selector(".jcard", timeout=30000)
    check(bool(sent) and pg.locator(".jcard").count() > 0, f"'Check them again' re-checks failed jobs; ids the AI mangled still match ({pg.locator('.jcard').count()} now pass)")
    mode["mangle"] = False
    before = pg.evaluate("JSON.parse(localStorage.getItem('jobpilot.settings')).regions")
    pg.evaluate("""(ids) => { const st = {}; for (const id of ids) st[id] = { status: 'analyzed', ai_score: 40, analysis: { match_score: 40, match_reasons: 'x',
      required_skills: [], missing_skills: [], screened: true } }; localStorage.setItem('jobpilot.jobstate', JSON.stringify(st)); }""", jobs_now)
    pg.evaluate("history.replaceState(null, '', '#/discover')"); pg.reload()
    try:
        pg.wait_for_selector("#gatestatus #addcities", timeout=30000)
    except Exception:
        print("status:", pg.inner_text("#gatestatus")[:500], "| cards:", pg.locator(".jcard").count()); raise
    pg.click("#addcities")
    pg.wait_for_function("() => JSON.parse(localStorage.getItem('jobpilot.settings')).regions.length > %d" % len(before), timeout=10000)
    check(True, f"'Add them to my cities' adds the suggested cities ({before} -> {pg.evaluate('JSON.parse(localStorage.getItem(`jobpilot.settings`)).regions')})")
    pg.evaluate("(r) => { const s = JSON.parse(localStorage.getItem('jobpilot.settings')); s.regions = r; localStorage.setItem('jobpilot.settings', JSON.stringify(s)); }", before)

    # A cut-off answer for 8 jobs: they are re-asked in two halves of 4 and still get scored.
    pg.evaluate("() => localStorage.setItem('jobpilot.jobstate', '{}')")
    mode["broken"] = 2
    calls.clear()
    pg.evaluate("history.replaceState(null, '', '#/discover')"); pg.reload()
    pg.wait_for_function("() => document.querySelector('#gatestatus') && !document.querySelector('#gatestatus .spinner') && document.querySelector('.jcard')", timeout=60000)
    check(4 in calls and pg.locator(".jcard").count() > 0, f"cut-off answers are retried in halves ({calls})")

    # AI busy: the page shows a warning and keyword matches instead of staying empty.
    mode["busy"] = True
    pg.evaluate("() => localStorage.setItem('jobpilot.jobstate', '{}')")
    pg.add_init_script("""const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => st(f, ms > 2000 ? 30 : ms, ...a);""")
    pg.evaluate("history.replaceState(null, '', '#/discover')")
    pg.reload()
    pg.wait_for_selector("#gatestatus .callout.warn", timeout=90000)
    warn = pg.inner_text("#gatestatus")
    check("overloaded" in warn and "hasn't checked yet" in warn, "busy AI: clear warning")
    if SHOTS: pg.screenshot(path="/tmp/discover-3-busy.png")
    n = pg.locator(".jcard").count()
    check(n > 10, f"busy AI: {n} keyword matches still listed instead of an empty page")
    check(not pg.locator("#scoreall").is_visible(), "busy AI: no 'Check more' button while it is down")
    check(not errors, f"no page errors: {errors}")
    print("All discover checks passed.")
