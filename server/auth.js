import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

export const AUTH_TOKEN_TTL_SECONDS = 15 * 60;
export const AUTH_TOKEN_ISSUER = 'krikbuzz-live';
export const AUTH_TOKEN_AUDIENCE = 'krikbuzz-api';

export function signAuthToken({ userId, sessionId, secret }) {
  return jwt.sign({ sid: sessionId }, secret, {
    algorithm: 'HS256',
    subject: userId,
    issuer: AUTH_TOKEN_ISSUER,
    audience: AUTH_TOKEN_AUDIENCE,
    expiresIn: AUTH_TOKEN_TTL_SECONDS,
  });
}

export async function createAuthSession(prisma, userId, secret) {
  const sessionId = randomUUID();
  const expiresAt = new Date(Date.now() + AUTH_TOKEN_TTL_SECONDS * 1000);
  await prisma.authSession.create({ data: { id: sessionId, userId, expiresAt } });
  return { token: signAuthToken({ userId, sessionId, secret }), sessionId, expiresAt };
}

export function createAuthMiddleware(prisma, secret) {
  return async (req, res, next) => {
    const header = req.get('authorization') || '';
    const match = /^Bearer ([^\s]+)$/i.exec(header);
    if (!match) return res.status(401).json({ error: 'Authentication required.' });

    let claims;
    try {
      claims = jwt.verify(match[1], secret, {
        algorithms: ['HS256'],
        issuer: AUTH_TOKEN_ISSUER,
        audience: AUTH_TOKEN_AUDIENCE,
      });
    } catch {
      return res.status(401).json({ error: 'Session is invalid or expired. Please sign in again.' });
    }
    if (typeof claims !== 'object' || typeof claims.sub !== 'string' || typeof claims.sid !== 'string') {
      return res.status(401).json({ error: 'Session is invalid or expired. Please sign in again.' });
    }

    try {
      const session = await prisma.authSession.findUnique({
        where: { id: claims.sid },
        include: { user: { select: { id: true, name: true, email: true, role: true } } },
      });
      if (!session || session.userId !== claims.sub || session.revokedAt || session.expiresAt <= new Date()) {
        return res.status(401).json({ error: 'Session is invalid or expired. Please sign in again.' });
      }
      req.authSessionId = session.id;
      req.user = {
        id: session.user.id,
        name: session.user.name,
        email: session.user.email,
        role: session.user.role.toLowerCase(),
      };
      next();
    } catch (error) {
      console.error('Authentication session lookup failed:', error?.code || error?.name || 'database error');
      res.status(503).json({ error: 'Authentication is temporarily unavailable.' });
    }
  };
}

export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required.' });
    if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'Admin access required.' });
    next();
  };
}
