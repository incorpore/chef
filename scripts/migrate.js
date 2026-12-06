'use strict';
/**
 * Migrações do banco.
 *   node scripts/migrate.js status          → lista as migrações e quando foram aplicadas
 *   node scripts/migrate.js up              → aplica as que faltam (o servidor já faz isso ao iniciar)
 *   node scripts/migrate.js down <id>       → desfaz UMA migração (só as estruturas dela; receitas e fotos nunca são tocadas)
 * No Docker: sudo docker exec -it chef node scripts/migrate.js status
 */
const { DatabaseSync } = require('node:sqlite');
const config = require('../src/config');
const m = require('../src/migrations');

const [cmd = 'status', id] = process.argv.slice(2);
const d = new DatabaseSync(config.dbFile);
d.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
if (cmd === 'down') {
  if (!id) { console.error('Informe o id: node scripts/migrate.js down <id>'); process.exit(1); }
  m.down(d, id);
  console.log(`Migração ${id} desfeita. Para aplicar de novo: node scripts/migrate.js up`);
} else if (cmd === 'up') {
  m.up(d);
  console.log('Migrações aplicadas.');
}
for (const s of m.status(d)) console.log(`${s.applied_at ? '✅' : '⏳'} ${s.id} — ${s.description}${s.applied_at ? ` (aplicada em ${s.applied_at} UTC)` : ''}`);
d.close();
