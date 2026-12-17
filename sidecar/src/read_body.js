/**
 * Read and parse a JSON request body with a size cap.
 * Destroys the request on oversize. Returns {} for an empty body.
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
      if (size > limitMb * 1024 * 1024) { reject(new Error('body too large')); req.destroy() }
      else chunks.push(c)
    })
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) }
      catch { reject(new Error('invalid JSON')) }
    })
    req.on('error', reject)
  })
}

module.exports = { readBody }
