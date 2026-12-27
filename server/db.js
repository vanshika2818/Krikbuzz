import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { databaseSchema } from './database-config.js';

export { databaseSchema };

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required. Configure PostgreSQL before starting Krikbuzz; JSON fallback is disabled.');
}

const globalForPrisma = globalThis;
const applyConnectionDefaults = (raw) => {
  const url = new URL(raw);
  if (!url.searchParams.has('connection_limit')) url.searchParams.set('connection_limit', process.env.DB_CONNECTION_LIMIT || '5');
  if (!url.searchParams.has('pool_timeout')) url.searchParams.set('pool_timeout', process.env.DB_POOL_TIMEOUT_SECONDS || '15');
  if (!url.searchParams.has('connect_timeout')) url.searchParams.set('connect_timeout', process.env.DB_CONNECT_TIMEOUT_SECONDS || '30');
  return url.toString();
};

export const prisma = globalForPrisma.__krikbuzzPrisma || new PrismaClient({
  datasources: { db: { url: applyConnectionDefaults(process.env.DATABASE_URL) } },
  log: ['warn'],
});

if (process.env.NODE_ENV !== 'production') globalForPrisma.__krikbuzzPrisma = prisma;

const transientCodes = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH']);
export function databaseErrorCode(error) {
  const candidates = [error?.code, error?.errorCode, error?.meta?.code, error?.cause?.code, error?.cause?.errorCode];
  return candidates.find((value) => typeof value === 'string' && transientCodes.has(value)) ||
    candidates.find((value) => typeof value === 'string' && /^[A-Z][A-Z0-9_]{2,40}$/.test(value)) ||
    (error?.name === 'PrismaClientInitializationError' ? 'CONNECTION_INIT' : 'UNKNOWN');
}
export function isTransientDatabaseError(error) {
  return [error?.code, error?.errorCode, error?.meta?.code, error?.cause?.code, error?.cause?.errorCode].some((code) => transientCodes.has(code)) ||
    error?.name === 'PrismaClientInitializationError';
}
export function logDatabaseFailure(event, error) {
  const typeErrorDiagnostic = error?.name === 'TypeError' ? String(error.message || 'Type error').slice(0, 160) : undefined;
  const stackLine = error?.name === 'TypeError' ? String(error.stack || '').split('\n').find((line) => line.trim().startsWith('at '))?.trim() : undefined;
  console.error(JSON.stringify({ level: 'error', event, code: databaseErrorCode(error), errorClass: typeof error?.name === 'string' ? error.name : 'Error', ...(typeErrorDiagnostic ? { diagnostic: typeErrorDiagnostic } : {}), ...(stackLine ? { source: stackLine.slice(0, 240) } : {}), retryable: isTransientDatabaseError(error) }));
}
export async function retryTransientDatabase(operation, { attempts = 3, baseDelayMs = 250, maxDelayMs = 2_000, random = Math.random, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await operation(); }
    catch (error) {
      if (!isTransientDatabaseError(error) || attempt + 1 >= attempts) throw error;
      const exponential = Math.min(maxDelayMs, baseDelayMs * (2 ** attempt));
      await sleep(Math.round(exponential * (0.75 + random() * 0.5)));
    }
  }
}
