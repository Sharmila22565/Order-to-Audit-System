import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const databasePath = process.env.DATABASE_PATH ?? path.resolve('data/order-to-audit.db');
fs.mkdirSync(path.dirname(databasePath), { recursive: true });

export const db = new DatabaseSync(databasePath);
db.exec('PRAGMA foreign_keys = ON');
db.exec('PRAGMA busy_timeout = 5000');
const journalMode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
if (journalMode.journal_mode.toLowerCase() !== 'wal') {
  db.exec('PRAGMA journal_mode = WAL');
}
