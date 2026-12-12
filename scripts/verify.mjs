// Build verification: required files, JS syntax, secret scan. Runs as
// `npm run build` locally and on Netlify; fails the deploy on problems.
import fs from 'node:fs'; import path from 'node:path';
import { execFileSync } from 'node:child_process'; import { fileURLToPath } from 'node:url';
const DIR=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const required=['public/index.html','public/app.js','public/styles.css','public/favicon.svg',
 'lib/core.mjs','lib/store-pg.mjs','lib/memory-store.mjs','lib/schema.mjs','lib/db.mjs',
 'netlify/functions/api.mjs','netlify/functions/health.mjs','netlify.toml','package.json','README.md'];
let failed=false;
for(const f of required){ if(!fs.existsSync(path.join(DIR,f))){console.error('MISSING '+f);failed=true;} }
const mig=fs.readdirSync(path.join(DIR,'netlify/database/migrations')).filter(f=>f.endsWith('.sql'));
if(!mig.length){console.error('MISSING migration');failed=true;}
for(const f of ['lib/core.mjs','lib/store-pg.mjs','lib/memory-store.mjs','lib/schema.mjs','lib/db.mjs',
 'netlify/functions/api.mjs','netlify/functions/health.mjs','public/app.js']){
  try{execFileSync(process.execPath,['--check',path.join(DIR,f)]);}catch{console.error('SYNTAX ERROR '+f);failed=true;}
}
const skip=new Set(['node_modules','.netlify']);
function walk(dir){ for(const e of fs.readdirSync(dir,{withFileTypes:true})){ if(skip.has(e.name))continue;
  const full=path.join(dir,e.name);
  if(e.isDirectory()) walk(full);
  else if(/\.(mjs|js|json|toml|html|md|sql)$/.test(e.name)&&e.name!=='package-lock.json'){
    const text=fs.readFileSync(full,'utf8'); const rel=path.relative(DIR,full);
    if(/(ADMIN_PASSWORD|BREVO_API_KEY|ADMIN_CODE)\s*=\s*['"][^'"]{8,}['"]/.test(text)&&!full.endsWith('test.mjs')){console.error('POSSIBLE SECRET in '+rel);failed=true;}
    if(/postgres(ql)?:\/\/[^\s'"]+:[^\s'"]+@/.test(text)){console.error('POSSIBLE DB URL SECRET in '+rel);failed=true;}
    if(/xkeysib-[A-Za-z0-9]/.test(text)){console.error('POSSIBLE BREVO KEY in '+rel);failed=true;}
  }}}
walk(DIR);
const pkg=JSON.parse(fs.readFileSync(path.join(DIR,'package.json'),'utf8'));
for(const dep of ['@netlify/database','@netlify/blobs']) if(!pkg.dependencies?.[dep]){console.error(dep+' missing');failed=true;}
if(failed)process.exit(1);
console.log('verify: OK ('+mig.length+' migration(s), no secrets found)');
