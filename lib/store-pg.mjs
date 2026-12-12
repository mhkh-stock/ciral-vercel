// Generic parameterised Postgres store over whitelisted tables/columns
// (lib/schema.mjs). query(text,params) -> {rows} (Netlify DB pool / pg-mem).
import { TABLES } from './schema.mjs';
function cols(table){ const c=TABLES[table]; if(!c) throw new Error('unknown table '+table); return c; }
function pick(table,row){ const allowed=new Set(cols(table)); const out={}; for(const [k,v] of Object.entries(row||{})){ if(allowed.has(k)&&v!==undefined) out[k]=v; } return out; }
function norm(row){ if(!row) return row; const out={...row}; for(const [k,v] of Object.entries(out)){ if(v instanceof Date) out[k]=v.toISOString(); } return out; }
export function createPgStore(query){
  async function list(table,where={},opts={}){
    const w=pick(table,where); const keys=Object.keys(w); const params=keys.map(k=>w[k]);
    let sql=`SELECT * FROM ${table}`+(keys.length?` WHERE ${keys.map((k,i)=>`${k}=$${i+1}`).join(' AND ')}`:'');
    sql+=` ORDER BY ${opts.order||'id ASC'}`;
    if(opts.limit){ params.push(opts.limit); sql+=` LIMIT $${params.length}`; }
    if(opts.offset){ params.push(opts.offset); sql+=` OFFSET $${params.length}`; }
    const {rows}=await query(sql,params); return rows.map(norm);
  }
  async function get(table,id){ const {rows}=await query(`SELECT * FROM ${table} WHERE id=$1`,[id]); return rows.length?norm(rows[0]):null; }
  async function find(table,where){ const rows=await list(table,where,{limit:1}); return rows[0]||null; }
  async function insert(table,row){
    const r=pick(table,row); const keys=Object.keys(r);
    const {rows}=await query(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map((_,i)=>'$'+(i+1)).join(',')}) RETURNING *`,keys.map(k=>r[k]));
    return norm(rows[0]);
  }
  // Conditional update: extraWhere values may be {gte:n}/{notIn:[...]} guards.
  async function updateWhere(table,id,patch,extraWhere={}){
    const p=pick(table,patch); const keys=Object.keys(p); if(!keys.length) return get(table,id);
    const params=keys.map(k=>p[k]); const sets=keys.map((k,i)=>`${k}=$${i+1}`);
    const conds=[`id=$${params.length+1}`]; params.push(id);
    for(const [k,v] of Object.entries(extraWhere)){
      if(!cols(table).includes(k)) throw new Error('unknown column '+k);
      if(v&&typeof v==='object'&&'gte' in v){ params.push(v.gte); conds.push(`${k}>=$${params.length}`); }
      else if(v&&typeof v==='object'&&'notIn' in v){ const ph=v.notIn.map(x=>{params.push(x);return '$'+params.length;}); conds.push(`${k} NOT IN (${ph.join(',')})`); }
      else { params.push(v); conds.push(`${k}=$${params.length}`); }
    }
    const {rows}=await query(`UPDATE ${table} SET ${sets.join(',')} WHERE ${conds.join(' AND ')} RETURNING *`,params);
    return rows.length?norm(rows[0]):null;
  }
  async function update(table,id,patch){ return updateWhere(table,id,patch,{}); }
  async function remove(table,id){ const {rows}=await query(`DELETE FROM ${table} WHERE id=$1 RETURNING id`,[id]); return rows.length>0; }
  async function removeWhere(table,where){ const w=pick(table,where); const keys=Object.keys(w);
    const {rows}=await query(`DELETE FROM ${table} WHERE ${keys.map((k,i)=>`${k}=$${i+1}`).join(' AND ')} RETURNING id`,keys.map(k=>w[k])); return rows.length; }
  return { list,get,find,insert,update,updateWhere,remove,removeWhere,
    async decrementStock(id,qty){ const {rows}=await query('UPDATE products SET stock=stock-CAST($2 AS INTEGER) WHERE id=$1 AND stock>=CAST($3 AS INTEGER) RETURNING *',[id,qty,qty]); return rows.length?norm(rows[0]):null; },
    async incrementStock(id,qty){ const {rows}=await query('UPDATE products SET stock=stock+CAST($2 AS INTEGER) WHERE id=$1 RETURNING *',[id,qty]); return rows.length?norm(rows[0]):null; },
    async throttleCount(kind,hash,sinceMs){ const {rows}=await query('SELECT COUNT(*)::int AS c FROM throttle_events WHERE kind=$1 AND ip_hash=$2 AND created_at>$3',[kind,hash,sinceMs]); return rows[0].c; },
    async throttleRecord(kind,hash,nowMs){ await query('INSERT INTO throttle_events(kind,ip_hash,created_at) VALUES($1,$2,$3)',[kind,hash,nowMs]); },
    async throttlePrune(beforeMs){ await query('DELETE FROM throttle_events WHERE created_at<=$1',[beforeMs]); },
  };
}
