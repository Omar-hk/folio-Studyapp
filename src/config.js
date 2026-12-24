import path from 'node:path';
import process from 'node:process';
import os from 'node:os';

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function optionalUrl(value, label) {
  if (!value) return null;
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error(`${label} must be a valid URL`); }
  if (parsed.username || parsed.password || !['http:', 'https:'].includes(parsed.protocol)) throw new Error(`${label} must be an HTTP(S) URL without credentials`);
  const loopback = new Set(['127.0.0.1', 'localhost', '[::1]']);
  if (parsed.protocol === 'http:' && !loopback.has(parsed.hostname.toLowerCase())) throw new Error(`${label} may use HTTP only for a loopback address`);
  parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  return parsed.toString().replace(/\/$/, '');
}

const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Folio'));

export const config = Object.freeze({
  host: process.env.HOST || '127.0.0.1',
  port: positiveInt(process.env.PORT, 3000),
  dbPath: path.resolve(process.env.DATABASE_PATH || path.join(dataDir, 'folio.sqlite')),
  uploadDir: path.resolve(process.env.UPLOAD_DIR || path.join(dataDir, 'uploads')),
  maxUploadBytes: positiveInt(process.env.MAX_UPLOAD_BYTES, 20 * 1024 * 1024),
  corsOrigin: process.env.CORS_ORIGIN || `http://127.0.0.1:${process.env.PORT || 3000}`,
  instinct: Object.freeze({
    enabled: process.env.INSTINCT_FOLIO_ENABLED === 'true',
    baseUrl: optionalUrl(process.env.INSTINCT_FOLIO_URL, 'INSTINCT_FOLIO_URL'),
    token: process.env.INSTINCT_FOLIO_TOKEN?.trim() || null,
    timeoutMs: Math.min(25_000, positiveInt(process.env.INSTINCT_FOLIO_TIMEOUT_MS, 18_000))
  })
});
