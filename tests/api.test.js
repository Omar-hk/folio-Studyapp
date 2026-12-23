import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { tmpdir } from 'node:os';

process.env.DATABASE_PATH = path.join(tmpdir(), `folio-test-${randomUUID()}.sqlite`);
process.env.UPLOAD_DIR = path.join(tmpdir(), `folio-upload-test-${randomUUID()}`);
const { createServer } = await import('../src/server.js');

let server;
let base;
const testUser = `test_${randomUUID().replaceAll('-', '')}`;

test.before(async () => {
  server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => new Promise(resolve => server.close(resolve)));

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
  const download = await fetch(`${base}/api/materials/${uploaded.id}/download`, { headers: { 'x-user-id': testUser } });
  assert.equal(await download.text(), 'A small uploaded note.');

  result = await api(`/api/courses/${course.id}/problems`, { method: 'POST', body: JSON.stringify({ title: 'Basic arithmetic', prompt: 'Compute 2 + 2', answer: '4', steps: ['Add two and two.'] }) });
  const problem = result.payload.data;

  result = await api(`/api/courses/${course.id}/solver`, { method: 'POST', body: JSON.stringify({ question: '(12 * 4 + 8) / 7' }) });
  assert.equal(result.payload.data.answer, '8');

  result = await api(`/api/courses/${course.id}/brainstorm/messages`, { method: 'POST', body: JSON.stringify({ content: 'Make an exam plan' }) });
  assert.equal(result.payload.data.length, 2);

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

  result = await api(`/api/courses/${course.id}`, { headers: { 'x-user-id': 'another-user' } });
  assert.equal(result.response.status, 404);
});

test('invalid input is rejected', async () => {
  const result = await api('/api/semesters', { method: 'POST', body: JSON.stringify({ name: '' }) });
  assert.equal(result.response.status, 422);
});
