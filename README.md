# Folio Study Hub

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
   - **Google Gemini API (recommended):** set `GEMINI_API_KEY` (and optionally `GEMINI_MODEL`, default `gemini-3.8-flash`). Uses `POST /v1beta/interactions` with `store: false`.
   - **OpenAI-compatible API:** set `AI_API_KEY` (and optionally `AI_API_URL`, default `https://api.openai.com/v1`, and `AI_MODEL`, default `gpt-4o-mini`). Works with OpenAI, Groq, OpenRouter, Together, or local Ollama.
   - **Open Instinct (optional):** set `INSTINCT_FOLIO_ENABLED=true`, `INSTINCT_FOLIO_URL`, and `INSTINCT_FOLIO_TOKEN` pointing to a dedicated, isolated study-agent instance.
4. **Honest local fallback** — if no provider is configured or the upstream request fails, Folio clearly reports that instead of inventing an unverified answer.

## Deploy online

Folio includes a production `Dockerfile`, `.dockerignore`, and `render.yaml` blueprint.

### Option A: Render (fastest with persistent SQLite disk)

1. Push this repo to GitHub.
2. On Render, choose **New → Blueprint** and select this repository.
3. Render reads `render.yaml`, provisions a persistent `/data` disk, auto-generates `FOLIO_ACCESS_TOKEN`, and checks `/api/health`.
4. Add your `GEMINI_API_KEY` (or `AI_API_KEY` / `AI_API_URL` / `AI_MODEL`) in Render's Environment settings.
5. Open your live HTTPS URL and unlock it with the generated `FOLIO_ACCESS_TOKEN`.

### Option B: Any Docker host (Railway, Fly.io, VPS)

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
