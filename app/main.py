"""JobPilot web app (FastAPI + server-rendered pages)."""
from __future__ import annotations

import logging
from pathlib import Path
from urllib.parse import quote, urlparse

import yaml
from fastapi import BackgroundTasks, FastAPI, Form, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, PlainTextResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import ValidationError
from sqlalchemy import case
from sqlmodel import col, func, select

from . import ai, autofill, config, pipeline, profile
from .apply import emails_sent_today
from .db import Application, AppStatus, Job, JobStatus, Run, init_db, now, session
from .schemas import Resume

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
HERE = Path(__file__).resolve().parent

app = FastAPI(title="JobPilot")
app.mount("/static", StaticFiles(directory=HERE / "static"), name="static")
templates = Jinja2Templates(directory=HERE / "templates")
templates.env.filters["local"] = lambda dt: dt.astimezone() if dt else dt  # stored as UTC, shown in local time
init_db()


@app.middleware("http")
async def same_origin_posts(request: Request, call_next):
    """Block cross-site form posts (another website can't make this app send emails)."""
    if request.method == "POST":
        origin = request.headers.get("origin") or request.headers.get("referer")
        if origin and urlparse(origin).netloc != request.url.netloc:
            return PlainTextResponse("Cross-origin request blocked", status_code=403)
    return await call_next(request)


def counts() -> dict:
    with session() as s:
        def n(q):
            return s.exec(q).one()
        return {
            "feed": n(select(func.count()).select_from(Job).where(col(Job.status).in_([JobStatus.NEW, JobStatus.ANALYZED]))),
            "queue": n(select(func.count()).select_from(Application).where(Application.status == AppStatus.DRAFT)),
            "tracked": n(select(func.count()).select_from(Application).where(Application.status != AppStatus.DRAFT)),
            "running": s.exec(select(Run).where(Run.status == "running").order_by(col(Run.id).desc())).first(),
        }


def render(request: Request, name: str, **ctx) -> HTMLResponse:
    return templates.TemplateResponse(request, name, {"counts": counts(), "cfg": config.status(), **ctx})


def go(url: str, **params: str) -> RedirectResponse:
    if params:
        url += "?" + "&".join(f"{k}={quote(str(v)[:600])}" for k, v in params.items())
    return RedirectResponse(url, status_code=303)


def background(tasks: BackgroundTasks, kind: str, fn, *args) -> RedirectResponse:
    if pipeline.busy():
        raise HTTPException(409, "Another task is running. Wait for it to finish.")
    run_id = pipeline.start_run(kind)
    tasks.add_task(pipeline.run_in_background, run_id, fn, *args)
    return go(f"/runs/{run_id}")


def get_job(job_id: int) -> Job:
    with session() as s:
        job = s.get(Job, job_id)
    if not job:
        raise HTTPException(404, "Job not found")
    return job


def get_app(app_id: int) -> tuple[Application, Job]:
    with session() as s:
        a = s.get(Application, app_id)
        if not a:
            raise HTTPException(404, "Application not found")
        return a, s.get(Job, a.job_id)


# ---- feed -------------------------------------------------------------------

@app.get("/")
def home():
    return go("/jobs")


@app.get("/jobs", response_class=HTMLResponse)
def jobs(request: Request, show: str = "open", q: str = ""):
    statuses = {"open": [JobStatus.NEW, JobStatus.ANALYZED], "skipped": [JobStatus.SKIPPED],
                "all": [JobStatus.NEW, JobStatus.ANALYZED, JobStatus.QUEUED, JobStatus.APPLIED, JobStatus.SKIPPED]}
    query = select(Job).where(col(Job.status).in_(statuses.get(show, statuses["open"])))
    if q:
        like = f"%{q}%"
        query = query.where(col(Job.title).ilike(like) | col(Job.company).ilike(like) | col(Job.description).ilike(like))
    query = query.order_by(case((col(Job.ai_score).is_(None), 1), else_=0), col(Job.ai_score).desc(),
                           col(Job.keyword_score).desc(), col(Job.id).desc())
    with session() as s:
        rows = s.exec(query.limit(500)).all()
    return render(request, "jobs.html", jobs=rows, show=show, q=q, prefs=profile.load_prefs())


@app.post("/search")
def search(tasks: BackgroundTasks):
    return background(tasks, "search", pipeline.search)


@app.post("/jobs/bulk")
def jobs_bulk(tasks: BackgroundTasks, action: str = Form(...), ids: list[int] = Form(default=[])):
    if not ids:
        return go("/jobs")
    if action == "skip":
        with session() as s:
            for i in ids:
                j = s.get(Job, i)
                if j and j.status in (JobStatus.NEW, JobStatus.ANALYZED):
                    j.status = JobStatus.SKIPPED
                    s.add(j)
            s.commit()
        return go("/jobs")
    if action == "analyze":
        return background(tasks, "analyze", pipeline.analyze, ids)
    if action == "tailor":
        return background(tasks, "tailor", pipeline.analyze_and_tailor, ids, True)
    raise HTTPException(400, "Unknown action")


