// Build-time verification for Vercel (Ciral): required files,
// Vercel config, package scripts, JS syntax, migrations, no secrets,
// secret scan. Runs as `npm run build` - the Vercel build command,
// so no build-command override is needed. Binary public assets
// (public/bg.jpg, public/favicon.ico) are uploaded separately and are
// intentionally NOT required here.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const required = [
  'public/index.html',
  'public/app.js',
  'public/styles.css',
  'public/favicon.svg',
  'public/admin.html',
  'public/admin.js',
  'public/customer.html',
  'public/customer.js',
  'public/manager.html',
  'public/manager.js',
  'public/contact.html',
  'public/info.html',
  'public/update.js',
  'public/version.json',
  'lib/core.mjs',
  'lib/store-pg.mjs',
  'lib/memory-store.mjs',
  'lib/schema.mjs',
  'lib/db.mjs',
  'api/index.mjs',
  'lib/schema-sql.mjs',
  'scripts/gen-schema-sql.mjs',
  'vercel.json',
  'package.json',
  'README.md',
  'scripts/verify.mjs',
  'scripts/migrate.mjs',
  'test.mjs',
];
let failed = false;
for (const f of required) {
  if (!fs.existsSync(path.join(DIR, f))) { console.error('MISSING ' + f); failed = true; }
}

// Vercel Function adapter: must exist and export the Node req/res handler
// wired to the app's web-standard core handler.
const adapterPath = path.join(DIR, 'api/index.mjs');
if (fs.existsSync(adapterPath)) {
  const adapter = fs.readFileSync(adapterPath, 'utf8');
  for (const needle of ['createHandler', 'export default']) {
    if (!adapter.includes(needle)) {
      console.error('API ADAPTER BROKEN: api/index.mjs missing ' + needle); failed = true;
    }
  }
}

// Database migrations live in db/migrations/ (applied to Neon Postgres).
let migrations = [];
const migDir = path.join(DIR, 'db/migrations');
if (!fs.existsSync(migDir)) { console.error('MISSING db/migrations/'); failed = true; }
else {
  migrations = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql'));
  if (!migrations.length) { console.error('MISSING database migration in db/migrations/'); failed = true; }
}

// vercel.json must be valid JSON with the Function, health rewrite and
// security headers this app relies on.
try {
  const vc = JSON.parse(fs.readFileSync(path.join(DIR, 'vercel.json'), 'utf8'));
  const fn = vc.functions && vc.functions['api/index.mjs'];
  if (!fn || !(fn.maxDuration > 0)) {
    console.error('vercel.json: functions["api/index.mjs"].maxDuration missing'); failed = true;
  }
  if (!Array.isArray(vc.regions) || !vc.regions.length) {
    console.error('vercel.json: regions missing'); failed = true;
  }
  const health = (vc.rewrites || []).some(
    (r) => r.source === '/health' && r.destination === '/api/health');
  if (!health) { console.error('vercel.json: /health -> /api/health rewrite missing'); failed = true; }
  const apiRewrite = (vc.rewrites || []).some(
    (r) => r.source === '/api/(.*)' && r.destination === '/api/index');
  if (!apiRewrite) { console.error('vercel.json: /api/(.*) -> /api/index rewrite missing (multi-segment API routes would 404)'); failed = true; }
  const headerKeys = (vc.headers || []).flatMap((h) => (h.headers || []).map((x) => x.key));
  for (const key of ['X-Content-Type-Options', 'X-Frame-Options', 'Referrer-Policy']) {
    if (!headerKeys.includes(key)) { console.error('vercel.json: security header missing: ' + key); failed = true; }
  }
} catch (e) {
  console.error('vercel.json INVALID: ' + e.message); failed = true;
}

// package.json: ESM, build runs this verifier, test runs the suite, and
// the Postgres driver the Function needs at runtime is a dependency.
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(DIR, 'package.json'), 'utf8'));
  if (pkg.type !== 'module') { console.error('package.json: "type" must be "module"'); failed = true; }
  if (!pkg.scripts || pkg.scripts.build !== 'node scripts/verify.mjs') {
    console.error('package.json: scripts.build must be "node scripts/verify.mjs"'); failed = true;
  }
  if (!pkg.scripts || pkg.scripts.test !== 'node test.mjs') {
    console.error('package.json: scripts.test must be "node test.mjs"'); failed = true;
  }
  if (!pkg.dependencies || !pkg.dependencies.pg) {
    console.error('package.json: pg dependency missing - Function cannot reach Postgres'); failed = true;
  }
  if (!pkg.engines || !pkg.engines.node) {
    console.error('package.json: engines.node missing'); failed = true;
  }
} catch (e) {
  console.error('package.json INVALID: ' + e.message); failed = true;
}

