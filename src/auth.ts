import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { db } from './db/database';

export type RoleName =
  | 'SALESMAN'
  | 'FACTORY_ADMIN'
  | 'PRODUCTION_SUPERVISOR'
  | 'ACCOUNTANT_AUDITOR'
  | 'OWNER';

export interface AuthenticatedUser {
  id: number;
  name: string;
  username: string;
  roles: RoleName[];
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthenticatedUser;
    }
  }
}

export function jwtSecret(): string {
  return process.env.JWT_SECRET ?? 'development-only-change-me';
}

export function authenticate(request: Request, response: Response, next: NextFunction): void {
  const header = request.header('authorization');
  if (!header?.startsWith('Bearer ')) {
    response.status(401).json({ error: 'Authorization bearer token is required' });
    return;
  }

  try {
    const verified = jwt.verify(header.slice(7), jwtSecret());
    if (typeof verified === 'string' || typeof verified.sub !== 'number') {
      response.status(401).json({ error: 'Invalid token payload' });
      return;
    }
    const payload = { sub: verified.sub };
    const user = db.prepare(`
      SELECT id, name, username, active
      FROM users
      WHERE id = ?
    `).get(payload.sub) as
      | { id: number; name: string; username: string; active: number }
      | undefined;

    if (!user || !user.active) {
      response.status(401).json({ error: 'User account is inactive or unknown' });
      return;
    }

    const roles = db.prepare(`
      SELECT r.name
      FROM roles r
      JOIN user_roles ur ON ur.role_id = r.id
      WHERE ur.user_id = ?
    `).all(user.id).map((row) => (row as { name: RoleName }).name);

    request.user = {
      id: user.id,
      name: user.name,
      username: user.username,
      roles,
    };
    next();
  } catch {
    response.status(401).json({ error: 'Invalid or expired token' });
  }
}

export function requireRole(...allowedRoles: RoleName[]) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (!request.user) {
      response.status(401).json({ error: 'Authentication required' });
      return;
    }

    if (!allowedRoles.some((role) => request.user?.roles.includes(role))) {
      response.status(403).json({ error: 'Insufficient role permission' });
      return;
    }
    next();
  };
}
