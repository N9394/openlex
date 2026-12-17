"use strict"

/** Read and JSON-parse a request body, rejecting when it exceeds limitMb or is not JSON. */
function readBody(req, limitMb = 5) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let done = false
    const fail = (err) => { if (done) return; done = true; reject(err) }
    req.on('data', (c) => {
      if (done) return
      size += c.length
      if (size > limitMb * 1024 * 1024) { const e = new Error('body too large'); e.status = 413; fail(e); req.pause() } // pause, not destroy: outer catch must still be able to send the 413 response
      else chunks.push(c)
    })
    req.on('end', () => {
      if (done) return
      done = true
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) }
      catch { const e = new Error('invalid JSON'); e.status = 400; reject(e) }
    })
    req.on('error', (err) => fail(err))
  })
}

module.exports = { readBody }
