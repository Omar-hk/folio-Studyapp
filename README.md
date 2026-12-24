# Folio Study Hub

**Live:** https://folio-study-hub-production.up.railway.app/ *(hosted on Railway; protected by `FOLIO_ACCESS_TOKEN`, health check at `/api/health`)*

Folio is a dependency-free Node.js study app backed by SQLite. It stores semesters, courses, material metadata, uploaded files, problem banks, brainstorm threads, ideas, and exam attempts. By default, the database and uploads live in your local application-data folder; set `DATA_DIR` if you prefer a specific location. The UI can also run offline in the browser when opened without a server.

## Run locally

1. Copy `.env.example` to `.env`.
2. Add your AI key (`GEMINI_API_KEY` recommended) so the AI Solver and Brainstorm tabs can answer open-ended course questions.
3. Run `npm start` (or `npm.cmd start` if PowerShell blocks script execution on Windows).
4. Open `http://127.0.0.1:3000`.

The server serves `index.html` and exposes its API under `/api`. On first run, the interface migrates its existing local sample workspace into the database; after that, course changes are automatically synced to the backend. It also retains a local offline copy if the server is temporarily unavailable.

## AI Solver setup

Folio solves questions in this order:

1. **Exact math evaluation (offline, instant)** — safe recursive-descent parser (no `eval`/`Function`) supporting `+ - * / ^`, parentheses, implicit multiplication (`2(3+4)`, `3pi`), unary minus precedence (`-2^2 = -4`), scientific notation, Unicode operators (`× ÷ − π √`), constants (`pi`, `e`), and functions (`sqrt`, `abs`, `sin`, `cos`, `tan`, `asin`, `acos`, `atan`, `log`, `ln`, `exp`, `floor`, `ceil`, `round`; trig in radians). Invalid math such as division by zero or unbalanced parentheses returns a clear error instead of guessing.
2. **Verified course walkthrough (offline)** — strict match against problems saved in the current course's problem bank. Common words like `"find"`, `"rule"`, or `"equation"` will never hijack unrelated questions.
3. **Live AI provider (backend-only; keys never reach the browser)** — controlled by `AI_PROVIDER` (`auto`, `gemini`, `openai`, `open-instinct`, `none`):
   - **Google Gemini API (recommended — cheapest & free tier available):** set `GEMINI_API_KEY` from https://aistudio.google.com/apikey (default `GEMINI_MODEL=gemini-3.5-flash-lite` — \$0.30/1M input and \$2.50/1M output tokens, fastest Gemini model; switch to `gemini-3.8-flash` or `gemini-4-hydrogen` if you want heavier reasoning). Uses `POST /v1beta/interactions` with `store: false`.
   - **OpenAI-compatible API:** set `AI_API_KEY` (and optionally `AI_API_URL`, default `https://api.openai.com/v1`, and `AI_MODEL`, default `gpt-4o-mini`). Works with OpenAI, Groq, OpenRouter, Together, or local Ollama.
   - **Open Instinct (optional):** set `INSTINCT_FOLIO_ENABLED=true`, `INSTINCT_FOLIO_URL`, and `INSTINCT_FOLIO_TOKEN` pointing to a dedicated, isolated study-agent instance.
4. **Honest local fallback** — if no provider is configured or the upstream request fails, Folio clearly reports that instead of inventing an unverified answer.

## Deploy online

Folio includes a production `Dockerfile`, `docker-entrypoint.sh` (fixes persistent volume permissions automatically), `.dockerignore`, `railway.json`, `fly.toml`, and `render.yaml`.

### Option A: Railway (recommended — free tier with persistent SQLite volume)

1. Push this repo to GitHub.
2. In Railway, click **New Project → Deploy from GitHub repo** and select this repository (`railway.json` configures the `Dockerfile` build and `/api/health` check automatically).
3. Add a **Volume** mounted at `/data` (keeps SQLite and uploaded files persistent across deploys and sleep/wake cycles).
4. Set environment variables in Railway:
   - `NODE_ENV=production`
   - `HOST=0.0.0.0`
   - `DATA_DIR=/data`
   - `TRUST_PROXY=true`
   - `AI_PROVIDER=auto`
   - `GEMINI_MODEL=gemini-3.5-flash-lite`
   - `GEMINI_API_KEY=<your key from Google AI Studio>`
   - `FOLIO_ACCESS_TOKEN=<a strong random passcode>`
