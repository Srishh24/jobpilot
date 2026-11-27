"""End-to-end smoke test with no external services.

Covers: profile load, manual job -> analysis -> tailoring -> PDF -> review queue,
editing a draft, email send (fake SMTP), assisted apply, tracker updates, the
AI path (mocked Anthropic client), and search filtering (mocked job source).

Run:  uv run python scripts/smoke_test.py
"""
from __future__ import annotations

import os
import smtplib
import sys
import tempfile
import time
from pathlib import Path
from types import SimpleNamespace

tmp = tempfile.mkdtemp(prefix="jobpilot-test-")
os.environ["JOBPILOT_DATA_DIR"] = tmp
for k in ("ANTHROPIC_API_KEY", "RAPIDAPI_KEY", "ADZUNA_APP_ID", "ADZUNA_APP_KEY"):
    os.environ[k] = ""
os.environ.update(SMTP_USER="me@gmail.com", SMTP_PASSWORD="x", DAILY_EMAIL_LIMIT="5")
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from fastapi.testclient import TestClient  # noqa: E402

from app import ai, config, pipeline, sources  # noqa: E402
from app.db import Application, Job, session  # noqa: E402
from app.main import app  # noqa: E402
from app.schemas import JobAnalysis, SkillGroup, TailorResult  # noqa: E402

sent: list = []


class FakeSMTP:
    def __init__(self, *a, **k): pass
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def starttls(self, **k): pass
    def login(self, u, p): pass
    def send_message(self, msg): sent.append(msg)


smtplib.SMTP = FakeSMTP
c = TestClient(app)

JD = """We are hiring a CloudOps Engineer in Noida. 3-5 years experience.
Must have: AWS (EC2, S3, IAM, Lambda, CloudWatch), Python, Boto3, Terraform, Kubernetes, Prometheus, Grafana.
Nice to have: Amazon Bedrock, Athena, Glue. Send your resume to careers@acme-cloud.in"""


def wait_runs():
    for _ in range(200):
        if not pipeline.busy():
            return
        time.sleep(0.05)
    raise SystemExit("run did not finish")


def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        raise SystemExit(1)


# --- pages render
for url in ("/jobs", "/queue", "/tracker", "/profile", "/settings", "/runs", "/jobs/new"):
    r = c.get(url)
    check(r.status_code == 200, f"GET {url} -> 200")
r = c.get("/profile/master.pdf")
check(r.status_code == 200 and r.content[:4] == b"%PDF", "master resume PDF renders")

# --- manual job, keyword fallback path
r = c.post("/jobs/new", data={"title": "CloudOps Engineer", "company": "Acme Cloud", "location": "Noida", "description": JD},
           follow_redirects=False)
check(r.status_code == 303 and "/runs/" in r.headers["location"], "manual job starts a run")
wait_runs()
with session() as s:
    job = s.query(Job).first()
    a = s.query(Application).first()
check(job.apply_email == "careers@acme-cloud.in", f"apply email detected ({job.apply_email})")
check(job.keyword_score > 50, f"keyword score {job.keyword_score}, matched {len(job.matched_skills)} skills")
check(a is not None and a.status == "draft" and a.channel == "email", "application queued as email draft")
check({"Kubernetes", "Prometheus", "Grafana"} <= set(a.added_skills), f"fallback adds JD skills: {a.added_skills}")
check(Path(a.pdf_path).exists(), "tailored PDF written")
check(c.get(f"/queue/{a.id}").status_code == 200, "review page renders")
check(c.get(f"/jobs/{job.id}").status_code == 200, "job page renders")

# --- edit draft
import yaml  # noqa: E402
res = dict(a.resume)
res["skills"] = res["skills"] + [{"category": "Extra", "items": ["Datadog"]}]
r = c.post(f"/queue/{a.id}/save", data={"cover_letter": "Hello", "email_subject": "Subj", "channel": "email",
                                        "apply_target": "careers@acme-cloud.in", "resume_yaml": yaml.safe_dump(res)},
           follow_redirects=False)
check("saved=1" in r.headers["location"], "draft edit saved")
with session() as s:
    a = s.get(Application, a.id)
check("Datadog" in a.added_skills and a.cover_letter == "Hello", "edit updates added skills and letter")
r = c.post(f"/queue/{a.id}/save", data={"resume_yaml": "name: [unclosed"}, follow_redirects=False)
check("error=" in r.headers["location"], "invalid YAML rejected")

