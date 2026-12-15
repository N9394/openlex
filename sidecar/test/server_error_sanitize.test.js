"use strict"
/**
 * Global 500 handler must not leak raw err.message (can contain paths/argv/
 * upstream canary). Item181 B0 / task dfe4e33d7f07.
 *
 *   node --test test/server_error_sanitize.test.js
 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const path = require("node:path")

test("global 500 handler returns generic message (no raw err.message leak)", () => {
  const script = `
const fs=require('fs'),os=require('os'),path=require('path'),http=require('http');
const DATA=fs.mkdtempSync(path.join(os.tmpdir(),'openlex-srv500-'));
process.env.LEXVAULT_DATA_DIR=DATA;
process.env.OPENLEX_DATA_DIR=DATA;
process.env.OPENLEX_MONITORS='0';
process.env.OPENLEX_PORT='0';
const CANARY='CANARY_PATH_/secret/argv/token=LEAKME';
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
(async()=>{
  const session=require('./src/session');
  session.handle=()=>{ throw new Error(CANARY); };
  const {handle}=require('./src/server');
  const config=require('./src/config');
  const srv=http.createServer(handle);
  await new Promise(r=>srv.listen(0,'127.0.0.1',r));
  const port=srv.address().port;
  for (const i of [1,2]) {
    const r=await post(port,'/api/sessions',{},config.PORT);
    if(r.status!==500) throw new Error('run'+i+' status='+r.status+' body='+r.body);
    if(r.json?.error!=='internal error') throw new Error('run'+i+' error='+JSON.stringify(r.json));
    if(r.body.includes(CANARY)||r.body.includes('/secret/')||r.body.includes('LEAKME')) throw new Error('run'+i+' leak='+r.body);
  }
  // Coded client errors keep their status + message (main err.status contract).
  session.handle=()=>{ const e=new Error('invalid JSON'); e.status=400; throw e; };
  const r2=await post(port,'/api/sessions',{},config.PORT);
  if(r2.status!==400) throw new Error('coded status='+r2.status+' body='+r2.body);
  if(r2.json?.error!=='invalid JSON') throw new Error('coded error='+JSON.stringify(r2.json));
  srv.close();
  process.exit(0);
})().catch(e=>{ console.error(e); process.exit(1); });
`
  const r = spawnSync(process.execPath, ["-e", script], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env, LEXVAULT_DATA_DIR: undefined, OPENLEX_DATA_DIR: undefined },
    encoding: "utf8",
    timeout: 30000,
  })
  const out = (r.stdout || "") + (r.stderr || "")
  assert.equal(r.status, 0, `child failed (status=${r.status} signal=${r.signal})\n${out}`)
  // The child asserts the HTTP response body is generic and contains no canary.
  // Server-side console.error may include the error for diagnostics (by design).
})
