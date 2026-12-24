"""Job sources that allow programmatic access.

- JSearch (RapidAPI): Google for Jobs results, which include listings from
  LinkedIn, Naukri, Indeed, Glassdoor, foundit and company career pages.
- Adzuna: official job-search API with India coverage. Returns a description
  snippet only, so these jobs score lower until you open the full posting.
- Company career boards on Greenhouse, Lever and Ashby: public JSON APIs,
  no key, full descriptions, and an application form we can autofill.
"""
from __future__ import annotations

import json
import logging
import re
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from html import unescape
from typing import Any

import httpx

from . import config

log = logging.getLogger(__name__)
TIMEOUT = httpx.Timeout(30.0)


@dataclass
class FoundJob:
    source: str
    external_id: str
    title: str
    company: str
    location: str
    country: str
    description: str
    url: str
    publisher: str = ""
    apply_options: list[dict[str, Any]] = field(default_factory=list)
    employment_type: str = ""
    is_remote: bool = False
    salary: str = ""
    posted_at: str = ""


def _salary(lo: Any, hi: Any, period: Any = "") -> str:
    if not lo and not hi:
        return ""
    fmt = lambda v: f"{int(v):,}" if isinstance(v, (int, float)) else str(v)  # noqa: E731
    rng = f"{fmt(lo)} - {fmt(hi)}" if lo and hi else fmt(lo or hi)
    return f"{rng} {period or ''}".strip()


def search_jsearch(query: str, date_posted: str = "week", page: int = 1) -> list[FoundJob]:
    resp = httpx.get(
        "https://jsearch.p.rapidapi.com/search",
        params={"query": query, "page": page, "num_pages": 1, "country": "in", "date_posted": date_posted},
        headers={"X-RapidAPI-Key": config.RAPIDAPI_KEY, "X-RapidAPI-Host": "jsearch.p.rapidapi.com"},
        timeout=TIMEOUT,
    )
    resp.raise_for_status()
    data = resp.json().get("data") or []
    if isinstance(data, dict):  # newer response shape: {"jobs": [...], "cursor": ...}
        data = data.get("jobs") or []
    jobs = []
    for j in data:
        city, state = j.get("job_city") or "", j.get("job_state") or ""
        location = j.get("job_location") or ", ".join(p for p in (city, state) if p)
        options = [
            {"publisher": o.get("publisher", ""), "link": o.get("apply_link", ""), "direct": bool(o.get("is_direct"))}
            for o in (j.get("apply_options") or j.get("job_apply_options") or [])
            if o.get("apply_link")
        ]
        jobs.append(FoundJob(
            source="jsearch",
            external_id=str(j.get("job_id", "")),
            title=j.get("job_title") or "",
            company=j.get("employer_name") or "",
            location=location,
            country=j.get("job_country") or "",
            description=j.get("job_description") or "",
            url=j.get("job_apply_link") or (options[0]["link"] if options else ""),
            publisher=j.get("job_publisher") or "",
            apply_options=options,
            employment_type=j.get("job_employment_type") or "",
            is_remote=bool(j.get("job_is_remote")),
            salary=_salary(j.get("job_min_salary"), j.get("job_max_salary"), j.get("job_salary_period")),
            posted_at=j.get("job_posted_at_datetime_utc") or "",
        ))
    return jobs


def search_adzuna(what: str, where: str, max_days_old: int = 7) -> list[FoundJob]:
    resp = httpx.get(
        "https://api.adzuna.com/v1/api/jobs/in/search/1",
        params={
            "app_id": config.ADZUNA_APP_ID, "app_key": config.ADZUNA_APP_KEY,
            "what": what, "where": where, "results_per_page": 50, "max_days_old": max_days_old,
        },
        headers={"Accept": "application/json"},
        timeout=TIMEOUT,
    )
    resp.raise_for_status()
    jobs = []
    for j in resp.json().get("results") or []:
        loc = (j.get("location") or {}).get("display_name") or ""
        jobs.append(FoundJob(
            source="adzuna",
            external_id=str(j.get("id", "")),
            title=j.get("title") or "",
            company=(j.get("company") or {}).get("display_name") or "",
            location=loc,
            country="in",
            description=j.get("description") or "",
            url=j.get("redirect_url") or "",
            publisher="Adzuna",
            employment_type=j.get("contract_time") or "",
            salary=_salary(j.get("salary_min"), j.get("salary_max"), "year"),
            posted_at=j.get("created") or "",
        ))
    return jobs


