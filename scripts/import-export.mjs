// JSON export -> Postgres import SQL (no DB connection, no secrets).
// Usage: node scripts/import-export.mjs <export.json> <import.sql>
// Review the SQL, then run it against the Netlify Database (preview branch
// first) with your Postgres client. IDs are preserved and sequences reset.
// Users import WITHOUT passwords: owner from env, managers re-created by
// admin, customers re-register / admin re-creates. Rows whose columns do
// not exist in the new schema are skipped column-wise and reported.
import fs from 'node:fs';
import { TABLES } from '../lib/schema.mjs';
const [inPath,outPath]=process.argv.slice(2);
if(!inPath||!outPath){console.error('usage: node scripts/import-export.mjs <export.json> <import.sql>');process.exit(1);}
const data=JSON.parse(fs.readFileSync(inPath,'utf8'));
// Old SQLite column names -> new Postgres names.
const RENAME={price:'price_pkr',total:'total_pkr',discount:'discount_pkr',deal_price:'deal_price_pkr',
  proof_mimetype:null,file_mimetype:null,photo_url:null,flag_reasons:null,admin_reply:null,
  image_emoji:null,is_demo:'is_demo'};
const lit=(v)=>v===null||v===undefined?'NULL'
  :typeof v==='number'?(Number.isFinite(v)?String(v):'NULL')
  :typeof v==='boolean'?(v?'1':'0')
  :"'"+String(v).replace(/'/g,"''")+"'";
const lines=['-- ciral import generated '+new Date().toISOString(),
  '-- Run on a PREVIEW branch first. Wrapped in a transaction.',
  'BEGIN;'];
let skippedCols=new Set(),rowCount=0;
// FK-safe order: users first, then the rest as listed in schema.
for(const table of Object.keys(TABLES)){
  const rows=data[table]; if(!Array.isArray(rows)||!rows.length) continue;
  for(const row of rows){
    const cols=[],vals=[];
    for(const [k,v] of Object.entries(row)){
      const nk=k in RENAME?RENAME[k]:k;
      if(!nk||!TABLES[table].includes(nk)){skippedCols.add(table+'.'+k);continue;}
      if(table==='users'&&['password_hash','salt'].includes(nk)) continue;
      cols.push(nk);vals.push(lit(v));
    }
    if(table==='users'){
      // Imported accounts get an unusable random-looking hash marker;
      // they must be re-created/reset before sign-in (see README).
      if(!cols.includes('password_hash')){cols.push('password_hash');vals.push(lit('IMPORTED_NO_PASSWORD'));}
      if(!cols.includes('salt')){cols.push('salt');vals.push(lit('IMPORTED'));}
      if(data.app==='ciral'&&row.role==='owner'){const i=cols.indexOf('role');if(i>=0)vals[i]=lit('admin');}
    }
    if(!cols.length) continue;
    lines.push(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${vals.join(',')}) ON CONFLICT (id) DO NOTHING;`);
    rowCount++;
  }
  lines.push(`SELECT setval(pg_get_serial_sequence('${table}','id'), COALESCE((SELECT MAX(id) FROM ${table}),1));`);
}
lines.push('COMMIT;');
fs.writeFileSync(outPath,lines.join('\n')+'\n');
console.log(`Import SQL written to ${outPath}: ${rowCount} rows.`);
if(skippedCols.size)console.log('Skipped unknown columns: '+[...skippedCols].join(', '));
