# Folio backend

Folio now has a dependency-free Node.js API backed by SQLite. It stores semesters, courses, material metadata, uploaded files, problem banks, brainstorm threads, ideas, and exam attempts. By default, the database and uploads live in your local application-data folder; set `DATA_DIR` if you prefer a specific location. The UI can keep running as a static prototype while the API is developed independently.

## Run

1. Copy `.env.example` to `.env` if you need to change defaults.
2. Run `npm start` (or `npm.cmd start` if PowerShell blocks script execution on Windows).
3. Open `http://127.0.0.1:3000`.

The server serves `index.html` and exposes its API under `/api`. On first run, the interface migrates its existing local sample workspace into the database; after that, course changes are automatically synced to the backend. It also retains a local offline copy if the server is temporarily unavailable.

## API design

Every endpoint is scoped to one development user through `x-user-id` (defaults to `local-user`). Replace that development identity middleware with real authentication before a public deployment.

- `GET /api/health`
- `GET /api/integrations/open-instinct` — reports whether the optional study-agent connector is configured (never returns a token)
- `GET/PUT /api/workspace` — internal UI hydration and complete transactional workspace sync
- `GET/POST /api/semesters`
- `GET/POST/PATCH /api/courses` and `GET/POST/PATCH/DELETE /api/courses/:courseId/materials`
- `POST /api/courses/:courseId/materials/upload` (one multipart field named `file`)
- `GET /api/materials/:materialId/download`
- `GET/POST/PATCH/DELETE /api/courses/:courseId/problems`
- `POST /api/courses/:courseId/solver`
- `GET/POST /api/courses/:courseId/brainstorm/messages`, `POST/DELETE /api/courses/:courseId/ideas`
- `POST /api/courses/:courseId/exams`, `POST /api/exams/:attemptId/submit`
- `GET /api/search?q=...`, `GET /api/export`

The server validates request bodies, limits JSON and upload sizes, prevents path traversal, sets conservative security headers, rejects unsupported file types, and stores files outside the public web root. The solver intentionally handles only arithmetic locally; course-specific walkthroughs must come from saved problem-bank matches, so it never pretends an unverified answer is correct.

## Open Instinct study assistant

Folio can optionally send Solver and Brainstorm requests to a running [Open Instinct](https://github.com/mariagorskikh/open-instinct) server. Folio calls its documented `POST /chat` endpoint from the backend only; the browser never receives the Open Instinct URL or token. Each course and mode receives its own stable conversation id, and the request includes a bounded course-context excerpt plus the student question.

This is deliberately disabled by default. Open Instinct's `/chat` endpoint is an **owner-level agent surface** and may have access to tools. Use a dedicated, isolated study-agent instance only—never a general personal agent. Run it without messaging, payment, connected-app, or computer credentials; do not mount sensitive files or secrets into its workspace; protect it with `INSTINCT_CHAT_TOKEN`; and keep it private on loopback or behind HTTPS. Folio's study-only instruction is useful guidance, not a replacement for isolation.

1. Set up and run a dedicated Open Instinct agent following its README. It needs a model-provider key.
2. Set an `INSTINCT_CHAT_TOKEN` on that agent.
3. Copy the `INSTINCT_FOLIO_*` values from `.env.example` into Folio's `.env`, using the agent's private URL and same token.
4. Restart Folio with `npm.cmd start`.

If the agent is unavailable, times out, sends an acknowledgement for a longer task, or returns malformed data, Folio uses its local Solver/Brainstorm fallback. It never blocks studying on the integration.
