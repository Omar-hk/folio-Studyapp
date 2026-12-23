import path from 'node:path';
import process from 'node:process';
import os from 'node:os';

function positiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'Folio'));

export const config = Object.freeze({
  host: process.env.HOST || '127.0.0.1',
  port: positiveInt(process.env.PORT, 3000),
  dbPath: path.resolve(process.env.DATABASE_PATH || path.join(dataDir, 'folio.sqlite')),
  uploadDir: path.resolve(process.env.UPLOAD_DIR || path.join(dataDir, 'uploads')),
  maxUploadBytes: positiveInt(process.env.MAX_UPLOAD_BYTES, 20 * 1024 * 1024),
  corsOrigin: process.env.CORS_ORIGIN || `http://127.0.0.1:${process.env.PORT || 3000}`
});
