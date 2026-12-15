"use strict"
/**
 * local.js provider must not leak raw upstream body/canary in thrown errors
 * and must attach status for status-aware handling (item 205 / 169 / 204).
 *
 *   node --test test/local_error_sanitize.test.js
 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { spawnSync } = require("node:child_process")
const path = require("node:path")

function runCase(fnName) {
  const script = `
const http=require('http');
const CANARY='CANARY_LOCAL_500_/secret/token=LEAKME';
(async()=>{
  const srv=http.createServer((req,res)=>{
    let b=''; req.on('data',c=>b+=c); req.on('end',()=>{
      res.writeHead(500,{'content-type':'text/plain'});
      res.end('upstream boom '+CANARY+' body');
    });
  });
  await new Promise(r=>srv.listen(0,'127.0.0.1',r));
  const port=srv.address().port;
  process.env.LEXVAULT_LLM_URL='http://127.0.0.1:'+port;
  process.env.LEXVAULT_LLM_URL_STRICT='1';
  process.env.OPENLEX_LLM_URL='http://127.0.0.1:'+port;
  process.env.LEXVAULT_DATA_DIR=require('fs').mkdtempSync(require('path').join(require('os').tmpdir(),'ol-local-'));
  process.env.OPENLEX_DATA_DIR=process.env.LEXVAULT_DATA_DIR;
  // fresh module state
  for (const k of Object.keys(require.cache)) delete require.cache[k];
  const local=require('./src/providers/local');
  const opts={maxTokens:16,timeoutMs:2000,profile:{temperature:0,thinking:false}};
  const msgs=[{role:'user',content:'hi'}];
  let err;
  try {
    if (${JSON.stringify(fnName)}==='chat') await local.chat(msgs,opts);
    else if (${JSON.stringify(fnName)}==='chatWithReasoning') await local.chatWithReasoning(msgs,opts);
    else if (${JSON.stringify(fnName)}==='chatStream') { for await (const _ of local.chatStream(msgs,opts)) {} }
    else throw new Error('unknown');
  } catch(e) { err=e; }
  srv.close();
  if(!err){ console.log(JSON.stringify({threw:false})); process.exit(0); }
  console.log(JSON.stringify({threw:true,name:err.name,message:err.message,status:err.status,statusCode:err.statusCode,hasBody:Object.prototype.hasOwnProperty.call(err,'body'),bodyType:typeof err.body,canaryInMessage:err.message.includes(CANARY),secretInMessage:err.message.includes('/secret/'),leakInMessage:err.message.includes('LEAKME')}));
  process.exit(0);
})().catch(e=>{ console.error(e); process.exit(1); });
`
  const r = spawnSync(process.execPath, ["-e", script], {
    cwd: path.join(__dirname, ".."),
    env: { ...process.env },
    encoding: "utf8",
    timeout: 30000,
  })
  const out = (r.stdout || "").trim().split("\n").filter(Boolean)
  const last = out[out.length - 1] || ""
  let obj = null
  try { obj = JSON.parse(last) } catch {}
  return { status: r.status, obj, raw: (r.stdout || "") + (r.stderr || "") }
}

for (const fn of ["chat", "chatWithReasoning", "chatStream"]) {
  test(`local.${fn} 500+canary: attaches status, sanitizes message (no canary/body leak)`, () => {
    const r = runCase(fn)
    assert.equal(r.status, 0, `child exited badly\n${r.raw}`)
    assert.ok(r.obj && r.obj.threw, `expected throw\n${r.raw}`)
    assert.equal(r.obj.status, 500, `status attached (${fn})\n${r.raw}`)
    assert.equal(r.obj.statusCode, 500, `statusCode attached (${fn})\n${r.raw}`)
    assert.equal(r.obj.canaryInMessage, false, `canary leaked in message (${fn})\n${r.raw}`)
    assert.equal(r.obj.secretInMessage, false, `path leaked in message (${fn})\n${r.raw}`)
    assert.equal(r.obj.leakInMessage, false, `token leaked in message (${fn})\n${r.raw}`)
    // message should be a safe label (contains status code context is ok, but no raw body)
    assert.match(r.obj.message, /HTTP 500|llama\.cpp|local/i, `message should be a safe label (${fn})\n${r.raw}`)
  })
}
