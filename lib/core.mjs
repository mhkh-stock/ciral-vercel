// Ciral — Netlify Functions core (conversion of the original Node/SQLite
// store, phase-2 fixes included). Injected store/env/blobStore for tests.
//
// Honesty/security rules baked in:
//  - No seeded accounts/passwords/coupons/orders. Admin only from
//    ADMIN_EMAIL + ADMIN_PASSWORD (>=12) env; unset = fail-closed.
//  - SAMPLE products are labelled and cannot be bought.
//  - Payments are honest: Cash on Delivery = pay on delivery; JazzCash /
//    Easypaisa / Bank Transfer = manual payment, dispatch blocked until an
//    admin verifies it. No gateway is claimed anywhere.
//  - Checkout re-prices from the DB, decrements stock atomically
//    (conditional UPDATE), snapshots the typed delivery record (repeat
//    phone never reuses an old address), and is idempotent by key.
//  - Cancel restores stock exactly once. Guest tracking = order id + phone.
//  - Admin/manager alerts are in-app notifications (no email/SMS claimed).
import crypto from 'node:crypto';

export const PAYMENT_METHODS = ['Cash on Delivery','JazzCash','Easypaisa','Bank Transfer'];
const FLOW = { Pending:['Shipped','Cancelled'], Shipped:['In Route'], 'In Route':['Delivered'],
  Delivered:[], Cancelled:[] };
const MAX_BODY = 8_000_000;
const sha256=(s)=>crypto.createHash('sha256').update(String(s)).digest('hex');
const randToken=(n=32)=>crypto.randomBytes(n).toString('hex');
function safeEqual(a,b){ const x=Buffer.from(String(a)),y=Buffer.from(String(b));
  return x.length===y.length&&crypto.timingSafeEqual(x,y); }
const hashPassword=(pw,salt)=>crypto.pbkdf2Sync(String(pw),salt,210000,32,'sha256').toString('hex');
export const isEmail=(s)=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s||'').trim());
export function normalizePhonePK(s){ let d=String(s||'').replace(/[^\d+]/g,'');
  if(d.startsWith('+92')) d='0'+d.slice(3); else if(d.startsWith('0092')) d='0'+d.slice(4);
  else if(d.startsWith('92')&&d.length===12) d='0'+d.slice(2); return d; }
export const isPhonePK=(s)=>/^03\d{9}$/.test(normalizePhonePK(s));
export function safeHttpUrl(s){ if(!s) return ''; try{ const u=new URL(String(s));
  return (u.protocol==='https:'||u.protocol==='http:')?u.toString():null; }catch{ return null; } }
export function paymentInstruction(method){
  if(method==='Cash on Delivery') return 'Pay cash when your order is delivered. No advance payment.';
  return `Manual payment by ${method}: the store will contact you with payment details. `+
    'Your order is dispatched only after the store verifies your payment. No online payment is taken on this site.';
}
export function initialPaymentStatus(method){
  return method==='Cash on Delivery'?'Pay on delivery':'Awaiting manual payment verification';
}

