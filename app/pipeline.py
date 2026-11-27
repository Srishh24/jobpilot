"""The job pipeline: search -> keyword filter -> AI analysis -> tailoring -> review queue.

Background work runs one task at a time (guarded by a lock) and logs progress to
a Run row that the UI polls.
"""
from __future__ import annotations

import logging
import threading
from html import unescape
import traceback
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path

from sqlmodel import select

from . import ai, render
from .apply import send_application_email
from .db import Application, AppStatus, Job, JobStatus, Run, now, session
from .matching import dedup_key, find_apply_email, keyword_match, location_ok, title_excluded
from .profile import load_master, load_prefs
from .schemas import Resume
from .sources import DATE_TO_DAYS, FoundJob, search_adzuna, search_board, search_jsearch
from . import config

log = logging.getLogger(__name__)
_lock = threading.Lock()
AI_WORKERS = 4


# ---- run bookkeeping --------------------------------------------------------

def busy() -> bool:
    return _lock.locked()


def start_run(kind: str) -> int:
    with session() as s:
        run = Run(kind=kind)
        s.add(run)
        s.commit()
        return run.id


def _log(run_id: int, line: str) -> None:
    log.info("[run %s] %s", run_id, line)
    with session() as s:
        run = s.get(Run, run_id)
        run.message = (run.message + "\n" if run.message else "") + f"{datetime.now():%H:%M:%S}  {line}"
        s.add(run)
        s.commit()


def _finish(run_id: int, ok: bool) -> None:
    with session() as s:
        run = s.get(Run, run_id)
        run.status = "done" if ok else "failed"
        run.finished_at = now()
        s.add(run)
        s.commit()


def run_in_background(run_id: int, fn, *args) -> None:
    """Target for BackgroundTasks. Runs fn(run_id, *args) under the global lock."""
    if not _lock.acquire(blocking=False):
        _log(run_id, "Another task is already running; try again when it finishes.")
        _finish(run_id, False)
        return
    try:
        fn(run_id, *args)
        _finish(run_id, True)
    except Exception as exc:  # noqa: BLE001 - report any failure in the UI
        _log(run_id, f"FAILED: {exc}")
        log.error(traceback.format_exc())
        _finish(run_id, False)
    finally:
        _lock.release()


# ---- search -----------------------------------------------------------------

def _store(found: FoundJob, resume: Resume, prefs, stats: dict) -> int | None:
    found.title, found.company = unescape(found.title).strip(), unescape(found.company).strip()
    if not found.title or title_excluded(found.title, prefs):
        stats["excluded"] += 1
        return None
    if found.source != "manual" and not location_ok(found.location, found.is_remote, found.country, prefs):
        stats["wrong_location"] += 1
        return None
    score, matched = keyword_match(resume, found.title, found.description, prefs)
    if found.source != "manual" and score < prefs.min_keyword_score:
        stats["low_score"] += 1
        return None
    key = dedup_key(found.title, found.company, found.location)
    with session() as s:
        if s.exec(select(Job).where(Job.dedup_key == key)).first():
            stats["duplicate"] += 1
            return None
        job = Job(
            source=found.source, external_id=found.external_id, dedup_key=key, title=found.title,
            company=found.company, location=found.location, publisher=found.publisher, url=found.url,
            apply_options=found.apply_options, description=found.description,
            employment_type=found.employment_type, is_remote=found.is_remote, salary=found.salary,
            posted_at=found.posted_at, apply_email=find_apply_email(found.description),
            keyword_score=score, matched_skills=matched,
        )
        s.add(job)
        s.commit()
        stats["new"] += 1
        return job.id


