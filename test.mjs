// Ciral Netlify tests: handler flows (memory store) + migration/Postgres
// store on pg-mem + export/import scripts on a synthetic fixture.
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHandler, isPhonePK } from './lib/core.mjs';
import { createPgStore } from './lib/store-pg.mjs';
import { createMemoryStore } from './lib/memory-store.mjs';
const DIR=path.dirname(fileURLToPath(import.meta.url));
const NOW=Date.UTC(2026,11,11,15,0,0);
const ADMIN_PW='test-admin-password-123';
let passed=0; const failures=[];
const check=(n,c,x)=>{if(c)passed++;else failures.push(n+(x!==undefined?' :: '+JSON.stringify(x):''));};
function seedStore(){
  return createMemoryStore({
    products:[
      {id:1,name:'SAMPLE — Earbuds',category:'Electronics',price_pkr:4999,stock:0,description:'Sample',image_url:'',is_sample:1,active:1},
      {id:2,name:'Real Shoes',category:'Fashion',price_pkr:3000,stock:5,description:'Real',image_url:'',is_sample:0,active:1},
      {id:3,name:'Real Watch',category:'Fashion',price_pkr:8000,stock:2,description:'Real',image_url:'',is_sample:0,active:1},
    ],
    deals:[{id:1,product_id:3,deal_price_pkr:6000,label:'Weekend deal',ends_at:'2027-01-01T00:00:00.000Z',active:1}],
    coupons:[{id:1,code:'TEST10',percent:10,active:1,expires_at:null,min_total_pkr:1000,max_uses:5,uses:0}],
    users:[],sessions:[],customers:[],orders:[],order_items:[],addresses:[],wishlist:[],
    reviews:[],messages:[],notifications:[],audit_log:[],uploads:[],throttle_events:[],
    product_images:[],
  });
}
let ipN=0;
function client(handler){ let cookie='',csrf=null;
  async function req(method,p,body){ const headers={'x-nf-client-connection-ip':'10.3.0.'+(++ipN%250+1)};
    if(cookie)headers.cookie=cookie; if(csrf)headers['x-csrf-token']=csrf;
    if(body!==undefined)headers['Content-Type']='application/json';
    const res=await handler(new Request('https://example.test'+p,{method,headers,
      body:body!==undefined?JSON.stringify(body):undefined}));
    const sc=res.headers.get('set-cookie');
    if(sc){const m=/session=([a-f0-9]+)/.exec(sc);cookie=m?'session='+m[1]:'';}
    let data; const text=await res.text(); try{data=JSON.parse(text);}catch{data=text;}
    if(data&&data.csrf_token)csrf=data.csrf_token;
    return {status:res.status,data}; }
  return {req}; }