// Version must agree across version.json, update.js and package.json.
try {
  const vj = JSON.parse(fs.readFileSync(path.join(DIR, 'public/version.json'), 'utf8'));
  const pkgV = JSON.parse(fs.readFileSync(path.join(DIR, 'package.json'), 'utf8')).version;
  const upd = fs.readFileSync(path.join(DIR, 'public/update.js'), 'utf8');
  const m = /APP_VERSION\s*=\s*"([^"]+)"/.exec(upd);
  if (!vj.version || vj.version !== pkgV || !m || m[1] !== vj.version) {
    console.error('VERSION MISMATCH version.json=' + vj.version + ' package.json=' + pkgV + ' update.js=' + (m && m[1]));
    failed = true;
  }
  // Original frontend markers: every page loads update.js + favicon.
  for (const page of ['index.html','admin.html','customer.html','manager.html','contact.html','info.html']) {
    const html = fs.readFileSync(path.join(DIR, 'public', page), 'utf8');
    if (!html.includes('update.js') || !html.includes('favicon.svg')) {
      console.error('public/' + page + ': update.js/favicon missing'); failed = true;
    }
  }
} catch (e) { console.error('version check failed: ' + e.message); failed = true; }

function walk(dir, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.vercel' || e.name === '.git') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}
const files = walk(DIR, []);

// No database file anywhere in the tree; JS syntax clean everywhere.
for (const f of files) {
  if (/\.sqlite(-wal|-shm)?$/.test(f)) {
    console.error('DATABASE FILE IN TREE: ' + path.relative(DIR, f)); failed = true;
  }
}
for (const f of files.filter((x) => /\.(mjs|js)$/.test(x))) {
  try { execFileSync(process.execPath, ['--check', f]); }
  catch { console.error('SYNTAX ERROR ' + path.relative(DIR, f)); failed = true; }
}

// Secret scan: assigned secret values / connection strings.
for (const f of files.filter((x) => /\.(mjs|js|json|html|md|sql)$/.test(x)
  && !x.endsWith('package-lock.json'))) {
  const text = fs.readFileSync(f, 'utf8');
  const rel = path.relative(DIR, f);
  if (/(ADMIN_PASSWORD|BREVO_API_KEY|ADMIN_CODE)\s*=\s*['"][^'"]{8,}['"]/.test(text) && !f.endsWith('test.mjs')) {
    console.error('POSSIBLE SECRET (env assignment) in ' + rel); failed = true;
  }
  if (/postgres(ql)?:\/\/[^\s'"]+:[^\s'"]+@/.test(text)) {
    console.error('POSSIBLE SECRET (DB connection string) in ' + rel); failed = true;
  }
  if (/xkeysib-[A-Za-z0-9]/.test(text)) {
    console.error('POSSIBLE BREVO KEY in ' + rel); failed = true;
  }
}

// Auto-migrate SQL must stay idempotent (runs on every cold start).
try {
  const schemaSql = fs.readFileSync(path.join(DIR, 'lib/schema-sql.mjs'), 'utf8');
  if (/CREATE TABLE (?!IF NOT EXISTS)/.test(schemaSql) || /CREATE (UNIQUE )?INDEX (?!IF NOT EXISTS)/.test(schemaSql)) {
    console.error('lib/schema-sql.mjs: non-idempotent DDL (regenerate with scripts/gen-schema-sql.mjs)'); failed = true;
  }
  const dbJs = fs.readFileSync(path.join(DIR, 'lib/db.mjs'), 'utf8');
  if (!dbJs.includes('ensureSchema') || !dbJs.includes('_schema_seed')) {
    console.error('lib/db.mjs: auto-migrate ensureSchema/_schema_seed missing'); failed = true;
  }
} catch (e) { console.error('schema-sql check failed: ' + e.message); failed = true; }

if (failed) process.exit(1);
console.log('verify: OK (' + migrations.length + ' migration(s), no secrets found)');
