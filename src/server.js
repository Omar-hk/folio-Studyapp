import http from 'node:http';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, unlink, mkdir, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { db, ensureUser, row, rows, run } from './db.js';
import { MathInputError, askStudyAI, evaluateMath, getAIStatus, matchCourseProblem, parseStructuredSolverReply } from './solver.js';

await mkdir(config.uploadDir, { recursive: true });
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COLORS = new Set(['blue', 'green', 'amber', 'rose', 'violet']);
const CATEGORIES = new Set(['Lectures', 'Problem Sets', 'Notes', 'Past Exams']);
const DIFFICULTIES = new Set(['Warm-up', 'Exam', 'Stretch']);
const ALLOWED_MIMES = new Set(['application/pdf','text/plain','text/markdown','text/csv','application/json','application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document','application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation','image/png','image/jpeg']);
const EXTENSIONS_BY_MIME = new Map([
  ['application/pdf', new Set(['.pdf'])], ['text/plain', new Set(['.txt'])], ['text/markdown', new Set(['.md', '.markdown'])],
  ['text/csv', new Set(['.csv'])], ['application/json', new Set(['.json'])], ['application/msword', new Set(['.doc'])],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', new Set(['.docx'])], ['application/vnd.ms-powerpoint', new Set(['.ppt'])],
  ['application/vnd.openxmlformats-officedocument.presentationml.presentation', new Set(['.pptx'])], ['image/png', new Set(['.png'])], ['image/jpeg', new Set(['.jpg', '.jpeg'])]
]);
const rateWindows = new Map();
let lastRatePruneAt = 0;

class HttpError extends Error { constructor(status, message, details) { super(message); this.status = status; this.details = details; } }
const fail = (status, message, details) => { throw new HttpError(status, message, details); };
const id = () => randomUUID();
const now = () => new Date().toISOString();
const text = value => typeof value === 'string' ? value.trim() : '';
const required = (value, name, max = 10000) => { const result = text(value); if (!result) fail(422, `${name} is required`); if (result.length > max) fail(422, `${name} is too long`); return result; };
const optional = (value, name, max = 10000) => { if (value === undefined || value === null || value === '') return null; return required(value, name, max); };
const bool = value => { if (typeof value !== 'boolean') fail(422, 'Expected a boolean'); return value ? 1 : 0; };
const parseJson = value => { try { return JSON.parse(value); } catch { return []; } };

