import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is required. Configure PostgreSQL before starting Krikbuzz; JSON fallback is disabled.');
}

const globalForPrisma = globalThis;
export const prisma = globalForPrisma.__krikbuzzPrisma || new PrismaClient({
  log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
});

if (process.env.NODE_ENV !== 'production') globalForPrisma.__krikbuzzPrisma = prisma;
