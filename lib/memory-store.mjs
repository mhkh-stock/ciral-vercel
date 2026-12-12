// In-memory store with the exact interface of lib/store-pg.mjs (tests,
// import dry-runs). Not used in production.
export function createMemoryStore(seed={}){
  const data={}; const seq={};
  for(const [t,rows] of Object.entries(seed)){ data[t]=rows.map(r=>({...r})); seq[t]=Math.max(0,...rows.map(r=>r.id||0)); }
  const table=(t)=>data[t]||(data[t]=[]);
  const match=(r,where)=>Object.entries(where||{}).every(([k,v])=>{
    if(v&&typeof v==='object'&&'gte' in v) return Number(r[k])>=v.gte;
    if(v&&typeof v==='object'&&'notIn' in v) return !v.notIn.includes(r[k]);
    return String(r[k])===String(v)||r[k]===v;
  });
  return { _data:data,
    async list(t,where={},opts={}){ let rows=table(t).filter(r=>match(r,where)).map(r=>({...r}));
      rows.sort((a,b)=>String(opts.order||'').includes('DESC')?b.id-a.id:a.id-b.id);
      if(opts.offset) rows=rows.slice(opts.offset); if(opts.limit) rows=rows.slice(0,opts.limit); return rows; },
    async get(t,id){ const r=table(t).find(x=>Number(x.id)===Number(id)); return r?{...r}:null; },
    async find(t,where){ const rows=await this.list(t,where,{limit:1}); return rows[0]||null; },
    async insert(t,row){ seq[t]=(seq[t]||0)+1; const r={id:seq[t],created_at:new Date().toISOString(),...row}; if(row.id){r.id=row.id;seq[t]=Math.max(seq[t],row.id);} table(t).push(r); return {...r}; },
    async updateWhere(t,id,patch,extra={}){ const r=table(t).find(x=>Number(x.id)===Number(id)); if(!r||!match(r,extra)) return null; Object.assign(r,patch); return {...r}; },
    async update(t,id,patch){ return this.updateWhere(t,id,patch,{}); },
    async remove(t,id){ const i=table(t).findIndex(x=>Number(x.id)===Number(id)); if(i<0)return false; table(t).splice(i,1); return true; },
    async removeWhere(t,where){ const before=table(t).length; data[t]=table(t).filter(r=>!match(r,where)); return before-data[t].length; },
    async decrementStock(id,qty){ const r=table('products').find(x=>Number(x.id)===Number(id)); if(!r||Number(r.stock)<qty) return null; r.stock=Number(r.stock)-qty; return {...r}; },
    async incrementStock(id,qty){ const r=table('products').find(x=>Number(x.id)===Number(id)); if(!r) return null; r.stock=Number(r.stock)+qty; return {...r}; },
    async throttleCount(kind,hash,since){ return table('throttle_events').filter(x=>x.kind===kind&&x.ip_hash===hash&&x.created_at>since).length; },
    async throttleRecord(kind,hash,at){ table('throttle_events').push({id:table('throttle_events').length+1,kind,ip_hash:hash,created_at:at}); },
    async throttlePrune(before){ data.throttle_events=table('throttle_events').filter(x=>x.created_at>before); },
  };
}
