# JobPilot

Finds jobs across company career sites and job portals, scores them against your skills, tailors your resume with AI for each one, and tracks every application.

**Use it:** open the website (GitHub Pages link in the repo's About box). Everything you enter stays in your own browser.

## How it fits together

| Part | Where | What it does |
|---|---|---|
| `web/` | GitHub Pages | The website: resume builder, job feed, review queue, applied-jobs tracker. Static HTML/JS; your data lives in your browser's storage. |
| `collector/` | GitHub Actions, every 6 hours | Collects jobs from about 70 company career sites (Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Workday) and, when keys are set, JSearch (Google for Jobs: LinkedIn, Naukri, Indeed, Glassdoor…), Adzuna and Jooble. Publishes them as `data/jobs-<region>.json` with the site. |
| `extension/` | Chrome / Edge | **JobPilot Apply**: opens each queued job's form (Greenhouse, Lever, Ashby), fills your details and saved answers, attaches the tailored PDF, lets the AI answer open questions, and submits when there's no visible captcha (countdown + Cancel; can be turned off in its popup). Install from the site's "Auto-apply extension" page. |
| `app/` | Your computer (optional) | The original local version, with automatic email sending (SMTP) and form autofill (Playwright). See "Local app" below. |

## For people using the site

1. **My resume:** type your skills and experience (or paste your existing resume, or load the sample). With a Claude key the AI writes the full master resume.
2. **Settings → AI:** connect a free [Google Gemini key](https://aistudio.google.com/apikey) (or a paid Claude key). The AI scores your best matches, rewrites your resume per job, refines it on request, writes cover letters and coaches you for interviews, showing its thinking live. Pick your cities there too.
3. **Discover:** jobs refresh on their own. Click one to see the AI's fit analysis, then **Tailor my resume for this job**.
4. **Applications:** each one has Resume (see what the AI changed, refine it, download), Cover letter, Apply (Gmail draft or apply page) and Prepare with AI. The board tracks Ready → Applied → Interview → Offer.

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

- `uv run python scripts/ext_test.py` tests the extension on fake forms. Add `--real` to fill real Greenhouse, Lever and Ashby forms with submission blocked.


```bash
uv run python -W ignore scripts/smoke_test.py      # local app (mocks AI, sources, SMTP)
python3 -m http.server 8090 --bind 127.0.0.1 -d web &
uv run python scripts/web_test.py                  # website in a headless browser (mocks Claude)
```

Not covered: jobs posted only on Naukri or LinkedIn that Google for Jobs doesn't index. JobPilot doesn't scrape those sites (their terms forbid it); paste such jobs in with "Add a job by hand".
