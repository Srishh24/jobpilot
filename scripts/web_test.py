"""Browser test of the static web app. Gemini (streamed SSE) is mocked; no real AI or job APIs are called.

    python3 -m http.server 8090 --bind 127.0.0.1 -d web     # in another terminal
    uv run python scripts/web_test.py [base_url]
"""
import json
import re
import sys

from playwright.sync_api import sync_playwright

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8090/"
errors, calls, last_input = [], [], [""]


def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        raise SystemExit(1)


def sse(text, thought="Comparing the job with the resume"):
    ev = [("step.delta", {"index": 0, "delta": {"type": "thought_summary", "content": {"type": "text", "text": thought}}, "event_type": "step.delta"})]
    ev += [("step.delta", {"index": 1, "delta": {"type": "text", "text": text[i:i + 60]}, "event_type": "step.delta"}) for i in range(0, len(text), 60)]
    ev.append(("interaction.completed", {"interaction": {"id": "int_1", "status": "completed"}, "event_type": "interaction.completed"}))
    return "".join(f"event: {e}\ndata: {json.dumps(d)}\n\n" for e, d in ev)


def fake_gemini(route):
    body = json.loads(route.request.post_data)
    assert route.request.headers.get("x-goog-api-key") == "AIza-test", "key header"
    assert body.get("store") is False and body.get("stream") is True, "stateless + streamed"
    props = (body.get("response_format") or {}).get("schema", {}).get("properties", {})
    inp = body["input"]
    if "results" in props:  # batch screening (Discover / AI picks): one result per <job id="...">
        ids = re.findall(r'<job id="([^"]+)">', inp)
        kind, out = "analyze", {"results": [{"id": i, "match_score": 81, "match_reasons": "Strong AWS automation overlap; Kubernetes is the gap.",
                                             "experience_required": "3-5 years", "seniority": "mid", "required_skills": ["AWS", "Terraform", "Kubernetes"],
                                             "missing_skills": ["Kubernetes", "Go"]} for i in ids]}
    elif "match_score" in props:
        kind, out = "analyze", {"summary": "Cloud operations role on AWS.", "required_skills": ["AWS", "Terraform", "Kubernetes"],
                                "nice_to_have": ["Go"], "experience_required": "3-5 years", "seniority": "mid", "salary": "",
                                "apply_email": "", "match_score": 81, "match_reasons": "Strong AWS automation overlap; Kubernetes is the gap.",
                                "missing_skills": ["Kubernetes", "Go"]}
    elif "cover_letter" in props:
        res = json.loads(inp.split("<master_resume>\n")[1].split("\n</master_resume>")[0])
        refine = "<instruction>" in inp
        kind = "refine" if refine else "tailor"
        out = {"headline": "Refined headline" if refine else "AWS CloudOps Engineer | Terraform | Kubernetes", "summary": "AI summary for this role.",
               "skills": [{"category": "Cloud", "items": ["EC2", "Terraform", "Kubernetes"]}],
               "experience": [{"company": e["company"], "bullets": ["Rewrote bullet with Terraform keywords."]} for e in res["experience"]],
               "projects": [], "added_skills": ["Kubernetes"], "cover_letter": "Dear team, AI letter.", "email_subject": "Application"}
    elif "education" in props:
        kind, out = "resume", {"name": "Priya Sharma" if "Priya Sharma" in inp else "Ravi Kumar", "headline": "DevOps Engineer | AWS", "contact": {"email": "", "phone": "", "location": "Noida", "linkedin": "", "github": ""},
                               "summary": "DevOps engineer.", "skills": [{"category": "Cloud", "items": ["AWS", "EC2", "Python", "Terraform"]}],
                               "experience": [{"company": "Acme", "title": "DevOps Engineer", "location": "", "start": "[Jan 2022]", "end": "Present", "bullets": ["Did things"]}],
                               "projects": [], "certifications": [], "education": []}
    elif "Reply with exactly: Connected" in inp:
        kind, out = "test", "Connected"
    elif "Target roles:" in inp:
        kind, out = "review", "- **Add metrics** to your second bullet.\n- Fill in [Your Name]."
    else:
        kind, out = "coach", "## Likely questions\n1. **Tell me about Terraform** – talk about your VPC modules.\n2. How do you handle incidents?"
    calls.append((kind, body["model"], body["generation_config"].get("thinking_summaries")))
    last_input[0] = inp
    text = out if isinstance(out, str) else json.dumps(out)
    route.fulfill(status=200, headers={"content-type": "text/event-stream"}, body=sse(text))