export function createHandler(opts){
  const store=opts.store, env=opts.env||{}, nowFn=opts.now||(()=>Date.now());
  const json=(status,obj,extra={})=>new Response(JSON.stringify(obj),{status,headers:{
    'Content-Type':'application/json','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
    'Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'",...extra}});
  const err=(s,m)=>json(s,{error:m});
  const str=(v,max=500)=>String(v??'').trim().slice(0,max);
  const intIn=(v,min,max)=>{ if(v===null||v===undefined||v==='') return null; const n=Number(v); return Number.isInteger(n)&&n>=min&&n<=max?n:null; };
  function ipHash(req){ const ip=req.headers.get('x-nf-client-connection-ip')||
      (req.headers.get('x-forwarded-for')||'').split(',')[0].trim()||'unknown';
    return crypto.createHmac('sha256',env.THROTTLE_SALT||env.ADMIN_PASSWORD||'ciral-throttle').update(ip).digest('hex'); }
  async function throttled(req,kind,limit,windowMs){
    const hash=ipHash(req),now=nowFn();
    await store.throttlePrune(now-86400_000).catch(()=>{});
    if(await store.throttleCount(kind,hash,now-windowMs)>=limit) return true;
    await store.throttleRecord(kind,hash,now); return false;
  }
  async function notify(audience,userId,type,title,body='',orderId=null){
    try{ await store.insert('notifications',{audience,user_id:userId||null,type,title,body,order_id:orderId}); }catch{}
  }
  async function audit(actor,action,targetType,targetId,details=''){
    try{ await store.insert('audit_log',{actor_id:actor?.id||null,actor_role:actor?.role||null,
      action,target_type:targetType,target_id:targetId||null,details:String(details).slice(0,500)}); }catch{}
  }
  async function ensureAdmin(){
    const email=str(env.ADMIN_EMAIL,200).toLowerCase(), pw=String(env.ADMIN_PASSWORD||'');
    if(!isEmail(email)||pw.length<12) return null;
    let admin=await store.find('users',{email});
    if(!admin){ const salt=randToken(16);
      admin=await store.insert('users',{name:env.ADMIN_NAME||'Admin',email,phone:null,
        password_hash:hashPassword(pw,salt),salt,role:'admin',status:'active'});
      await audit(admin,'admin_bootstrapped','user',admin.id);
    } else if(env.ADMIN_FORCE_PASSWORD_RESET==='1'&&admin.role==='admin'){
      const salt=randToken(16);
      admin=await store.update('users',admin.id,{password_hash:hashPassword(pw,salt),salt,status:'active'});
      await store.removeWhere('sessions',{user_id:admin.id});
    }
    return admin;
  }
  const publicUser=(u)=>u?{id:Number(u.id),name:u.name,email:u.email,phone:u.phone,role:u.role,status:u.status}:null;
  async function sessionUser(req){
    const m=/(?:^|;\s*)session=([a-f0-9]+)/.exec(req.headers.get('cookie')||'');
    if(!m) return null; // cookie only — tokens never in localStorage/JSON
    const s=await store.find('sessions',{token_hash:sha256(m[1])});
    if(!s||new Date(s.expires_at).getTime()<=nowFn()) return null;
    const user=await store.get('users',s.user_id);
    if(!user||user.status!=='active') return null; // suspended/pending sessions die
    return {user,session:s};
  }
  async function issueSession(user){
    const token=randToken(),csrf=randToken(16);
    await store.insert('sessions',{user_id:user.id,token_hash:sha256(token),csrf_token:csrf,
      expires_at:new Date(nowFn()+7*86400_000).toISOString()});
    const secure=env.NODE_ENV==='production'?'; Secure':'';
    return {csrf,cookie:`session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${7*86400}${secure}`};
  }
  async function activeDeal(productId){
    const deals=await store.list('deals',{product_id:productId,active:1});
    return deals.find(d=>new Date(d.ends_at).getTime()>nowFn())||null;
  }
  const emojiFor=(p)=>{ const c=String(p.category||'').toLowerCase(),n=String(p.name||'').toLowerCase();
    if(/kettle|kitchen|home/.test(n)||c.includes('home')||c.includes('kitchen')) return '🏠';
    if(/earbud|headphone|phone|electronic|watch|gadget/.test(n)||c.includes('electronic')) return '🎧';
    if(c.includes('cloth')||c.includes('fashion')||/kurta|shirt|dress/.test(n)) return '👕';
    if(c.includes('foot')||/shoe|sneaker|sandal/.test(n)) return '👟';
    if(c.includes('home')||c.includes('kitchen')) return '🏠';
    return '🛍️'; };
  async function productPublic(p){
    const deal=await activeDeal(p.id);
    const reviews=await store.list('reviews',{product_id:p.id});
    const images=await store.list('product_images',{product_id:p.id});
    const avg=reviews.length?Math.round(reviews.reduce((a,r)=>a+Number(r.rating),0)/reviews.length*10)/10:null;
    return {id:Number(p.id),product_id:Number(p.id),name:p.name,category:p.category,price_pkr:Number(p.price_pkr),
      price:Number(p.price_pkr),deal_price:deal?Number(deal.deal_price_pkr):null,
      label:deal?deal.label:null,image_emoji:emojiFor(p),avg_rating:{a:avg||0,c:reviews.length},
      effective_price_pkr:deal?Number(deal.deal_price_pkr):Number(p.price_pkr),
      deal:deal?{label:deal.label,ends_at:deal.ends_at}:null,
      stock:Number(p.stock),in_stock:Number(p.stock)>0&&!Number(p.is_sample),
      description:p.description||'',image_url:safeHttpUrl(p.image_url)||'',
      images:images.map(i=>({url:i.url,label:i.label})),
      is_sample:!!Number(p.is_sample),
      rating:reviews.length?Math.round(reviews.reduce((a,r)=>a+Number(r.rating),0)/reviews.length*10)/10:null,
      review_count:reviews.length,created_at:p.created_at};
  }
  async function orderPublic(o){
    const items=await store.list('order_items',{order_id:o.id});
    return {id:Number(o.id),order_id:Number(o.id),status:o.status,total_pkr:Number(o.total_pkr),
      total:Number(o.total_pkr),discount:Number(o.discount_pkr||0),
      discount_pkr:Number(o.discount_pkr||0),coupon_code:o.coupon_code||null,
      customer:{name:o.delivery_name,phone:o.delivery_phone,address:o.delivery_address,city:o.delivery_city},
      delivery_city:o.delivery_city,shipping_note:o.tracking_note,
      payment_method:o.payment_method,payment_status:o.payment_status,
      payment_instruction:paymentInstruction(o.payment_method),
      delivery:{name:o.delivery_name,phone:o.delivery_phone,address:o.delivery_address,city:o.delivery_city},
      tracking_note:o.tracking_note,created_at:o.created_at,
      items:items.map(i=>({product_id:Number(i.product_id),name:i.name,price_pkr:Number(i.price_pkr),price:Number(i.price_pkr),qty:Number(i.qty)}))};
  }
  async function readBody(req){
    const text=await req.text();
    if(text.length>MAX_BODY) throw Object.assign(new Error('body too large'),{status:413});
    if(!text) return {};
    try{ return JSON.parse(text); }catch{ throw Object.assign(new Error('invalid JSON'),{status:400}); }
  }
  async function setOrderStatus(actor,order,next,note){
    if(!(FLOW[order.status]||[]).includes(next))
      return {error:`Order cannot move from ${order.status} to ${next}.`};
    if(next==='Shipped'&&order.payment_status==='Awaiting manual payment verification')
      return {error:'Manual payment is not verified yet — dispatch is blocked until an admin marks it paid.'};
    // Conditional transition: only from the status we read (cancel-once).
    const updated=await store.updateWhere('orders',order.id,
      {status:next,tracking_note:note||defaultNote(next),
       ...(next==='Delivered'&&order.payment_method==='Cash on Delivery'?{payment_status:'Paid on delivery'}:{})},
      {status:order.status});
    if(!updated) return {error:'Order status changed meanwhile — reload and retry.'};
    if(next==='Cancelled'&&!Number(order.stock_restored)){
      const items=await store.list('order_items',{order_id:order.id});
      for(const i of items) await store.incrementStock(i.product_id,Number(i.qty));
      await store.update('orders',order.id,{stock_restored:1});
    }
    await audit(actor,'order_'+next.toLowerCase(),'order',order.id);
    if(order.user_id) await notify('customer',order.user_id,'order_status',
      `Order #${order.id} ${next}`,'',order.id);
    await notify('admin',null,'order_status',`Order #${order.id} ${next}`,'',order.id);
    await notify('manager',null,'order_status',`Order #${order.id} ${next}`,'',order.id);
    return {order:await store.get('orders',order.id)};
  }
  const defaultNote=(s)=>({Pending:'Order received',Shipped:'Dispatched from store',
    'In Route':'Out for delivery',Delivered:'Delivered',Cancelled:'Cancelled — stock restored'}[s]||s);

  async function handle(req){
    const url=new URL(req.url),path=url.pathname,method=req.method;
    try{
      if(path==='/health'||path==='/api/health')
        return json(200,{ok:true,app:'ciral',
          admin_configured:!!(env.ADMIN_EMAIL&&String(env.ADMIN_PASSWORD||'').length>=12),
          payments:'COD or manual verification — no online gateway'});
      const auth=await sessionUser(req);
      const isMutation=!['GET','HEAD'].includes(method);
      const exempt=['/api/auth/login','/api/auth/register','/api/checkout','/api/contact','/api/coupons/check','/api/track'].includes(path);
      if(isMutation&&auth&&!exempt){
        const sent=req.headers.get('x-csrf-token')||'';
        if(!sent||!safeEqual(sent,auth.session.csrf_token)) return err(403,'CSRF token missing or invalid');
      }
      const staff=()=>auth&&['admin','manager'].includes(auth.user.role);
      const body=isMutation?await readBody(req):{};

      // ---------- catalogue ----------
      if(method==='GET'&&path==='/api/categories'){
        const products=(await store.list('products',{active:1}));
        const counts={}; for(const p of products) counts[p.category]=(counts[p.category]||0)+1;
        return json(200,{categories:Object.keys(counts).sort(),
          category_counts:Object.keys(counts).sort().map(category=>({category,count:counts[category]}))});
      }
      if(method==='GET'&&path==='/api/products'){
        const q=str(url.searchParams.get('q'),100).toLowerCase();
        const cat=str(url.searchParams.get('category'),60);
        const sort=url.searchParams.get('sort')||'newest';
        const maxPrice=intIn(url.searchParams.get('max_price'),0,100000000);
        const minPrice=intIn(url.searchParams.get('min_price'),0,100000000);
        let products=(await store.list('products',{active:1},{order:'id DESC'})).slice(0,500);
        if(q) products=products.filter(p=>(p.name+' '+p.category+' '+(p.description||'')).toLowerCase().includes(q));
        if(cat) products=products.filter(p=>p.category===cat);
        let out=[]; for(const p of products) out.push(await productPublic(p));
        if(maxPrice!==null) out=out.filter(p=>p.effective_price_pkr<=maxPrice);
        if(minPrice!==null) out=out.filter(p=>p.effective_price_pkr>=minPrice);
        if(sort==='price_asc') out.sort((a,b)=>a.effective_price_pkr-b.effective_price_pkr);
        if(sort==='price_desc') out.sort((a,b)=>b.effective_price_pkr-a.effective_price_pkr);
        if(sort==='name') out.sort((a,b)=>a.name.localeCompare(b.name));
        return json(200,{products:out});
      }
      if(method==='GET'&&path==='/api/search-suggestions'){
        const q=str(url.searchParams.get('q'),60).toLowerCase();
        if(!q) return json(200,{suggestions:[]});
        const products=await store.list('products',{active:1});
        const hits=products.filter(p=>p.name.toLowerCase().includes(q)).slice(0,8);
        const out=[]; for(const p of hits) out.push(await productPublic(p));
        return json(200,{suggestions:out});
      }
      if(method==='GET'&&path==='/api/deals'){
        const deals=(await store.list('deals',{active:1})).filter(d=>new Date(d.ends_at).getTime()>nowFn());
        const out=[];
        for(const d of deals){ const p=await store.get('products',d.product_id);
          if(p&&Number(p.active)&&!Number(p.is_sample)) out.push(await productPublic(p)); }
        return json(200,{deals:out,note:out.length?'Deal prices end at the time shown.':'No deals running right now.'});
      }
      if(method==='GET'&&path==='/api/best-sellers'){
        const items=await store.list('order_items');
        const orders=await store.list('orders');
        const valid=new Set(orders.filter(o=>o.status!=='Cancelled').map(o=>Number(o.id)));
        const counts={};
        for(const i of items) if(valid.has(Number(i.order_id))) counts[i.product_id]=(counts[i.product_id]||0)+Number(i.qty);
        const top=Object.entries(counts).sort((a,b)=>b[1]-a[1]).slice(0,8);
        const out=[];
        for(const [pid,sold] of top){ const p=await store.get('products',Number(pid));
          if(p&&Number(p.active)&&!Number(p.is_sample)) out.push({...await productPublic(p),sold}); }
        return json(200,{products:out,note:out.length?'From real completed orders.':'No sales yet — best sellers appear after real orders.'});
      }
      if(method==='GET'&&path==='/api/new-arrivals'){
        const rows=(await store.list('products',{active:1},{order:'id DESC'})).slice(0,8);
        const out=[]; for(const p of rows) out.push(await productPublic(p));
        return json(200,{products:out});
      }
      if(method==='GET'&&path==='/api/recommendations'){
        // Honest recommendations: real, buyable products only, best rated
        // first then newest. No personalisation is claimed.
        const rows=(await store.list('products',{active:1},{order:'id DESC'}))
          .filter(p=>!Number(p.is_sample)&&Number(p.stock)>0);
        const out=[]; for(const p of rows) out.push(await productPublic(p));
        out.sort((a,b)=>((b.rating||0)-(a.rating||0))||(b.id-a.id));
        return json(200,{products:out.slice(0,8),
          note:out.length?'Buyable products, best rated first.':'No buyable products yet — recommendations appear once real stock is added.'});
      }
      const detailMatch=/^\/api\/products\/(\d+)\/detail$/.exec(path);
      if(method==='GET'&&detailMatch){
        const p=await store.get('products',Number(detailMatch[1]));
        if(!p||!Number(p.active)) return err(404,'product not found');
        const reviews=await store.list('reviews',{product_id:p.id},{order:'id DESC'});
        const revOut=[];
        for(const r of reviews){ const u=r.user_id?await store.get('users',r.user_id):null;
          revOut.push({id:Number(r.id),rating:Number(r.rating),comment:r.comment,
            customer_name:u?u.name:'Customer',created_at:r.created_at}); }
        const relatedRows=(await store.list('products',{active:1,category:p.category},{order:'id DESC'}))
          .filter(x=>Number(x.id)!==Number(p.id)).slice(0,4);
        const related=[]; for(const x of relatedRows) related.push(await productPublic(x));
        return json(200,{...await productPublic(p),reviews:revOut,related});
      }
      const productMatch=/^\/api\/products\/(\d+)$/.exec(path);
      if(method==='GET'&&productMatch){
        const p=await store.get('products',Number(productMatch[1]));
        if(!p||!Number(p.active)) return err(404,'product not found');
        const reviews=await store.list('reviews',{product_id:p.id},{order:'id DESC'});
        const revOut=[];
        for(const r of reviews){ const u=r.user_id?await store.get('users',r.user_id):null;
          revOut.push({id:Number(r.id),rating:Number(r.rating),comment:r.comment,
            customer_name:u?u.name:'Customer',created_at:r.created_at}); }
        return json(200,{product:await productPublic(p),reviews:revOut});
      }
      if(method==='POST'&&path==='/api/coupons/check'){
        if(await throttled(req,'coupon',30,3600_000)) return err(429,'too many coupon checks');
        const c=await store.find('coupons',{code:str(body.code,40).toUpperCase()});
        const total=intIn(body.total_pkr,0,100000000)??0;
        if(!c||!Number(c.active)) return err(404,'coupon not valid');
        if(c.expires_at&&new Date(c.expires_at).getTime()<=nowFn()) return err(410,'coupon expired');
        if(c.max_uses!==null&&c.max_uses!==undefined&&Number(c.uses)>=Number(c.max_uses)) return err(410,'coupon fully used');
        if(total<Number(c.min_total_pkr||0)) return err(409,`Coupon needs a minimum order of PKR ${c.min_total_pkr}.`);
        return json(200,{code:c.code,percent:Number(c.percent),
          discount_pkr:Math.floor(total*Number(c.percent)/100)});
      }

      // ---------- checkout / tracking ----------
      if(method==='POST'&&path==='/api/checkout'){
        if(await throttled(req,'checkout',20,3600_000)) return err(429,'too many checkout attempts, try later');
        const idem=str(body.idempotency_key,80)||null;
        if(idem){ const existing=await store.find('orders',{idempotency_key:idem});
          if(existing){ const pub=await orderPublic(existing);
            return json(200,{order:pub,order_id:pub.id,total:pub.total,discount:pub.discount,
              payment_method:pub.payment_method,payment_instruction:pub.payment_instruction,
              confirmation:'This checkout was already placed — no second order or stock charge.',
              duplicate:true,note:'This checkout was already placed — no second order or stock charge.'}); } }
        const name=str(body.name,100),phone=normalizePhonePK(body.phone),
          address=str(body.address,500),city=str(body.city,80);
        if(name.length<2||!isPhonePK(phone)||address.length<10||!city)
          return err(400,'full name, valid Pakistani mobile (03xxxxxxxxx), full address and city required');
        const payMethod=str(body.payment_method,40)||'Cash on Delivery';
        if(!PAYMENT_METHODS.includes(payMethod)) return err(400,'invalid payment method');
        if(!Array.isArray(body.items)||!body.items.length||body.items.length>50) return err(400,'cart is empty');
        // Aggregate duplicate lines, re-price from DB (client prices ignored).
        const wanted={};
        for(const it of body.items){ const qty=intIn(it.qty,1,20);
          if(!qty) return err(400,'quantity must be 1-20 per line');
          wanted[it.product_id]=(wanted[it.product_id]||0)+qty;
          if(wanted[it.product_id]>20) return err(400,'max 20 per product'); }
        const lines=[]; let subtotal=0;
        for(const [pid,qty] of Object.entries(wanted)){
          const p=await store.get('products',Number(pid));
          if(!p||!Number(p.active)) return err(400,'a cart product no longer exists');
          if(Number(p.is_sample)) return err(409,'SAMPLE products cannot be bought.');
          const deal=await activeDeal(p.id);
          const price=deal?Number(deal.deal_price_pkr):Number(p.price_pkr);
          lines.push({product:p,qty,price}); subtotal+=price*qty;
        }
        let discount=0,coupon=null;
        if(body.coupon_code){
          coupon=await store.find('coupons',{code:str(body.coupon_code,40).toUpperCase()});
          if(!coupon||!Number(coupon.active)) return err(400,'coupon not valid');
          if(coupon.expires_at&&new Date(coupon.expires_at).getTime()<=nowFn()) return err(410,'coupon expired');
          if(coupon.max_uses!==null&&coupon.max_uses!==undefined&&Number(coupon.uses)>=Number(coupon.max_uses))
            return err(410,'coupon fully used');
          if(subtotal<Number(coupon.min_total_pkr||0)) return err(409,'coupon minimum not met');
          discount=Math.floor(subtotal*Number(coupon.percent)/100);
        }
        // Atomic stock decrement; roll back earlier lines on any failure.
        const done=[];
        for(const l of lines){
          const dec=await store.decrementStock(l.product.id,l.qty);
          if(!dec){ for(const d of done) await store.incrementStock(d.product.id,d.qty);
            return err(409,`Only ${l.product.stock} left of ${l.product.name}.`); }
          done.push(l);
        }
        try{
          // Always snapshot the typed delivery record — a repeat phone
          // never reuses an old name/address.
          const customer=await store.insert('customers',{name,phone,address,city});
          const order=await store.insert('orders',{customer_id:customer.id,
            user_id:auth?auth.user.id:null,total_pkr:subtotal-discount,discount_pkr:discount,
            coupon_code:coupon?coupon.code:null,payment_method:payMethod,
            payment_status:initialPaymentStatus(payMethod),status:'Pending',
            idempotency_key:idem,delivery_name:name,delivery_phone:phone,
            delivery_address:address,delivery_city:city,tracking_note:'Order received',stock_restored:0});
          for(const l of lines) await store.insert('order_items',{order_id:order.id,
            product_id:l.product.id,name:l.product.name,price_pkr:l.price,qty:l.qty});
          if(coupon) await store.update('coupons',coupon.id,{uses:Number(coupon.uses||0)+1});
          await notify('admin',null,'order','New order #'+order.id,`PKR ${order.total_pkr} — ${payMethod}`,order.id);
          await notify('manager',null,'order','New order #'+order.id,`PKR ${order.total_pkr} — ${payMethod}`,order.id);
          if(auth) await notify('customer',auth.user.id,'order','Order #'+order.id+' received','',order.id);
          const pub=await orderPublic(order);
          return json(201,{order:pub,order_id:pub.id,total:pub.total,discount:pub.discount,
            payment_method:pub.payment_method,payment_instruction:pub.payment_instruction,
            confirmation:'Keep your order number and mobile number to track this order.',
            note:'Keep your order number + phone to track as guest.'});
        }catch(e){ for(const d of done) await store.incrementStock(d.product.id,d.qty); throw e; }
      }
      if((method==='GET'||method==='POST')&&path==='/api/track'){
        if(await throttled(req,'track',30,3600_000)) return err(429,'too many tracking attempts');
        const id=intIn(method==='POST'?body.order_id:url.searchParams.get('order_id'),1,1000000000);
        const phone=normalizePhonePK(method==='POST'?body.phone:url.searchParams.get('phone'));
        const o=id?await store.get('orders',id):null;
        if(!o||normalizePhonePK(o.delivery_phone)!==phone) return err(404,'order not found for that id + phone');
        const pub=await orderPublic(o);
        return json(200,{order:pub,...pub});
      }
      if(method==='POST'&&path==='/api/contact'){
        if(await throttled(req,'contact',5,3600_000)) return err(429,'too many messages');
        const name=str(body.name,100),message=str(body.body||body.message,2000);
        if(!name||!message) return err(400,'name and message required');
        const row=await store.insert('messages',{user_id:auth?.user.id||null,parent_id:null,
          sender_role:auth?auth.user.role:'guest',sender_name:name,
          subject:str(body.subject,200),body:message,order_id:body.order_id?Number(body.order_id):null});
        await notify('admin',null,'message','New contact message',name);
        await notify('manager',null,'message','New contact message',name);
        const note=auth?'Reply will appear in your messages.':'Message stored. Sign in or track your order for updates — guest replies cannot be delivered.';
        return json(201,{id:Number(row.id),message:note,note});
      }

      // ---------- auth ----------
      if(method==='POST'&&path==='/api/auth/register'){
        if(await throttled(req,'register',10,3600_000)) return err(429,'too many registrations');
        const name=str(body.name,100),email=str(body.email,200).toLowerCase(),pw=String(body.password||'');
        const role=body.role==='manager'?'manager':'customer';
        if(!name||!isEmail(email)||pw.length<8) return err(400,'name, valid email and password (8+ chars) required');
        if(body.phone&&!isPhonePK(body.phone)) return err(400,'phone must be 03xxxxxxxxx');
        if(await store.find('users',{email})) return err(409,'account already exists for that email');
        const salt=randToken(16);
        const user=await store.insert('users',{name,email,phone:body.phone?normalizePhonePK(body.phone):null,
          password_hash:hashPassword(pw,salt),salt,role,
          status:role==='manager'?'pending':'active'});
        if(role==='manager'){ await notify('admin',null,'manager_pending','Manager awaiting approval',email);
          return json(201,{id:Number(user.id),status:'pending',
            message:'Manager account registered. It needs admin approval before sign-in.',
            note:'Manager account needs admin approval before sign-in.'}); }
        const s=await issueSession(user);
        return json(201,{user:publicUser(user),csrf_token:s.csrf,
          message:'Registered and signed in.'},{'Set-Cookie':s.cookie});
      }
      if(method==='POST'&&path==='/api/auth/login'){
        if(await throttled(req,'login',30,900_000)) return err(429,'too many sign-in attempts, wait 15 minutes');
        await ensureAdmin();
        const email=str(body.email,200).toLowerCase();
        const user=await store.find('users',{email});
        const pwOk=user&&safeEqual(hashPassword(String(body.password||''),user.salt),user.password_hash);
        if(!user||!pwOk) return err(401,'invalid email or password');
        if(user.status==='pending') return err(403,'account awaiting admin approval');
        if(user.status!=='active') return err(403,'account suspended');
        const s=await issueSession(user);
        return json(200,{user:publicUser(user),csrf_token:s.csrf},{'Set-Cookie':s.cookie});
      }
      if(method==='GET'&&path==='/api/auth/me')
        return json(200,{user:auth?publicUser(auth.user):null,csrf_token:auth?auth.session.csrf_token:null});
      if(method==='POST'&&path==='/api/auth/logout'){
        if(auth) await store.remove('sessions',auth.session.id);
        return json(200,{ok:true},{'Set-Cookie':'session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'});
      }
      if(method==='POST'&&path==='/api/auth/change-password'){
        if(!auth) return err(401,'sign in first');
        const next=String(body.new_password||'');
        if(next.length<8) return err(400,'new password must be 8+ chars');
        if(!safeEqual(hashPassword(String(body.current_password||''),auth.user.salt),auth.user.password_hash))
          return err(401,'current password is wrong');
        const salt=randToken(16);
        await store.update('users',auth.user.id,{password_hash:hashPassword(next,salt),salt});
        await store.removeWhere('sessions',{user_id:auth.user.id});
        const s=await issueSession(auth.user);
        return json(200,{ok:true,csrf_token:s.csrf},{'Set-Cookie':s.cookie});
      }

      // ---------- customer ----------
      if(method==='GET'&&path==='/api/my/orders'){
        if(!auth) return err(401,'sign in first');
        const rows=await store.list('orders',{user_id:auth.user.id},{order:'id DESC'});
        const out=[]; for(const o of rows) out.push(await orderPublic(o));
        return json(200,{orders:out});
      }
      const myOrderMatch=/^\/api\/my\/orders\/(\d+)$/.exec(path);
      if(method==='GET'&&myOrderMatch){
        if(!auth) return err(401,'sign in first');
        const o=await store.get('orders',Number(myOrderMatch[1]));
        if(!o||Number(o.user_id)!==Number(auth.user.id)) return err(404,'order not found');
        return json(200,await orderPublic(o));
      }
      const reorderMatch=/^\/api\/my\/orders\/(\d+)\/reorder$/.exec(path);
      if(method==='POST'&&reorderMatch){
        if(!auth) return err(401,'sign in first');
        const orig=await store.get('orders',Number(reorderMatch[1]));
        if(!orig||Number(orig.user_id)!==Number(auth.user.id)) return err(404,'order not found');
        const items=await store.list('order_items',{order_id:orig.id});
        if(!items.length) return err(400,'original order has no items');
        const lines=[]; let subtotal=0;
        for(const i of items){ const p=await store.get('products',i.product_id);
          if(!p||!Number(p.active)) return err(409,'A product from that order is no longer available.');
          if(Number(p.is_sample)) return err(409,'SAMPLE products cannot be bought.');
          const deal=await activeDeal(p.id);
          const price=deal?Number(deal.deal_price_pkr):Number(p.price_pkr);
          lines.push({product:p,qty:Number(i.qty),price}); subtotal+=price*Number(i.qty); }
        const done=[];
        for(const l of lines){ const dec=await store.decrementStock(l.product.id,l.qty);
          if(!dec){ for(const d of done) await store.incrementStock(d.product.id,d.qty);
            return err(409,`Only ${l.product.stock} left of ${l.product.name}.`); } done.push(l); }
        try{
          const customer=await store.insert('customers',{name:orig.delivery_name,
            phone:orig.delivery_phone,address:orig.delivery_address,city:orig.delivery_city});
          const order=await store.insert('orders',{customer_id:customer.id,user_id:auth.user.id,
            total_pkr:subtotal,discount_pkr:0,coupon_code:null,payment_method:orig.payment_method,
            payment_status:initialPaymentStatus(orig.payment_method),status:'Pending',
            idempotency_key:null,delivery_name:orig.delivery_name,delivery_phone:orig.delivery_phone,
            delivery_address:orig.delivery_address,delivery_city:orig.delivery_city,
            tracking_note:'Order received',stock_restored:0});
          for(const l of lines) await store.insert('order_items',{order_id:order.id,
            product_id:l.product.id,name:l.product.name,price_pkr:l.price,qty:l.qty});
          await notify('admin',null,'order','New order #'+order.id,`Reorder of #${orig.id} — PKR ${subtotal}`,order.id);
          await notify('manager',null,'order','New order #'+order.id,`Reorder of #${orig.id} — PKR ${subtotal}`,order.id);
          const pub=await orderPublic(order);
          return json(201,{order:pub,order_id:pub.id,total:pub.total,
            note:'Reorder placed at current prices with the same delivery details and payment method.'});
        }catch(e){ for(const d of done) await store.incrementStock(d.product.id,d.qty); throw e; }
      }
      if(method==='PUT'&&path==='/api/my/profile'){
        if(!auth) return err(401,'sign in first');
        const name=str(body.name,100);
        if(name.length<2) return err(400,'full name required');
        if(body.phone&&!isPhonePK(body.phone)) return err(400,'phone must be 03xxxxxxxxx');
        const updated=await store.update('users',auth.user.id,
          {name,phone:body.phone?normalizePhonePK(body.phone):null});
        return json(200,{user:publicUser(updated)});
      }
      if(method==='GET'&&path==='/api/my/notifications'||method==='GET'&&path==='/api/notifications'){
        if(!auth) return err(401,'sign in first');
        const all=await store.list('notifications',{},{order:'id DESC',limit:200});
        const mine=all.filter(n=>Number(n.user_id)===Number(auth.user.id)
          ||(auth.user.role==='admin'&&n.audience==='admin')
          ||(auth.user.role==='manager'&&n.audience==='manager')).slice(0,100);
        return json(200,{notifications:mine.map(n=>({id:Number(n.id),type:n.type,title:n.title,
          body:n.body,order_id:n.order_id,is_read:!!Number(n.is_read),created_at:n.created_at})),
          unread:mine.filter(n=>!Number(n.is_read)).length});
      }
      if(method==='POST'&&path==='/api/notifications/read'){
        if(!auth) return err(401,'sign in first');
        for(const n of await store.list('notifications'))
          if(Number(n.user_id)===Number(auth.user.id)
            ||(auth.user.role==='admin'&&n.audience==='admin')
            ||(auth.user.role==='manager'&&n.audience==='manager'))
            await store.update('notifications',n.id,{is_read:1});
        return json(200,{ok:true});
      }
      if(path==='/api/addresses'&&method==='GET'){
        if(!auth) return err(401,'sign in first');
        return json(200,{addresses:await store.list('addresses',{user_id:auth.user.id})});
      }
      if(path==='/api/addresses'&&method==='POST'){
        if(!auth) return err(401,'sign in first');
        const name=str(body.name,100),phone=normalizePhonePK(body.phone),
          address=str(body.address,500),city=str(body.city,80);
        if(!name||!isPhonePK(phone)||address.length<10||!city) return err(400,'name, valid phone, address and city required');
        const row=await store.insert('addresses',{user_id:auth.user.id,label:str(body.label,40)||'Home',
          name,phone,address,city,is_default:body.is_default?1:0});
        return json(201,{id:Number(row.id)});
      }
      const addrMatch=/^\/api\/addresses\/(\d+)$/.exec(path);
      if(method==='DELETE'&&addrMatch){
        if(!auth) return err(401,'sign in first');
        const a=await store.get('addresses',Number(addrMatch[1]));
        if(!a||Number(a.user_id)!==Number(auth.user.id)) return err(404,'address not found');
        await store.remove('addresses',a.id); return json(200,{ok:true});
      }
      if(method==='GET'&&path==='/api/wishlist'){
        if(!auth) return err(401,'sign in first');
        const rows=await store.list('wishlist',{user_id:auth.user.id}); const out=[];
        for(const r of rows){ const p=await store.get('products',r.product_id);
          if(p&&Number(p.active)) out.push(await productPublic(p)); }
        return json(200,{products:out});
      }
      if(method==='POST'&&path==='/api/wishlist'){
        if(!auth) return err(401,'sign in first');
        const pid=intIn(body.product_id,1,1000000000);
        const p=pid?await store.get('products',pid):null;
        if(!p||!Number(p.active)) return err(404,'product not found');
        if(!await store.find('wishlist',{user_id:auth.user.id,product_id:pid}))
          await store.insert('wishlist',{user_id:auth.user.id,product_id:pid});
        return json(200,{ok:true});
      }
      const wishMatch=/^\/api\/wishlist\/(\d+)$/.exec(path);
      if(wishMatch&&(method==='POST'||method==='DELETE')){
        if(!auth) return err(401,'sign in first');
        const pid=Number(wishMatch[1]);
        if(method==='POST'){ if(!await store.find('wishlist',{user_id:auth.user.id,product_id:pid}))
          await store.insert('wishlist',{user_id:auth.user.id,product_id:pid}); }
        else await store.removeWhere('wishlist',{user_id:auth.user.id,product_id:pid});
        return json(200,{ok:true});
      }
      if(method==='POST'&&path==='/api/reviews'){
        if(!auth) return err(401,'sign in to review');
        const p=await store.get('products',Number(body.product_id));
        const rating=intIn(body.rating,1,5);
        if(!p||!rating) return err(400,'product and rating 1-5 required');
        // Verified purchase only: a delivered order containing the product.
        const myOrders=(await store.list('orders',{user_id:auth.user.id})).filter(o=>o.status==='Delivered');
        let bought=false;
        for(const o of myOrders){ const items=await store.list('order_items',{order_id:o.id});
          if(items.some(i=>Number(i.product_id)===Number(p.id))) bought=true; }
        if(!bought) return err(403,'Reviews are for delivered purchases only.');
        if(await store.find('reviews',{user_id:auth.user.id,product_id:p.id}))
          return err(409,'You already reviewed this product.');
        const row=await store.insert('reviews',{user_id:auth.user.id,product_id:p.id,rating,
          comment:str(body.comment,1000)});
        return json(201,{id:Number(row.id)});
      }
      if(method==='GET'&&path==='/api/messages'){
        if(!auth) return err(401,'sign in first');
        const rows=staff()?await store.list('messages',{},{order:'id DESC',limit:200})
          :await store.list('messages',{user_id:auth.user.id},{order:'id DESC'});
        const unread=rows.filter(m=>!Number(m.is_read)
          &&(staff()?['customer','guest','manager'].includes(m.sender_role)
                    :['admin','manager'].includes(m.sender_role))).length;
        return json(200,{messages:rows,unread});
      }
      if(method==='POST'&&path==='/api/messages'){
        if(!auth) return err(401,'sign in first');
        const message=str(body.body||body.message,2000);
        if(!message) return err(400,'message required');
        const row=await store.insert('messages',{user_id:auth.user.id,parent_id:null,
          sender_role:auth.user.role,sender_name:auth.user.name,subject:str(body.subject,200),
          body:message,order_id:body.order_id?Number(body.order_id):null});
        await notify('admin',null,'message','New message',auth.user.name);
        await notify('manager',null,'message','New message',auth.user.name);
        return json(201,{id:Number(row.id)});
      }

      // ---------- uploads (Blobs; product images public, rest private) ----------
      if(method==='POST'&&path==='/api/uploads'){
        if(!staff()) return err(401,'admin/manager sign-in required');
        const b64=String(body.content_base64||'');
        if(!b64||b64.length>7_000_000) return err(400,'file missing or over 5MB');
        const bytes=Buffer.from(b64,'base64');
        if(bytes.length>5_000_000) return err(413,'file over 5MB');
        const magic=(a)=>a.every((b,i)=>bytes[i]===b);
        let mime=null;
        if(magic([0x89,0x50,0x4e,0x47])) mime='image/png';
        else if(magic([0xff,0xd8,0xff])) mime='image/jpeg';
        else if(bytes.length>12&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP') mime='image/webp';
        if(!mime) return err(400,'only PNG, JPEG or WebP product images');
        const key=`product/${auth.user.id}/${randToken(16)}`;
        let blobs; try{ blobs=opts.blobStore?await opts.blobStore():null; }catch{ blobs=null; }
        if(!blobs) return err(503,'File storage (Netlify Blobs) is not available in this environment.');
        await blobs.set(key,bytes,{metadata:{mime,kind:'product'}});
        await store.insert('uploads',{key,owner_id:auth.user.id,kind:'product',mime,visibility:'public',size_bytes:bytes.length});
        return json(201,{key,url:'/api/uploads/'+encodeURIComponent(key),mime});
      }
      const uploadMatch=/^\/api\/uploads\/(.+)$/.exec(path);
      if(method==='GET'&&uploadMatch){
        const key=decodeURIComponent(uploadMatch[1]);
        const meta=await store.find('uploads',{key});
        if(!meta) return err(404,'file not found');
        if(meta.visibility==='private'&&!(auth&&(auth.user.role==='admin'||Number(auth.user.id)===Number(meta.owner_id))))
          return err(403,'private file');
        let blobs; try{ blobs=opts.blobStore?await opts.blobStore():null; }catch{ blobs=null; }
        if(!blobs) return err(503,'File storage unavailable.');
        const data=await blobs.get(key,{type:'arrayBuffer'});
        if(!data) return err(404,'file not found');
        return new Response(data,{status:200,headers:{'Content-Type':meta.mime,
          'X-Content-Type-Options':'nosniff','Cache-Control':'public, max-age=86400'}});
      }

      // ---------- staff (admin + manager; single-store scope) ----------
      if(path.startsWith('/api/admin/')||path.startsWith('/api/manager/')){
        if(!staff()) return err(401,'admin/manager sign-in required');
        const adminOnly=path.startsWith('/api/admin/')&&
          !/^\/api\/admin\/(orders|products|messages|alerts|summary|stats)/.test(path);
        if(adminOnly&&auth.user.role!=='admin') return err(403,'admin only');
        if(method==='GET'&&(path.endsWith('/alerts')||path.endsWith('/summary')||path.endsWith('/stats'))){
          const orders=await store.list('orders');
          const live=orders.filter(o=>o.status!=='Cancelled');
          const products=await store.list('products',{active:1});
          const customers=await store.list('customers');
          const deliveredRevenue=live.filter(o=>o.status==='Delivered').reduce((a,o)=>a+Number(o.total_pkr),0);
          const grossRevenue=live.reduce((a,o)=>a+Number(o.total_pkr),0);
          const base={orders_total:orders.length,orders:orders.length,
            orders_pending:orders.filter(o=>o.status==='Pending').length,
            pending:orders.filter(o=>o.status==='Pending').length,
            revenue_pkr:deliveredRevenue,revenue:grossRevenue,delivered_revenue:deliveredRevenue,
            totalRevenue:grossRevenue,customers:customers.length,
            revenue_note:'Delivered revenue counts delivered orders only; gross revenue excludes cancelled orders.',
            products:products.length,low_stock:products.filter(p=>!Number(p.is_sample)&&Number(p.stock)<=3)
              .map(p=>({id:Number(p.id),name:p.name,stock:Number(p.stock)})),
            awaiting_payment:orders.filter(o=>o.payment_status==='Awaiting manual payment verification').length};
          if(path.endsWith('/alerts')){
            const audience=path.startsWith('/api/admin/')?'admin':'manager';
            const notes=(await store.list('notifications',{audience},{order:'id DESC',limit:100}))
              .map(n=>({id:Number(n.id),type:n.type,title:n.title,body:n.body,
                order_id:n.order_id,is_read:!!Number(n.is_read),created_at:n.created_at}));
            return json(200,{...base,alerts:notes,unread:notes.filter(n=>!n.is_read).length});
          }
          if(path.endsWith('/stats')){
            const dailyMap={};
            for(const o of live){ const d=String(o.created_at||'').slice(0,10);
              if(d) dailyMap[d]=(dailyMap[d]||0)+Number(o.total_pkr); }
            const shipping=[];
            for(const o of orders.filter(x=>['Shipped','In Route'].includes(x.status)))
              shipping.push(await orderPublic(o));
            return json(200,{...base,revenue:deliveredRevenue,
              daily:Object.keys(dailyMap).sort().map(d=>({d,t:dailyMap[d]})),shipping});
          }
          const byStatus={}; for(const o of orders) byStatus[o.status]=(byStatus[o.status]||0)+1;
          const msgs=await store.list('messages');
          return json(200,{...base,
            by_status:Object.keys(byStatus).sort().map(status=>({status,c:byStatus[status]})),
            unread_messages:msgs.filter(m=>!Number(m.is_read)&&['customer','guest'].includes(m.sender_role)).length});
        }
        if(method==='GET'&&path.endsWith('/orders')){
          const rows=await store.list('orders',{},{order:'id DESC',limit:200}); const out=[];
          for(const o of rows) out.push(await orderPublic(o));
          return json(200,{orders:out});
        }
        const orderAction=/^\/api\/(?:admin|manager)\/orders\/(\d+)\/(status|mark-paid|cancel|payment)$/.exec(path);
        if((method==='POST'||method==='PUT')&&orderAction){
          const o=await store.get('orders',Number(orderAction[1]));
          if(!o) return err(404,'order not found');
          if(orderAction[2]==='mark-paid'||orderAction[2]==='payment'){
            if(o.payment_status!=='Awaiting manual payment verification')
              return err(409,'This order is not awaiting manual payment verification.');
            const updated=await store.updateWhere('orders',o.id,
              {payment_status:'Paid (manual verified)'},
              {payment_status:'Awaiting manual payment verification'});
            if(!updated) return err(409,'payment state changed meanwhile');
            await audit(auth.user,'order_mark_paid','order',o.id);
            if(o.user_id) await notify('customer',o.user_id,'payment','Payment verified for order #'+o.id,'',o.id);
            return json(200,{order:await orderPublic(updated)});
          }
          const next=orderAction[2]==='cancel'?'Cancelled':str(body.status,30);
          const result=await setOrderStatus(auth.user,o,next,str(body.note,300));
          if(result.error) return err(409,result.error);
          return json(200,{order:await orderPublic(result.order)});
        }
        if(method==='GET'&&path.endsWith('/products')){
          const rows=await store.list('products',{},{order:'id DESC'}); const out=[];
          for(const p of rows) out.push({...await productPublic(p),active:!!Number(p.active)});
          return json(200,{products:out});
        }
        if(method==='POST'&&path.endsWith('/products')){
          const name=str(body.name,160),category=str(body.category,80),
            price=intIn(body.price_pkr??body.price,0,100000000),stock=intIn(body.stock??0,0,1000000);
          if(!name||!category||price===null||stock===null) return err(400,'name, category, price and stock required');
          if(body.image_url&&!String(body.image_url).startsWith('/api/uploads/')&&safeHttpUrl(body.image_url)===null)
            return err(400,'image_url must be an upload or http(s) URL');
          const p=await store.insert('products',{name,category,price_pkr:price,stock,
            description:str(body.description,2000),image_url:str(body.image_url,500),
            is_sample:body.is_sample?1:0,active:1});
          await audit(auth.user,'product_created','product',p.id);
          return json(201,{product:await productPublic(p)});
        }
        const productAction=/^\/api\/(?:admin|manager)\/products\/(\d+)$/.exec(path);
        if(method==='DELETE'&&productAction){
          const p=await store.get('products',Number(productAction[1]));
          if(!p) return err(404,'product not found');
          // Soft delete: order history keeps its product reference.
          await store.update('products',p.id,{active:0});
          await audit(auth.user,'product_deleted','product',p.id);
          return json(200,{ok:true,note:'Product removed from the storefront. Past orders keep their history.'});
        }
        if((method==='PATCH'||method==='PUT')&&productAction){
          const p=await store.get('products',Number(productAction[1]));
          if(!p) return err(404,'product not found');
          const patch={};
          for(const k of ['name','category','description','image_url'])
            if(body[k]!==undefined) patch[k]=str(body[k],k==='description'?2000:300);
          if(body.price_pkr!==undefined||body.price!==undefined){ const v=intIn(body.price_pkr??body.price,0,100000000); if(v===null) return err(400,'price invalid'); patch.price_pkr=v; }
          if(body.stock!==undefined){ const v=intIn(body.stock,0,1000000); if(v===null) return err(400,'stock invalid'); patch.stock=v; }
          if(body.active!==undefined) patch.active=body.active?1:0;
          if(body.is_sample!==undefined){
            if(auth.user.role!=='admin') return err(403,'only admin can change SAMPLE status');
            patch.is_sample=body.is_sample?1:0; }
          await store.update('products',p.id,patch);
          await audit(auth.user,'product_updated','product',p.id);
          return json(200,{product:await productPublic(await store.get('products',p.id))});
        }
        if(method==='POST'&&path==='/api/admin/deals'){
          const p=await store.get('products',Number(body.product_id));
          const dealPrice=intIn(body.deal_price_pkr,0,100000000);
          const ends=new Date(body.ends_at||'');
          if(!p||dealPrice===null||isNaN(ends)||ends.getTime()<=nowFn())
            return err(400,'product, deal_price_pkr and a future ends_at required');
          if(Number(p.is_sample)) return err(409,'SAMPLE products cannot have deals.');
          const row=await store.insert('deals',{product_id:p.id,deal_price_pkr:dealPrice,
            label:str(body.label,80)||'Deal',ends_at:ends.toISOString(),active:1});
          return json(201,{id:Number(row.id)});
        }
        if(method==='POST'&&path==='/api/admin/coupons'){
          const code=str(body.code,40).toUpperCase(),percent=intIn(body.percent,1,90);
          if(!code||percent===null) return err(400,'code and percent 1-90 required');
          if(await store.find('coupons',{code})) return err(409,'coupon already exists');
          const row=await store.insert('coupons',{code,percent,active:1,
            expires_at:body.expires_at?new Date(body.expires_at).toISOString():null,
            min_total_pkr:intIn(body.min_total_pkr??0,0,100000000)??0,
            max_uses:body.max_uses?intIn(body.max_uses,1,1000000):null,uses:0});
          return json(201,{id:Number(row.id),code});
        }
        if(method==='GET'&&path==='/api/admin/users'){
          const users=await store.list('users',{},{order:'id DESC'});
          return json(200,{users:users.map(publicUser)});
        }
        const userAction=/^\/api\/admin\/users\/(\d+)\/(approve|suspend|activate)$/.exec(path);
        if(method==='POST'&&userAction){
          const u=await store.get('users',Number(userAction[1]));
          if(!u) return err(404,'user not found');
          if(u.role==='admin') return err(409,'admin cannot be suspended');
          const status=userAction[2]==='suspend'?'suspended':'active';
          await store.update('users',u.id,{status});
          if(status==='suspended') await store.removeWhere('sessions',{user_id:u.id});
          await audit(auth.user,'user_'+userAction[2],'user',u.id);
          return json(200,{ok:true,status});
        }
        if(method==='GET'&&path.endsWith('/customers')){
          const rows=await store.list('customers',{},{order:'id DESC',limit:200});
          return json(200,{customers:rows});
        }
        if(method==='GET'&&path.endsWith('/messages')){
          const rows=await store.list('messages',{},{order:'id DESC',limit:200});
          return json(200,{messages:rows,
            unread:rows.filter(m=>!Number(m.is_read)&&['customer','guest'].includes(m.sender_role)).length});
        }
        const replyMatch=/^\/api\/(?:admin|manager)\/messages\/(\d+)\/reply$/.exec(path);
        if(method==='POST'&&replyMatch){
          const parent=await store.get('messages',Number(replyMatch[1]));
          if(!parent) return err(404,'message not found');
          if(!parent.user_id) return err(409,'Guest message has no account — a reply cannot be delivered to them.');
          const message=str(body.body||body.message,2000);
          if(!message) return err(400,'reply required');
          const row=await store.insert('messages',{user_id:parent.user_id,parent_id:parent.id,
            sender_role:auth.user.role,sender_name:auth.user.name,subject:'Re: '+(parent.subject||''),
            body:message,order_id:parent.order_id});
          await notify('customer',parent.user_id,'message','Reply from Ciral',message.slice(0,120));
          return json(201,{id:Number(row.id)});
        }
        if(method==='POST'&&path==='/api/admin/users'){
          const name=str(body.name,100),email=str(body.email,200).toLowerCase(),pw=String(body.password||'');
          const role=str(body.role,20)||'customer';
          if(role==='staff') return err(400,'Staff role is not available on this deployment — create a Manager or Customer instead.');
          if(!['manager','customer'].includes(role)) return err(400,'role must be manager or customer');
          if(!name||!isEmail(email)||pw.length<8) return err(400,'name, valid email and password (8+ chars) required');
          if(body.phone&&!isPhonePK(body.phone)) return err(400,'phone must be 03xxxxxxxxx');
          if(await store.find('users',{email})) return err(409,'account already exists for that email');
          const salt=randToken(16);
          const user=await store.insert('users',{name,email,
            phone:body.phone?normalizePhonePK(body.phone):null,
            password_hash:hashPassword(pw,salt),salt,role,status:'active'});
          await audit(auth.user,'user_created','user',user.id,role);
          return json(201,{user:publicUser(user)});
        }
        const userStatus=/^\/api\/admin\/users\/(\d+)\/status$/.exec(path);
        if(method==='PUT'&&userStatus){
          const u=await store.get('users',Number(userStatus[1]));
          if(!u) return err(404,'user not found');
          if(u.role==='admin') return err(409,'admin cannot be suspended');
          const status=str(body.status,20);
          if(!['active','suspended'].includes(status)) return err(400,'status must be active or suspended');
          await store.update('users',u.id,{status});
          if(status==='suspended') await store.removeWhere('sessions',{user_id:u.id});
          await audit(auth.user,'user_'+status,'user',u.id);
          return json(200,{ok:true,status});
        }
        if(method==='GET'&&path==='/api/admin/audit'){
          const logs=await store.list('audit_log',{},{order:'id DESC',limit:200});
          const out=[];
          for(const l of logs){ const actor=l.actor_id?await store.get('users',l.actor_id):null;
            out.push({id:Number(l.id),created_at:l.created_at,
              admin_name:actor?actor.name:(l.actor_role||'system'),actor_role:l.actor_role,
              action:l.action,target:(l.target_type||'')+(l.target_id?' #'+l.target_id:''),
              details:l.details||''}); }
          return json(200,out);
        }
        if(method==='GET'&&path==='/api/admin/reports'){
          const orders=await store.list('orders');
          const byStatus={}; for(const o of orders) byStatus[o.status]=(byStatus[o.status]||0)+1;
          const deliveredRevenue=orders.filter(o=>o.status==='Delivered').reduce((a,o)=>a+Number(o.total_pkr),0);
          const liveIds=new Set(orders.filter(o=>o.status!=='Cancelled').map(o=>Number(o.id)));
          const items=(await store.list('order_items')).filter(i=>liveIds.has(Number(i.order_id)));
          const topMap={},catMap={};
          for(const i of items){
            const t=topMap[i.name]||(topMap[i.name]={name:i.name,q:0,t:0});
            t.q+=Number(i.qty); t.t+=Number(i.price_pkr)*Number(i.qty);
            const p=await store.get('products',i.product_id);
            const cat=p?p.category:'Unknown';
            const c=catMap[cat]||(catMap[cat]={category:cat,items:0,t:0});
            c.items+=Number(i.qty); c.t+=Number(i.price_pkr)*Number(i.qty);
          }
          return json(200,{orders_by_status:byStatus,delivered_revenue_pkr:deliveredRevenue,
            total:{orders:orders.length,revenue:deliveredRevenue},
            top:Object.values(topMap).sort((a,b)=>b.q-a.q).slice(0,10),
            categories:Object.values(catMap).sort((a,b)=>b.t-a.t),
            note:'Revenue counts delivered orders only. Top products and categories exclude cancelled orders.'});
        }
        if(method==='GET'&&path==='/api/admin/export'){
          const tables=['products','product_images','deals','coupons','customers','orders','order_items',
            'addresses','wishlist','reviews','messages','uploads'];
          const out={app:'ciral',exported_at:new Date(nowFn()).toISOString(),
            note:'Password hashes/salts and sessions excluded. Admin returns from env; other accounts re-register or are re-created.'};
          for(const t of tables) out[t]=await store.list(t);
          out.users=(await store.list('users')).map(u=>({id:Number(u.id),name:u.name,email:u.email,
            phone:u.phone,role:u.role,status:u.status,created_at:u.created_at}));
          await audit(auth.user,'export','app',null);
          return json(200,out,{'Content-Disposition':'attachment; filename="ciral-export.json"'});
        }
        return err(404,'not found');
      }
      return err(404,'not found');
    }catch(e){
      if(e&&e.status) return err(e.status,e.message);
      console.error(e); return err(500,'server error');
    }
  }
  return handle;
}
