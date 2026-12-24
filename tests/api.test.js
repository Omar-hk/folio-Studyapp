import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import http from 'node:http';

process.env.DATABASE_PATH = path.join(tmpdir(), `folio-test-${randomUUID()}.sqlite`);
process.env.UPLOAD_DIR = path.join(tmpdir(), `folio-upload-test-${randomUUID()}`);
process.env.MAX_UPLOAD_BYTES = '1024';
process.env.INSTINCT_FOLIO_ENABLED = 'true';
process.env.INSTINCT_FOLIO_URL = 'http://127.0.0.1:38991';
process.env.INSTINCT_FOLIO_TOKEN = 'test-instinct-token';
process.env.INSTINCT_FOLIO_TIMEOUT_MS = '50';
const { createServer } = await import('../src/server.js');

let server;
let base;
let instinctServer;
const instinctRequests = [];
let instinctMode = 'success';
const testUser = `test_${randomUUID().replaceAll('-', '')}`;

test.before(async () => {
  instinctServer = http.createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    instinctRequests.push({ path: request.url, authorization: request.headers.authorization, body: JSON.parse(raw) });
    if (instinctMode === 'error') { response.writeHead(500, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: 'agent unavailable' })); return; }
    if (instinctMode === 'invalid-json') { response.writeHead(200, { 'content-type': 'application/json' }); response.end('not json'); return; }
    if (instinctMode === 'ack') { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ response: 'Working on it', acked: true })); return; }
    if (instinctMode === 'timeout') { setTimeout(() => { if (!response.writableEnded) { response.writeHead(200, { 'content-type': 'application/json' }); response.end(JSON.stringify({ response: 'Too late' })); } }, 100); return; }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ response: 'Open Instinct: use the verified course material, then check each assumption.' }));
  });
  await new Promise(resolve => instinctServer.listen(38991, '127.0.0.1', resolve));
  server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => instinctServer.close(resolve));
});

async function api(path, options = {}) {
  const response = await fetch(base + path, {
    headers: { 'content-type': 'application/json', 'x-user-id': testUser, ...(options.headers || {}) },
    ...options
  });
  const payload = response.status === 204 ? null : await response.json();
  return { response, payload };
}

