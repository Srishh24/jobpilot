"""Browser test of the static web app (no real AI or job APIs; Claude is mocked).

    python3 -m http.server 8090 --bind 127.0.0.1 -d web     # in another terminal
    uv run python scripts/web_test.py
"""
import json
import sys

from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8090/"
errors, ai_calls = [], []


def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        raise SystemExit(1)


def fake_claude(route):
    body = json.loads(route.request.post_data)
    props = body["output_config"]["format"]["schema"].get("properties", {})
    h = route.request.headers
    assert h.get("anthropic-dangerous-direct-browser-access") == "true" and h.get("x-api-key") == "sk-test"
    if "match_score" in props:
        kind, out = "analyze", {"summary": "Cloud ops role", "required_skills": ["AWS", "Terraform"], "nice_to_have": ["Go"],
                                "experience_required": "3-5 years", "seniority": "mid", "salary": "", "apply_email": "",
                                "match_score": 77, "match_reasons": "Strong AWS overlap", "missing_skills": ["Go"]}
    elif "cover_letter" in props:
        res = json.loads(body["messages"][0]["content"].split("<master_resume>\n")[1].split("\n</master_resume>")[0])
        kind, out = "tailor", {"headline": "AI headline", "summary": "AI summary", "skills": [{"category": "Cloud", "items": ["EC2", "Go"]}],
                               "experience": [{"company": e["company"], "bullets": ["AI bullet"]} for e in res["experience"]],
                               "projects": [], "added_skills": ["Go"], "cover_letter": "Dear team, AI letter", "email_subject": "Application"}
    else:
        kind, out = "resume", {"name": "Ravi Kumar", "headline": "DevOps Engineer | AWS", "contact": {"email": "", "phone": "", "location": "Noida", "linkedin": "", "github": ""},
                               "summary": "DevOps engineer.", "skills": [{"category": "Cloud", "items": ["AWS", "EC2", "Python", "Terraform"]}],
                               "experience": [{"company": "Acme", "title": "DevOps Engineer", "location": "", "start": "[Jan 2022]", "end": "Present", "bullets": ["Did things"]}],
                               "projects": [], "certifications": [], "education": []}
    ai_calls.append((kind, body["model"]))
    route.fulfill(status=200, content_type="application/json",
                  body=json.dumps({"content": [{"type": "text", "text": json.dumps(out)}], "stop_reason": "end_turn"}))