def search(run_id: int) -> None:
    resume, prefs = load_master(), load_prefs()
    sources = []
    if config.RAPIDAPI_KEY:
        sources.append("jsearch")
    if config.ADZUNA_APP_ID and config.ADZUNA_APP_KEY:
        sources.append("adzuna")
    if not sources and not prefs.company_boards:
        raise RuntimeError("No job source configured. Add company_boards to your preferences, RAPIDAPI_KEY (JSearch) "
                           "and/or ADZUNA_APP_ID + ADZUNA_APP_KEY to .env, or add jobs by hand with 'Add job'.")

    stats = {"fetched": 0, "new": 0, "duplicate": 0, "wrong_location": 0, "low_score": 0, "excluded": 0}
    new_ids: list[int] = []

    # Company career boards: free, so every board is fetched on every run.
    if prefs.company_boards:
        _log(run_id, f"Checking {len(prefs.company_boards)} company career boards (Greenhouse / Lever / Ashby)")
        with ThreadPoolExecutor(8) as pool:
            futures = {pool.submit(search_board, b.ats, b.slug, b.name): b for b in prefs.company_boards}
            for fut in as_completed(futures):
                b = futures[fut]
                try:
                    found = fut.result()
                except Exception as exc:  # noqa: BLE001
                    _log(run_id, f"{b.ats}/{b.slug}: failed: {exc}")
                    continue
                stats["fetched"] += len(found)
                ids = [i for i in (_store(f, resume, prefs, stats) for f in found) if i]
                new_ids += ids
                _log(run_id, f"{b.name or b.slug} ({b.ats}): {len(found)} open jobs, {len(ids)} new matches")
    if not sources:
        _log(run_id, "Tip: add RAPIDAPI_KEY to .env to also search LinkedIn, Naukri and Indeed listings (via JSearch).")

    requests = 0
    pairs = [(r, l) for r in prefs.target_roles for l in prefs.search_locations]
    for role, loc in pairs:
        for src in sources:
            if requests >= prefs.max_requests_per_run:
                break
            requests += 1
            try:
                if src == "jsearch":
                    found = search_jsearch(f"{role} in {loc}, India", prefs.date_posted)
                else:
                    found = search_adzuna(role, loc, DATE_TO_DAYS.get(prefs.date_posted, 7))
            except Exception as exc:  # noqa: BLE001
                _log(run_id, f"{src}: '{role}' in {loc} failed: {exc}")
                continue
            stats["fetched"] += len(found)
            ids = [i for i in (_store(f, resume, prefs, stats) for f in found) if i]
            new_ids += ids
            _log(run_id, f"{src}: '{role}' in {loc}: {len(found)} results, {len(ids)} new")
    _log(run_id, f"Search finished ({requests} paid API requests): " + ", ".join(f"{k}={v}" for k, v in stats.items()))

    if new_ids:
        analyze_and_tailor(run_id, new_ids)


# ---- analysis & tailoring ---------------------------------------------------

def analyze_and_tailor(run_id: int, job_ids: list[int], force_tailor: bool = False) -> None:
    """Analyze the jobs, then tailor those at/above the auto-tailor score (or all, if force_tailor)."""
    analyze(run_id, job_ids)
    prefs = load_prefs()
    if not force_tailor and not ai.enabled():
        _log(run_id, "Auto-tailoring is off without ANTHROPIC_API_KEY (keyword scores are too rough to pick jobs). "
                     "Select jobs in the feed and press 'Tailor & queue' to queue them yourself.")
        return
    with session() as s:
        jobs = [s.get(Job, i) for i in job_ids]
    to_tailor = [j.id for j in jobs if j and j.status == JobStatus.ANALYZED
                 and (force_tailor or (j.ai_score or 0) >= prefs.auto_tailor_min_ai_score)]
    if to_tailor:
        tailor(run_id, to_tailor)
    else:
        _log(run_id, f"No job reached the auto-tailor score ({prefs.auto_tailor_min_ai_score}). "
                     "Use 'Tailor' on any job in the feed to queue it anyway.")


def analyze(run_id: int, job_ids: list[int]) -> None:
    resume, prefs = load_master(), load_prefs()
    with session() as s:
        jobs = [j for j in (s.get(Job, i) for i in job_ids) if j]
    mode = config.ANALYZE_MODEL if ai.enabled() else "keyword fallback (no ANTHROPIC_API_KEY)"
    _log(run_id, f"Analyzing {len(jobs)} job(s) with {mode}")
    with ThreadPoolExecutor(AI_WORKERS) as pool:
        futures = {pool.submit(ai.analyze, resume, j.title, j.company, j.location, j.description, prefs): j for j in jobs}
        for fut in as_completed(futures):
            job = futures[fut]
            with session() as s:
                row = s.get(Job, job.id)
                try:
                    a = fut.result()
                    row.analysis = a.model_dump()
                    row.ai_score = a.match_score if ai.enabled() else None  # keyword fallback is not an AI score
                    # Trust the AI's email only if it appears in the JD text.
                    if a.apply_email and a.apply_email.lower() in row.description.lower():
                        row.apply_email = a.apply_email
                    if a.salary and not row.salary:
                        row.salary = a.salary
                    if row.status == JobStatus.NEW:
                        row.status = JobStatus.ANALYZED
                    row.error = ""
                    _log(run_id, f"  {a.match_score:>3}  {row.title} @ {row.company}")
                except Exception as exc:  # noqa: BLE001
                    row.error = f"Analysis failed: {exc}"
                    _log(run_id, f"  analysis failed for {row.title} @ {row.company}: {exc}")
                row.updated_at = now()
                s.add(row)
                s.commit()