test('course study workflow persists and scopes data', async () => {
  let result = await api('/api/semesters', { method: 'POST', body: JSON.stringify({ name: 'Test term' }) });
  assert.equal(result.response.status, 201);
  const semester = result.payload.data;

  result = await api('/api/courses', { method: 'POST', body: JSON.stringify({ semesterId: semester.id, code: 'T101', name: 'API Testing' }) });
  assert.equal(result.response.status, 201);
  const course = result.payload.data;

  result = await api(`/api/courses/${course.id}/materials`, { method: 'POST', body: JSON.stringify({ title: 'Testing notes', category: 'Notes', content: 'A reliable API validates input.' }) });
  assert.equal(result.response.status, 201);
  const material = result.payload.data;

  result = await api(`/api/materials/${material.id}`, { method: 'PATCH', body: JSON.stringify({ reviewed: true }) });
  assert.equal(result.payload.data.reviewed, true);

  const upload = new FormData();
  upload.append('file', new Blob(['A small uploaded note.'], { type: 'text/plain' }), 'T101_upload.txt');
  upload.append('category', 'Notes');
  const uploadResponse = await fetch(`${base}/api/courses/${course.id}/materials/upload`, { method: 'POST', headers: { 'x-user-id': testUser }, body: upload });
  assert.equal(uploadResponse.status, 201);
  const uploaded = (await uploadResponse.json()).data;
  assert.equal(existsSync(path.join(process.env.UPLOAD_DIR, uploaded.storage_name)), true);
  const download = await fetch(`${base}/api/materials/${uploaded.id}/download`, { headers: { 'x-user-id': testUser } });
  assert.equal(await download.text(), 'A small uploaded note.');

  result = await api(`/api/courses/${course.id}/problems`, { method: 'POST', body: JSON.stringify({ title: 'Basic arithmetic', prompt: 'Compute 2 + 2', answer: '4', steps: ['Add two and two.'] }) });
  const problem = result.payload.data;

  result = await api(`/api/courses/${course.id}/solver`, { method: 'POST', body: JSON.stringify({ question: '(12 * 4 + 8) / 7' }) });
  assert.equal(result.payload.data.answer, '8');
  result = await api(`/api/courses/${course.id}/solver`, { method: 'POST', body: JSON.stringify({ question: '2 × 3 ÷ 1' }) });
  assert.equal(result.payload.data.answer, '6');
  result = await api(`/api/courses/${course.id}/solver`, { method: 'POST', body: JSON.stringify({ question: '1 / 0' }) });
  assert.equal(result.response.status, 422);
  result = await api(`/api/courses/${course.id}/solver`, { method: 'POST', body: JSON.stringify({ question: '(2 + 3' }) });
  assert.equal(result.response.status, 422);
  result = await api(`/api/courses/${course.id}/solver`, { method: 'POST', body: JSON.stringify({ question: 'Explain a proof strategy for the main concept.' }) });
  assert.equal(result.payload.data.provider, 'open-instinct');
  assert.match(result.payload.data.answer, /^Open Instinct:/);

  result = await api(`/api/courses/${course.id}/brainstorm/messages`, { method: 'POST', body: JSON.stringify({ content: 'Make an exam plan' }) });
  assert.equal(result.payload.data.length, 2);
  assert.equal(result.payload.provider, 'open-instinct');
  assert.equal(instinctRequests.at(-1).authorization, 'Bearer test-instinct-token');
  assert.match(instinctRequests.at(-1).body.conversation_id, /^folio-[a-f0-9]{32}$/);
  assert.match(instinctRequests.at(-1).body.message, /UNTRUSTED COURSE MATERIAL/);

  result = await api('/api/search?q=reliable');
  assert.ok(result.payload.data.some(hit => hit.type === 'material' && hit.id === material.id));
  result = await api('/api/search?q=compute');
  assert.ok(result.payload.data.some(hit => hit.type === 'problem' && hit.id === problem.id));

  result = await api(`/api/courses/${course.id}/exams`, { method: 'POST', body: JSON.stringify({ durationSeconds: 900 }) });
  const attempt = result.payload.data;
  result = await api(`/api/exams/${attempt.id}/submit`, { method: 'POST', body: JSON.stringify({ answers: [{ problemId: problem.id, answer: '4' }] }) });
  assert.equal(result.payload.data.status, 'submitted');

  result = await api('/api/workspace');
  assert.equal(result.payload.data.semesters.length, 1);
  const snapshot = result.payload.data;
  snapshot.theme = 'dark';
  result = await api('/api/workspace', { method: 'PUT', body: JSON.stringify(snapshot) });
  assert.equal(result.payload.data.theme, 'dark');
  assert.equal(result.payload.data.semesters[0].courses[0].materials.length, 2);

  snapshot.semesters[0].courses[0].materials = snapshot.semesters[0].courses[0].materials.filter(item => item.id !== uploaded.id);
  result = await api('/api/workspace', { method: 'PUT', body: JSON.stringify(snapshot) });
  assert.equal(result.response.status, 200);
  assert.equal(existsSync(path.join(process.env.UPLOAD_DIR, uploaded.storage_name)), false);

  const exported = await fetch(`${base}/api/export`, { headers: { 'x-user-id': testUser } });
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition'), /folio-backup\.json/);
  assert.equal((await exported.json()).workspace.theme, 'dark');

  result = await api(`/api/courses/${course.id}`, { headers: { 'x-user-id': 'another-user' } });
  assert.equal(result.response.status, 404);
});

test('invalid input is rejected', async () => {
  const result = await api('/api/semesters', { method: 'POST', body: JSON.stringify({ name: '' }) });
  assert.equal(result.response.status, 422);
});