with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(accept_downloads=True)
    pg = ctx.new_page()
    pg.on("console", lambda m: m.type == "error" and errors.append(m.text))
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.on("dialog", lambda d: d.accept())
    pg.route("https://api.anthropic.com/**", fake_claude)

    pg.goto(BASE)
    pg.wait_for_selector("text=Welcome to JobPilot")
    check(True, "home page shows welcome for a new user")

    # Quick start without AI
    pg.goto(BASE + "#/resume?tab=quick")
    pg.fill("[name=name]", "Asha Verma"); pg.fill("[name=role]", "CloudOps Engineer")
    pg.fill("[name=skills]", "AWS, EC2, S3, Lambda, Python, Terraform, Athena, Glue, QuickSight")
    pg.fill("[name=work]", "Automated EC2 schedules with Lambda\nBuilt QuickSight dashboards")
    pg.fill("[name=degree]", "B.Tech CSE, ABC University")
    pg.click("text=Create starter resume")
    pg.wait_for_selector("[data-editor]")
    prof = pg.evaluate("JSON.parse(localStorage.getItem('jobpilot.profile'))")
    check(prof["name"] == "Asha Verma" and "Athena" in prof["skills"][0]["items"] and prof["education"][0]["institution"] == "ABC University",
          "starter resume created from quick start")

    # Editor: add a job row, save, preview PDF
    pg.click("[data-add=experience]")
    rows = pg.locator("[data-list=experience]").count()
    pg.locator("[data-list=experience]").nth(rows - 1).locator("[data-f=company]").fill("Second Co")
    pg.locator("[data-list=experience]").nth(rows - 1).locator("[data-f=title]").fill("Engineer")
    pg.click("text=Save master resume")
    pg.wait_for_timeout(300)
    prof = pg.evaluate("JSON.parse(localStorage.getItem('jobpilot.profile'))")
    check(any(e["company"] == "Second Co" for e in prof["experience"]), "editor adds an experience entry")
    with pg.expect_download() as d:
        pg.click("text=⬇ Download PDF")
    path = d.value.path()
    check(open(path, "rb").read(4) == b"%PDF", f"master resume PDF downloads ({d.value.suggested_filename})")

    # Load sample resume
    pg.click("text=Load sample CloudOps resume")
    pg.wait_for_timeout(300)
    check(pg.evaluate("JSON.parse(localStorage.getItem('jobpilot.profile')).headline").startswith("CloudOps"), "sample resume loads")

    # Job feed
    pg.goto(BASE + "#/jobs")
    pg.wait_for_selector("table tbody tr")
    n = pg.locator("input[name=ids]").count()
    check(n > 5, f"job feed lists {n} jobs for NCR + remote")
    check("refreshes automatically" in pg.inner_text("main"), "feed shows last update time")
    pg.fill("[name=min]", "0"); pg.click("#filter button")
    pg.wait_for_timeout(300)
    check(pg.locator("input[name=ids]").count() >= n, "lowering min KW shows more jobs")

    # Job detail
    first = pg.locator("table tbody tr a").first
    title = first.inner_text()
    first.click()
    pg.wait_for_selector("text=Job description")
    check(title in pg.inner_text("h1"), "job detail page opens")
    pg.go_back()

    # Tailor 2 jobs without AI
    pg.wait_for_selector("input[name=ids]")
    pg.locator("input[name=ids]").nth(0).check(); pg.locator("input[name=ids]").nth(1).check()
    pg.click("button[value=tailor]")
    pg.wait_for_function("() => document.querySelector('#task').innerText.includes('Done')", timeout=20000)
    pg.wait_for_function("() => Object.values(JSON.parse(localStorage.getItem('jobpilot.apps')||'{}')).length >= 2", timeout=20000)
    check(True, "two jobs tailored into the queue (keyword mode)")
    pg.goto(BASE + "#/queue")
    pg.wait_for_selector("text=Review")
    check(pg.locator("tbody tr").count() == 2, "queue shows 2 applications")

    # Keyword-mode tailoring must actually change the resume
    apps = pg.evaluate("() => JSON.parse(localStorage.getItem('jobpilot.apps'))")
    master = pg.evaluate("() => JSON.parse(localStorage.getItem('jobpilot.profile'))")
    km = list(apps.values())[0]
    check(km["model"] == "keyword mode" and km["resume"]["headline"] != master["headline"]
          and km["resume"]["summary"] != master["summary"], f"keyword mode rewrites headline and summary: {km['resume']['headline']!r}")
    check(km["resume"]["experience"][0]["company"] == master["experience"][0]["company"]
          and sorted(km["resume"]["experience"][0]["bullets"]) == sorted(master["experience"][0]["bullets"])[:6] or
          set(km["resume"]["experience"][0]["bullets"]) <= set(master["experience"][0]["bullets"]), "keyword mode keeps employers and only reorders/trims bullets")

    # Review page
    pg.locator("tbody a.btn").first.click()
    pg.wait_for_selector("#chatbox[open]")
    check("Keyword mode" in pg.inner_text("main"), "review page explains keyword mode and opens the free AI chat box")
    ctx.grant_permissions(["clipboard-read", "clipboard-write"])
    pg.click("#copyprompt")
    pg.wait_for_timeout(300)
    prompt = pg.evaluate("() => navigator.clipboard.readText()")
    check("<master_resume>" in prompt and "<job>" in prompt and "Reply with ONLY one JSON" in prompt, f"chat prompt copied ({len(prompt)} chars)")
    answer = "Sure! Here it is:\n```json\n" + json.dumps({"headline": "Chat headline", "summary": "Chat summary",
        "skills": [{"category": "Cloud", "items": ["EC2", "Kubernetes"]}],
        "experience": [{"company": e["company"], "bullets": ["Chat bullet"]} for e in master["experience"]],
        "projects": [], "added_skills": ["Kubernetes"], "cover_letter": "Chat letter", "email_subject": "Chat subject"}) + "\n```"
    pg.fill("#chatanswer", answer)
    pg.click("#applychat")
    pg.wait_for_selector("text=Tailored by AI chat (pasted)")
    apps = pg.evaluate("() => JSON.parse(localStorage.getItem('jobpilot.apps'))")
    ch = next(a for a in apps.values() if a["model"] == "AI chat (pasted)")
    check(ch["resume"]["summary"] == "Chat summary" and ch["resume"]["experience"][0]["bullets"] == ["Chat bullet"]
          and ch["resume"]["experience"][0]["company"] == master["experience"][0]["company"] and "Kubernetes" in ch["added_skills"]
          and ch["cover_letter"] == "Chat letter", "pasted chat answer applied (fenced JSON parsed, employers kept)")
    check(pg.locator("#chatbox[open]").count() == 0 and "Keyword mode:" not in pg.inner_text("main"), "after applying, keyword notice is gone and chat box collapses")
    pg.click("#chatbox summary")
    pg.fill("#chatanswer", "not json at all")
    pg.click("#applychat")
    pg.wait_for_selector(".toast.err")
    check(True, "bad chat answer shows an error")
    pg.wait_for_selector("#pdf")
    pg.wait_for_function("() => document.querySelector('#pdf').src.startsWith('blob:')", timeout=15000)
    check(True, "review page renders the PDF preview")
    pg.fill("[name=cover_letter]", "Edited letter")
    pg.click("text=Save & refresh PDF")
    pg.wait_for_timeout(300)
    try:
        pg.wait_for_function("() => Object.values(JSON.parse(localStorage.getItem('jobpilot.apps'))).some(a => a.cover_letter === 'Edited letter')", timeout=5000)
    except Exception:
        print("DEBUG errors:", errors, "toasts:", pg.evaluate("() => document.getElementById('toasts')?.innerText"), "url:", pg.url)
        raise
    check(True, "edits to the application are saved")
    with pg.expect_download() as d:
        pg.click("#dl")
    check(d.value.suggested_filename.endswith(".pdf"), f"tailored PDF downloads ({d.value.suggested_filename})")
    pg.click("#applied")
    pg.wait_for_timeout(300)

    # Tracker
    pg.goto(BASE + "#/tracker")
    pg.wait_for_selector("text=Applied jobs")
    check(pg.locator("tbody tr a").count() == 1, "tracker lists the applied job")
    pg.locator("tbody tr a").first.click()
    pg.select_option("[name=status]", "interview"); pg.fill("[name=notes]", "Round 1 Friday"); pg.click("text=Save")
    pg.wait_for_timeout(300)
    apps = pg.evaluate("JSON.parse(localStorage.getItem('jobpilot.apps'))")
    check(any(a["status"] == "interview" and a["notes"] == "Round 1 Friday" for a in apps.values()), "tracker status and notes update")

    # Settings: AI key, regions
    pg.goto(BASE + "#/settings")
    pg.fill("[name=anthropicKey]", "sk-test")
    pg.check("input[name=regions][value=bengaluru]")
    pg.click("text=Save settings")
    pg.wait_for_timeout(300)
    s = pg.evaluate("JSON.parse(localStorage.getItem('jobpilot.settings'))")
    check(s["anthropicKey"] == "sk-test" and "bengaluru" in s["regions"], "settings save key and regions")

    # AI path: analyze + auto-tailor
    pg.goto(BASE + "#/jobs?min=0")
    pg.wait_for_selector("input[name=ids]")
    for i in range(2, 4):
        pg.locator("input[name=ids]").nth(i).check()
    pg.click("button[value=analyze]")
    pg.wait_for_function("() => document.querySelector('#task').innerText.includes('Done')", timeout=20000)
    check([k for k, _ in ai_calls].count("analyze") == 2 and ai_calls[0][1] == "claude-haiku-5-5", f"AI analysis calls: {ai_calls}")
    st = pg.evaluate("JSON.parse(localStorage.getItem('jobpilot.jobstate'))")
    check(sum(1 for v in st.values() if v.get("ai_score") == 77) == 2, "AI scores stored")
    pg.goto(BASE + "#/jobs?min=0")
    pg.wait_for_selector("input[name=ids]")
    pg.locator("input[name=ids]").nth(0).check()
    pg.click("button[value=tailor]")
    pg.wait_for_function("() => document.querySelector('#task').innerText.includes('Done')", timeout=20000)
    apps = pg.evaluate("JSON.parse(localStorage.getItem('jobpilot.apps'))")
    ai_app = next(a for a in apps.values() if a["model"] == "claude-sonnet-5-5")
    check(ai_app["resume"]["headline"] == "AI headline" and ai_app["resume"]["experience"][0]["company"] == "[Current Company Pvt. Ltd.]"
          and ai_app["resume"]["experience"][0]["bullets"] == ["AI bullet"] and "Go" in ai_app["added_skills"],
          "AI tailoring merges bullets, keeps employers, lists added skills")

    # AI resume builder
    pg.goto(BASE + "#/resume?tab=quick")
    pg.fill("[name=name]", "Ravi Kumar"); pg.fill("[name=role]", "DevOps Engineer"); pg.fill("[name=skills]", "AWS, Python")
    pg.fill("[name=email]", "ravi@example.com")
    pg.click("text=Create my master resume with AI")
    pg.wait_for_function("() => JSON.parse(localStorage.getItem('jobpilot.profile')).name === 'Ravi Kumar'", timeout=15000)
    prof = pg.evaluate("JSON.parse(localStorage.getItem('jobpilot.profile'))")
    check(prof["contact"]["email"] == "ravi@example.com" and ("resume", "claude-sonnet-5-5") in ai_calls, "AI resume builder creates profile, keeps typed email")

    # Add job by hand (with email)
    pg.goto(BASE + "#/add")
    try:
        pg.wait_for_selector("form#f [name=title]", timeout=5000)
    except Exception:
        print("DEBUG url", pg.url, "main:", pg.inner_text("main")[:400], errors)
        raise
    pg.fill("#f [name=title]", "Cloud Engineer"); pg.fill("#f [name=company]", "Hand Co"); pg.fill("#f [name=location]", "Noida")
    pg.fill("#f [name=description]", "AWS Terraform Python. Send CVs to careers@handco.in")
    pg.click("text=Analyze, tailor & queue")
    pg.wait_for_function("() => Object.values(JSON.parse(localStorage.getItem('jobpilot.apps'))).some(a => a.job.company === 'Hand Co')", timeout=20000)
    apps = pg.evaluate("JSON.parse(localStorage.getItem('jobpilot.apps'))")
    hand = next(a for a in apps.values() if a["job"]["company"] == "Hand Co")
    check(hand["channel"] == "email" and hand["apply_target"] == "careers@handco.in", "manual job with email becomes an email application")
    pg.goto(BASE + f"#/review/{hand['id']}")
    href = pg.get_attribute("text=✉️ Open Gmail draft ↗", "href")
    check(href.startswith("https://mail.google.com/mail/") and "careers%40handco.in" in href, "Gmail draft link is prefilled")

    # XSS: a malicious job description must render as text
    pg.evaluate("""() => { const x = JSON.parse(localStorage.getItem('jobpilot.extrajobs')); x.push({id:'evil1', key:'e', source:'manual', title:'<img src=x onerror=window.__x=1>Evil',
        company:'E', location:'Noida', description:'<script>window.__x=1</script>', url:'javascript:alert(1)', apply:[], regions:[], posted_at:new Date().toISOString()});
        localStorage.setItem('jobpilot.extrajobs', JSON.stringify(x)); }""")
    pg.goto(BASE + "#/job/evil1")
    pg.wait_for_selector("text=Job description")
    check(pg.evaluate("window.__x") is None and pg.get_attribute("text=Open posting ↗", "href") == "#", "job text is escaped and javascript: links blocked")

    # Backup export
    pg.goto(BASE + "#/settings")
    with pg.expect_download() as d:
        pg.click("#export")
    data = json.load(open(d.value.path()))
    check(data["version"] == 1 and data["settings"]["anthropicKey"] == "" and data["apps"], "backup exports data without keys")

    real = [e for e in errors if "favicon" not in e]
    check(not real, f"no console errors / CSP violations: {real[:3]}")
    b.close()
print("\nAll web checks passed.")
