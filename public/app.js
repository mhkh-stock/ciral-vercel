const $=id=>document.getElementById(id);
let csrf=null,me=null,products=[];
let cart={}; try{cart=JSON.parse(localStorage.getItem('ciral_cart')||'{}');}catch{cart={};}
function toast(m){const t=$('toast');t.textContent=m;t.style.display='block';setTimeout(()=>t.style.display='none',4500);}
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
async function api(path,opts={}){const r=await fetch(path,{headers:{'Content-Type':'application/json',...(csrf?{'x-csrf-token':csrf}:{})},...opts});
 const d=await r.json().catch(()=>({})); if(!r.ok) throw new Error(d.error||('Error '+r.status)); return d;}
const post=(p,b)=>api(p,{method:'POST',body:JSON.stringify(b||{})});
function cartCount(){return Object.values(cart).reduce((a,b)=>a+b,0);}
function saveCart(){localStorage.setItem('ciral_cart',JSON.stringify(cart));$('cartBtn').textContent='Cart ('+cartCount()+')';}
async function loadMe(){const d=await api('/api/auth/me');me=d.user;csrf=d.csrf_token;
 $('who').textContent=me?me.name+' ('+me.role+')':'';$('authBtn').textContent=me?'Sign out':'Sign in';
 $('notifBtn').hidden=!me;renderPanel();}
async function loadCats(){const d=await api('/api/categories');
 $('cat').innerHTML='<option value="">All categories</option>'+d.categories.map(c=>`<option>${esc(c)}</option>`).join('');}
async function loadProducts(){const p=new URLSearchParams();
 if($('q').value)p.set('q',$('q').value); if($('cat').value)p.set('category',$('cat').value);
 p.set('sort',$('sort').value);
 const d=await api('/api/products?'+p);products=d.products;
 $('products').innerHTML=products.length?products.map(x=>`<article class="card">
 ${x.is_sample?'<span class="badge sample">SAMPLE — not for sale</span>':''}
 ${x.deal?`<span class="badge open">${esc(x.deal.label)} until ${esc(String(x.deal.ends_at).slice(0,10))}</span>`:''}
 <h3>${esc(x.name)}</h3><p class="muted">${esc(x.category)}</p><p>${esc(x.description)}</p>
 <p class="price">PKR ${x.effective_price_pkr}${x.deal?' <s class="muted">PKR '+x.price_pkr+'</s>':''}</p>
 <p class="muted">${x.is_sample?'Sample only':x.in_stock?x.stock+' in stock':'Out of stock'}
 ${x.rating?' · ★ '+x.rating+' ('+x.review_count+')':''}</p>
 <div class="rowflex">${x.in_stock?`<button onclick="addCart(${x.id})">Add to cart</button>`:''}
 ${me?`<button class="secondary" onclick="wish(${x.id})">Wishlist</button>`:''}</div></article>`).join('')
 :'<div class="card">No products match.</div>';}
window.addCart=id=>{cart[id]=(cart[id]||0)+1;saveCart();toast('Added to cart');};
window.wish=async id=>{try{await post('/api/wishlist/'+id);toast('Saved to wishlist');}catch(e){toast(e.message);}};
$('cartBtn').onclick=()=>{const box=$('checkout');box.hidden=false;
 const lines=Object.entries(cart).map(([id,q])=>{const p=products.find(x=>x.id==id);
  return p?{p,q}:null;}).filter(Boolean);
 const total=lines.reduce((a,l)=>a+l.p.effective_price_pkr*l.q,0);
 box.innerHTML=`<h2>Checkout</h2>${lines.map(l=>`<div class="rowflex"><span style="flex:1">${esc(l.p.name)} x${l.q}</span>
 <span class="price">PKR ${l.p.effective_price_pkr*l.q}</span>
 <button class="secondary" onclick="setQty(${l.p.id},${l.q-1})">−</button>
 <button class="secondary" onclick="setQty(${l.p.id},${l.q+1})">+</button></div>`).join('')||'<p>Cart is empty.</p>'}
 <p class="price">Total PKR ${total} (delivery free; server re-prices at checkout)</p>
 <label>Full name<input id="oName"></label><label>Phone (03xxxxxxxxx)<input id="oPhone"></label>
 <label>Address<textarea id="oAddr" rows="2"></textarea></label><label>City<input id="oCity"></label>
 <label>Coupon (optional)<input id="oCoupon"></label>
 <label>Payment<select id="oPay"><option>Cash on Delivery</option><option>JazzCash</option>
 <option>Easypaisa</option><option>Bank Transfer</option></select></label>
 <p class="muted">Cash on Delivery: pay when delivered. JazzCash/Easypaisa/Bank: manual payment —
 the store contacts you with details and dispatches only after verifying. No online payment is taken here.</p>
 <button id="placeBtn" onclick="placeOrder()">Place order</button><div id="orderOut"></div>`;
 box.scrollIntoView({behavior:'smooth'});};
