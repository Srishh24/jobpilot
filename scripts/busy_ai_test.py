"""Gemini always overloaded (503): tailoring falls back to a draft + ChatGPT box; resume import offers ChatGPT.
    python3 -m http.server 8090 --bind 127.0.0.1 -d web     # in another terminal
    uv run python scripts/busy_ai_test.py resume.json
"""
import json
import sys
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8090/"
errors, calls = [], []
R = json.load(open(sys.argv[1] if len(sys.argv) > 1 else "/tmp/r.json"))  # a resume as JSON


def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        raise SystemExit(1)


def busy(route):
    calls.append(json.loads(route.request.post_data)["model"])
    route.fulfill(status=503, headers={"content-type": "application/json"},
                  body=json.dumps({"error": {"code": 503, "message": "The model is overloaded. Please try again later.", "status": "UNAVAILABLE"}}))


with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(viewport={"width": 1366, "height": 900})
    ctx.grant_permissions(["clipboard-read", "clipboard-write"])
    # Speed up the retry waits (5/10/20 s) so the test runs quickly.
    ctx.add_init_script("""const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => st(f, ms > 2000 ? 30 : ms, ...a);""")
    pg = ctx.new_page()
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.on("dialog", lambda d: d.accept())
    pg.route("https://generativelanguage.googleapis.com/**", busy)
    pg.goto(BASE)
    pg.evaluate("""(r) => { localStorage.setItem('jobpilot.profile', JSON.stringify(r));
      localStorage.setItem('jobpilot.settings', JSON.stringify({geminiKey: 'AIza-test', autoPicks: false, regions: ['ncr','remote','india']})); }""", R)

    # 1. Job page offers "Use ChatGPT instead" next to Tailor.
    pg.goto(BASE + "#/discover?show=all&min=0")
    pg.wait_for_selector("[data-tailor]", timeout=20000)
    check(pg.locator("[data-chat]").count() == 1, "job page shows 'Use ChatGPT instead'")

    # 2. Tailor while Gemini is overloaded -> retries, tries the fast model, then opens a draft with the ChatGPT box.
    #    (The job is already scored, so tailoring goes straight to the big model.)
    jid = pg.evaluate("document.querySelector('.detail').dataset.job")
    pg.evaluate("""(id) => { const s = JSON.parse(localStorage.getItem('jobpilot.jobstate') || '{}');
      s[id] = {status: 'analyzed', ai_score: 70, analysis: {summary: '', required_skills: ['Python'], nice_to_have: [], experience_required: '',
        seniority: 'junior', salary: '', apply_email: '', match_score: 70, match_reasons: 'ok', missing_skills: []}};
      localStorage.setItem('jobpilot.jobstate', JSON.stringify(s)); }""", jid)
    pg.goto(BASE + "#/discover?show=all&min=0&job=" + jid)
    pg.wait_for_selector("[data-tailor]", timeout=20000)
    pg.click("[data-tailor]")
    try:
        pg.wait_for_function("() => location.hash.startsWith('#/app/')", timeout=30000)
    except Exception:
        print("DEBUG hash", pg.evaluate("location.hash"), "calls", calls); print(pg.inner_text("body")[:1500]); raise
    pg.wait_for_function("() => location.hash.startsWith('#/app/') && location.hash.includes('chat=1')", timeout=30000)
    big = [i for i, m in enumerate(calls) if m == "gemini-4-hydrogen"]
    check(len(big) == 4 and calls[big[-1] + 1:].count("gemini-3.5-flash-lite") >= 4,
          f"big model tried 4 times (3 retries), then the faster model 4 times ({calls})")
    pg.wait_for_selector("#chatbox[open]")
    check(True, "AI busy -> draft saved and the ChatGPT box is open")
    panel = pg.inner_text("body")
    check("overloaded" in panel and "Finish with ChatGPT" in panel, "activity panel explains it and links to the draft")
    app = pg.evaluate("() => Object.values(JSON.parse(localStorage.getItem('jobpilot.apps')))[0]")
    check(app["status"] == "draft" and app["model"] == "keyword mode", "draft is a keyword-mode version")

    # 3. Copy the prompt, paste a chat answer back.
    pg.click("#copyprompt")
    prompt = pg.evaluate("() => navigator.clipboard.readText()")
    check(R["name"] in prompt and "<job>" in prompt and '"cover_letter"' in prompt, "copied prompt has the resume, the job and the JSON format")
    answer = {"headline": "AI Engineer | LLM Evaluation", "summary": "Pasted summary.", "skills": [{"category": "AI", "items": ["Python", "RAG"]}],
              "experience": [{"company": e["company"], "bullets": ["Pasted bullet."]} for e in R["experience"]],
              "projects": [{"name": R["projects"][0]["name"], "tech": "CNN", "bullets": ["Pasted project bullet."]}],
              "added_skills": ["RAG"], "cover_letter": "Dear team, pasted letter.", "email_subject": "Application for AI Engineer"}
    pg.fill("#chatanswer", "Here you go:\n```json\n" + json.dumps(answer) + "\n```")
    pg.click("#applychat")
    pg.wait_for_function("() => !location.hash.includes('chat=1')", timeout=10000)
    app = pg.evaluate("() => Object.values(JSON.parse(localStorage.getItem('jobpilot.apps')))[0]")
    check(app["resume"]["headline"] == "AI Engineer | LLM Evaluation" and app["cover_letter"].startswith("Dear team"), "pasted answer becomes the tailored resume")

    # 4. "Use ChatGPT instead" on another job opens a draft without calling the AI.
    n = calls.count("gemini-4-hydrogen")
    pg.goto(BASE + "#/discover?show=open&min=0")
    pg.wait_for_selector("[data-chat]", timeout=20000)
    pg.click("[data-chat]")
    pg.wait_for_function("() => location.hash.includes('chat=1')", timeout=10000)
    check(calls.count("gemini-4-hydrogen") == n, "'Use ChatGPT instead' makes the draft without calling the AI to tailor")

    # 5. Resume import: AI busy -> ChatGPT import box opens; pasted JSON replaces the master.
    pg.goto(BASE + "#/resume?tab=import")
    pg.evaluate("() => { document.querySelector('#textbox').open = true; }")
    pg.fill("[name=text]", "name: Test Person\nskills: Python, Java, C\nexperience: Keywords Studios, Technical Research Associate, Nov 2025 - Present")
    pg.click("#importbtn")
    pg.wait_for_selector("#importchat[open]", timeout=30000)
    check(True, "import fails on busy AI and opens the ChatGPT import box")
    pg.click("#copyimport")
    prompt = pg.evaluate("() => navigator.clipboard.readText()")
    check("Keywords Studios" in prompt and '"education"' in prompt, "import prompt has the pasted resume and the JSON format")
    pg.fill("#importanswer", json.dumps({**R, "name": R["name"] + " (pasted)"}))
    pg.click("#useimport")
    pg.wait_for_function("() => location.hash.includes('tab=edit')", timeout=10000)
    prof = pg.evaluate("() => JSON.parse(localStorage.getItem('jobpilot.profile'))")
    check(prof["name"] == R["name"] + " (pasted)" and len(prof["skills"]) == len(R["skills"]), "pasted resume JSON saved as the master resume")
    check(not errors, f"no page errors: {errors}")
    print("All busy-AI checks passed.")