function reply(res, status, body, requestId) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-request-id': requestId, 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
function error(res, error, requestId) {
  const status = error instanceof HttpError ? error.status : 500;
  if (status >= 500) console.error(`[${requestId}]`, error);
  reply(res, status, { error: error instanceof HttpError ? error.message : 'Internal server error', details: error.details, requestId }, requestId);
}
const AUTH_COOKIE = 'folio_session';
function sha256(value) { return createHash('sha256').update(String(value || '')).digest(); }
function tokensMatch(candidate, expected) {
  if (!candidate || !expected) return false;
  return timingSafeEqual(sha256(candidate), sha256(expected));
}
function parseCookies(request) {
  const header = request.headers.cookie;
  if (!header) return {};
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) { try { out[key] = decodeURIComponent(val); } catch { out[key] = val; } }
  }
  return out;
}
function requestIsHttps(request) {
  const proto = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return Boolean(request.socket?.encrypted) || proto === 'https';
}
function isAuthenticated(request) {
  if (!config.accessToken) return true;
  const auth = String(request.headers.authorization || '');
  if (/^bearer\s+/i.test(auth)) return tokensMatch(auth.replace(/^bearer\s+/i, '').trim(), config.accessToken);
  const cookies = parseCookies(request);
  return tokensMatch(cookies[AUTH_COOKIE], config.accessToken);
}
function sessionCookieHeader(value, request, clear = false) {
  const parts = [`${AUTH_COOKIE}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (requestIsHttps(request)) parts.push('Secure');
  parts.push(clear ? 'Max-Age=0' : 'Max-Age=2592000');
  return parts.join('; ');
}
function headers(res, request) {
  res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('x-frame-options', 'DENY');
  res.setHeader('referrer-policy', 'same-origin'); res.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=()');
  if (requestIsHttps(request)) res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
  const origin = request.headers.origin;
  if (origin && origin === config.corsOrigin) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-credentials', 'true');
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-allow-headers', 'content-type, x-user-id, authorization');
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  }
}
async function body(request, limit = config.maxUploadBytes) {
  const length = Number(request.headers['content-length'] || 0); if (length > limit) fail(413, 'Request is too large');
  const chunks = []; let size = 0;
  for await (const chunk of request) { size += chunk.length; if (size > limit) fail(413, 'Request is too large'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
async function json(request, limit = 512 * 1024) {
  const raw = await body(request, limit); if (!raw.length) return {};
  try { return JSON.parse(raw.toString('utf8')); } catch { fail(400, 'Body must be valid JSON'); }
}
function limit(request) {
  const forwarded = config.trustProxy ? String(request.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  const key = forwarded || request.socket.remoteAddress || 'unknown', current = Date.now(), value = rateWindows.get(key) || { start: current, count: 0 };
  if (current - lastRatePruneAt > 60_000) {
    for (const [address, window] of rateWindows) if (current - window.start > 60_000) rateWindows.delete(address);
    lastRatePruneAt = current;
  }
  if (current - value.start > 60_000) { value.start = current; value.count = 0; }
  if (++value.count > 240) fail(429, 'Too many requests; try again shortly');
  rateWindows.set(key, value);
}
function courseForUser(courseId, userId) {
  const course = row(`SELECT c.* FROM courses c JOIN semesters s ON s.id=c.semester_id WHERE c.id=? AND s.user_id=?`, courseId, userId);
  if (!course) fail(404, 'Course not found'); return course;
}
function semesterForUser(semesterId, userId) {
  const semester = row('SELECT * FROM semesters WHERE id=? AND user_id=?', semesterId, userId);
  if (!semester) fail(404, 'Semester not found'); return semester;
}
function materialForUser(materialId, userId) {
  const material = row(`SELECT m.* FROM materials m JOIN courses c ON c.id=m.course_id JOIN semesters s ON s.id=c.semester_id WHERE m.id=? AND s.user_id=?`, materialId, userId);
  if (!material) fail(404, 'Material not found'); return material;
}
function problemForUser(problemId, courseId, userId) {
  const problem = row(`SELECT p.* FROM problems p JOIN courses c ON c.id=p.course_id JOIN semesters s ON s.id=c.semester_id WHERE p.id=? AND p.course_id=? AND s.user_id=?`, problemId, courseId, userId);
  if (!problem) fail(404, 'Problem not found'); return problem;
}
function materialDto(m) { return { ...m, reviewed: Boolean(m.reviewed), steps: undefined, size: m.byte_size }; }
function problemDto(p) { return { ...p, mastered: Boolean(p.mastered), steps: parseJson(p.steps_json) }; }
function courseDto(course) { return { ...course, materials: rows('SELECT * FROM materials WHERE course_id=? ORDER BY created_at DESC', course.id).map(materialDto), problems: rows('SELECT * FROM problems WHERE course_id=? ORDER BY created_at DESC', course.id).map(problemDto) }; }
function displaySize(bytes) { return !bytes ? 'Note' : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`; }
function displayDate(value) { return new Intl.DateTimeFormat('en-US', { month: 'short', day: '2-digit' }).format(new Date(value)); }
function workspaceForUser(userId) {
  const preference = row('SELECT * FROM workspace_preferences WHERE user_id=?', userId) || { theme: 'light', active_semester_id: null };
  const semesters = rows('SELECT * FROM semesters WHERE user_id=? ORDER BY created_at', userId).map(semester => ({
    id: semester.id, name: semester.name,
    courses: rows('SELECT * FROM courses WHERE semester_id=? ORDER BY code', semester.id).map(course => ({
      id: course.id, code: course.code, name: course.name, color: course.color, examDate: course.exam_date || '',
      materials: rows('SELECT * FROM materials WHERE course_id=? ORDER BY created_at DESC', course.id).map(material => ({
        id: material.id, title: material.title, category: material.category, size: displaySize(material.byte_size), date: displayDate(material.created_at),
        reviewed: Boolean(material.reviewed), content: material.text_content || '', kind: material.kind,
        storageName: material.storage_name || null, originalName: material.original_name || null, mimeType: material.mime_type || null, byteSize: material.byte_size
      })),
      problems: rows('SELECT * FROM problems WHERE course_id=? ORDER BY created_at DESC', course.id).map(problem => ({
        id: problem.id, title: problem.title, difficulty: problem.difficulty, mastered: Boolean(problem.mastered), prompt: problem.prompt,
        hint: problem.hint, steps: parseJson(problem.steps_json), answer: problem.answer
      })),
      chat: (() => { const thread = row('SELECT id FROM brainstorm_threads WHERE course_id=?', course.id); return thread ? rows('SELECT role,content FROM messages WHERE thread_id=? ORDER BY created_at', thread.id).map(message => ({ role: message.role === 'assistant' ? 'bot' : 'user', text: message.content })) : []; })(),
      ideas: rows('SELECT id,tag,text FROM ideas WHERE course_id=? ORDER BY created_at DESC', course.id)
    }))
  }));
  return { theme: preference.theme, activeSemId: preference.active_semester_id || semesters[0]?.id || null, semesters };
}
function list(value, label, maximum = 200) { if (!Array.isArray(value)) fail(422, `${label} must be an array`); if (value.length > maximum) fail(422, `${label} has too many items`); return value; }
function uniqueIds(values, label) { const ids = values.map(item => required(item?.id, `${label} id`, 100)); if (new Set(ids).size !== ids.length) fail(422, `${label} contains duplicate ids`); return ids; }
function courseOwnedAnywhere(courseId, userId) { return row('SELECT c.* FROM courses c JOIN semesters s ON s.id=c.semester_id WHERE c.id=? AND s.user_id=?', courseId, userId); }
function syncCourse(courseInput, semesterId, userId, filesToRemove) {
  const courseId = required(courseInput?.id, 'course id', 100), code = required(courseInput.code, 'course code', 32), name = required(courseInput.name, 'course name', 160);
  const color = courseInput.color || 'blue'; if (!COLORS.has(color)) fail(422, 'Invalid course color');
  const existing = courseOwnedAnywhere(courseId, userId);
  if (existing && existing.semester_id !== semesterId) fail(422, 'Courses cannot be moved between semesters during sync');
  if (existing) run('UPDATE courses SET code=?,name=?,color=?,exam_date=?,updated_at=CURRENT_TIMESTAMP WHERE id=?', code,name,color,optional(courseInput.examDate,'examDate',64),courseId);
  else { if (row('SELECT id FROM courses WHERE id=?', courseId)) fail(409, 'Course id is already in use'); run('INSERT INTO courses (id,semester_id,code,name,color,exam_date) VALUES (?,?,?,?,?,?)',courseId,semesterId,code,name,color,optional(courseInput.examDate,'examDate',64)); }

  const materials = list(courseInput.materials || [], 'materials'), materialIds = uniqueIds(materials, 'material'); const existingMaterials = new Map(rows('SELECT * FROM materials WHERE course_id=?', courseId).map(m => [m.id, m]));
  for (const input of materials) {
    const materialId = required(input.id, 'material id', 100), category = input.category || 'Notes'; if (!CATEGORIES.has(category)) fail(422, 'Invalid material category');
    const old = existingMaterials.get(materialId), title = required(input.title, 'material title', 255), isFile = old?.kind === 'file' && input.kind === 'file';
    if (old) run('UPDATE materials SET title=?,category=?,text_content=?,reviewed=?,updated_at=CURRENT_TIMESTAMP WHERE id=?', title,category,isFile ? old.text_content : (optional(input.content,'content',50000) || ''),bool(Boolean(input.reviewed)),materialId);
    else run('INSERT INTO materials (id,course_id,title,category,kind,text_content,reviewed) VALUES (?,?,?,?,?,?,?)',materialId,courseId,title,category,'note',optional(input.content,'content',50000) || '',bool(Boolean(input.reviewed)));
  }
  for (const old of existingMaterials.values()) if (!materialIds.includes(old.id)) { if (old.storage_name) filesToRemove.add(old.storage_name); run('DELETE FROM materials WHERE id=?', old.id); }

  const problems = list(courseInput.problems || [], 'problems'), problemIds = uniqueIds(problems, 'problem'); const existingProblems = new Set(rows('SELECT id FROM problems WHERE course_id=?', courseId).map(p => p.id));
  for (const input of problems) {
    const problemId=required(input.id,'problem id',100), difficulty=input.difficulty || 'Exam'; if (!DIFFICULTIES.has(difficulty)) fail(422,'Invalid problem difficulty');
    const steps=list(input.steps || [],'problem steps',100).map(step=>required(step,'step',1000)); const values=[required(input.title,'problem title',255),required(input.prompt,'problem prompt',20000),difficulty,optional(input.hint,'hint',2000)||'',JSON.stringify(steps),optional(input.answer,'answer',4000)||'',bool(Boolean(input.mastered))];
    if(existingProblems.has(problemId)) run('UPDATE problems SET title=?,prompt=?,difficulty=?,hint=?,steps_json=?,answer=?,mastered=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',...values,problemId);
    else run('INSERT INTO problems (id,course_id,title,prompt,difficulty,hint,steps_json,answer,mastered) VALUES (?,?,?,?,?,?,?,?,?)',problemId,courseId,...values);
  }
  for (const oldId of existingProblems) if (!problemIds.includes(oldId)) run('DELETE FROM problems WHERE id=?',oldId);

  const chat=list(courseInput.chat || [],'chat messages',500); let thread=row('SELECT * FROM brainstorm_threads WHERE course_id=?',courseId);
  if(chat.length){ if(!thread){thread={id:id()};run('INSERT INTO brainstorm_threads (id,course_id) VALUES (?,?)',thread.id,courseId);} run('DELETE FROM messages WHERE thread_id=?',thread.id); for(const message of chat){const role=message.role === 'bot' ? 'assistant' : message.role; if(role !== 'user' && role !== 'assistant') fail(422,'Invalid chat role'); run('INSERT INTO messages (id,thread_id,role,content) VALUES (?,?,?,?)',id(),thread.id,role,required(message.text,'message text',12000));} run('UPDATE brainstorm_threads SET updated_at=CURRENT_TIMESTAMP WHERE id=?',thread.id); }
  else if(thread) run('DELETE FROM brainstorm_threads WHERE id=?',thread.id);

  const ideas=list(courseInput.ideas || [],'ideas',300), ideaIds=uniqueIds(ideas,'idea'); const existingIdeas=new Set(rows('SELECT id FROM ideas WHERE course_id=?',courseId).map(i=>i.id));
  for(const input of ideas){const ideaId=required(input.id,'idea id',100),tag=required(input.tag,'idea tag',64),ideaText=required(input.text,'idea text',4000);if(existingIdeas.has(ideaId))run('UPDATE ideas SET tag=?,text=? WHERE id=?',tag,ideaText,ideaId);else run('INSERT INTO ideas (id,course_id,tag,text) VALUES (?,?,?,?)',ideaId,courseId,tag,ideaText);}
  for(const oldId of existingIdeas)if(!ideaIds.includes(oldId))run('DELETE FROM ideas WHERE id=?',oldId);
}
async function syncWorkspace(snapshot, userId) {
  const semesters=list(snapshot.semesters,'semesters',30), semesterIds=uniqueIds(semesters,'semester'), theme=snapshot.theme === 'dark' ? 'dark' : 'light';
  const filesToRemove = new Set();
  db.exec('BEGIN');
  try {
    for(const input of semesters){const semesterId=required(input.id,'semester id',100),existing=row('SELECT * FROM semesters WHERE id=? AND user_id=?',semesterId,userId); if(existing)run('UPDATE semesters SET name=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',required(input.name,'semester name',100),semesterId);else{if(row('SELECT id FROM semesters WHERE id=?',semesterId))fail(409,'Semester id is already in use');run('INSERT INTO semesters (id,user_id,name) VALUES (?,?,?)',semesterId,userId,required(input.name,'semester name',100));} const courses=list(input.courses || [],'courses',100),courseIds=uniqueIds(courses,'course');for(const course of courses)syncCourse(course,semesterId,userId,filesToRemove);for(const old of rows('SELECT id FROM courses WHERE semester_id=?',semesterId))if(!courseIds.includes(old.id)){for(const storageName of filesForCourse(old.id))filesToRemove.add(storageName);run('DELETE FROM courses WHERE id=?',old.id);}}
    for(const old of rows('SELECT id FROM semesters WHERE user_id=?',userId))if(!semesterIds.includes(old.id)){for(const storageName of filesForSemester(old.id))filesToRemove.add(storageName);run('DELETE FROM semesters WHERE id=?',old.id);}
    const activeSemId = semesters.some(s=>s.id===snapshot.activeSemId) ? snapshot.activeSemId : (semesters[0]?.id || null);
    run(`INSERT INTO workspace_preferences (user_id,theme,active_semester_id) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET theme=excluded.theme,active_semester_id=excluded.active_semester_id,updated_at=CURRENT_TIMESTAMP`,userId,theme,activeSemId);
    db.exec('COMMIT');
  } catch(error) { db.exec('ROLLBACK'); throw error; }
  await cleanupStoredFiles(filesToRemove);
  return workspaceForUser(userId);
}

function parseMultipart(raw, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || ''); if (!match) fail(400, 'Missing multipart boundary');
  const boundary = Buffer.from(`--${match[1] || match[2]}`), parts = []; let cursor = 0;
  while (true) {
    const begin = raw.indexOf(boundary, cursor); if (begin < 0) break;
    const next = raw.indexOf(boundary, begin + boundary.length); if (next < 0) break;
    let part = raw.subarray(begin + boundary.length, next); cursor = next;
    if (part.subarray(0, 2).equals(Buffer.from('\r\n'))) part = part.subarray(2);
    if (part.length < 4 || part.subarray(part.length - 2).equals(Buffer.from('--'))) continue;
    if (part.subarray(part.length - 2).equals(Buffer.from('\r\n'))) part = part.subarray(0, -2);
    const separator = part.indexOf(Buffer.from('\r\n\r\n')); if (separator < 0) continue;
    const head = part.subarray(0, separator).toString('utf8'), value = part.subarray(separator + 4);
    const disposition = /content-disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]*)")?/i.exec(head);
    if (!disposition) continue;
    const type = /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim() || 'application/octet-stream';
    parts.push({ name: disposition[1], filename: disposition[2], type, value });
  }
  return parts;
}
function safeFilename(name) { return path.basename(name || 'upload').replace(/[^a-zA-Z0-9._ -]/g, '_').replace(/^\.+/, '') || 'upload'; }
function storedFilePath(storageName) {
  if (!storageName || path.basename(storageName) !== storageName) fail(500, 'Invalid file location');
  const filePath = path.resolve(config.uploadDir, storageName), root = path.resolve(config.uploadDir);
  if (path.dirname(filePath) !== root) fail(500, 'Invalid file location');
  return filePath;
}
async function cleanupStoredFiles(storageNames) {
  for (const storageName of storageNames) {
    if (!storageName) continue;
    try { await unlink(storedFilePath(storageName)); }
    catch (error) { if (error?.code !== 'ENOENT') console.error(`Could not remove stored file ${storageName}:`, error); }
  }
}
function filesForCourse(courseId) { return rows('SELECT storage_name FROM materials WHERE course_id=? AND storage_name IS NOT NULL', courseId).map(item => item.storage_name); }
function filesForSemester(semesterId) { return rows('SELECT m.storage_name FROM materials m JOIN courses c ON c.id=m.course_id WHERE c.semester_id=? AND m.storage_name IS NOT NULL', semesterId).map(item => item.storage_name); }
function uploadTypeIsValid(mimeType, originalName, content) {
  const mime = mimeType.toLowerCase().split(';', 1)[0].trim(), extension = path.extname(originalName).toLowerCase(), allowedExtensions = EXTENSIONS_BY_MIME.get(mime);
  if (!ALLOWED_MIMES.has(mime) || !allowedExtensions?.has(extension)) return false;
  const startsWith = signature => content.subarray(0, signature.length).equals(Buffer.from(signature));
  if (mime === 'application/pdf') return startsWith('%PDF-');
  if (mime === 'image/png') return content.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
  if (mime === 'image/jpeg') return content.length >= 3 && content[0] === 0xFF && content[1] === 0xD8 && content[2] === 0xFF;
  if (mime === 'application/msword' || mime === 'application/vnd.ms-powerpoint') return content.subarray(0, 8).equals(Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]));
  if (mime.includes('openxmlformats')) return content.subarray(0, 4).equals(Buffer.from([0x50, 0x4B, 0x03, 0x04]));
  if (mime === 'application/json') { try { JSON.parse(content.toString('utf8')); return true; } catch { return false; } }
  return !content.includes(0);
}
function guessedCategory(name) { const n = name.toLowerCase(); if (/exam|midterm|final|past|quiz|test/.test(n)) return 'Past Exams'; if (/set|hw|homework|assignment|exercise|sheet|lab|prob/.test(n)) return 'Problem Sets'; if (/note|summary|cheat|review|outline|guide/.test(n)) return 'Notes'; return 'Lectures'; }
function guessCourse(name, userId) { const courses = rows(`SELECT c.* FROM courses c JOIN semesters s ON s.id=c.semester_id WHERE s.user_id=?`, userId); return courses.find(c => new RegExp(`(^|[^0-9])${c.code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^0-9]|$)`, 'i').test(name)) || null; }