5. Under **Settings → Networking**, click **Generate Domain** and unlock Folio with `FOLIO_ACCESS_TOKEN`.

### Option B: Fly.io (cheapest always-on SQLite host)

Fly.io's \$5/month free usage allowance (card verification required) covers a 256 MB always-on Node.js machine plus a 1 GB persistent volume for SQLite & uploads (~\$2.34/month → **\$0 out-of-pocket**, no cold starts).

1. Install Fly CLI (Windows PowerShell):
   ```powershell
   pwsh -Command "iwr https://fly.io/install.ps1 -useb | iex"
   ```
2. Sign in:
   ```powershell
   fly auth login
   ```
3. Pick a unique app name inside `fly.toml`, create the app and persistent volume:
   ```powershell
   fly launch --no-deploy --copy-config
   fly volumes create folio_data --size 1 --region fra
   ```
4. Set secrets (never committed to git) and deploy:
   ```powershell
   fly secrets set GEMINI_API_KEY="your-key-from-aistudio" FOLIO_ACCESS_TOKEN="choose-a-strong-passcode"
   fly deploy
   ```
5. Open your HTTPS URL from `fly open` and unlock Folio with `FOLIO_ACCESS_TOKEN`.

### Option C: Render (paid persistent disk, \$7+/mo)

Render's free web service has an ephemeral filesystem (SQLite resets on restart), so use this only if you want a paid Starter plan with a persistent disk:

1. Push this repo to GitHub.
2. On Render, choose **New → Blueprint** and select this repository (`render.yaml`).
3. Add your `GEMINI_API_KEY` in Render's Environment settings (`FOLIO_ACCESS_TOKEN` is auto-generated).

### Option D: Any Docker host (Railway, VPS)

```bash
docker build -t folio .
docker run -p 3000:3000 \
  -v folio_data:/data \
  -e HOST=0.0.0.0 \
  -e DATA_DIR=/data \
  -e TRUST_PROXY=true \
  -e FOLIO_ACCESS_TOKEN="replace-with-a-long-random-passcode" \
  -e GEMINI_API_KEY="your-gemini-api-key" \
  folio
```

> **Security note for public hosting:** Always set `FOLIO_ACCESS_TOKEN` when exposing Folio online (a single shared passcode protects all `/api/*` routes with an `HttpOnly; SameSite=Lax; Secure` cookie on HTTPS). For multi-user public SaaS sign-ups, replace the passcode/header identity layer with real per-user authentication (e.g., email + hashed passwords or OAuth sessions).

## API design

- `GET /api/health` — public health check (returns `{ ok, time, aiConfigured }`)
- `GET /api/auth/status`, `POST /api/auth/login`, `POST /api/auth/logout` — optional passcode session gate when `FOLIO_ACCESS_TOKEN` is set
- `GET /api/integrations/ai` — reports active AI solver provider/model (never returns keys or URLs)
- `GET /api/integrations/open-instinct` — reports whether the optional Open Instinct connector is configured (never returns a token)
- `GET/PUT /api/workspace` — internal UI hydration and complete transactional workspace sync
- `GET/POST /api/semesters`, `DELETE /api/semesters/:semesterId`
- `GET/POST/PATCH /api/courses` and `GET/POST/PATCH/DELETE /api/courses/:courseId/materials`
- `POST /api/courses/:courseId/materials/upload` (one multipart field named `file`)
- `GET /api/materials/:materialId/download`
- `GET/POST/PATCH/DELETE /api/courses/:courseId/problems`
- `POST /api/courses/:courseId/solver`
- `GET/POST /api/courses/:courseId/brainstorm/messages`, `POST/DELETE /api/courses/:courseId/ideas`
- `POST /api/courses/:courseId/exams`, `POST /api/exams/:attemptId/submit`
- `GET /api/search?q=...`, `GET /api/export`

The server validates request bodies, limits JSON and upload sizes, prevents path traversal, sets conservative security headers (including CSP without `unsafe-eval`), rejects unsupported file types, and stores files outside the public web root.

## Tests

```bash
npm test
```
