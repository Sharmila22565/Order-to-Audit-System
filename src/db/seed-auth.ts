import bcrypt from 'bcryptjs';
import { db } from './database';

const roles = [
  ['SALESMAN', 'Field salesman'],
  ['FACTORY_ADMIN', 'Factory and billing administrator'],
  ['PRODUCTION_SUPERVISOR', 'Production and warehouse supervisor'],
  ['ACCOUNTANT_AUDITOR', 'Read-only accounting and audit access'],
  ['OWNER', 'Owner dashboard access'],
] as const;

const users = [
  ['Salesman A', 'salesman-a', 'Salesman@123', 'SALESMAN'],
  ['Salesman B', 'salesman-b', 'Salesman@123', 'SALESMAN'],
  ['Factory Admin', 'admin', 'Admin@123', 'FACTORY_ADMIN'],
  ['Production Supervisor', 'production', 'Production@123', 'PRODUCTION_SUPERVISOR'],
  ['Accountant Auditor', 'auditor', 'Auditor@123', 'ACCOUNTANT_AUDITOR'],
  ['Owner', 'owner', 'Owner@123', 'OWNER'],
] as const;

db.exec('BEGIN');
try {
  for (const [name, description] of roles) {
    db.prepare('INSERT OR IGNORE INTO roles (name, description) VALUES (?, ?)').run(name, description);
  }

  for (const [name, username, password, roleName] of users) {
    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as
      | { id: number }
      | undefined;
    let userId = existing?.id;

    if (!userId) {
      const result = db.prepare(`
        INSERT INTO users (name, username, password_hash)
        VALUES (?, ?, ?)
      `).run(name, username, bcrypt.hashSync(password, 12));
      userId = Number(result.lastInsertRowid);
    }

    const role = db.prepare('SELECT id FROM roles WHERE name = ?').get(roleName) as { id: number };
    db.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)').run(userId, role.id);
  }
  db.exec('COMMIT');
  console.log('Authentication seed complete');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}