DATE_TO_DAYS = {"today": 1, "3days": 3, "week": 7, "month": 30, "all": 60}


# ---- Company career boards (public APIs, no key) ----------------------------

def html_to_text(html: str) -> str:
    text = unescape(html or "")
    text = re.sub(r"(?i)<\s*(br|/p|/div|/li|/h[1-6]|/tr)\s*/?>", "\n", text)
    text = re.sub(r"(?i)<\s*li[^>]*>", "• ", text)
    text = unescape(re.sub(r"<[^>]+>", "", text))
    text = re.sub(r"[ \t\xa0]+", " ", text)
    return re.sub(r"\n\s*\n+", "\n\n", text).strip()


def _greenhouse(slug: str, name: str, known: dict | None = None) -> list[FoundJob]:
    r = httpx.get(f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs", params={"content": "true"}, timeout=TIMEOUT)
    r.raise_for_status()
    out = []
    for j in r.json().get("jobs") or []:
        names = [(j.get("location") or {}).get("name", ""), *[o.get("name", "") for o in j.get("offices") or []]]
        loc = " / ".join(dict.fromkeys(n for n in names if n))
        apply_url = f"https://job-boards.greenhouse.io/embed/job_app?for={slug}&token={j['id']}"
        out.append(FoundJob(
            source="greenhouse", external_id=f"{slug}:{j['id']}", title=j.get("title") or "",
            company=j.get("company_name") or name or slug, location=loc, country="",
            description=html_to_text(j.get("content") or ""), url=j.get("absolute_url") or apply_url,
            publisher=f"{name or slug} careers (Greenhouse)",
            apply_options=[{"publisher": "Greenhouse form", "link": apply_url, "direct": True}],
            is_remote="remote" in loc.lower(), posted_at=j.get("first_published") or j.get("updated_at") or "",
        ))
    return out


def _lever(slug: str, name: str, known: dict | None = None) -> list[FoundJob]:
    r = httpx.get(f"https://api.lever.co/v0/postings/{slug}", params={"mode": "json"}, timeout=TIMEOUT)
    r.raise_for_status()
    out = []
    for j in r.json() or []:
        cat = j.get("categories") or {}
        locs = list(dict.fromkeys([cat.get("location") or "", *(cat.get("allLocations") or [])]))
        parts = [j.get("descriptionPlain") or html_to_text(j.get("description") or "")]
        for lst in j.get("lists") or []:
            parts.append(f"{lst.get('text', '')}\n{html_to_text(lst.get('content', ''))}")
        parts.append(j.get("additionalPlain") or "")
        created = j.get("createdAt")
        out.append(FoundJob(
            source="lever", external_id=f"{slug}:{j.get('id')}", title=j.get("text") or "",
            company=name or slug, location=" / ".join(l for l in locs if l), country=j.get("country") or "",
            description="\n\n".join(p for p in parts if p).strip(), url=j.get("hostedUrl") or "",
            publisher=f"{name or slug} careers (Lever)",
            apply_options=[{"publisher": "Lever form", "link": j.get("applyUrl") or j.get("hostedUrl") or "", "direct": True}],
            employment_type=cat.get("commitment") or "", is_remote=(j.get("workplaceType") or "") == "remote",
            posted_at=datetime.fromtimestamp(created / 1000, timezone.utc).isoformat() if created else "",
        ))
    return out


def _ashby(slug: str, name: str, known: dict | None = None) -> list[FoundJob]:
    r = httpx.get(f"https://api.ashbyhq.com/posting-api/job-board/{slug}", timeout=TIMEOUT)
    r.raise_for_status()
    out = []
    for j in r.json().get("jobs") or []:
        if j.get("isListed") is False:
            continue
        locs = [j.get("location") or "", *[s.get("location") or "" for s in j.get("secondaryLocations") or []]]
        country = ((j.get("address") or {}).get("postalAddress") or {}).get("addressCountry") or ""
        out.append(FoundJob(
            source="ashby", external_id=f"{slug}:{j.get('id')}", title=j.get("title") or "",
            company=name or slug, location=" / ".join(dict.fromkeys(l for l in locs if l)), country=country,
            description=j.get("descriptionPlain") or html_to_text(j.get("descriptionHtml") or ""),
            url=j.get("jobUrl") or "", publisher=f"{name or slug} careers (Ashby)",
            apply_options=[{"publisher": "Ashby form", "link": j.get("applyUrl") or j.get("jobUrl") or "", "direct": True}],
            employment_type=j.get("employmentType") or "", is_remote=bool(j.get("isRemote")),
            posted_at=j.get("publishedAt") or "",
        ))
    return out




# ---- Sources that need one request per job for the description ---------------
# `known` maps external_id -> {description, location, posted_at, url} from an earlier run, so only new jobs
# cost a detail request. `max_details` caps new detail requests per run.

INDIA_TERMS = re.compile(
    r"\bindia\b|\bind\b|noida|gurgaon|gurugram|delhi|ghaziabad|faridabad|bengaluru|bangalore|hyderabad|pune|"
    r"mumbai|chennai|kolkata|ahmedabad|chandigarh|mohali|jaipur|kochi|coimbatore|indore|thane|\bncr\b", re.I)


UA = "JobPilot job collector (+https://github.com/Srishh24/jobpilot)"


def _get(url: str, **kw) -> httpx.Response:
    """GET/POST with polite retries on rate limits (429) and server errors."""
    method = kw.pop("method", "GET")
    for attempt in range(3):
        try:
            r = httpx.request(method, url, timeout=TIMEOUT, headers={"Accept": "application/json, text/html;q=0.9", "User-Agent": UA}, **kw)
        except httpx.TransportError:  # DNS hiccups and dropped connections on the CI runner: try again
            if attempt == 2:
                raise
            time.sleep(3 * (attempt + 1))
            continue
        if r.status_code not in (429, 500, 502, 503, 504):
            r.raise_for_status()
            return r
        wait = float(r.headers.get("Retry-After") or 0) or (2 ** attempt) * 3
        time.sleep(min(wait, 12))
    r.raise_for_status()
    return r


def _smartrecruiters(slug: str, name: str, known: dict | None = None, max_details: int = 300) -> list[FoundJob]:
    known = known or {}
    postings, offset = [], 0
    while True:
        d = _get(f"https://api.smartrecruiters.com/v1/companies/{slug}/postings",
                 params={"country": "in", "limit": 100, "offset": offset}).json()
        postings += d.get("content") or []
        offset += 100
        if offset >= (d.get("totalFound") or 0) or offset >= 1500:
            break
    out, details = [], 0
    for p in postings:
        ext = f"{slug}:{p['id']}"
        loc = p.get("location") or {}
        prev = known.get(ext)
        url = f"https://jobs.smartrecruiters.com/{slug}/{p['id']}"
        desc = prev["description"] if prev else None
        if prev:
            url = prev.get("url") or url
        if desc is None:
            if details >= max_details:
                continue
            details += 1
            try:
                det = _get(f"https://api.smartrecruiters.com/v1/companies/{slug}/postings/{p['id']}").json()
            except httpx.HTTPError:
                continue
            sec = (det.get("jobAd") or {}).get("sections") or {}
            desc = "\n\n".join(html_to_text((sec.get(k) or {}).get("text", "")) for k in
                               ("jobDescription", "qualifications", "additionalInformation", "companyDescription")).strip()
            url = det.get("postingUrl") or url
        out.append(FoundJob(
            source="smartrecruiters", external_id=ext, title=p.get("name") or "",
            company=name or (p.get("company") or {}).get("name") or slug,
            location=loc.get("fullLocation") or ", ".join(x for x in (loc.get("city"), loc.get("region")) if x),
            country=loc.get("country") or "in", description=desc, url=url,
            publisher=f"{name or slug} careers (SmartRecruiters)",
            apply_options=[{"publisher": "SmartRecruiters form", "link": url, "direct": True}],
            employment_type=(p.get("typeOfEmployment") or {}).get("label") or "", is_remote=bool(loc.get("remote")),
            posted_at=p.get("releasedDate") or "",
        ))
    return out


def _workable(slug: str, name: str, known: dict | None = None, max_details: int = 200) -> list[FoundJob]:
    known = known or {}
    body: dict = {"query": "", "location": [], "department": [], "worktype": [], "remote": []}
    results = []
    for _ in range(10):
        d = _get(f"https://apply.workable.com/api/v3/accounts/{slug}/jobs", method="POST", json=body).json()
        results += d.get("results") or []
        if not d.get("nextPage"):
            break
        body["token"] = d["nextPage"]
    out, details = [], 0
    for j in results:
        locs = [j.get("location") or {}, *(j.get("locations") or [])]
        loc_text = " / ".join(dict.fromkeys(", ".join(x for x in (l.get("city"), l.get("region"), l.get("country")) if x)
                                            for l in locs if l))
        if not INDIA_TERMS.search(loc_text):
            continue
        ext = f"{slug}:{j.get('shortcode')}"
        prev = known.get(ext)
        desc = prev["description"] if prev else None
        if desc is None:
            if details >= max_details:
                continue
            details += 1
            try:
                det = _get(f"https://apply.workable.com/api/v2/accounts/{slug}/jobs/{j.get('shortcode')}").json()
                desc = "\n\n".join(html_to_text(det.get(k) or "") for k in ("description", "requirements", "benefits")).strip()
            except httpx.HTTPError:
                desc = ""
        url = f"https://apply.workable.com/{slug}/j/{j.get('shortcode')}/"
        out.append(FoundJob(
            source="workable", external_id=ext, title=j.get("title") or "", company=name or slug, location=loc_text,
            country="in", description=desc, url=url, publisher=f"{name or slug} careers (Workable)",
            apply_options=[{"publisher": "Workable form", "link": url + "apply/", "direct": True}],
            employment_type=j.get("type") or "", is_remote=bool(j.get("remote")), posted_at=j.get("published") or "",
        ))
    return out


def _wd_leaves(facets: list, param: str | None = None):
    for f in facets or []:
        p = f.get("facetParameter", param)
        for v in f.get("values") or []:
            if "values" in v:
                yield from _wd_leaves([v], p)
            else:
                yield p, v.get("id"), v.get("descriptor") or ""


def _workday(slug: str, name: str, known: dict | None = None, max_details: int = 120) -> list[FoundJob]:
    """slug is 'tenant/wdN/site', e.g. 'adobe/wd5/external_experienced'."""
    known = known or {}
    tenant, wd, site = slug.split("/")
    host = f"https://{tenant}.{wd}.myworkdayjobs.com"
    api = f"{host}/wday/cxs/{tenant}/{site}"
    first = _get(f"{api}/jobs", method="POST", json={"appliedFacets": {}, "limit": 1, "offset": 0, "searchText": ""}).json()
    leaves = list(_wd_leaves(first.get("facets")))
    country = [(p, i) for p, i, d in leaves if p and "country" in p.lower() and re.fullmatch(r"\s*india\s*", d, re.I)]
    chosen = country or [(p, i) for p, i, d in leaves if p and INDIA_TERMS.search(d) and not re.search(r"indiana", d, re.I)]
    if not chosen:
        return []
    facets: dict[str, list[str]] = {}
    for p, i in chosen:
        facets.setdefault(p, []).append(i)
    if len(facets) > 1:  # different facet params AND together; keep the one with most values
        p = max(facets, key=lambda k: len(facets[k]))
        facets = {p: facets[p]}
    postings, offset = [], 0
    while offset < 1000:
        d = _get(f"{api}/jobs", method="POST",
                 json={"appliedFacets": facets, "limit": 20, "offset": offset, "searchText": ""}).json()
        page = d.get("jobPostings") or []
        postings += page
        offset += 20
        if not page or offset >= (d.get("total") or 0):
            break
        time.sleep(0.3)
    out, details = [], 0
    throttled = False
    for p in postings:
        path = p.get("externalPath") or ""
        if not path:
            continue
        ext = f"{tenant}:{path.rsplit('_', 1)[-1] or path}"
        prev = known.get(ext)
        url = f"{host}/en-US/{site}{path}"
        if prev is None:
            if details >= max_details or throttled:
                continue
            details += 1
            time.sleep(0.5)
            try:
                info = _get(f"{api}{path}").json().get("jobPostingInfo") or {}
            except httpx.HTTPStatusError as exc:
                throttled = exc.response.status_code == 429  # stop; the rest are fetched next run
                continue
            except httpx.HTTPError:
                continue
            locs = [info.get("location") or "", *(info.get("additionalLocations") or [])]
            loc = " / ".join(x for x in dict.fromkeys(locs) if x)
            desc = html_to_text(info.get("jobDescription") or "")
            posted = info.get("startDate") or ""
            url = info.get("externalUrl") or url
        else:
            desc, loc, posted, url = prev["description"], prev.get("location") or "", prev.get("posted_at") or "", prev.get("url") or url
        out.append(FoundJob(
            source="workday", external_id=ext, title=p.get("title") or "", company=name or tenant,
            location=loc or p.get("locationsText") or "", country="in", description=desc, url=url,
            publisher=f"{name or tenant} careers (Workday)",
            apply_options=[{"publisher": "Workday", "link": url, "direct": True}],
            posted_at=posted, is_remote="remote" in (p.get("remoteType") or loc or "").lower(),
        ))
    return out


def _jboard(slug: str, name: str, known: dict | None = None, max_details: int = 150) -> list[FoundJob]:
    """Job boards hosted on JBoard (e.g. jobs.joindevops.com). slug = the board's host name.

    Follows the site's robots.txt: only /jobs pages (never /rss/), one request per second.
    Reads the India location pages listed in the sitemap, then each new job's schema.org JobPosting.
    """
    known = known or {}
    base = f"https://{slug.strip('/')}"
    polite = lambda: time.sleep(1.1)  # noqa: E731  robots.txt: Crawl-delay: 1
    sm = _get(f"{base}/sitemap-locations.xml").text
    ncr_first = lambda u: (0 if re.search(r"noida|gurugram|gurgaon|delhi|ghaziabad|faridabad", u) else 1, u)  # noqa: E731
    loc_pages = sorted(set(u for u in re.findall(r"<loc>([^<]+)</loc>", sm) if re.search(r"-india/?$", u)), key=ncr_first)
    ids: dict[str, str] = {}
    for page in loc_pages:
        polite()
        try:
            html = _get(page).text
        except httpx.HTTPError:
            continue
        for m in re.finditer(r'href="(/jobs/(\d+)-[^"#?]+)"', html):
            ids.setdefault(m.group(2), base + m.group(1))
    out, details = [], 0
    for jid, url in ids.items():
        ext = f"{slug}:{jid}"
        prev = known.get(ext)
        if prev:
            out.append(FoundJob(source="jboard", external_id=ext, title=prev.get("title", ""), company=prev.get("company", ""),
                                location=prev.get("location", ""), country="in", description=prev.get("description", ""), url=prev.get("url") or url,
                                publisher=prev.get("publisher", ""), apply_options=prev.get("apply") or [], employment_type=prev.get("employment_type", ""),
                                is_remote=bool(prev.get("remote")), posted_at=prev.get("posted_at", "")))
            continue
        if details >= max_details:
            continue
        details += 1
        polite()
        try:
            page = _get(url).text
        except httpx.HTTPError:
            continue
        jp = None
        for block in re.findall(r'<script[^>]*application/ld\+json[^>]*>(.*?)</script>', page, re.S):
            try:
                d = json.loads(block)
            except ValueError:
                continue
            if isinstance(d, dict) and d.get("@type") == "JobPosting":
                jp = d
                break
        if not jp:
            continue
        addr = ((jp.get("jobLocation") or {}).get("address") or {}) if isinstance(jp.get("jobLocation"), dict) else {}
        loc = ", ".join(x for x in (addr.get("addressLocality"), addr.get("addressRegion"), addr.get("addressCountry")) if x)
        # The board's apply link redirects to the original posting (often LinkedIn); record where it goes.
        apply_url, publisher = f"{base}/jobs/{jid}/apply", name or slug
        polite()
        try:
            r = httpx.get(apply_url, timeout=TIMEOUT, follow_redirects=False, headers={"User-Agent": UA})
            target = r.headers.get("location", "")
            if r.status_code in (301, 302, 303, 307, 308) and target.startswith("http"):
                apply_url = target
                labels = [x for x in httpx.URL(target).host.split(".") if x not in ("www", "in", "careers", "jobs", "apply", "boards", "job-boards", "com", "co", "io", "net", "org")]
                site = {"linkedin": "LinkedIn", "naukri": "Naukri", "myworkdayjobs": "Workday", "greenhouse": "Greenhouse", "lever": "Lever"}.get(labels[0] if labels else "", (labels[0] if labels else "site").capitalize())
                publisher = f"{site} via {name or slug}"
        except httpx.HTTPError:
            pass
        out.append(FoundJob(
            source="jboard", external_id=ext, title=re.sub(r"\s+", " ", jp.get("title") or "").strip(), company=(jp.get("hiringOrganization") or {}).get("name") or "",
            location=loc, country=addr.get("addressCountry") or "", description=html_to_text(jp.get("description") or ""),
            url=url, publisher=publisher, apply_options=[{"publisher": publisher, "link": apply_url, "direct": not apply_url.startswith(base)}],
            employment_type=jp.get("employmentType") or "", is_remote=jp.get("jobLocationType") == "TELECOMMUTE",
            posted_at=jp.get("datePosted") or "",
        ))
    return out


BOARD_FETCHERS = {"greenhouse": _greenhouse, "lever": _lever, "ashby": _ashby,
                  "smartrecruiters": _smartrecruiters, "workable": _workable, "workday": _workday, "jboard": _jboard}


def search_board(ats: str, slug: str, name: str = "", known: dict | None = None) -> list[FoundJob]:
    fetch = BOARD_FETCHERS.get(ats.lower())
    if not fetch:
        raise ValueError(f"Unknown ATS '{ats}'. Use one of: {', '.join(BOARD_FETCHERS)}.")
    return fetch(slug, name, known=known)


def search_jooble(keywords: str, location: str, key: str) -> list[FoundJob]:
    """Jooble (free key at jooble.org/api/about). Returns snippets, not full descriptions."""
    r = _get(f"https://jooble.org/api/{key}", method="POST", json={"keywords": keywords, "location": location, "page": "1"})
    out = []
    for j in r.json().get("jobs") or []:
        out.append(FoundJob(
            source="jooble", external_id=str(j.get("id", "")), title=html_to_text(j.get("title") or ""),
            company=j.get("company") or "", location=j.get("location") or "", country="in",
            description=html_to_text(j.get("snippet") or ""), url=j.get("link") or "",
            publisher=f"{j.get('source') or 'Jooble'} (via Jooble)", employment_type=j.get("type") or "",
            salary=j.get("salary") or "", posted_at=j.get("updated") or "",
        ))
    return out
