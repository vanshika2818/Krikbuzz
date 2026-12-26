import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { ensureDemo } from '../server/demo-seed.js';

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required to seed the demo match.');
const prisma = new PrismaClient();
try {
  const match = await ensureDemo(prisma);
  console.log(`Seeded demo match ${match.id} at cycle ${match.currentCycle}, sequence ${match.currentSequence}.`);
} finally {
  await prisma.$disconnect();
}