window.setQty=(id,q)=>{if(q<=0)delete cart[id];else cart[id]=q;saveCart();$('cartBtn').click();};
let idem=null;
window.placeOrder=async()=>{try{if(!idem)idem='ck-'+Date.now()+'-'+Math.random().toString(36).slice(2,10);
 $('placeBtn').disabled=true;
 const d=await post('/api/checkout',{name:$('oName').value,phone:$('oPhone').value,
  address:$('oAddr').value,city:$('oCity').value,payment_method:$('oPay').value,
  coupon_code:$('oCoupon').value||undefined,idempotency_key:idem,
  items:Object.entries(cart).map(([id,qty])=>({product_id:Number(id),qty}))});
 const o=d.order;idem=null;cart={};saveCart();
 $('orderOut').innerHTML=`<p><b>Order #${o.id} received.</b> Total PKR ${o.total_pkr}.
 ${esc(o.payment_instruction)} Track it with order number + your phone.</p>`;
 loadProducts();}catch(e){toast(e.message);const b=$('placeBtn');if(b)b.disabled=false;}};
$('tBtn').onclick=async()=>{try{const d=await api('/api/track?order_id='+$('tId').value+'&phone='+encodeURIComponent($('tPhone').value));
 const o=d.order;$('trackOut').innerHTML=`<p><b>Order #${o.id}: ${esc(o.status)}</b> — ${esc(o.tracking_note)}<br>
 Total PKR ${o.total_pkr} · ${esc(o.payment_method)} · ${esc(o.payment_status)}<br>
 ${o.items.map(i=>esc(i.name)+' x'+i.qty).join(', ')}</p>`;}catch(e){toast(e.message);}};
function authForm(mode){$('authTitle').textContent=mode;
 $('authBody').innerHTML=`${mode!=='Sign in'?'<label>Name<input id="aName"></label><label>Phone<input id="aPhone"></label>':''}
 <label>Email<input id="aEmail" type="email"></label><label>Password<input id="aPw" type="password"></label>
 ${mode!=='Sign in'?'<label>Account<select id="aRole"><option value="customer">Customer</option><option value="manager">Manager (needs admin approval)</option></select></label>':''}
 <div class="rowflex"><button onclick="doAuth('${mode}')">${mode}</button>
 <button class="secondary" onclick="authForm('${mode==='Sign in'?'Register':'Sign in'}')">${mode==='Sign in'?'Register':'Sign in'}</button></div>`;
 $('authDlg').showModal();}
window.authForm=authForm;
window.doAuth=async mode=>{try{
 if(mode==='Register'){const d=await post('/api/auth/register',{name:$('aName').value,
   email:$('aEmail').value,password:$('aPw').value,phone:$('aPhone').value,role:$('aRole').value});
   if(d.status==='pending'){toast(d.note);$('authDlg').close();return;}}
 else await post('/api/auth/login',{email:$('aEmail').value,password:$('aPw').value});
 $('authDlg').close();await loadMe();loadProducts();toast('Signed in');}catch(e){toast(e.message);}};
$('authBtn').onclick=async()=>{if(me){await post('/api/auth/logout');me=null;csrf=null;await loadMe();}
 else authForm('Sign in');};
$('notifBtn').onclick=async()=>{try{const d=await api('/api/notifications');
 toast(d.notifications.length?d.notifications.slice(0,5).map(n=>n.title).join(' · '):'No alerts');
 await post('/api/notifications/read');}catch(e){toast(e.message);}};