with sync_playwright() as p:
    b = p.chromium.launch()
    ctx = b.new_context(accept_downloads=True, viewport={"width": 1366, "height": 900})
    ctx.grant_permissions(["clipboard-read", "clipboard-write"])
    pg = ctx.new_page()
    pg.on("console", lambda m: m.type == "error" and errors.append(m.text))
    pg.on("pageerror", lambda e: errors.append(str(e)))
    pg.on("dialog", lambda d: d.accept())
    pg.route("https://generativelanguage.googleapis.com/**", fake_gemini)
    J = lambda k: pg.evaluate(f"() => JSON.parse(localStorage.getItem('jobpilot.{k}') || 'null')")  # noqa: E731
    wait = lambda js, t=20000: pg.wait_for_function(f"() => {js}", timeout=t)  # noqa: E731

    # --- first visit ---
    pg.goto(BASE)
    pg.wait_for_selector("text=Get set up")
    check(pg.locator(".checklist li").count() == 4 and "AI off" in pg.inner_text("#ai-state"), "home shows setup checklist and AI off")
    pg.goto(BASE + "#/queue"); wait("location.hash === '#/apps'", 5000)
    check(True, "old #/queue link redirects to #/apps")

    # --- resume without AI ---
    pg.goto(BASE + "#/resume?tab=build")
    pg.fill("[name=name]", "Asha Verma"); pg.fill("[name=role]", "CloudOps Engineer")
    pg.fill("[name=skills]", "AWS, EC2, S3, Lambda, Python, Terraform, Athena, Glue, QuickSight")
    pg.fill("[name=degree]", "B.Tech CSE, ABC University")
    pg.click("text=Create starter resume")
    pg.wait_for_selector("[data-editor]")
    prof = J("profile")
    check(prof["name"] == "Asha Verma" and "Athena" in prof["skills"][0]["items"], "starter resume built without AI")
    pg.click("#sample"); pg.wait_for_timeout(400)
    check(J("profile")["headline"].startswith("CloudOps"), "sample resume loads")
    with pg.expect_download() as d:
        pg.click("#dl")
    check(open(d.value.path(), "rb").read(4) == b"%PDF", "master resume PDF downloads")

    # --- connect Gemini ---
    pg.goto(BASE + "#/settings?focus=ai")
    pg.fill("[name=geminiKey]", "AIza-test")
    pg.click("[data-test=gemini]")
    pg.wait_for_selector("text=Works!")
    check(J("settings")["geminiKey"] == "AIza-test" and "AI on" in pg.inner_text("#ai-state"), "Gemini key tested, saved; sidebar shows AI on")

    # --- home: AI picks scored automatically ---
    pg.goto(BASE + "#/")
    pg.wait_for_selector("#picks .pick")
    wait("document.querySelector('#picks').innerText.includes('Kubernetes is the gap')", 30000)
    check(any(c[0] == "analyze" and c[1] == "gemini-3.5-flash-lite" for c in calls), "AI picks scored with the fast Gemini model")
    check(pg.locator(".tiles .tile").count() == 4, "home shows stat tiles")

    # --- discover: two-pane, AI insight, tailor ---
    pg.goto(BASE + "#/discover")
    pg.wait_for_selector(".jcard")
    n = pg.locator(".jcard").count()
    check(n > 3, f"discover lists {n} job cards")
    pg.locator(".jcard").nth(2).locator("a.jlink").click()
    pg.wait_for_selector(".detail .insight")
    wait("document.querySelector('.detail .insight')?.innerText.includes('AI fit analysis')", 20000)
    check("Kubernetes" in pg.inner_text(".detail .insight") and "#/discover?" in pg.url, "clicking a card shows the AI fit analysis in the side pane")
    pg.click("[data-tailor]")
    pg.wait_for_selector("#activity .act")
    wait("location.hash.startsWith('#/app/')", 30000)
    apps = J("apps")
    a1 = list(apps.values())[0]
    check(a1["model"] == "gemini-4-hydrogen" and a1["resume"]["experience"][0]["bullets"] == ["Rewrote bullet with Terraform keywords."]
          and a1["resume"]["experience"][0]["company"] == J("profile")["experience"][0]["company"] and "Kubernetes" in a1["added_skills"],
          "tailoring rewrites with the smart model, keeps employers, lists added skills")
    check(any(c[0] == "tailor" and c[2] == "auto" for c in calls), "tailoring streams thought summaries")
    pg.wait_for_selector(".changes")
    ch = pg.inner_text(".changes")
    check("What the AI changed" in ch and "rewritten" in ch and "Tailored" in ch, "workspace shows what the AI changed and keyword coverage")
    wait("document.querySelector('#pdf')?.src.startsWith('blob:')", 15000)
    check(True, "tailored PDF preview renders")

    # --- refine + undo ---
    pg.click("[data-refine='Make it more concise']")
    wait(f"JSON.parse(localStorage.getItem('jobpilot.apps'))['{a1['id']}'].resume.headline === 'Refined headline'", 20000)
    pg.wait_for_selector("#undo")
    pg.click("#undo")
    wait(f"JSON.parse(localStorage.getItem('jobpilot.apps'))['{a1['id']}'].resume.headline !== 'Refined headline'", 5000)
    check(True, "refine with AI updates the resume; undo restores it")

    # --- cover letter + coach ---
    pg.goto(BASE + f"#/app/{a1['id']}?tab=letter")
    pg.fill("[name=cover_letter]", "Edited letter"); pg.click("#letter button.primary")
    pg.wait_for_timeout(200)
    check(J("apps")[a1["id"]]["cover_letter"] == "Edited letter", "cover letter edit saves")
    pg.goto(BASE + f"#/app/{a1['id']}?tab=coach")
    pg.click("[data-preset=questions]")
    pg.wait_for_selector(".msg.assistant:not(.streaming) h4")
    check("Tell me about Terraform" in pg.inner_text(".coach-log") and pg.locator(".msg.assistant b").count() >= 1,
          "coach streams a Markdown answer")
    check(any(c[0] == "coach" for c in calls), "coach used the AI")

    # --- apply + pipeline ---
    pg.goto(BASE + f"#/app/{a1['id']}?tab=apply")
    with pg.expect_download() as d:
        pg.click("#dl")
    check(d.value.suggested_filename.endswith(".pdf"), f"tailored resume downloads ({d.value.suggested_filename})")
    pg.click("#applied")
    wait("location.hash.includes('tab=coach')", 5000)
    check(J("apps")[a1["id"]]["status"] == "applied" and J("apps")[a1["id"]]["applied_at"], "I've applied moves it to Applied")
    pg.goto(BASE + "#/apps")
    pg.wait_for_selector(".board")
    check(pg.locator("[data-col=applied] .kcard").count() == 1, "board shows the card in the Applied column")
    pg.select_option(f"[data-move='{a1['id']}']", "interview")
    pg.wait_for_selector("[data-col=interview] .kcard")
    check(J("apps")[a1["id"]]["status"] == "interview", "moving a card updates its status")
    pg.goto(BASE + f"#/app/{a1['id']}?tab=apply")
    pg.fill("[name=notes]", "Round 1 Friday"); pg.click("#notes button")
    pg.wait_for_timeout(200)
    check(J("apps")[a1["id"]]["notes"] == "Round 1 Friday", "notes save")

    # --- keyword mode + ChatGPT paste ---
    pg.goto(BASE + "#/settings"); pg.select_option("[name=provider]", "none"); pg.click("#f .sticky button.primary"); pg.wait_for_timeout(400)
    check("AI off" in pg.inner_text("#ai-state"), "provider can be switched off")
    pg.goto(BASE + "#/discover")
    pg.wait_for_selector(".jcard")
    pg.locator(".jcard").nth(4).locator("a.jlink").click()
    pg.wait_for_selector(".detail [data-tailor]")
    pg.click("[data-tailor]")
    wait("location.hash.startsWith('#/app/')", 20000)
    pg.wait_for_selector("#chatbox")
    a2 = next(a for a in J("apps").values() if a["model"] == "keyword mode")
    check(a2["resume"]["headline"] != J("profile")["headline"], "keyword mode still tailors the headline")
    pg.click("#copyprompt"); pg.wait_for_timeout(300)
    prompt = pg.evaluate("() => navigator.clipboard.readText()")
    check("<master_resume>" in prompt and "Reply with ONLY one JSON" in prompt, "ChatGPT prompt copied")
    answer = "```json\n" + json.dumps({"headline": "Chat headline", "summary": "Chat summary", "skills": [{"category": "Cloud", "items": ["EC2"]}],
        "experience": [{"company": e["company"], "bullets": ["Chat bullet"]} for e in J("profile")["experience"]],
        "projects": [], "added_skills": [], "cover_letter": "Chat letter", "email_subject": "S"}) + "\n```"
    pg.fill("#chatanswer", answer); pg.click("#applychat")
    wait(f"JSON.parse(localStorage.getItem('jobpilot.apps'))['{a2['id']}'].model === 'AI chat (pasted)'", 5000)
    check(J("apps")[a2["id"]]["resume"]["summary"] == "Chat summary", "pasted chat answer applied")

    # --- upload a resume file (PDF, DOCX, scanned PDF) ---
    import tempfile, zipfile
    from pathlib import Path
    from reportlab.lib.pagesizes import A4
    from reportlab.pdfgen import canvas
    tmpd = Path(tempfile.mkdtemp())
    pdf_path = tmpd / "Priya_Resume.pdf"
    c = canvas.Canvas(str(pdf_path), pagesize=A4)
    for i, line in enumerate(["Priya Sharma", "DevOps Engineer | AWS | Kubernetes", "Experience",
                              "Infosys, DevOps Engineer, 2022 - Present", "Built CI/CD pipelines with Jenkins and GitHub Actions",
                              "Managed EKS clusters and Terraform modules for 30 services", "Skills: AWS, Docker, Kubernetes, Terraform, Python"]):
        c.drawString(60, 780 - i * 22, line)
    c.save()
    scan_path = tmpd / "scanned.pdf"
    c = canvas.Canvas(str(scan_path), pagesize=A4); c.rect(50, 50, 400, 600, fill=1); c.save()
    docx_path = tmpd / "Rahul_Resume.docx"
    W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    paras = "".join(f'<w:p>{"<w:pPr><w:numPr><w:ilvl w:val=\"0\"/></w:numPr></w:pPr>" if b else ""}<w:r><w:t>{t}</w:t></w:r></w:p>' for t, b in
                    [("Rahul Verma", 0), ("Data Engineer with 3 years of experience in AWS Glue, Athena and Spark", 0), ("Built Glue ETL jobs processing 2 TB a day", 1),
                     ("Created QuickSight dashboards for finance", 1), ("Skills: Python, SQL, PySpark, Airflow, Redshift", 0)])
    with zipfile.ZipFile(docx_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr("word/document.xml", f'<?xml version="1.0"?><w:document {W}><w:body>{paras}</w:body></w:document>')
    (tmpd / "old.doc").write_bytes(b"\xd0\xcf\x11\xe0 old word file")

    pg.goto(BASE + "#/settings"); pg.select_option("[name=provider]", "none"); pg.click("#f .sticky button.primary"); pg.wait_for_timeout(300)
    pg.goto(BASE + "#/resume?tab=import")
    acc = pg.get_attribute("#resfile", "accept")
    check(".pdf" in acc and ".docx" in acc and "json" not in acc, f"upload accepts PDF and Word files ({acc[:30]}…)")
    pg.set_input_files("#resfile", str(pdf_path))
    pg.wait_for_selector("#filestatus:has-text('✅ Read Priya')", timeout=20000)
    txt = pg.input_value("[name=text]")
    check("Priya Sharma" in txt and "EKS clusters" in txt, "PDF text extracted in the browser (no AI needed)")
    pg.set_input_files("#resfile", str(docx_path))
    pg.wait_for_selector("#filestatus:has-text('✅ Read Rahul')", timeout=10000)
    txt = pg.input_value("[name=text]")
    check("Rahul Verma" in txt and "• Built Glue ETL jobs" in txt, "Word .docx text extracted, bullets kept")
    pg.set_input_files("#resfile", str(pdf_path))
    pg.wait_for_selector("#filestatus:has-text('✅ Read Priya')", timeout=20000)
    pg.click("#importbtn")
    wait("JSON.parse(localStorage.getItem('jobpilot.profile')).name === 'Priya Sharma'", 5000)
    pr = J("profile")
    check(pr["experience"] and pr["experience"][0]["company"] == "Infosys" and "Kubernetes" in json.dumps(pr["skills"]),
          f"Import works without AI (sections recognised): {pr['experience'][0]['title']} @ {pr['experience'][0]['company']}")
    pg.goto(BASE + "#/resume?tab=import")
    pg.set_input_files("#resfile", str(scan_path))
    pg.wait_for_selector("#filestatus .danger", timeout=10000)
    check("scanned" in pg.inner_text("#filestatus"), "image-only PDF gives a clear message")
    pg.set_input_files("#resfile", str(tmpd / "old.doc"))
    pg.wait_for_selector("#filestatus:has-text('.doc files')", timeout=5000)
    check(True, "old .doc gives a clear message")
    pg.goto(BASE + "#/settings"); pg.select_option("[name=provider]", "gemini"); pg.click("#f .sticky button.primary"); pg.wait_for_timeout(300)
    pg.goto(BASE + "#/resume?tab=import")
    pg.set_input_files("#resfile", str(pdf_path))
    pg.wait_for_selector("#filestatus:has-text('to replace your current master resume')", timeout=20000)
    check(J("profile")["name"] == "Priya Sharma", "choosing a file does not silently replace an existing resume")
    pg.evaluate("() => { const p = JSON.parse(localStorage.getItem('jobpilot.profile')); p.name = 'Old'; localStorage.setItem('jobpilot.profile', JSON.stringify(p)); }")
    pg.click("#importbtn")
    wait("JSON.parse(localStorage.getItem('jobpilot.profile')).name === 'Priya Sharma'", 20000)
    check(calls[-1][0] == "resume" and "Priya Sharma" in last_input[0], "with AI on, choosing a PDF imports it straight away")

    # --- AI resume builder + review (AI back on) ---
    pg.goto(BASE + "#/resume?tab=edit")
    pg.click("#review")
    pg.wait_for_selector("#reviewout b")
    check("Add metrics" in pg.inner_text("#reviewout"), "AI resume review streams suggestions")
    pg.goto(BASE + "#/resume?tab=build")
    pg.fill("[name=name]", "Ravi Kumar"); pg.fill("[name=role]", "DevOps Engineer"); pg.fill("[name=skills]", "AWS, Python"); pg.fill("[name=email]", "ravi@example.com")
    pg.click("#build button.primary")
    wait("JSON.parse(localStorage.getItem('jobpilot.profile')).name === 'Ravi Kumar'", 20000)
    check(J("profile")["contact"]["email"] == "ravi@example.com", "AI builds the master resume and keeps the typed email")

    # --- add a job by hand (email) ---
    pg.goto(BASE + "#/add")
    pg.fill("#f [name=description]", "Cloud Engineer\nAWS Terraform Python. Send CVs to careers@handco.in")
    pg.fill("#f [name=title]", "Cloud Engineer"); pg.fill("#f [name=company]", "Hand Co"); pg.fill("#f [name=location]", "Noida")
    pg.click("#f button.primary")
    wait("Object.values(JSON.parse(localStorage.getItem('jobpilot.apps'))).some(a => a.job.company === 'Hand Co')", 30000)
    hand = next(a for a in J("apps").values() if a["job"]["company"] == "Hand Co")
    check(hand["channel"] == "email" and hand["apply_target"] == "careers@handco.in", "pasted job with an email becomes an email application")
    pg.goto(BASE + f"#/app/{hand['id']}?tab=apply")
    check("mail.google.com" in pg.get_attribute("text=Open a ready-made Gmail draft ↗", "href"), "Gmail draft link prefilled")

    # --- safety ---
    pg.evaluate("""() => { const x = JSON.parse(localStorage.getItem('jobpilot.extrajobs')); x.push({id:'evil1', key:'e', source:'manual', title:'<img src=x onerror=window.__x=1>Evil',
        company:'E', location:'Noida', description:'<script>window.__x=1</script>', url:'javascript:alert(1)', apply:[], regions:[], posted_at:new Date().toISOString()});
        localStorage.setItem('jobpilot.extrajobs', JSON.stringify(x)); }""")
    pg.goto(BASE + "#/discover?job=evil1&show=all&min=0")
    pg.wait_for_selector(".detail h2")
    check(pg.evaluate("() => window.__x") is None and pg.get_attribute(".detail a:has-text('Open posting')", "href") == "#", "job text escaped; javascript: links blocked")
    pg.goto(BASE + "#/settings")
    with pg.expect_download() as d:
        pg.click("#export")
    data = json.load(open(d.value.path()))
    check(pg.get_attribute("#restore", "accept") == ".json,application/json" and "Restore a JobPilot backup" in pg.inner_text("main"), "backup restore is clearly labelled")
    check(data["settings"]["geminiKey"] == "" and data["settings"]["anthropicKey"] == "" and data["apps"], "backup excludes keys")

    # --- mobile layout ---
    pg.set_viewport_size({"width": 390, "height": 800})
    pg.goto(BASE + "#/discover?min=0")
    pg.wait_for_selector(".jcard")
    check(not pg.is_visible("#detail"), "mobile: job list shows without the side pane")
    pg.locator(".jcard").first.locator("a.jlink").click()
    pg.wait_for_selector(".detailpane.has .back-mobile", state="visible")
    check(True, "mobile: tapping a job opens a full-screen detail with a back link")
    pg.goto(BASE + "#/")
    pg.click("#menu"); pg.wait_for_timeout(300)
    check(pg.is_visible("#side nav a[data-nav=apps]"), "mobile: menu opens the navigation")

    real = [e for e in errors if "favicon" not in e]
    check(not real, f"no console errors / CSP violations: {real[:3]}")
    b.close()
print("\nAll web checks passed.")
