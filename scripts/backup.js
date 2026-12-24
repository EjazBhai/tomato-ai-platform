import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT_DIR } from '../src/config.js';
import { getDb, listTeams } from '../src/db.js';

/**
 * Automated Snapshot Backup Script (with retention pruning)
 * Usage: npm run backup
 */
const backupDir = process.env.BACKUP_DIR || path.join(ROOT_DIR, 'data', 'backups');
const maxBackups = Math.max(1, Number(process.env.BACKUP_RETENTION_COUNT || 14));

fs.mkdirSync(backupDir, { recursive: true });
const db = getDb(config.dbPath);

const ts = new Date().toISOString().replace(/[:.]/g, '-');
const outFile = path.join(backupDir, `tomato-backup-${ts}.json`);

const snapshot = {
  created_at: new Date().toISOString(),
  counts: {
    teams: db.prepare('SELECT COUNT(*) AS c FROM teams').get().c,
    prompts: db.prepare('SELECT COUNT(*) AS c FROM prompts').get().c,
    eval_datasets: db.prepare('SELECT COUNT(*) AS c FROM eval_datasets').get().c,
    eval_runs: db.prepare('SELECT COUNT(*) AS c FROM eval_runs').get().c,
    traces: db.prepare('SELECT COUNT(*) AS c FROM traces').get().c,
  },
  teams: listTeams(db),
  prompts: db.prepare('SELECT * FROM prompts').all(),
  eval_datasets: db.prepare('SELECT * FROM eval_datasets').all(),
};

fs.writeFileSync(outFile, JSON.stringify(snapshot, null, 2), 'utf8');

// Retention cleanup: keep newest `maxBackups` files
const files = fs.readdirSync(backupDir)
  .filter((f) => f.startsWith('tomato-backup-') && f.endsWith('.json'))
  .sort();
while (files.length > maxBackups) {
  const oldest = files.shift();
  fs.unlinkSync(path.join(backupDir, oldest));
}

console.log(`✅ Backup saved: ${outFile} (teams=${snapshot.counts.teams}, traces=${snapshot.counts.traces}, retained=${files.length})`);