@app.get("/jobs/new", response_class=HTMLResponse)
def job_new(request: Request):
    return render(request, "job_new.html")


@app.post("/jobs/new")
def job_new_post(tasks: BackgroundTasks, title: str = Form(...), description: str = Form(...),
                 company: str = Form(""), location: str = Form(""), url: str = Form(""),
                 publisher: str = Form(""), apply_email: str = Form("")):
    data = dict(title=title.strip(), description=description.strip(), company=company.strip(),
                location=location.strip(), url=url.strip(), publisher=publisher.strip(), apply_email=apply_email.strip())
    return background(tasks, "manual", pipeline.add_manual, data)


@app.get("/jobs/{job_id}", response_class=HTMLResponse)
def job_detail(request: Request, job_id: int):
    job = get_job(job_id)
    with session() as s:
        application = s.exec(select(Application).where(Application.job_id == job_id)).first()
    return render(request, "job.html", job=job, application=application)


@app.post("/jobs/{job_id}/tailor")
def job_tailor(tasks: BackgroundTasks, job_id: int):
    get_job(job_id)
    return background(tasks, "tailor", pipeline.analyze_and_tailor, [job_id], True)


@app.post("/jobs/{job_id}/status")
def job_status(job_id: int, action: str = Form(...)):
    """action: skip | restore"""
    with session() as s:
        j = s.get(Job, job_id)
        if not j or j.status in (JobStatus.QUEUED, JobStatus.APPLIED):
            raise HTTPException(400, "Job is missing, queued or applied")
        if action == "skip":
            j.status = JobStatus.SKIPPED
        else:
            j.status = JobStatus.ANALYZED if j.ai_score is not None else JobStatus.NEW
        s.add(j)
        s.commit()
    return go(f"/jobs/{job_id}")


# ---- runs -------------------------------------------------------------------

@app.get("/runs/{run_id}", response_class=HTMLResponse)
def run_page(request: Request, run_id: int):
    with session() as s:
        run = s.get(Run, run_id)
    if not run:
        raise HTTPException(404)
    return render(request, "run.html", run=run)


@app.get("/runs", response_class=HTMLResponse)
def runs(request: Request):
    with session() as s:
        rows = s.exec(select(Run).order_by(col(Run.id).desc()).limit(30)).all()
    return render(request, "runs.html", runs=rows)


# ---- review queue -----------------------------------------------------------

@app.get("/queue", response_class=HTMLResponse)
def queue(request: Request, error: str = ""):
    with session() as s:
        rows = s.exec(select(Application, Job).join(Job).where(Application.status == AppStatus.DRAFT)
                      .order_by(col(Job.ai_score).desc())).all()
    return render(request, "queue.html", rows=rows, sent_today=emails_sent_today(), limit=config.DAILY_EMAIL_LIMIT,
                  error=error)


@app.get("/queue/{app_id}", response_class=HTMLResponse)
def review(request: Request, app_id: int, error: str = "", saved: int = 0):
    a, job = get_app(app_id)
    resume_yaml = yaml.safe_dump(a.resume, sort_keys=False, allow_unicode=True, width=110)
    return render(request, "review.html", a=a, job=job, resume=Resume.model_validate(a.resume),
                  resume_yaml=resume_yaml, error=error, saved=saved, fill=autofill.status(app_id),
                  can_fill=autofill.supported(a.apply_target), ats=autofill.ats_name(a.apply_target),
                  fill_busy=autofill.busy())


@app.post("/queue/{app_id}/save")
def review_save(app_id: int, cover_letter: str = Form(""), email_subject: str = Form(""), channel: str = Form("assisted"),
                apply_target: str = Form(""), resume_yaml: str = Form("")):
    a, _ = get_app(app_id)
    if a.status != AppStatus.DRAFT:
        raise HTTPException(400, "Already applied")
    try:
        resume = Resume.model_validate(yaml.safe_load(resume_yaml))
    except (yaml.YAMLError, ValidationError) as exc:
        return go(f"/queue/{app_id}", error=str(exc))
    with session() as s:
        row = s.get(Application, app_id)
        row.cover_letter, row.email_subject = cover_letter.strip(), email_subject.strip()
        row.channel = "email" if channel == "email" else "assisted"
        row.apply_target = apply_target.strip()
        row.resume = resume.model_dump()
        row.added_skills = ai.added_skills(profile.load_master(), resume, [])
        row.updated_at = now()
        s.add(row)
        s.commit()
    pipeline.rerender(app_id)
    return go(f"/queue/{app_id}", saved="1")


@app.post("/queue/{app_id}/send")
def review_send(app_id: int):
    try:
        pipeline.send_email_application(app_id)
    except Exception as exc:  # noqa: BLE001
        return go(f"/queue/{app_id}", error=f"Email not sent: {exc}")
    return go("/queue")