function groundedReply(message, course) {
  const materials = rows('SELECT title, text_content FROM materials WHERE course_id=? ORDER BY created_at DESC LIMIT 4', course.id);
  const titleList = materials.map(m => m.title).join(', ') || 'your uploaded materials'; const lower = message.toLowerCase();
  if (/plan|week|schedule/.test(lower)) return `Study plan for ${course.code}: first review ${titleList}; then solve one problem from each topic; finish with a timed mock and log every missed assumption.`;
  if (/exam|trap|mistake/.test(lower)) return `For ${course.name}, use ${titleList} to make a one-page checklist: definitions, assumptions, standard methods, and edge cases. Mark claims you cannot trace to a source as questions to verify.`;
  return `Start from the material most related to your question (${titleList}). Define the key term, connect it to one worked example, then write the condition under which that method would fail.`;
}

async function handle(request, res, requestId) {
  headers(res, request); if (request.method === 'OPTIONS') { res.writeHead(204); return res.end(); } limit(request);
  const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`); const method = request.method;
  const userId = (request.headers['x-user-id'] || 'local-user').toString(); if (!/^[a-zA-Z0-9_-]{1,64}$/.test(userId)) fail(400, 'Invalid user identity');
  const pathParts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (method === 'GET' && url.pathname === '/api/health') return reply(res, 200, { ok: true, time: now(), aiConfigured: getAIStatus().configured }, requestId);
  if (method === 'GET' && url.pathname === '/api/auth/status') return reply(res, 200, { data: { authRequired: Boolean(config.accessToken), authenticated: isAuthenticated(request) } }, requestId);
  if (method === 'POST' && url.pathname === '/api/auth/login') {
    if (!config.accessToken) return reply(res, 200, { data: { authRequired: false, authenticated: true } }, requestId);
    const data = await json(request);
    if (!tokensMatch(text(data.token), config.accessToken)) fail(401, 'Invalid passcode');
    res.setHeader('set-cookie', sessionCookieHeader(config.accessToken, request));
    return reply(res, 200, { data: { authRequired: true, authenticated: true } }, requestId);
  }
  if (method === 'POST' && url.pathname === '/api/auth/logout') {
    res.setHeader('set-cookie', sessionCookieHeader('', request, true));
    return reply(res, 200, { data: { authRequired: Boolean(config.accessToken), authenticated: false } }, requestId);
  }
  if (pathParts[0] !== 'api') return serveStatic(url.pathname, res, requestId);
  if (config.accessToken && !isAuthenticated(request)) fail(401, 'Authentication required');
  ensureUser(userId);
  if (method === 'GET' && url.pathname === '/api/integrations/ai') return reply(res, 200, { data: getAIStatus() }, requestId);
  if (method === 'GET' && url.pathname === '/api/integrations/open-instinct') return reply(res, 200, { data: { enabled: config.instinct.enabled, configured: Boolean(config.instinct.baseUrl), timeoutMs: config.instinct.timeoutMs } }, requestId);
  if (method === 'GET' && url.pathname === '/api/workspace') return reply(res, 200, { data: workspaceForUser(userId) }, requestId);
  if (method === 'PUT' && url.pathname === '/api/workspace') return reply(res, 200, { data: await syncWorkspace(await json(request, 4 * 1024 * 1024), userId) }, requestId);
  if (method === 'GET' && url.pathname === '/api/export') {
    const backup = { version: 1, exportedAt: now(), workspace: workspaceForUser(userId) };
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment; filename="folio-backup.json"', 'x-request-id': requestId, 'cache-control': 'no-store' });
    return res.end(JSON.stringify(backup, null, 2));
  }
  if (method === 'GET' && url.pathname === '/api/semesters') return reply(res, 200, { data: rows('SELECT * FROM semesters WHERE user_id=? ORDER BY created_at DESC', userId) }, requestId);
  if (method === 'POST' && url.pathname === '/api/semesters') { const data = await json(request), semester = { id: id(), name: required(data.name, 'name', 100) }; run('INSERT INTO semesters (id,user_id,name) VALUES (?,?,?)', semester.id,userId,semester.name); return reply(res, 201, { data: row('SELECT * FROM semesters WHERE id=?', semester.id) }, requestId); }
  if (method === 'GET' && url.pathname === '/api/courses') { const semesterId = required(url.searchParams.get('semesterId'), 'semesterId', 100); semesterForUser(semesterId,userId); return reply(res,200,{data:rows('SELECT * FROM courses WHERE semester_id=? ORDER BY code',semesterId)},requestId); }
  if (method === 'POST' && url.pathname === '/api/courses') { const data=await json(request), semester=semesterForUser(required(data.semesterId,'semesterId',100),userId), code=required(data.code,'code',32), name=required(data.name,'name',160), color=data.color || 'blue'; if (!COLORS.has(color)) fail(422,'Invalid color'); const course={id:id(),semesterId:semester.id,code,name,color,examDate:optional(data.examDate,'examDate',64)}; try { run('INSERT INTO courses (id,semester_id,code,name,color,exam_date) VALUES (?,?,?,?,?,?)',course.id,course.semesterId,course.code,course.name,course.color,course.examDate); } catch { fail(409,'A course with that code already exists in this semester'); } return reply(res,201,{data:row('SELECT * FROM courses WHERE id=?',course.id)},requestId); }
  if (pathParts[1] === 'courses' && pathParts[2]) {
    const courseId=pathParts[2], course=courseForUser(courseId,userId);
    if (pathParts.length === 3 && method === 'GET') return reply(res,200,{data:courseDto(course)},requestId);
    if (pathParts.length === 3 && method === 'DELETE') { const filesToRemove = filesForCourse(courseId); run('DELETE FROM courses WHERE id=?', courseId); await cleanupStoredFiles(filesToRemove); return reply(res,204,null,requestId); }
    if (pathParts.length === 3 && method === 'PATCH') { const data=await json(request), changes=[]; const values=[]; if (data.name !== undefined) { values.push(required(data.name,'name',160)); changes.push('name=?'); } if (data.color !== undefined) { if (!COLORS.has(data.color)) fail(422,'Invalid color'); values.push(data.color); changes.push('color=?'); } if (data.examDate !== undefined) { values.push(optional(data.examDate,'examDate',64)); changes.push('exam_date=?'); } if (!changes.length) fail(422,'No supported changes supplied'); values.push(courseId); run(`UPDATE courses SET ${changes.join(',')}, updated_at=CURRENT_TIMESTAMP WHERE id=?`,...values); return reply(res,200,{data:row('SELECT * FROM courses WHERE id=?',courseId)},requestId); }
    if (pathParts[3] === 'materials' && pathParts.length === 4 && method === 'GET') return reply(res,200,{data:rows('SELECT * FROM materials WHERE course_id=? ORDER BY created_at DESC',courseId).map(materialDto)},requestId);
    if (pathParts[3] === 'materials' && pathParts.length === 4 && method === 'POST') { const data=await json(request), category=data.category || 'Notes'; if (!CATEGORIES.has(category)) fail(422,'Invalid material category'); const material={id:id(),title:required(data.title,'title',255),category,content:required(data.content,'content',50000)}; run(`INSERT INTO materials (id,course_id,title,category,kind,text_content) VALUES (?,?,?,?,?,?)`,material.id,courseId,material.title,material.category,'note',material.content); return reply(res,201,{data:materialDto(row('SELECT * FROM materials WHERE id=?',material.id))},requestId); }
    if (pathParts[3] === 'materials' && pathParts[4] === 'upload' && method === 'POST') { const parts=parseMultipart(await body(request, config.maxUploadBytes + 64 * 1024),request.headers['content-type']); const file=parts.find(p=>p.name==='file' && p.filename); if (!file) fail(422,'A file field is required'); if (file.value.length > config.maxUploadBytes) fail(413,'File is too large'); const originalName=safeFilename(file.filename), mimeType=file.type.toLowerCase().split(';',1)[0].trim(); if (!uploadTypeIsValid(mimeType,originalName,file.value)) fail(415,'File content, extension, or type is unsupported'); const requestedCategory=parts.find(p=>p.name==='category')?.value.toString('utf8').trim(); const category=requestedCategory || guessedCategory(file.filename); if (!CATEGORIES.has(category)) fail(422,'Invalid material category'); const extension=path.extname(originalName).toLowerCase(), storageName=`${id()}${extension}`, storagePath=storedFilePath(storageName); await writeFile(storagePath,file.value,{flag:'wx'}); const materialId=id(); try { run(`INSERT INTO materials (id,course_id,title,category,kind,storage_name,original_name,mime_type,byte_size) VALUES (?,?,?,?,?,?,?,?,?)`,materialId,courseId,originalName,category,'file',storageName,originalName,mimeType,file.value.length); } catch (e) { await unlink(storagePath).catch(()=>{}); throw e; } return reply(res,201,{data:materialDto(row('SELECT * FROM materials WHERE id=?',materialId))},requestId); }
    if (pathParts[3] === 'problems' && pathParts.length === 4 && method === 'GET') return reply(res,200,{data:rows('SELECT * FROM problems WHERE course_id=? ORDER BY created_at DESC',courseId).map(problemDto)},requestId);
    if (pathParts[3] === 'problems' && pathParts.length === 4 && method === 'POST') { const data=await json(request), difficulty=data.difficulty || 'Exam'; if(!DIFFICULTIES.has(difficulty)) fail(422,'Invalid difficulty'); const steps=Array.isArray(data.steps)?data.steps.map(s=>required(s,'step',1000)):[]; const p={id:id(),title:required(data.title,'title',255),prompt:required(data.prompt,'prompt',20000),difficulty,hint:optional(data.hint,'hint',2000)||'',steps:JSON.stringify(steps),answer:optional(data.answer,'answer',4000)||''}; run('INSERT INTO problems (id,course_id,title,prompt,difficulty,hint,steps_json,answer) VALUES (?,?,?,?,?,?,?,?)',p.id,courseId,p.title,p.prompt,p.difficulty,p.hint,p.steps,p.answer); return reply(res,201,{data:problemDto(row('SELECT * FROM problems WHERE id=?',p.id))},requestId); }
    if (pathParts[3] === 'solver' && method === 'POST') {
      const data = await json(request);
      const question = required(data.question, 'question', 12000);
      let mathValue = null;
      try { mathValue = evaluateMath(question); }
      catch (err) { if (err instanceof MathInputError) fail(422, err.message); throw err; }
      if (mathValue !== null) {
        const usesTrig = /\b(?:a?sin|a?cos|a?tan)\s*\(/i.test(question);
        const steps = [`Evaluated ${question} using standard order of operations.`];
        if (usesTrig) steps.push('Trigonometric functions were evaluated in radians.');
        steps.push(`Result = ${mathValue}`);
        return reply(res, 200, { data: { kind: 'Exact calculation', answer: String(mathValue), steps, grounded: false, provider: 'local' } }, requestId);
      }
      const courseProblems = rows('SELECT * FROM problems WHERE course_id=?', courseId);
      const match = matchCourseProblem(question, courseProblems);
      if (match) {
        return reply(res, 200, { data: { kind: 'Course walkthrough', problemId: match.id, answer: match.answer, steps: [match.hint, ...parseJson(match.steps_json)].filter(Boolean), grounded: true, provider: 'local' } }, requestId);
      }
      const aiResult = await askStudyAI({ userId, course, mode: 'solver', question });
      if (aiResult) {
        if (aiResult.provider === 'open-instinct') {
          return reply(res, 200, { data: { kind: 'Open Instinct study help', answer: aiResult.text, steps: aiResult.pending || [], grounded: false, provider: 'open-instinct' } }, requestId);
        }
        const parsed = parseStructuredSolverReply(aiResult.text);
        if (parsed) {
          return reply(res, 200, { data: { kind: aiResult.provider === 'gemini' ? 'Gemini AI Solver' : 'AI Solver', answer: parsed.answer, steps: parsed.steps, grounded: false, provider: aiResult.provider, model: aiResult.model } }, requestId);
        }
      }
      const aiStatus = getAIStatus();
      const guidanceAnswer = aiStatus.configured
        ? 'The AI solver could not complete this request right now. Please try again.'
        : 'No AI provider is configured yet — only exact math and saved course problems can be solved offline.';
      const guidanceSteps = aiStatus.configured
        ? ['State the givens and the target goal.', 'Locate the governing definition in your course materials.', 'Work a smaller concrete example and verify each assumption.']
        : ['Set GEMINI_API_KEY in .env (recommended), or AI_API_KEY / AI_API_URL for an OpenAI-compatible model, or enable Open Instinct.', 'Restart the server so the AI solver picks up the key.', 'In the meantime, exact math expressions like sqrt(144) + 3^2 and saved course problems work offline.'];
      return reply(res, 200, { data: { kind: 'Study guidance', answer: guidanceAnswer, steps: guidanceSteps, grounded: false, provider: 'local' } }, requestId);
    }
    if (pathParts[3] === 'brainstorm' && pathParts[4] === 'messages') { let thread=row('SELECT * FROM brainstorm_threads WHERE course_id=?',courseId); if(!thread){thread={id:id(),course_id:courseId};run('INSERT INTO brainstorm_threads (id,course_id) VALUES (?,?)',thread.id,courseId);} if(method==='GET') return reply(res,200,{data:rows('SELECT * FROM messages WHERE thread_id=? ORDER BY created_at',thread.id)} ,requestId); if(method==='POST'){const data=await json(request), content=required(data.content,'content',12000), userMessage=id(), assistantMessage=id(), aiResult=await askStudyAI({userId,course,mode:'brainstorm',question:content}), answer=aiResult?.text || groundedReply(content,course); db.exec('BEGIN'); try {run('INSERT INTO messages (id,thread_id,role,content) VALUES (?,?,?,?)',userMessage,thread.id,'user',content);run('INSERT INTO messages (id,thread_id,role,content) VALUES (?,?,?,?)',assistantMessage,thread.id,'assistant',answer);run('UPDATE brainstorm_threads SET updated_at=CURRENT_TIMESTAMP WHERE id=?',thread.id);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;} return reply(res,201,{data:rows('SELECT * FROM messages WHERE id IN (?,?) ORDER BY created_at',userMessage,assistantMessage),provider:aiResult?.provider||'local'},requestId);}}
    if(pathParts[3]==='ideas' && method==='GET') return reply(res,200,{data:rows('SELECT * FROM ideas WHERE course_id=? ORDER BY created_at DESC',courseId)},requestId);
    if(pathParts[3]==='ideas' && method==='POST'){const data=await json(request), idea={id:id(),tag:required(data.tag,'tag',64),text:required(data.text,'text',4000)};run('INSERT INTO ideas (id,course_id,tag,text) VALUES (?,?,?,?)',idea.id,courseId,idea.tag,idea.text);return reply(res,201,{data:row('SELECT * FROM ideas WHERE id=?',idea.id)},requestId);}
    if(pathParts[3]==='exams' && method==='POST'){const data=await json(request), duration=Number(data.durationSeconds);if(!Number.isInteger(duration)||duration<60||duration>14400)fail(422,'durationSeconds must be between 60 and 14400');const attempt={id:id(),duration};run('INSERT INTO exam_attempts (id,course_id,duration_seconds) VALUES (?,?,?)',attempt.id,courseId,duration);const problems=rows('SELECT * FROM problems WHERE course_id=? ORDER BY created_at',courseId).map(problemDto);return reply(res,201,{data:{id:attempt.id,durationSeconds:duration,problems:problems.map(({answer,steps,...p})=>p)}},requestId);}
    if(pathParts[3]==='problems' && pathParts[4] && method==='PATCH'){const p=problemForUser(pathParts[4],courseId,userId),data=await json(request);if(data.mastered===undefined)fail(422,'Only mastered can be changed here');run('UPDATE problems SET mastered=?, updated_at=CURRENT_TIMESTAMP WHERE id=?',bool(data.mastered),p.id);return reply(res,200,{data:problemDto(row('SELECT * FROM problems WHERE id=?',p.id))},requestId);}
    if(pathParts[3]==='problems' && pathParts[4] && method==='DELETE'){const p=problemForUser(pathParts[4],courseId,userId);run('DELETE FROM problems WHERE id=?',p.id);return reply(res,204,null,requestId);}
  }
  if(pathParts[1]==='materials' && pathParts[2]) { const material=materialForUser(pathParts[2],userId); if(pathParts[3]==='download' && method==='GET'){if(!material.storage_name)fail(404,'This material is a note, not a file');const filePath=storedFilePath(material.storage_name);try{await stat(filePath);}catch{fail(404,'Stored file is missing');}res.writeHead(200,{'content-type':material.mime_type||'application/octet-stream','content-length':material.byte_size,'content-disposition':`attachment; filename="${safeFilename(material.original_name)}"`,'x-request-id':requestId,'x-content-type-options':'nosniff'});return createReadStream(filePath).pipe(res);} if(method==='PATCH'){const data=await json(request);if(data.reviewed===undefined)fail(422,'Only reviewed can be changed here');run('UPDATE materials SET reviewed=?, updated_at=CURRENT_TIMESTAMP WHERE id=?',bool(data.reviewed),material.id);return reply(res,200,{data:materialDto(row('SELECT * FROM materials WHERE id=?',material.id))},requestId);}if(method==='DELETE'){run('DELETE FROM materials WHERE id=?',material.id);await cleanupStoredFiles([material.storage_name]);return reply(res,204,null,requestId);}}
  if(pathParts[1]==='courses' && pathParts[2] && pathParts[3]==='ideas' && pathParts[4] && method==='DELETE'){courseForUser(pathParts[2],userId);const idea=row('SELECT * FROM ideas WHERE id=? AND course_id=?',pathParts[4],pathParts[2]);if(!idea)fail(404,'Idea not found');run('DELETE FROM ideas WHERE id=?',idea.id);return reply(res,204,null,requestId);}
  if(pathParts[1]==='semesters' && pathParts[2] && method==='DELETE'){const semester=semesterForUser(pathParts[2],userId),filesToRemove=filesForSemester(semester.id);run('DELETE FROM semesters WHERE id=?',semester.id);run('UPDATE workspace_preferences SET active_semester_id=NULL,updated_at=CURRENT_TIMESTAMP WHERE user_id=? AND active_semester_id=?',userId,semester.id);await cleanupStoredFiles(filesToRemove);return reply(res,204,null,requestId);}
  if(pathParts[1]==='exams' && pathParts[2] && pathParts[3]==='submit' && method==='POST'){const attempt=row(`SELECT e.* FROM exam_attempts e JOIN courses c ON c.id=e.course_id JOIN semesters s ON s.id=c.semester_id WHERE e.id=? AND s.user_id=?`,pathParts[2],userId);if(!attempt)fail(404,'Exam attempt not found');if(attempt.status!=='active')fail(409,'Exam attempt was already submitted');const data=await json(request), answers=Array.isArray(data.answers)?data.answers:fail(422,'answers must be an array');db.exec('BEGIN');try{for(const answer of answers){const p=problemForUser(required(answer.problemId,'problemId',100),attempt.course_id,userId);run('INSERT INTO exam_answers (attempt_id,problem_id,answer) VALUES (?,?,?) ON CONFLICT(attempt_id,problem_id) DO UPDATE SET answer=excluded.answer',attempt.id,p.id,optional(answer.answer,'answer',20000)||'');}run(`UPDATE exam_attempts SET status='submitted',submitted_at=CURRENT_TIMESTAMP WHERE id=?`,attempt.id);db.exec('COMMIT');}catch(e){db.exec('ROLLBACK');throw e;}const rubric=rows('SELECT p.id,p.title,p.answer,p.steps_json FROM problems p JOIN exam_answers a ON a.problem_id=p.id WHERE a.attempt_id=?',attempt.id).map(p=>({...p,steps:parseJson(p.steps_json)}));return reply(res,200,{data:{id:attempt.id,status:'submitted',rubric}},requestId);}
  if(method==='GET' && url.pathname==='/api/search'){const q=required(url.searchParams.get('q'),'q',100).toLowerCase(), like=`%${q.replace(/[%_\\]/g,'\\$&')}%`;const data=rows(`SELECT 'course' AS type,c.id,c.code || ' · ' || c.name AS title FROM courses c JOIN semesters s ON s.id=c.semester_id WHERE s.user_id=? AND (lower(c.code) LIKE ? ESCAPE '\\' OR lower(c.name) LIKE ? ESCAPE '\\') UNION ALL SELECT 'material',m.id,m.title FROM materials m JOIN courses c ON c.id=m.course_id JOIN semesters s ON s.id=c.semester_id WHERE s.user_id=? AND (lower(m.title) LIKE ? ESCAPE '\\' OR lower(m.text_content) LIKE ? ESCAPE '\\') UNION ALL SELECT 'problem',p.id,p.title FROM problems p JOIN courses c ON c.id=p.course_id JOIN semesters s ON s.id=c.semester_id WHERE s.user_id=? AND (lower(p.title) LIKE ? ESCAPE '\\' OR lower(p.prompt) LIKE ? ESCAPE '\\') LIMIT 30`,userId,like,like,userId,like,like,userId,like,like);return reply(res,200,{data},requestId);}
  fail(404,'Route not found');
}
async function serveStatic(pathname,res,requestId){
  if(pathname!=='/'&&pathname!=='/index.html') fail(404,'Route not found');
  const html=await readFile(path.join(rootDir,'index.html'));
  res.writeHead(200,{
    'content-type':'text/html; charset=utf-8',
    'x-request-id':requestId,
    'cache-control':'no-cache',
    'content-security-policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  });
  res.end(html);
}
export function createServer() {
  const server=http.createServer((request,res)=>{const requestId=id();handle(request,res,requestId).catch(caught=>error(res,caught,requestId));});
  server.requestTimeout=70_000; server.headersTimeout=75_000;
  return server;
}
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const server = createServer();
  const aiStatus = getAIStatus();
  if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(config.host) && !config.accessToken) {
    console.warn('WARNING: Folio is listening on a non-loopback host without FOLIO_ACCESS_TOKEN set. Set FOLIO_ACCESS_TOKEN before exposing this server publicly.');
  }
  server.listen(config.port,config.host,()=>{
    console.log(`Folio API listening on http://${config.host}:${config.port}`);
    console.log(`AI solver: ${aiStatus.configured ? `${aiStatus.activeProvider}${aiStatus.model ? ` (${aiStatus.model})` : ''}` : 'offline math + course bank only (set GEMINI_API_KEY or AI_API_KEY)'}`);
  });
}