# --- cross-site post blocked
r = c.post(f"/queue/{a.id}/send", headers={"origin": "https://evil.example"})
check(r.status_code == 403, "cross-origin POST blocked")

# --- send email
r = c.post(f"/queue/{a.id}/send", follow_redirects=False)
check(r.headers["location"] == "/queue", "send redirects to queue")
check(len(sent) == 1 and sent[0]["To"] == "careers@acme-cloud.in", "email sent to JD address")
att = [p for p in sent[0].iter_attachments()]
check(len(att) == 1 and att[0].get_content_type() == "application/pdf", f"PDF attached ({att[0].get_filename()})")
r = c.post(f"/queue/{a.id}/send", follow_redirects=False)
check(len(sent) == 1, "already-sent application is not sent twice")

# --- tracker
check(c.get("/tracker").status_code == 200 and "Acme Cloud" in c.get("/tracker").text, "tracker lists the job")
c.post(f"/tracker/{a.id}", data={"status": "interview", "notes": "Round 1 on Friday"})
with session() as s:
    a = s.get(Application, a.id)
check(a.status == "interview" and a.notes == "Round 1 on Friday", "tracker status + notes update")
check("Round 1" in c.get(f"/tracker/{a.id}").text, "tracker detail page renders")

# --- AI path with a mocked client
os.environ["ANTHROPIC_API_KEY"] = "test"
config.ANTHROPIC_API_KEY = "test"
calls = []


class FakeMessages:
    def parse(self, **kw):
        calls.append(kw["model"])
        if kw["output_format"] is JobAnalysis:
            out = JobAnalysis(summary="Ops role", required_skills=["AWS", "Kubernetes"], nice_to_have=[],
                              experience_required="2-4 years", seniority="mid", salary="", apply_email="",
                              match_score=72, match_reasons="Strong AWS overlap", missing_skills=["Kubernetes"])
        else:
            m = kw["messages"][0]["content"]
            out = TailorResult(
                headline="AWS CloudOps Engineer", summary="Tailored summary",
                skills=[SkillGroup(category="Cloud", items=["EC2", "Kubernetes"])],
                experience=[{"company": "WRONG NAME", "bullets": ["b1"]}, {"company": "x", "bullets": ["b2"]}],
                projects=[], added_skills=["Kubernetes"], cover_letter="Dear team", email_subject="Application")
            assert "<master_resume>" in m
        return SimpleNamespace(parsed_output=out, stop_reason="end_turn")


ai._client = SimpleNamespace(messages=FakeMessages())
r = c.post("/jobs/new", data={"title": "AWS DevOps Engineer", "company": "Beta", "location": "Gurugram",
                              "description": "AWS Kubernetes Terraform role", "url": "https://beta.example/apply"})
wait_runs()
with session() as s:
    j2 = s.query(Job).filter(Job.company == "Beta").first()
    a2 = s.query(Application).filter(Application.job_id == j2.id).first()
check(j2.ai_score == 72 and calls[:2] == [config.ANALYZE_MODEL, config.TAILOR_MODEL], f"AI analyze+tailor called: {calls}")
r2 = a2.resume
check(r2["experience"][0]["company"] == "[Current Company Pvt. Ltd.]" and r2["experience"][0]["bullets"] == ["b1"],
      "employer names kept from master; bullets from AI")
check(r2["certifications"] and r2["name"] == "[Your Name]", "certs and name kept from master")
check(a2.channel == "assisted" and a2.apply_target == "https://beta.example/apply", "assisted channel with URL")
c.post("/queue/bulk", data={"action": "applied", "ids": [a2.id]})
with session() as s:
    check(s.get(Application, a2.id).status == "applied", "bulk mark-as-applied works")