def _apply_channel(job: Job) -> tuple[str, str]:
    if job.apply_email:
        return "email", job.apply_email
    direct = [o["link"] for o in job.apply_options if o.get("direct")]
    return "assisted", (direct[0] if direct else job.url)


def tailor(run_id: int, job_ids: list[int]) -> None:
    resume = load_master()
    with session() as s:
        jobs = [j for j in (s.get(Job, i) for i in job_ids) if j and j.status != JobStatus.APPLIED]
    mode = config.TAILOR_MODEL if ai.enabled() else "keyword fallback (no ANTHROPIC_API_KEY)"
    _log(run_id, f"Tailoring {len(jobs)} resume(s) with {mode}")
    with ThreadPoolExecutor(AI_WORKERS) as pool:
        futures = {pool.submit(ai.tailor, resume, j.title, j.company, j.location, j.description, j.analysis or {}): j
                   for j in jobs}
        for fut in as_completed(futures):
            job = futures[fut]
            try:
                tailored, added, letter, subject = fut.result()
                pdf = render.render_pdf(tailored, job.id, job.company or job.title)
            except Exception as exc:  # noqa: BLE001
                _log(run_id, f"  tailoring failed for {job.title} @ {job.company}: {exc}")
                with session() as s:
                    row = s.get(Job, job.id)
                    row.error = f"Tailoring failed: {exc}"
                    s.add(row)
                    s.commit()
                continue
            channel, target = _apply_channel(job)
            with session() as s:
                app = s.exec(select(Application).where(Application.job_id == job.id)).first() or Application(job_id=job.id)
                app.resume = tailored.model_dump()
                app.added_skills = added
                app.cover_letter = letter
                app.email_subject = subject
                app.channel, app.apply_target = channel, target
                app.pdf_path = str(pdf)
                app.tailor_model = config.TAILOR_MODEL if ai.enabled() else "fallback"
                app.status, app.error, app.updated_at = AppStatus.DRAFT, "", now()
                row = s.get(Job, job.id)
                row.status, row.error, row.updated_at = JobStatus.QUEUED, "", now()
                s.add(app)
                s.add(row)
                s.commit()
            _log(run_id, f"  queued: {job.title} @ {job.company} ({channel}, {len(added)} added skill(s))")


def add_manual(run_id: int, data: dict) -> None:
    found = FoundJob(source="manual", external_id="", title=data["title"], company=data.get("company", ""),
                     location=data.get("location", ""), country="in", description=data["description"],
                     url=data.get("url", ""), publisher=data.get("publisher", "") or "Manual")
    stats = {"new": 0, "duplicate": 0, "wrong_location": 0, "low_score": 0, "excluded": 0}
    resume, prefs = load_master(), load_prefs()
    prefs.exclude_title_keywords = []  # you picked this job yourself
    job_id = _store(found, resume, prefs, stats)
    if not job_id:
        raise RuntimeError("A job with the same title, company and city already exists.")
    if data.get("apply_email"):
        with session() as s:
            row = s.get(Job, job_id)
            row.apply_email = data["apply_email"].strip()
            s.add(row)
            s.commit()
    _log(run_id, f"Added job #{job_id}: {found.title}")
    analyze_and_tailor(run_id, [job_id], force_tailor=True)


# ---- applying (called directly from request handlers) ----------------------

def send_email_application(app_id: int) -> None:
    with session() as s:
        app = s.get(Application, app_id)
        job = s.get(Job, app.job_id)
    if app.status != AppStatus.DRAFT:
        raise RuntimeError("This application was already sent.")
    if app.channel != "email" or not app.apply_target:
        raise RuntimeError("This application has no email address to send to.")
    resume = Resume.model_validate(app.resume)
    send_application_email(app.apply_target, app.email_subject, app.cover_letter, Path(app.pdf_path),
                           render.attachment_name(resume, job.company or job.title), reply_to=resume.contact.email)
    mark_applied(app_id)


def mark_applied(app_id: int) -> None:
    with session() as s:
        app = s.get(Application, app_id)
        job = s.get(Job, app.job_id)
        app.status, app.applied_at, app.updated_at = AppStatus.APPLIED, now(), now()
        job.status, job.updated_at = JobStatus.APPLIED, now()
        s.add(app)
        s.add(job)
        s.commit()


def rerender(app_id: int) -> None:
    """Re-render the PDF after the resume JSON was edited in the review queue."""
    with session() as s:
        app = s.get(Application, app_id)
        job = s.get(Job, app.job_id)
        pdf = render.render_pdf(Resume.model_validate(app.resume), job.id, job.company or job.title)
        app.pdf_path, app.updated_at = str(pdf), now()
        s.add(app)
        s.commit()