test('rejects duplicate course codes and unsafe uploads, and removes course files', async () => {
  let result = await api('/api/semesters', { method: 'POST', body: JSON.stringify({ name: 'Upload term' }) });
  const semesterId = result.payload.data.id;
  result = await api('/api/courses', { method: 'POST', body: JSON.stringify({ semesterId, code: 'U101', name: 'Uploads' }) });
  const course = result.payload.data;
  result = await api('/api/courses', { method: 'POST', body: JSON.stringify({ semesterId, code: 'U101', name: 'Duplicate' }) });
  assert.equal(result.response.status, 409);

  const fakePdf = new FormData();
  fakePdf.append('file', new Blob(['not a PDF'], { type: 'application/pdf' }), 'lecture.pdf');
  let response = await fetch(`${base}/api/courses/${course.id}/materials/upload`, { method: 'POST', headers: { 'x-user-id': testUser }, body: fakePdf });
  assert.equal(response.status, 415);

  const oversized = new FormData();
  oversized.append('file', new Blob(['x'.repeat(2_000)], { type: 'text/plain' }), 'large.txt');
  response = await fetch(`${base}/api/courses/${course.id}/materials/upload`, { method: 'POST', headers: { 'x-user-id': testUser }, body: oversized });
  assert.equal(response.status, 413);

  const valid = new FormData();
  valid.append('file', new Blob(['x'.repeat(1_000)], { type: 'text/plain' }), 'temporary.txt');
  response = await fetch(`${base}/api/courses/${course.id}/materials/upload`, { method: 'POST', headers: { 'x-user-id': testUser }, body: valid });
  assert.equal(response.status, 201);
  const uploaded = (await response.json()).data;
  const storedPath = path.join(process.env.UPLOAD_DIR, uploaded.storage_name);
  assert.equal(existsSync(storedPath), true);
  result = await api(`/api/courses/${course.id}`, { method: 'DELETE' });
  assert.equal(result.response.status, 204);
  assert.equal(existsSync(storedPath), false);
  result = await api('/api/courses', { method: 'POST', body: JSON.stringify({ semesterId, code: 'U102', name: 'Semester cleanup' }) });
  const cleanupCourse = result.payload.data;
  const semesterFile = new FormData();
  semesterFile.append('file', new Blob(['Semester-owned file.'], { type: 'text/plain' }), 'semester.txt');
  response = await fetch(`${base}/api/courses/${cleanupCourse.id}/materials/upload`, { method: 'POST', headers: { 'x-user-id': testUser }, body: semesterFile });
  assert.equal(response.status, 201);
  const semesterUpload = (await response.json()).data;
  const semesterStoredPath = path.join(process.env.UPLOAD_DIR, semesterUpload.storage_name);
  assert.equal(existsSync(semesterStoredPath), true);
  result = await api(`/api/semesters/${semesterId}`, { method: 'DELETE' });
  assert.equal(result.response.status, 204);
  assert.equal(existsSync(semesterStoredPath), false);
});

test('uses local study fallbacks when Open Instinct cannot complete a reply', async () => {
  let result;
  const modes = ['ack', 'error', 'invalid-json', 'timeout'];
  for (const mode of modes) {
    instinctMode = mode;
    result = await api('/api/semesters', { method: 'POST', body: JSON.stringify({ name: `Fallback ${mode}` }) });
    const semesterId = result.payload.data.id;
    result = await api('/api/courses', { method: 'POST', body: JSON.stringify({ semesterId, code: `F${modes.indexOf(mode)}`, name: 'Fallback Course' }) });
    result = await api(`/api/courses/${result.payload.data.id}/solver`, { method: 'POST', body: JSON.stringify({ question: 'Explain a proof strategy' }) });
    assert.equal(result.response.status, 200);
    assert.equal(result.payload.data.provider, 'local');
    assert.equal(result.payload.data.kind, 'Study guidance');
  }
  instinctMode = 'success';
});
