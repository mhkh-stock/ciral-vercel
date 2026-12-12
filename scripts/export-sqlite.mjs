// Read-only SQLite -> JSON export for migration to Netlify Postgres.
// Usage: node scripts/export-sqlite.mjs <db-file> <out.json>
// Password hashes/salts/codes and sessions are EXCLUDED by default.
// The output contains customer contact details — store it privately,
// never in a public repo or chat. This script never writes to the DB.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const [dbPath,outPath]=process.argv.slice(2);
if(!dbPath||!outPath){console.error('usage: node scripts/export-sqlite.mjs <db-file> <out.json>');process.exit(1);}
const db=new DatabaseSync(dbPath,{readOnly:true});
const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r=>r.name);
const SECRET_COLS=new Set(['password_hash','salt','verification_code_hash','login_code_hash','token_hash','csrf_token']);
const SKIP_TABLES=new Set(['sessions','admin_sessions','user_sessions','throttle_events']);
const out={app:'ciral',exported_at:new Date().toISOString(),
  note:'Secrets/sessions excluded. Accounts return without passwords.'};
for(const t of tables){
  if(SKIP_TABLES.has(t)) continue;
  const cols=db.prepare(`PRAGMA table_info(${t})`).all().map(c=>c.name).filter(c=>!SECRET_COLS.has(c));
  out[t]=db.prepare(`SELECT ${cols.join(',')} FROM ${t}`).all();
}
db.close();
fs.writeFileSync(outPath,JSON.stringify(out,null,2));
console.log('Export written to '+outPath+' tables: '+Object.keys(out).filter(k=>Array.isArray(out[k])).join(', '));
