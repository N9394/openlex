"use strict"
/**
 * Global 500 handler must not leak raw err.message (can contain paths/argv/
 * upstream canary). Item181 B0 / PR #279 rebased.
 *
 *   node --test test/server_error_sanitize.test.js
 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const path = require("node:path")

test("global handler: 500 returns constant internal error; 4xx keeps sanitized message (no raw leak)", () => {
  const script = `
const fs=require('fs'),os=require('os'),path=require('path'),http=require('http'),net=require('net');
const DATA=fs.mkdtempSync(path.join(os.tmpdir(),'openlex-srv500-'));
process.env.LEXVAULT_DATA_DIR=DATA;
process.env.OPENLEX_DATA_DIR=DATA;
process.env.OPENLEX_MONITORS='0';
function post(port,p,body,hostPort){
  return new Promise((resolve,reject)=>{
    const data=JSON.stringify(body||{});
    const req=http.request({hostname:'127.0.0.1',port,path:p,method:'POST',
      headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data),Host:'localhost:'+hostPort,Authorization:'Bearer '+require('./src/hub').ensureToken()}
    },(res)=>{ let buf=''; res.setEncoding('utf8'); res.on('data',c=>buf+=c); res.on('end',()=>{
      let json=null; try{json=JSON.parse(buf)}catch{} resolve({status:res.statusCode,body:buf,json});
    });});
    req.on('error',reject); req.write(data); req.end();
  });
}
function waitListening(port, ms){
  const start=Date.now();
  return new Promise((resolve,reject)=>{
    (function tick(){
      const s=net.createConnection(port,'127.0.0.1');
      s.once('connect', ()=>{ s.destroy(); resolve(); });
      s.once('error', ()=>{ if(Date.now()-start>ms) return reject(new Error('server not listening')); setTimeout(tick,50); });
    })();
  });
}
(async()=>{
  const free=net.createServer();
  await new Promise(r=>free.listen(0,'127.0.0.1',r));
  const port=free.address().port;
  await new Promise(r=>free.close(r));
  process.env.LEXVAULT_SIDECAR_PORT=String(port);
  const CANARY='CANARY_PATH_/secret/argv/token=LEAKME';
  const session=require('./src/session');
  session.handle=()=>{ throw new Error(CANARY); };
  require('./src/server'); // main contract: require starts listening
  await waitListening(port, 5000);
  const config=require('./src/config');
  for (const i of [1,2]) {
    const r=await post(port,'/api/sessions',{},config.PORT);
    if(r.status!==500) throw new Error('run'+i+' status='+r.status+' body='+r.body);
    if(r.json?.error!=='internal error') throw new Error('run'+i+' error='+JSON.stringify(r.json));
    if(r.body.includes(CANARY)||r.body.includes('/secret/')||r.body.includes('LEAKME')) throw new Error('run'+i+' leak='+r.body);
  }
  // Non-500 coded errors keep status and a sanitized message (no raw secret leak).
  const SECRET='sk-SECRET123456789LEAK';
  session.handle=()=>{ const e=new Error('bad request '+SECRET); e.status=400; throw e; };
  const r2=await post(port,'/api/sessions',{},config.PORT);
  if(r2.status!==400) throw new Error('coded status='+r2.status+' body='+r2.body);
  if(!r2.json || typeof r2.json.error!=='string' || !r2.json.error) throw new Error('coded error missing='+r2.body);
  if(r2.body.includes(SECRET)||r2.body.includes('SECRET123456789LEAK')) throw new Error('coded leak='+r2.body);
  process.exit(0);
})().catch(e=>{ console.error(e); process.exit(1); });
`
  const r = spawnSync(process.execPath, ["-e", script], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, LEXVAULT_DATA_DIR: undefined, OPENLEX_DATA_DIR: undefined, LEXVAULT_SIDECAR_PORT: undefined },
    encoding: "utf8",
    timeout: 30000,
  })
  const out = (r.stdout || "") + (r.stderr || "")
  assert.equal(r.status, 0, `child failed (status=${r.status} signal=${r.signal})\n${out}`)
  // The child asserts: 500 body is constant "internal error" with no canary.
  // Server-side console.error may include the full error for diagnostics (by design).
})
