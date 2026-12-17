/**
 * Read and parse a JSON request body with a size cap.
 * Pauses the request on oversize (does not destroy) so the caller can still
 * send a 413 response. Returns {} for an empty body.
 *
 * @param {import('http').IncomingMessage} req
 * @param {number} [limitMb=5]
 * @returns {Promise<any>}
 */
function readBody(req, limitMb = 5) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limitMb * 1024 * 1024) { const e = new Error('body too large'); e.status = 413; reject(e); req.pause() } // pause, not destroy: outer catch must still be able to send the 413 response
      else chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) }
      catch { const e = new Error('invalid JSON'); e.status = 400; reject(e) }
    })
    req.on('error', reject)
  })
}

module.exports = { readBody }