@app.post("/queue/{app_id}/autofill")
def review_autofill(app_id: int):
    a, _ = get_app(app_id)
    try:
        autofill.start(app_id, a.apply_target, Resume.model_validate(a.resume), Path(a.pdf_path),
                       a.cover_letter, profile.load_prefs())
    except Exception as exc:  # noqa: BLE001
        return go(f"/queue/{app_id}", error=str(exc))
    return go(f"/queue/{app_id}")


@app.post("/queue/{app_id}/applied")
def review_applied(app_id: int):
    a, _ = get_app(app_id)
    if a.status == AppStatus.DRAFT:
        pipeline.mark_applied(app_id)
    return go("/queue")


@app.post("/queue/{app_id}/discard")
def review_discard(app_id: int):
    with session() as s:
        a = s.get(Application, app_id)
        if a and a.status == AppStatus.DRAFT:
            job = s.get(Job, a.job_id)
            job.status = JobStatus.SKIPPED
            s.add(job)
            s.delete(a)
            s.commit()
    return go("/queue")


@app.post("/queue/{app_id}/retailor")
def review_retailor(tasks: BackgroundTasks, app_id: int):
    a, _ = get_app(app_id)
    return background(tasks, "tailor", pipeline.tailor, [a.job_id])


@app.post("/queue/bulk")
def queue_bulk(action: str = Form(...), ids: list[int] = Form(default=[])):
    errors = []
    for i in ids:
        a, job = get_app(i)
        if a.status != AppStatus.DRAFT:
            continue
        if action == "send" and a.channel == "email":
            try:
                pipeline.send_email_application(i)
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{job.company}: {exc}")
                if "limit" in str(exc).lower():
                    break
        elif action == "applied" and a.channel == "assisted":
            pipeline.mark_applied(i)
    if errors:
        return go("/queue", error="Some emails were not sent: " + "; ".join(errors))
    return go("/queue")


@app.get("/applications/{app_id}/resume.pdf")
def resume_pdf(app_id: int):
    a, job = get_app(app_id)
    path = Path(a.pdf_path)
    if not path.exists():
        raise HTTPException(404, "PDF missing; press Save on the review page to rebuild it.")
    from .render import attachment_name
    return FileResponse(path, media_type="application/pdf",
                        filename=attachment_name(Resume.model_validate(a.resume), job.company or job.title),
                        content_disposition_type="inline")


# ---- tracker ----------------------------------------------------------------

@app.get("/tracker", response_class=HTMLResponse)
def tracker(request: Request, status: str = "", q: str = ""):
    query = select(Application, Job).join(Job).where(Application.status != AppStatus.DRAFT)
    if status:
        query = query.where(Application.status == status)
    if q:
        like = f"%{q}%"
        query = query.where(col(Job.title).ilike(like) | col(Job.company).ilike(like))
    with session() as s:
        rows = s.exec(query.order_by(col(Application.applied_at).desc())).all()
        by_status = dict(s.exec(select(Application.status, func.count()).group_by(Application.status)).all())
    return render(request, "tracker.html", rows=rows, status=status, q=q, statuses=AppStatus.TRACKED, by_status=by_status)


@app.get("/tracker/{app_id}", response_class=HTMLResponse)
def tracker_detail(request: Request, app_id: int):
    a, job = get_app(app_id)
    return render(request, "tracked.html", a=a, job=job, resume=Resume.model_validate(a.resume), statuses=AppStatus.TRACKED)


@app.post("/tracker/{app_id}")
def tracker_update(app_id: int, status: str = Form(...), notes: str = Form("")):
    if status not in AppStatus.TRACKED:
        raise HTTPException(400, "Invalid status")
    with session() as s:
        a = s.get(Application, app_id)
        a.status, a.notes, a.updated_at = status, notes, now()
        s.add(a)
        s.commit()
    return go(f"/tracker/{app_id}")


# ---- profile & settings -----------------------------------------------------

@app.get("/profile", response_class=HTMLResponse)
def profile_page(request: Request, error: str = "", saved: str = ""):
    return render(request, "profile.html", master=profile.master_text(), prefs=profile.prefs_text(), error=error, saved=saved)


@app.post("/profile/master")
def profile_master(text: str = Form(...)):
    err = profile.save_master(text)
    return go("/profile", **({"error": err} if err else {"saved": "master"}))


@app.post("/profile/prefs")
def profile_prefs(text: str = Form(...)):
    err = profile.save_prefs(text)
    return go("/profile", **({"error": err} if err else {"saved": "prefs"}))


@app.get("/profile/master.pdf")
def master_pdf():
    from .render import render_pdf
    path = render_pdf(profile.load_master(), 0, "master", one_page=False)
    return FileResponse(path, media_type="application/pdf", content_disposition_type="inline")


@app.get("/settings", response_class=HTMLResponse)
def settings(request: Request):
    return render(request, "settings.html", c=config, sent_today=emails_sent_today(), prefs=profile.load_prefs())
