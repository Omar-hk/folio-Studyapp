import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const mockPort = 39000 + Math.floor(Math.random() * 1000);
process.env.DATABASE_PATH = path.join(tmpdir(), `folio-ai-test-${randomUUID()}.sqlite`);
process.env.UPLOAD_DIR = path.join(tmpdir(), `folio-ai-upload-${randomUUID()}`);
process.env.AI_PROVIDER = 'auto';
process.env.GEMINI_API_KEY = 'test-gemini-key';
process.env.GEMINI_BASE_URL = `http://127.0.0.1:${mockPort}/gemini`;
process.env.GEMINI_MODEL = 'gemini-3.8-flash';
process.env.AI_API_KEY = 'test-openai-key';
process.env.AI_API_URL = `http://127.0.0.1:${mockPort}/openai/v1`;
process.env.AI_MODEL = 'gpt-4o-mini';
process.env.AI_TIMEOUT_MS = '500';
process.env.FOLIO_ACCESS_TOKEN = 'super-secret-passcode-123';

const { createServer } = await import('../src/server.js');

let server;
let base;
let mockAI;
let geminiMode = 'success';
const recorded = [];

test.before(async () => {
  mockAI = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    recorded.push({ url: req.url, headers: req.headers, body });

    if (req.url.startsWith('/gemini/v1beta/interactions')) {
      if (geminiMode === 'error') {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'int_1',
        status: 'completed',
        model: 'gemini-3.8-flash',
        steps: [{
          type: 'model_output',
          content: [{ type: 'text', text: 'ANSWER: 3x^2\nSTEPS:\n1. Apply the power rule d/dx(x^n) = n*x^(n-1).\n2. Substitute n = 3 to get 3x^2.' }]
        }]
      }));
      return;
    }

    if (req.url.startsWith('/openai/v1/chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: 'ANSWER: x = 2 or x = -2\nSTEPS:\n1. Factor x^2 - 4 = (x - 2)(x + 2).\n2. Set each factor to zero.'
          }
        }]
      }));
      return;
    }

    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => mockAI.listen(mockPort, '127.0.0.1', resolve));

  server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  await new Promise(resolve => mockAI.close(resolve));
});

test('access gate protects API while leaving health check public', async () => {
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.aiConfigured, true);

  const denied = await fetch(`${base}/api/workspace`);
  assert.equal(denied.status, 401);

  const badLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'wrong-passcode' })
  });
  assert.equal(badLogin.status, 401);

  const goodLogin = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'super-secret-passcode-123' })
  });
  assert.equal(goodLogin.status, 200);
  const cookie = goodLogin.headers.get('set-cookie');
  assert.match(cookie, /folio_session=/);
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);

  const allowed = await fetch(`${base}/api/workspace`, { headers: { cookie: cookie.split(';')[0] } });
  assert.equal(allowed.status, 200);

  const status = await fetch(`${base}/api/integrations/ai`, { headers: { authorization: 'Bearer super-secret-passcode-123' } });
  assert.equal(status.status, 200);
  const statusJson = (await status.json()).data;
  assert.equal(statusJson.configured, true);
  assert.equal(statusJson.activeProvider, 'gemini');
  assert.equal(statusJson.model, 'gemini-3.8-flash');
  assert.equal(JSON.stringify(statusJson).includes('test-gemini-key'), false);
  assert.equal(JSON.stringify(statusJson).includes('test-openai-key'), false);

  const logout = await fetch(`${base}/api/auth/logout`, { method: 'POST' });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);
});

test('solver uses Gemini first, falls back to OpenAI-compatible on error, and avoids problem hijacking', async () => {
  const headers = { 'content-type': 'application/json', authorization: 'Bearer super-secret-passcode-123', 'x-user-id': 'ai-tester' };
  let res = await fetch(`${base}/api/semesters`, { method: 'POST', headers, body: JSON.stringify({ name: 'AI Term' }) });
  const sem = (await res.json()).data;
  res = await fetch(`${base}/api/courses`, { method: 'POST', headers, body: JSON.stringify({ semesterId: sem.id, code: '101', name: 'Calculus' }) });
  const course = (await res.json()).data;

  // Add a problem containing common words like "find" and "equation"
  await fetch(`${base}/api/courses/${course.id}/problems`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'Unique root equation', prompt: 'Find the unique root of x^5 + x - 1 = 0', answer: 'One root', steps: ['Use IVT.'] })
  });

  // Must hit Gemini, NOT the unrelated saved problem!
  geminiMode = 'success';
  res = await fetch(`${base}/api/courses/${course.id}/solver`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ question: 'Find the derivative of x^3' })
  });
  const geminiResult = (await res.json()).data;
  assert.equal(geminiResult.provider, 'gemini');
  assert.equal(geminiResult.answer, '3x^2');
  assert.equal(geminiResult.steps.length, 2);
  const lastGemini = recorded.findLast(r => r.url.startsWith('/gemini/'));
  assert.equal(lastGemini.headers['x-goog-api-key'], 'test-gemini-key');
  assert.equal(lastGemini.body.store, false);

  // When Gemini fails, falls back seamlessly to OpenAI-compatible provider!
  geminiMode = 'error';
  res = await fetch(`${base}/api/courses/${course.id}/solver`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ question: 'Solve the quadratic equation x^2 - 4 = 0' })
  });
  const openaiResult = (await res.json()).data;
  assert.equal(openaiResult.provider, 'openai');
  assert.equal(openaiResult.answer, 'x = 2 or x = -2');
  const lastOpenAI = recorded.findLast(r => r.url.startsWith('/openai/'));
  assert.equal(lastOpenAI.headers.authorization, 'Bearer test-openai-key');
  geminiMode = 'success';

  // Exact placeholder expression from UI works directly via local parser!
  res = await fetch(`${base}/api/courses/${course.id}/solver`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ question: 'sqrt(144) + 3^2' })
  });
  const mathResult = (await res.json()).data;
  assert.equal(mathResult.kind, 'Exact calculation');
  assert.equal(mathResult.answer, '21');

  // Brainstorm uses Gemini too!
  res = await fetch(`${base}/api/courses/${course.id}/brainstorm/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ content: 'Explain derivatives simply' })
  });
  const bsPayload = await res.json();
  assert.equal(bsPayload.provider, 'gemini');
  assert.equal(bsPayload.data.length, 2);
});

test('HTML serves CSP without unsafe-eval and inline script has valid syntax and no eval/Function', async () => {
  const response = await fetch(`${base}/`);
  assert.equal(response.status, 200);
  const csp = response.headers.get('content-security-policy');
  assert.ok(csp, 'Expected Content-Security-Policy header');
  assert.equal(csp.includes('unsafe-eval'), false);

  const html = await readFile(path.resolve('index.html'), 'utf8');
  const match = /<script>([\s\S]*)<\/script>/i.exec(html);
  assert.ok(match, 'Expected inline script block');
  assert.doesNotThrow(() => new vm.Script(match[1], { filename: 'index.html' }));
  assert.equal(/\bFunction\s*\(/.test(match[1]), false, 'index.html must not use Function()');
  assert.equal(/\beval\s*\(/.test(match[1]), false, 'index.html must not use eval()');
});
