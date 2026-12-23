import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from './config.js';

mkdirSync(dirname(config.dbPath), { recursive: true });
// DatabaseSync opens an existing database reliably across the supported Windows
// builds of Node. Create the empty file ourselves on first boot.
if (!existsSync(config.dbPath)) writeFileSync(config.dbPath, '');
export const db = new DatabaseSync(config.dbPath);
db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS workspace_preferences (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  theme TEXT NOT NULL DEFAULT 'light' CHECK(theme IN ('light','dark')),
  active_semester_id TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS semesters (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS courses (
  id TEXT PRIMARY KEY, semester_id TEXT NOT NULL REFERENCES semesters(id) ON DELETE CASCADE,
  code TEXT NOT NULL CHECK(length(code) BETWEEN 1 AND 32), name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 160),
  color TEXT NOT NULL DEFAULT 'blue' CHECK(color IN ('blue','green','amber','rose','violet')),
  exam_date TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(semester_id, code)
);
CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 255), category TEXT NOT NULL CHECK(category IN ('Lectures','Problem Sets','Notes','Past Exams')),
  kind TEXT NOT NULL CHECK(kind IN ('note','file')), text_content TEXT NOT NULL DEFAULT '', storage_name TEXT UNIQUE,
  original_name TEXT, mime_type TEXT, byte_size INTEGER NOT NULL DEFAULT 0 CHECK(byte_size >= 0), reviewed INTEGER NOT NULL DEFAULT 0 CHECK(reviewed IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS problems (
  id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 255), prompt TEXT NOT NULL CHECK(length(prompt) BETWEEN 1 AND 20000),
  difficulty TEXT NOT NULL CHECK(difficulty IN ('Warm-up','Exam','Stretch')), hint TEXT NOT NULL DEFAULT '',
  steps_json TEXT NOT NULL DEFAULT '[]', answer TEXT NOT NULL DEFAULT '', mastered INTEGER NOT NULL DEFAULT 0 CHECK(mastered IN (0,1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS brainstorm_threads (
  id TEXT PRIMARY KEY, course_id TEXT NOT NULL UNIQUE REFERENCES courses(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES brainstorm_threads(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL CHECK(length(content) BETWEEN 1 AND 12000),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS ideas (
  id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  tag TEXT NOT NULL CHECK(length(tag) BETWEEN 1 AND 64), text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 4000),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS exam_attempts (
  id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  duration_seconds INTEGER NOT NULL CHECK(duration_seconds BETWEEN 60 AND 14400), status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','submitted')),
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, submitted_at TEXT
);
CREATE TABLE IF NOT EXISTS exam_answers (
  attempt_id TEXT NOT NULL REFERENCES exam_attempts(id) ON DELETE CASCADE, problem_id TEXT NOT NULL REFERENCES problems(id) ON DELETE CASCADE,
  answer TEXT NOT NULL DEFAULT '' CHECK(length(answer) <= 20000), PRIMARY KEY(attempt_id, problem_id)
);
CREATE INDEX IF NOT EXISTS idx_courses_semester ON courses(semester_id);
CREATE INDEX IF NOT EXISTS idx_materials_course ON materials(course_id);
CREATE INDEX IF NOT EXISTS idx_problems_course ON problems(course_id);
CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at);
`);

export function ensureUser(userId) {
  db.prepare('INSERT OR IGNORE INTO users (id) VALUES (?)').run(userId);
}

export function rows(statement, ...params) { return db.prepare(statement).all(...params); }
export function row(statement, ...params) { return db.prepare(statement).get(...params); }
export function run(statement, ...params) { return db.prepare(statement).run(...params); }
