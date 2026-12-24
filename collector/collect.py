"""Collect jobs from every configured source and write them as static JSON for the website.

    uv run python -m collector.collect --out web/data [--previous https://<user>.github.io/<repo>/data]

Output (in --out):
    meta.json            when it ran, counts, region names
    jobs-<region>.json   the jobs in each region (a job can be in several)

--previous points at the last published data (URL or folder). It lets us keep
jobs from daily aggregators between runs, skip detail requests for jobs we
already have, and remember when each job was first seen.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import re
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from html import unescape
from pathlib import Path

import httpx
import yaml

from app.matching import dedup_key, find_apply_email
from app.sources import FoundJob, search_adzuna, search_board, search_jooble, search_jsearch

log = logging.getLogger("collector")
HERE = Path(__file__).resolve().parent
BOARD_SOURCES = {"greenhouse", "lever", "ashby", "smartrecruiters", "workable", "workday"}
# jboard is a curated aggregator (its jobs come from LinkedIn and elsewhere), so it is ranked and kept like one.
SOURCE_RANK = {**{s: 0 for s in BOARD_SOURCES}, "jsearch": 1, "jboard": 1, "adzuna": 2, "jooble": 3}
INDIA = re.compile(r"\bindia\b|\bind\b|,\s*in\b|\bin\s*$", re.I)


def now() -> datetime:
    return datetime.now(timezone.utc)


def load_previous(src: str | None, region_ids: list[str]) -> tuple[dict, dict]:
    """Returns (meta, {job_id: job}) from the last published data; empty if unavailable."""
    if not src:
        return {}, {}

    def read(name: str):
        if src.startswith("http"):
            r = httpx.get(f"{src.rstrip('/')}/{name}", timeout=60, follow_redirects=True)
            r.raise_for_status()
            return r.json()
        return json.loads((Path(src) / name).read_text())

    try:
        meta = read("meta.json")
    except Exception as exc:  # noqa: BLE001 - first run, or site not deployed yet
        log.info("No previous data at %s (%s); starting fresh", src, exc)
        return {}, {}
    jobs: dict = {}
    for rid in meta.get("regions", {}) or region_ids:
        try:
            for j in read(f"jobs-{rid}.json"):
                jobs[j["id"]] = j
        except Exception as exc:  # noqa: BLE001
            log.warning("Could not read previous jobs-%s.json: %s", rid, exc)
    log.info("Loaded %d previous jobs", len(jobs))
    return meta, jobs


def regions_for(job: FoundJob, regions: dict) -> list[str]:
    loc = (job.location or "").lower()
    hit = [rid for rid, r in regions.items()
           if any(re.search(r"(?<![a-z])" + re.escape(w) + r"(?![a-z])", loc) for w in r.get("match") or [])]
    in_india = (job.country or "").lower() in ("in", "ind", "india") or bool(INDIA.search(loc))
    if job.is_remote and in_india and "remote" in regions:
        hit.append("remote")
    if not hit and in_india and "india" in regions:
        hit.append("india")
    return hit


def job_id(key: str) -> str:
    return hashlib.sha1(key.encode()).hexdigest()[:12]


def to_record(f: FoundJob, regions: list[str], max_desc: int, stamp: str) -> dict:
    title, company = unescape(f.title).strip(), unescape(f.company).strip()
    key = dedup_key(title, company, f.location)
    desc = (f.description or "").strip()
    location = re.sub(r"\s*,(\s*,)+", ",", f.location or "").strip(" ,")
    return {
        "id": job_id(key), "key": key, "source": f.source, "ext": f.external_id,
        "title": title, "company": company, "location": location, "regions": regions,
        "publisher": f.publisher, "url": f.url, "apply": f.apply_options,
        "apply_email": find_apply_email(desc), "description": desc[:max_desc],
        "employment_type": f.employment_type, "remote": f.is_remote, "salary": f.salary,
        "posted_at": f.posted_at, "first_seen": stamp, "last_seen": stamp,
    }


def collect(cfg: dict, prev_meta: dict, prev_jobs: dict) -> tuple[dict, list[dict]]:
    regions = cfg["regions"]
    stamp = now().isoformat(timespec="seconds")
    max_desc = int(cfg.get("max_description", 9000))
    found: list[FoundJob] = []
    report: dict = {"boards_ok": 0, "boards_failed": [], "by_source": {}, "aggregators": {}}

    # Earlier details by (source, external id), so we don't re-fetch descriptions.
    known: dict[str, dict[str, dict]] = {}
    for j in prev_jobs.values():
        known.setdefault(j["source"], {})[j.get("ext", "")] = j

    failed_boards: set[str] = set()
    boards = cfg.get("boards") or []

    def fetch(b: dict) -> list[FoundJob]:
        return search_board(b["ats"], b["slug"], b.get("name", ""), known.get(b["ats"], {}))

    def done(b: dict, jobs: list[FoundJob] | None, exc: Exception | None) -> None:
        if exc is None:
            report["boards_ok"] += 1
            found.extend(jobs or [])
            log.info("%-16s %-40s %4d India jobs", b["ats"], b["slug"], len(jobs or []))
        else:
            failed_boards.add(f"{b['ats']}:{b.get('name') or b['slug']}")
            report["boards_failed"].append(f"{b['ats']}/{b['slug']}: {str(exc)[:120]}")
            log.warning("%s/%s failed: %s", b["ats"], b["slug"], exc)

    def workday_in_turn(items: list[dict]) -> list[tuple]:
        # Workday rate-limits across all its customer sites, so ask one company at a time.
        out = []
        for b in items:
            try:
                out.append((b, fetch(b), None))
            except Exception as exc:  # noqa: BLE001
                out.append((b, None, exc))
            time.sleep(2)
        return out

    slow = ("workday", "jboard")  # rate-limited: one site at a time, each kind in its own thread
    with ThreadPoolExecutor(8) as pool:
        slow_futures = [pool.submit(workday_in_turn, [b for b in boards if b["ats"] == kind]) for kind in slow]
        futures = {pool.submit(fetch, b): b for b in boards if b["ats"] not in slow}
        for fut in as_completed(futures):
            try:
                done(futures[fut], fut.result(), None)
            except Exception as exc:  # noqa: BLE001
                done(futures[fut], None, exc)
        for sf in slow_futures:
            for b, jobs, exc in sf.result():
                done(b, jobs, exc)

    last_jsearch = prev_meta.get("last_jsearch")
    if os.getenv("RAPIDAPI_KEY"):
        js = cfg.get("jsearch") or {}
        due = not last_jsearch or now() - datetime.fromisoformat(last_jsearch) >= \
            timedelta(hours=float(js.get("min_hours_between_runs", 20)))
        if due:
            n = 0
            for q in js.get("queries") or []:
                try:
                    res = search_jsearch(q, js.get("date_posted", "3days"))
                    found += res
                    n += len(res)
                except Exception as exc:  # noqa: BLE001
                    log.warning("jsearch '%s' failed: %s", q, exc)
            last_jsearch = stamp
            report["aggregators"]["jsearch"] = n
        else:
            report["aggregators"]["jsearch"] = "skipped (ran recently)"
    if os.getenv("ADZUNA_APP_ID") and os.getenv("ADZUNA_APP_KEY"):
        n = 0
        for q in (cfg.get("adzuna") or {}).get("queries") or []:
            try:
                res = search_adzuna(q["what"], q["where"], 3)
                found += res
                n += len(res)
            except Exception as exc:  # noqa: BLE001
                log.warning("adzuna %s failed: %s", q, exc)
        report["aggregators"]["adzuna"] = n
    if os.getenv("JOOBLE_KEY"):
        n = 0
        for q in (cfg.get("jooble") or {}).get("queries") or []:
            try:
                res = search_jooble(q["keywords"], q["location"], os.environ["JOOBLE_KEY"])
                found += res
                n += len(res)
            except Exception as exc:  # noqa: BLE001
                log.warning("jooble %s failed: %s", q, exc)
        report["aggregators"]["jooble"] = n

    # Normalize, keep only jobs in a configured region, dedupe (company sites win).
    current: dict[str, dict] = {}
    for f in found:
        if not f.title:
            continue
        regs = regions_for(f, regions)
        if not regs:
            continue
        rec = to_record(f, regs, max_desc, stamp)
        old = current.get(rec["id"])
        if old is None or SOURCE_RANK.get(rec["source"], 9) < SOURCE_RANK.get(old["source"], 9):
            current[rec["id"]] = rec

    # Merge with the previous run.
    keep_after = now() - timedelta(days=int(cfg.get("keep_days", 21)))
    for jid, old in prev_jobs.items():
        if jid in current:
            current[jid]["first_seen"] = old.get("first_seen") or current[jid]["first_seen"]
            continue
        board_key = f"{old['source']}:{(old.get('publisher') or '').split(' careers')[0]}"
        if old["source"] in BOARD_SOURCES:
            # Board was down or blocked this run (some Workday sites challenge automated requests at times):
            # keep its jobs, but only for a week, so closed jobs don't stay listed forever.
            seen = datetime.fromisoformat(old.get("last_seen") or old.get("first_seen") or stamp)
            if board_key in failed_boards and seen >= now() - timedelta(days=7):
                current[jid] = old
        elif datetime.fromisoformat(old.get("last_seen") or old.get("first_seen") or stamp) >= keep_after:
            current[jid] = old

    jobs = sorted(current.values(), key=lambda j: (j.get("first_seen") or "", j.get("posted_at") or ""), reverse=True)
    for j in jobs:
        report["by_source"][j["source"]] = report["by_source"].get(j["source"], 0) + 1
    meta = {
        "updated_at": stamp, "last_jsearch": last_jsearch, "total": len(jobs),
        "regions": {rid: {"name": r["name"], "count": sum(rid in j["regions"] for j in jobs)} for rid, r in regions.items()},
        "boards": len(boards), "report": report,
    }
    return meta, jobs


def write(out: Path, meta: dict, jobs: list[dict]) -> None:
    out.mkdir(parents=True, exist_ok=True)
    for old in out.glob("jobs-*.json"):
        old.unlink()
    for rid in meta["regions"]:
        subset = [j for j in jobs if rid in j["regions"]]
        (out / f"jobs-{rid}.json").write_text(json.dumps(subset, ensure_ascii=False, separators=(",", ":")))
    (out / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1))


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="web/data")
    ap.add_argument("--previous", default="")
    ap.add_argument("--config", default=str(HERE / "config.yaml"))
    args = ap.parse_args()
    cfg = yaml.safe_load(Path(args.config).read_text())
    t0 = time.time()
    prev_meta, prev_jobs = load_previous(args.previous or None, list(cfg["regions"]))
    meta, jobs = collect(cfg, prev_meta, prev_jobs)
    write(Path(args.out), meta, jobs)
    log.info("Wrote %d jobs in %.0fs: %s", len(jobs), time.time() - t0,
             {k: v["count"] for k, v in meta["regions"].items()})
    log.info("Report: %s", json.dumps(meta["report"])[:2000])
    return 0 if meta["report"]["boards_ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
