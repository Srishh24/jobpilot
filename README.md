# JobPilot

Finds jobs across company career sites and job portals, scores them against your skills, tailors your resume with AI for each one, and tracks every application.

**Use it:** open the website (GitHub Pages link in the repo's About box). Everything you enter stays in your own browser.

## How it fits together

| Part | Where | What it does |
|---|---|---|
| `web/` | GitHub Pages | The website: resume builder, job feed, review queue, applied-jobs tracker. Static HTML/JS; your data lives in your browser's storage. |
| `collector/` | GitHub Actions, every 6 hours | Collects jobs from about 70 company career sites (Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Workday) and, when keys are set, JSearch (Google for Jobs: LinkedIn, Naukri, Indeed, Glassdoor…), Adzuna and Jooble. Publishes them as `data/jobs-<region>.json` with the site. |
| `app/` | Your computer (optional) | The original local version, with automatic email sending (SMTP) and form autofill (Playwright). See "Local app" below. |

## For people using the site

1. **My resume:** type your skills and experience (or paste your existing resume, or load the sample). With a Claude key the AI writes the full master resume.
2. **Settings:** pick your cities, optionally add a [Claude API key](https://platform.claude.com/settings/keys) (about ₹0.1 to score a job, ₹4 to tailor a resume) and a [JSearch key](https://rapidapi.com/letscrape-6bRBa3QguO5/api/jsearch) for live searches of any role and city.
3. **Job feed:** jobs refresh on their own. KW = free keyword score from your skills; AI = Claude's fit score. Select jobs, press **Tailor & queue**.
4. **Review queue:** check the tailored PDF and cover letter, then apply: a prefilled Gmail draft for email jobs, or the apply page for portals. Press **I applied**.
5. **Applied jobs:** status, notes, requirements, the exact resume sent, and the skills to prepare.

Export a backup from Settings now and then; clearing browser data deletes your applications.

## For the repo owner

- **Secrets** (repo → Settings → Secrets and variables → Actions): `RAPIDAPI_KEY` (JSearch, runs once a day: 6 requests, within the ~200/month free tier), optional `ADZUNA_APP_ID`, `ADZUNA_APP_KEY`, `JOOBLE_KEY`.
- **More companies, cities or searches:** edit `collector/config.yaml` and push; the site rebuilds.
- **Run now:** Actions tab → "Update jobs and publish site" → Run workflow.
- **Local test of the collector:** `uv run python -m collector.collect --out web/data`, then `python3 -m http.server 8090 -d web`.

## Local app (optional)

```bash
cp .env.example .env      # keys for Claude, JSearch, Adzuna, Gmail SMTP
uv run playwright install chromium
uv run uvicorn app.main:app --port 8000
```

## Tests

```bash
uv run python -W ignore scripts/smoke_test.py      # local app (mocks AI, sources, SMTP)
python3 -m http.server 8090 --bind 127.0.0.1 -d web &
uv run python scripts/web_test.py                  # website in a headless browser (mocks Claude)
```

Not covered: jobs posted only on Naukri or LinkedIn that Google for Jobs doesn't index. JobPilot doesn't scrape those sites (their terms forbid it); paste such jobs in with "Add a job by hand".
