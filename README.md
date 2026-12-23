# Folio backend

Folio now has a dependency-free Node.js API backed by SQLite. It stores semesters, courses, material metadata, uploaded files, problem banks, brainstorm threads, ideas, and exam attempts. By default, the database and uploads live in your local application-data folder; set `DATA_DIR` if you prefer a specific location. The UI can keep running as a static prototype while the API is developed independently.

## Run

1. Copy `.env.example` to `.env` if you need to change defaults.
2. Run `npm start`.
3. Open `http://127.0.0.1:3000`.

The server serves `index.html` and exposes its API under `/api`. On first run, the interface migrates its existing local sample workspace into the database; after that, course changes are automatically synced to the backend. It also retains a local offline copy if the server is temporarily unavailable.

## API design

Every endpoint is scoped to one development user through `x-user-id` (defaults to `local-user`). Replace that development identity middleware with real authentication before a public deployment.

- `GET /api/health`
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