# --- search with a mocked source
config.RAPIDAPI_KEY = "test"
F = sources.FoundJob
fake = [
    F("jsearch", "1", "Cloud Engineer - AWS", "Gamma", "Noida, Uttar Pradesh", "IN", "AWS EC2 Lambda Python Terraform", "https://g"),
    F("jsearch", "2", "Cloud Engineer - AWS", "Gamma", "Noida, UP", "IN", "dup", "https://g2"),
    F("jsearch", "3", "AWS Engineer", "Delta", "Bengaluru, Karnataka", "IN", "AWS EC2 Lambda", "https://d"),
    F("jsearch", "4", "Sales Executive", "Eps", "Noida", "IN", "AWS cloud sales", "https://e"),
    F("jsearch", "5", "Accountant", "Zeta", "Delhi", "IN", "Tally GST", "https://z"),
    F("jsearch", "6", "Remote AWS Ops Engineer", "Eta", "India", "IN", "AWS CloudWatch Python", "https://h", is_remote=True),
]
pipeline.search_jsearch = lambda q, d="week", page=1: fake
board_jobs = [
    F("greenhouse", "b1", "Site Reliability Engineer", "Theta", "Gurugram, IN / Gurugram", "", "AWS Terraform Python CloudWatch",
      "https://theta", apply_options=[{"publisher": "Greenhouse form", "link": "https://job-boards.greenhouse.io/embed/job_app?for=theta&token=1", "direct": True}]),
    F("greenhouse", "b2", "Cloud Engineer", "Iota", "Remote - US", "", "AWS Terraform Python", "https://iota", is_remote=True),
]
pipeline.search_board = lambda ats, slug, name="": board_jobs if slug == "mongodb" else []
r = c.post("/search", follow_redirects=False)
wait_runs()
with session() as s:
    got = {j.company for j in s.query(Job).all()}
check({"Gamma", "Eta"} <= got and not ({"Delta", "Eps", "Zeta"} & got), f"search filters location/title/score/dups: {sorted(got)}")
check("Theta" in got and "Iota" not in got, "company boards searched; US-remote board job dropped")
run_log = c.get(r.headers["location"]).text
check("Search finished" in run_log and "company career boards" in run_log, "run log shows boards and search summary")

# --- autofill: link checks and a local form filled headless
from app import autofill  # noqa: E402
from app.profile import load_master, load_prefs  # noqa: E402
check(not autofill.supported("https://www.linkedin.com/jobs/view/1") and not autofill.supported("https://www.naukri.com/job/1"),
      "autofill refuses LinkedIn/Naukri")
check(autofill.supported("https://jobs.lever.co/x/1/apply") and autofill.ats_name("https://jobs.lever.co/x") == "Lever",
      "autofill allows Lever")
form = Path(tmp) / "form.html"
form.write_text("""<form>
<label for=fn>First Name*</label><input id=fn required>
<label for=ln>Last Name*</label><input id=ln required>
<label>Email <input name=email type=email></label>
<label>Phone <input name=phone></label>
<label>LinkedIn Profile <input name=li></label>
<div class=field><div>What is the employee's name?</div><input name=q1></div>
<div class=field><div>Notice period?*</div><input name=q2></div>
<div class=field><div>Expected CTC*</div><input name=q3 required></div>
<label>Country* <input name=country role=combobox required></label>
<label>Why do you want to join us? <textarea name=why></textarea></label>
<label>Resume/CV <input type=file name=resume></label>
</form>""")
res = load_master()
res.name, res.contact.email, res.contact.phone, res.contact.linkedin = "Asha Verma", "asha@example.com", "+91-9000000000", "linkedin.com/in/asha"
prefs = load_prefs()
prefs.application_answers = {"notice period": "30 days", "expected ctc": "[Y LPA]"}
from playwright.sync_api import sync_playwright  # noqa: E402
with sync_playwright() as p:
    b = p.chromium.launch()
    pg = b.new_page()
    pg.goto(form.as_uri())
    rep = autofill.fill_page(pg, res, Path(a.pdf_path), "Dear team", prefs)
    vals = pg.evaluate("() => Object.fromEntries([...document.querySelectorAll('input:not([type=file]),textarea')].map(e => [e.name || e.id, e.value]))")
    files = pg.evaluate("() => document.querySelector('input[type=file]').files.length")
    b.close()
check(vals["fn"] == "Asha" and vals["ln"] == "Verma" and vals["email"] == "asha@example.com", f"names/email filled: {vals}")
check(vals["li"] == "https://linkedin.com/in/asha" and vals["q2"] == "30 days" and vals["why"] == "Dear team",
      "links, saved answers and cover letter filled")
check(vals["q1"] == "" and vals["q3"] == "" and vals["country"] == "", "referral/placeholder answers/dropdowns left empty")
check(files == 1 and rep["resume_attached"], "resume PDF attached")
check(any("expected ctc" in t for t in rep["todo"]) and any("country" in t for t in rep["todo"]), f"required gaps reported: {rep['todo']}")
print(f"\nAll checks passed. Data in {tmp}")
