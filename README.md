# SVCCROTCU Portal (Supabase + GitHub Pages)

The SVCC ROTC portal, running outside Google Apps Script.

- **Web page**: GitHub Pages (`web/`, built from `src/Index.html`).
- **Server**: Supabase Edge Function `api` (`supabase/functions/api/`). It runs the same SVCC `Code.gs` (from `src/Code.gs`) on a small compatibility layer (`gas.js`, `runtime.js`), so every rule stays the same.
- **Data**: Supabase Postgres. Each tab of the old Google Sheet is a table row in `gs_sheet` with its rows in `gs_rows`. Files are in Storage (`portal-files`).
- **Download data**: `data.html` (Admin Officer only) downloads any tab, or all tabs, as Excel.
- **Scheduled jobs**: `.github/workflows/cron.yml` (every 15 minutes).
- **Copy data from the old portal**: `tools/ExportToSupabase.gs` (run once in the old Apps Script project).

## Updating the portal
1. Change `src/Code.gs` or `src/Index.html`.
2. Push to `main`. GitHub Actions builds and deploys everything (`.github/workflows/deploy.yml`). The result is written to the `deploy-status` branch.

## Secrets (GitHub > Settings > Secrets and variables > Actions)
- `SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_ID`, `SUPABASE_DB_PASSWORD` (required)
- `GMAIL_USER`, `GMAIL_APP_PASSWORD` (for emails; a Gmail App Password)
