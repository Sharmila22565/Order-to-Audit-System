import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import path from 'node:path';
import { authenticate, jwtSecret, requireRole } from './auth';
import { db } from './db/database';
import { operations } from './api/operations';

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.resolve(process.cwd(), 'public')));

app.get('/api/health', (_request, response) => {
  response.json({ status: 'ok' });
});

const loginSchema = z.object({
  username: z.string().trim().min(1),
  password: z.string().min(1),
});

const registerSchema = z.object({
  name: z.string().trim().min(2),
  email: z.string().trim().email(),
  password: z.string().min(8),
  role: z.enum([
    'SALESMAN',
    'FACTORY_ADMIN',
    'PRODUCTION_SUPERVISOR',
    'ACCOUNTANT_AUDITOR',
    'OWNER',
  ]),
});

app.post('/api/auth/register', (request, response) => {
  const parsed = registerSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Enter a name, valid email, password of at least 8 characters, and role' });
    return;
  }

  const email = parsed.data.email.toLowerCase();
  const existing = db.prepare('SELECT id FROM users WHERE lower(username) = ?').get(email);
  if (existing) {
    response.status(409).json({ error: 'This email already has an account' });
    return;
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const inserted = db.prepare(`
      INSERT INTO users (name, username, password_hash)
      VALUES (?, ?, ?)
    `).run(parsed.data.name, email, bcrypt.hashSync(parsed.data.password, 12));
    const userId = Number(inserted.lastInsertRowid);
    const role = db.prepare('SELECT id FROM roles WHERE name = ?').get(parsed.data.role) as
      | { id: number }
      | undefined;
    if (!role) throw new Error('Selected role is unavailable');

    db.prepare('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)').run(userId, role.id);

    if (parsed.data.role === 'SALESMAN') {
      const salesmanCode = `SALES-${String(userId).padStart(3, '0')}`;
      db.prepare(`
        INSERT INTO salesmen (code, name, user_id)
        VALUES (?, ?, ?)
      `).run(salesmanCode, parsed.data.name, userId);
    }

    db.exec('COMMIT');
    response.status(201).json({ created: true, email });
  } catch (error) {
    db.exec('ROLLBACK');
    const message = error instanceof Error ? error.message : 'Could not create account';
    response.status(400).json({ error: message });
  }
});

app.post('/api/auth/login', (request, response) => {
  const parsed = loginSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Username and password are required' });
    return;
  }

  const user = db.prepare(`
    SELECT id, name, username, password_hash, active
    FROM users
    WHERE username = ?
  `).get(parsed.data.username) as
    | { id: number; name: string; username: string; password_hash: string; active: number }
    | undefined;

  if (!user || !user.active || !bcrypt.compareSync(parsed.data.password, user.password_hash)) {
    response.status(401).json({ error: 'Invalid username or password' });
    return;
  }

  const roles = db.prepare(`
    SELECT r.name
    FROM roles r
    JOIN user_roles ur ON ur.role_id = r.id
    WHERE ur.user_id = ?
  `).all(user.id).map((row) => (row as { name: string }).name);

  const token = jwt.sign({ sub: user.id }, jwtSecret(), {
    expiresIn: '12h',
  });

  response.json({
    token,
    user: {
      id: user.id,
      name: user.name,
      username: user.username,
      roles,
    },
  });
});

app.get('/api/auth/me', authenticate, (request, response) => {
  response.json({ user: request.user });
});

app.get('/api/auth/owner-check', authenticate, requireRole('OWNER'), (_request, response) => {
  response.json({ allowed: true });
});

app.use('/api', operations);

const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => {
  console.log(`Order-to-Audit API listening on http://localhost:${port}`);
});