async function renderPanel(){const p=$('panel');
 if(!me){p.hidden=true;return;}
 p.hidden=false;
 try{
  if(me.role==='customer'){const d=await api('/api/my/orders');
   p.innerHTML='<h2>My orders</h2>'+(d.orders.map(o=>`<p><b>#${o.id}</b> ${esc(o.status)} · PKR ${o.total_pkr} · ${esc(o.payment_status)}</p>`).join('')||'<p class="muted">No orders yet.</p>');return;}
  const [sum,orders,prods]=await Promise.all([api('/api/admin/alerts'),api('/api/admin/orders'),api('/api/admin/products')]);
  let adminHtml='';
  if(me.role==='admin'){const users=await api('/api/admin/users');
   adminHtml=`<h3>Users</h3>${users.users.map(u=>`<div class="rowflex"><span style="flex:1">${esc(u.name)} · ${esc(u.email)} · ${esc(u.role)} · ${esc(u.status)}</span>
   ${u.status==='pending'?`<button onclick="userAct(${u.id},'approve')">Approve</button>`:''}
   ${u.role!=='admin'&&u.status==='active'?`<button class="danger" onclick="userAct(${u.id},'suspend')">Suspend</button>`:''}
   ${u.status==='suspended'?`<button onclick="userAct(${u.id},'activate')">Activate</button>`:''}</div>`).join('')}
   <p><a class="btn" href="/api/admin/export">Download data export (JSON)</a></p>`;}
  p.innerHTML=`<h2>${me.role==='admin'?'Admin':'Manager'} panel</h2>
  <p>Pending orders: <b>${sum.orders_pending}</b> · Awaiting manual payment: <b>${sum.awaiting_payment}</b> ·
  Delivered revenue: <b>PKR ${sum.revenue_pkr}</b> <span class="muted">(${esc(sum.revenue_note)})</span></p>
  ${sum.low_stock.length?'<p>Low stock: '+sum.low_stock.map(x=>esc(x.name)+' ('+x.stock+')').join(', ')+'</p>':''}
  <h3>Orders</h3>${orders.orders.map(o=>`<div class="card"><b>#${o.id}</b> ${esc(o.status)} · PKR ${o.total_pkr} ·
   ${esc(o.payment_method)} · ${esc(o.payment_status)}<br>
   <span class="muted">${esc(o.delivery.name)} · ${esc(o.delivery.phone)} · ${esc(o.delivery.address)}, ${esc(o.delivery.city)}</span><br>
   ${o.items.map(i=>esc(i.name)+' x'+i.qty).join(', ')}
   <div class="rowflex">${o.payment_status==='Awaiting manual payment verification'?`<button onclick="orderAct(${o.id},'mark-paid')">Mark payment verified</button>`:''}
   ${o.status==='Pending'?`<button onclick="orderStatus(${o.id},'Shipped')">Ship</button>
   <button class="danger" onclick="orderAct(${o.id},'cancel')">Cancel (restore stock)</button>`:''}
   ${o.status==='Shipped'?`<button onclick="orderStatus(${o.id},'In Route')">Out for delivery</button>`:''}
   ${o.status==='In Route'?`<button onclick="orderStatus(${o.id},'Delivered')">Delivered</button>`:''}</div></div>`).join('')||'<p class="muted">No orders yet.</p>'}
  <h3>Products</h3>${prods.products.map(x=>`<div class="rowflex"><span style="flex:1"><b>${esc(x.name)}</b>
   ${x.is_sample?'<span class="badge sample">SAMPLE</span>':''} PKR ${x.price_pkr} · stock ${x.stock}</span>
   <button class="secondary" onclick="editStock(${x.id})">Set stock</button></div>`).join('')}
  <h3>Add product</h3><label>Name<input id="pName"></label><label>Category<input id="pCat"></label>
  <label>Price PKR<input id="pPrice" type="number"></label><label>Stock<input id="pStock" type="number" value="0"></label>
  <label>Description<textarea id="pDesc" rows="2"></textarea></label>
  <button onclick="addProduct()">Add product</button>${adminHtml}`;
 }catch(e){p.innerHTML='<p>'+esc(e.message)+'</p>';}}
window.orderAct=async(id,a)=>{try{await post(`/api/admin/orders/${id}/${a}`);toast('Done');renderPanel();loadProducts();}catch(e){toast(e.message);}};
window.orderStatus=async(id,s)=>{try{await post(`/api/admin/orders/${id}/status`,{status:s});toast('Order '+s);renderPanel();}catch(e){toast(e.message);}};
window.userAct=async(id,a)=>{try{await post(`/api/admin/users/${id}/${a}`);toast('Done');renderPanel();}catch(e){toast(e.message);}};
window.editStock=async id=>{const v=prompt('New stock');if(v===null)return;
 try{await api('/api/admin/products/'+id,{method:'PATCH',body:JSON.stringify({stock:Number(v)})});renderPanel();loadProducts();}catch(e){toast(e.message);}};
window.addProduct=async()=>{try{await post('/api/admin/products',{name:$('pName').value,category:$('pCat').value,
 price_pkr:Number($('pPrice').value),stock:Number($('pStock').value),description:$('pDesc').value});
 toast('Product added');renderPanel();loadCats();loadProducts();}catch(e){toast(e.message);}};
$('searchBtn').onclick=()=>loadProducts().catch(e=>toast(e.message));
$('cSend').onclick=async()=>{try{const d=await post('/api/contact',{name:$('cName').value,subject:$('cSubj').value,body:$('cMsg').value});
 $('cNote').textContent=d.note;}catch(e){toast(e.message);}};
saveCart();loadCats().then(loadProducts).then(loadMe).catch(e=>toast(e.message));
