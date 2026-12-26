import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { prisma } from '../server/db.js';

const name = typeof process.env.ADMIN_NAME === 'string' ? process.env.ADMIN_NAME.trim() : '';
const email = typeof process.env.ADMIN_EMAIL === 'string' ? process.env.ADMIN_EMAIL.trim().toLowerCase() : '';
const password = process.env.ADMIN_PASSWORD;
const validEmail = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

try {
  if (!name || name.length > 40 || !validEmail.test(email)) {
    throw new Error('Set ADMIN_NAME (1–40 characters) and a valid ADMIN_EMAIL in the local environment.');
  }
  if (typeof password !== 'string' || password.length < 16 || Buffer.byteLength(password, 'utf8') > 72) {
    throw new Error('Set ADMIN_PASSWORD to at least 16 characters and at most 72 UTF-8 bytes.');
  }

  const existing = await prisma.user.findUnique({ where: { email }, select: { id: true, role: true } });
  if (existing) throw new Error('That email already belongs to an account. No account was changed.');

  const passwordHash = await bcrypt.hash(password, 12);
  await prisma.user.create({ data: { name, email, passwordHash, role: 'ADMIN' } });
  console.log('Admin account provisioned. Sign in through the normal login endpoint.');
} catch (error) {
  console.error(error?.code === 'P2002' ? 'That email already belongs to an account. No account was changed.' : error.message || 'Admin provisioning failed.');
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
