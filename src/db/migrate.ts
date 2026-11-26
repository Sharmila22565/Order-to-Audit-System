import fs from 'node:fs';
import path from 'node:path';
import { db } from './database';

const migrationsDirectory = path.resolve(__dirname, 'migrations');
const files = fs.readdirSync(migrationsDirectory).filter((file) => file.endsWith('.sql')).sort();

db.exec(`
  CREATE TABLE IF NOT EXISTS migrations (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

try {
  db.exec('BEGIN');
  for (const file of files) {
    const applied = db.prepare('SELECT 1 FROM migrations WHERE name = ?').get(file);
    if (applied) continue;

    db.exec(fs.readFileSync(path.join(migrationsDirectory, file), 'utf8'));
    db.prepare('INSERT INTO migrations (name) VALUES (?)').run(file);
    console.log(`Applied ${file}`);
  }
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
} finally {
  db.close();
}