async function handlerTests(){
  const store=seedStore();
  const blobs=new Map();
  const handler=createHandler({store,now:()=>NOW,
    env:{ADMIN_EMAIL:'admin@example.com',ADMIN_PASSWORD:ADMIN_PW,NODE_ENV:'development'},
    blobStore:async()=>({set:async(k,v)=>blobs.set(k,v),get:async(k)=>blobs.get(k)||null})});
  const anon=client(handler);
  let r=await anon.req('GET','/health');
  check('health honest payments',r.status===200&&/no online gateway/.test(r.data.payments),r.data);
  check('phone validation',isPhonePK('03001234567')&&!isPhonePK('abc'));
  r=await anon.req('GET','/api/products');
  const sample=r.data.products.find(p=>p.is_sample), watch=r.data.products.find(p=>p.id===3);
  check('sample labelled not in stock',sample&&sample.in_stock===false,sample);
  check('deal effective price',watch&&watch.effective_price_pkr===6000,watch);
  r=await anon.req('GET','/api/categories');
  check('dynamic categories',r.data.categories.includes('Fashion')&&r.data.categories.includes('Electronics'),r.data);
  r=await anon.req('GET','/api/best-sellers');
  check('best sellers honest empty',r.data.products.length===0&&/No sales yet/.test(r.data.note),r.data);

  const checkout={name:'Ali Raza',phone:'03211234567',address:'House 1 Street 2 Gulberg',city:'Lahore',
    payment_method:'Cash on Delivery',idempotency_key:'key-1',items:[{product_id:2,qty:2,price_pkr:1}]};
  r=await anon.req('POST','/api/checkout',{...checkout,phone:'abc'});
  check('invalid phone rejected',r.status===400,r.data);
  r=await anon.req('POST','/api/checkout',{...checkout,idempotency_key:'k-sample',items:[{product_id:1,qty:1}]});
  check('sample cannot be bought',r.status===409,r.data);
  r=await anon.req('POST','/api/checkout',checkout);
  check('checkout server pricing ignores client price',r.status===201&&r.data.order.total_pkr===6000,r.data);
  check('COD payment status honest',r.data.order.payment_status==='Pay on delivery');
  const order1=r.data.order.id;
  check('stock decremented',Number((await store.get('products',2)).stock)===3);
  r=await anon.req('POST','/api/checkout',checkout);
  check('idempotent duplicate no second order',r.status===200&&r.data.duplicate===true&&store._data.orders.length===1,r.data);
  check('stock not double-decremented',Number((await store.get('products',2)).stock)===3);
  // Repeat phone, new address: snapshot must be the new one.
  r=await anon.req('POST','/api/checkout',{...checkout,idempotency_key:'key-2',
    name:'Ali New',address:'Flat 9 New Road Karachi',city:'Karachi',items:[{product_id:3,qty:1}]});
  check('repeat phone uses typed address',r.status===201&&r.data.order.delivery.address.includes('New Road')
    &&r.data.order.delivery.city==='Karachi',r.data);
  check('deal price charged',r.data.order.total_pkr===6000,r.data);
  const order2=r.data.order.id;
  r=await anon.req('GET',`/api/track?order_id=${order1}&phone=03211234567`);
  check('guest tracking id+phone',r.status===200&&r.data.order.id===order1,r.data);
  r=await anon.req('GET',`/api/track?order_id=${order1}&phone=03009999999`);
  check('guest tracking wrong phone 404',r.status===404);
  r=await anon.req('POST','/api/checkout',{...checkout,idempotency_key:'key-3',
    payment_method:'JazzCash',items:[{product_id:2,qty:1}],coupon_code:'TEST10'});
  check('manual payment awaiting verification + coupon',r.status===201
    &&r.data.order.payment_status==='Awaiting manual payment verification'
    &&r.data.order.total_pkr===2700,r.data);
  const order3=r.data.order.id;

  // Admin
  const admin=client(handler);
  r=await admin.req('POST','/api/auth/login',{email:'admin@example.com',password:'wrong-password'});
  check('admin wrong password 401',r.status===401);
  r=await admin.req('POST','/api/auth/login',{email:'admin@example.com',password:ADMIN_PW});
  check('env admin login',r.status===200&&r.data.user.role==='admin',r.data);
  r=await admin.req('GET','/api/admin/alerts');
  check('alerts pending + awaiting payment',r.data.orders_pending===3&&r.data.awaiting_payment===1,r.data);
  check('revenue delivered-only zero',r.data.revenue_pkr===0,r.data);
  r=await admin.req('POST',`/api/admin/orders/${order3}/status`,{status:'Shipped'});
  check('dispatch blocked until manual payment verified',r.status===409,r.data);
  r=await admin.req('POST',`/api/admin/orders/${order3}/mark-paid`,{});
  check('mark paid verified',r.status===200&&r.data.order.payment_status==='Paid (manual verified)',r.data);
  r=await admin.req('POST',`/api/admin/orders/${order3}/status`,{status:'Shipped'});
  check('ship after payment verified',r.status===200,r.data);
  r=await admin.req('POST',`/api/admin/orders/${order3}/status`,{status:'Delivered'});
  check('cannot skip In Route',r.status===409,r.data);
  // Cancel restores stock exactly once
  const stockBefore=Number((await store.get('products',2)).stock);
  r=await admin.req('POST',`/api/admin/orders/${order1}/cancel`,{});
  check('cancel ok',r.status===200&&r.data.order.status==='Cancelled',r.data);
  check('stock restored',Number((await store.get('products',2)).stock)===stockBefore+2);
  r=await admin.req('POST',`/api/admin/orders/${order1}/cancel`,{});
  check('second cancel blocked',r.status===409,r.data);
  check('stock not double-restored',Number((await store.get('products',2)).stock)===stockBefore+2);
  // Deliver order2 through flow
  for(const s of ['Shipped','In Route','Delivered']){
    r=await admin.req('POST',`/api/admin/orders/${order2}/status`,{status:s});
    check('order2 -> '+s,r.status===200,r.data);
  }
  check('COD delivered = paid on delivery',r.data.order.payment_status==='Paid on delivery',r.data);
  r=await admin.req('GET','/api/admin/alerts');
  check('revenue counts delivered only',r.data.revenue_pkr===6000,r.data);

  // Manager pending -> approve; suspended session dies
  const mgr=client(handler);
  r=await mgr.req('POST','/api/auth/register',{name:'Mgr',email:'mgr@example.com',password:'managerpass123',role:'manager'});
  check('manager pending approval',r.status===201&&r.data.status==='pending',r.data);
  const mgrId=r.data.id;
  r=await mgr.req('POST','/api/auth/login',{email:'mgr@example.com',password:'managerpass123'});
  check('pending manager cannot sign in',r.status===403,r.data);
  r=await admin.req('POST',`/api/admin/users/${mgrId}/approve`,{});
  check('admin approves manager',r.status===200);
  r=await mgr.req('POST','/api/auth/login',{email:'mgr@example.com',password:'managerpass123'});
  check('manager signs in',r.status===200,r.data);
  r=await mgr.req('GET','/api/manager/alerts');
  check('manager alerts',r.status===200,r.data);
  r=await mgr.req('POST','/api/admin/coupons',{code:'HACK',percent:50});
  check('manager cannot create coupons (admin only)',r.status===403,r.data);
  r=await admin.req('POST',`/api/admin/users/${mgrId}/suspend`,{});
  check('suspend manager',r.status===200);
  r=await mgr.req('GET','/api/auth/me');
  check('suspended session dead',r.data.user===null,r.data);

  // Customer + verified-purchase review guard
  const cust=client(handler);
  r=await cust.req('POST','/api/auth/register',{name:'Cust',email:'cust@example.com',password:'password123'});
  check('customer register',r.status===201,r.data);
  r=await cust.req('POST','/api/reviews',{product_id:2,rating:5,comment:'nice'});
  check('review without delivered purchase blocked',r.status===403,r.data);
  r=await cust.req('POST','/api/wishlist/2');
  check('wishlist add',r.status===200);
  // Upload product image
  const png=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,1,2]).toString('base64');
  r=await admin.req('POST','/api/uploads',{kind:'product',content_base64:png});
  check('product image upload',r.status===201,r.data);
  r=await anon.req('GET',r.data.url);
  check('public product image served',r.status===200);
  r=await admin.req('GET','/api/admin/export');
  check('export no password hashes',r.status===200&&!JSON.stringify(r.data).includes('password_hash'));

  // ---- Original-frontend compatibility (v1.2.0) ----
  r=await anon.req('GET','/api/categories');
  check('compat categories counts',Array.isArray(r.data.category_counts)
    &&r.data.category_counts.some(c=>c.category==='Fashion'&&c.count>=2),r.data);
  r=await anon.req('GET','/api/products?min_price=4000');
  check('compat min_price + aliases',r.data.products.every(p=>p.effective_price_pkr>=4000)
    &&r.data.products[0].price!==undefined&&'deal_price' in r.data.products[0]
    &&!!r.data.products[0].image_emoji&&!!r.data.products[0].avg_rating,r.data.products[0]);
  r=await anon.req('GET','/api/new-arrivals');
  check('compat new arrivals',r.status===200&&r.data.products.length>=3,r.data);
  r=await anon.req('GET','/api/recommendations');
  check('compat recommendations buyable only',r.status===200
    &&r.data.products.every(p=>!p.is_sample&&p.stock>0),r.data);
  r=await anon.req('GET','/api/products/3/detail');
  check('compat product detail',r.status===200&&r.data.id===3&&Array.isArray(r.data.reviews)
    &&Array.isArray(r.data.related)&&r.data.deal_price===6000,r.data);
  r=await anon.req('GET','/api/search-suggestions?q=watch');
  check('compat suggestions priced',r.data.suggestions.length===1
    &&r.data.suggestions[0].deal_price===6000,r.data);
  r=await anon.req('POST','/api/track',{order_id:order2,phone:'03211234567'});
  check('compat track POST flattened',r.status===200&&r.data.order_id===order2
    &&r.data.total===6000&&r.data.delivery_city==='Karachi',r.data);
  r=await anon.req('POST','/api/contact',{name:'Guest',subject:'Hi',message:'Hello Ciral support'});
  check('compat contact message field',r.status===201&&typeof r.data.message==='string',r.data);
  r=await cust.req('POST','/api/wishlist',{product_id:3});
  check('compat wishlist POST body',r.status===200,r.data);
  r=await cust.req('GET','/api/wishlist');
  check('compat wishlist product_id',r.data.products.some(p=>p.product_id===3),r.data);
  r=await cust.req('PUT','/api/my/profile',{name:'Cust Updated',phone:'03001234567'});
  check('compat profile update',r.status===200&&r.data.user.name==='Cust Updated',r.data);
  r=await cust.req('POST','/api/checkout',{...checkout,idempotency_key:'key-cust',items:[{product_id:2,qty:1}]});
  check('compat checkout aliases',r.status===201&&r.data.order_id===r.data.order.id
    &&r.data.total===3000&&!!r.data.confirmation,r.data);
  const custOrder=r.data.order_id;
  r=await cust.req('GET','/api/my/orders/'+custOrder);
  check('compat my order detail',r.status===200&&r.data.total===3000&&r.data.items[0].price===3000,r.data);
  const stockPreReorder=Number((await store.get('products',2)).stock);
  r=await cust.req('POST',`/api/my/orders/${custOrder}/reorder`,{});
  check('compat reorder',r.status===201&&r.data.order_id!==custOrder
    &&Number((await store.get('products',2)).stock)===stockPreReorder-1,r.data);
  r=await admin.req('GET','/api/admin/stats');
  check('compat admin stats',r.status===200&&typeof r.data.totalRevenue==='number'
    &&r.data.revenue===6000&&Array.isArray(r.data.daily)&&Array.isArray(r.data.shipping),r.data);
  r=await admin.req('GET','/api/admin/alerts');
  check('compat admin alerts list',Array.isArray(r.data.alerts)&&typeof r.data.unread==='number',r.data);
  r=await admin.req('GET','/api/admin/reports');
  check('compat admin reports',r.status===200&&r.data.total.revenue===6000
    &&Array.isArray(r.data.top)&&Array.isArray(r.data.categories),r.data);
  r=await admin.req('GET','/api/admin/audit');
  check('compat admin audit',r.status===200&&Array.isArray(r.data)&&r.data.length>0
    &&'admin_name' in r.data[0]&&'target' in r.data[0],r.data[0]);
  r=await admin.req('POST','/api/admin/users',{name:'Staff Try',email:'staff@example.com',password:'password123',role:'staff'});
  check('compat staff role honest 400',r.status===400&&/not available/.test(r.data.error),r.data);
  r=await admin.req('POST','/api/admin/users',{name:'Made User',email:'made@example.com',password:'password123',role:'customer'});
  check('compat admin creates user',r.status===201&&r.data.user.status==='active',r.data);
  const madeId=r.data.user.id;
  r=await admin.req('PUT',`/api/admin/users/${madeId}/status`,{status:'suspended'});
  check('compat user status PUT',r.status===200&&r.data.status==='suspended',r.data);
  r=await admin.req('PUT',`/api/admin/users/${mgrId}/status`,{status:'active'});
  check('compat manager reactivated',r.status===200,r.data);
  r=await mgr.req('POST','/api/auth/login',{email:'mgr@example.com',password:'managerpass123'});
  check('compat manager re-login',r.status===200,r.data);
  r=await mgr.req('GET','/api/manager/summary');
  check('compat manager summary',r.status===200&&Array.isArray(r.data.by_status)
    &&typeof r.data.unread_messages==='number'&&r.data.delivered_revenue===6000,r.data);
  r=await anon.req('POST','/api/checkout',{...checkout,idempotency_key:'key-manual2',
    payment_method:'Easypaisa',items:[{product_id:2,qty:1}]});
  const manual2=r.data.order_id;
  r=await mgr.req('PUT',`/api/manager/orders/${manual2}/payment`,{payment_status:'Paid (manual verified)'});
  check('compat manager payment PUT',r.status===200&&r.data.order.payment_status==='Paid (manual verified)',r.data);
  r=await mgr.req('PUT',`/api/manager/orders/${manual2}/status`,{status:'Shipped'});
  check('compat manager status PUT',r.status===200&&r.data.order.status==='Shipped',r.data);
  r=await admin.req('POST','/api/admin/products',{name:'Compat Cap',category:'Fashion',price:1234,stock:2,description:'Cap'});
  check('compat product create price alias',r.status===201&&r.data.product.price===1234,r.data);
  const capId=r.data.product.id;
  r=await admin.req('PUT',`/api/admin/products/${capId}`,{name:'Compat Cap',category:'Fashion',price:1500,stock:3,description:'Cap v2'});
  check('compat product PUT',r.status===200&&r.data.product.price===1500&&r.data.product.stock===3,r.data);
  r=await admin.req('DELETE',`/api/admin/products/${capId}`);
  check('compat product soft delete',r.status===200,r.data);
  r=await anon.req('GET','/api/products?q=Compat%20Cap');
  check('compat deleted product off storefront',r.data.products.length===0,r.data);
  r=await cust.req('GET','/api/messages');
  check('compat messages unread',r.status===200&&typeof r.data.unread==='number',r.data);

  // Fail-closed admin
  const h2=createHandler({store:seedStore(),env:{NODE_ENV:'production'},now:()=>NOW});
  r=await client(h2).req('POST','/api/auth/login',{email:'admin@example.com',password:ADMIN_PW});
  check('no env admin fail-closed',r.status===401,r.data);
}
async function pgTests(){
  let pgMem; try{pgMem=await import('pg-mem');}catch{check('pg-mem available',false);return;}
  const db=pgMem.newDb(); const {Pool}=db.adapters.createPg(); const pool=new Pool();
  await pool.query(fs.readFileSync(path.join(DIR,'db/migrations/20261211210000_init.sql'),'utf8'));
  const store=createPgStore((t,p)=>pool.query(t,p));
  const products=await store.list('products');
  check('pg seeds 3 SAMPLE products stock 0',products.length===3&&products.every(p=>Number(p.is_sample)===1&&Number(p.stock)===0));
  const p=await store.insert('products',{name:'PG',category:'X',price_pkr:100,stock:3,is_sample:0,active:1});
  const dec=await store.decrementStock(p.id,2);
  check('pg decrement stock',dec&&Number(dec.stock)===1,dec);
  const dec2=await store.decrementStock(p.id,5);
  check('pg decrement guard blocks oversell',dec2===null);
  await pool.end();
}
async function scriptTests(){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ciral-test-'));
  try{
    const {DatabaseSync}=await import('node:sqlite');
    const dbPath=path.join(tmp,'fixture.sqlite'); const db=new DatabaseSync(dbPath);
    db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY,name TEXT,email TEXT,role TEXT,status TEXT,password_hash TEXT,salt TEXT);
      CREATE TABLE products (id INTEGER PRIMARY KEY,name TEXT,category TEXT,price INTEGER,stock INTEGER);
      INSERT INTO users VALUES (1,'Admin','a@example.com','admin','active','HASHVALUE','SALTVALUE');
      INSERT INTO products VALUES (1,'Shoes','Fashion',3000,5);`);
    db.close();
    const exportPath=path.join(tmp,'export.json');
    execFileSync(process.execPath,[path.join(DIR,'scripts/export-sqlite.mjs'),dbPath,exportPath]);
    const exported=fs.readFileSync(exportPath,'utf8');
    check('export excludes secrets',!exported.includes('HASHVALUE'));
    const sqlPath=path.join(tmp,'import.sql');
    execFileSync(process.execPath,[path.join(DIR,'scripts/import-export.mjs'),exportPath,sqlPath]);
    const sql=fs.readFileSync(sqlPath,'utf8');
    check('import renames price->price_pkr',sql.includes('price_pkr')&&sql.includes('INSERT INTO products'),sql.slice(0,400));
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
}
await handlerTests(); await pgTests(); await scriptTests();
// Auto-migrate: ensureSchema on a fresh DB creates tables + SAMPLE seed,
// is idempotent on re-run, and does not duplicate on a hand-migrated DB.
{
  const { ensureSchema } = await import('./lib/db.mjs');
  const { newDb } = await import('pg-mem');
  const count = async (pool, t) => Number((await pool.query(`SELECT COUNT(*)::int AS c FROM ${t}`)).rows[0].c);
  // noAstCoverageCheck: pg-mem's planner rejects uploads_blob/_schema_seed
  // DDL shapes (PK + DEFAULT now()) that real Postgres accepts.
  const db1 = newDb({ noAstCoverageCheck: true }); const { Pool: P1 } = db1.adapters.createPg(); const pool1 = new P1();
  await ensureSchema((t, q) => pool1.query(t, q));
  check('automigrate: 3 SAMPLE products seeded', await count(pool1, 'products') === 3);
  check('automigrate: no users seeded', await count(pool1, 'users') === 0);
  await ensureSchema((t, q) => pool1.query(t, q));
  check('automigrate: re-run idempotent', await count(pool1, 'products') === 3);
  await pool1.end();
  const db2 = newDb({ noAstCoverageCheck: true }); const { Pool: P2 } = db2.adapters.createPg(); const pool2 = new P2();
  await pool2.query(fs.readFileSync(path.join(DIR, 'db/migrations/20261211210000_init.sql'), 'utf8'));
  await ensureSchema((t, q) => pool2.query(t, q));
  check('automigrate: hand-migrated DB not duplicated', await count(pool2, 'products') === 3);
  await pool2.end();
}

console.log(`\n${passed} passed, ${failures.length} failed`);
for(const f of failures)console.log('FAIL: '+f);
process.exit(failures.length?1:0);
