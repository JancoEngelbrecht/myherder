// Fake push service for the end-to-end test: records every push it receives
// (headers + decrypted content) and answers with a status the test chooses.
//   POST /push/:id          what web-push calls (the subscription endpoint)
//   PUT  /keys/:id          { privateKey, auth }  base64url, from the test
//   PUT  /status/:id        { code }  answer for this subscription (default 201)
//   GET  /received          everything recorded;  DELETE /received  clears it
const https = require('https')
const crypto = require('crypto')
const fs = require('fs')
const { execFileSync } = require('child_process')

execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=fakepush',
    '-keyout',
    '/tmp/key.pem',
    '-out',
    '/tmp/cert.pem',
  ],
  { stdio: 'ignore' }
)

const keys = new Map()
const statuses = new Map()
let received = []

const hkdf = (ikm, salt, info, length) =>
  Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length))

// RFC 8291 (aes128gcm): what a phone does with the encrypted body
function decrypt(body, { privateKey, auth }) {
  const salt = body.subarray(0, 16)
  const idLen = body[20]
  const serverPublic = body.subarray(21, 21 + idLen)
  const cipher = body.subarray(21 + idLen)
  const ecdh = crypto.createECDH('prime256v1')
  ecdh.setPrivateKey(Buffer.from(privateKey, 'base64url'))
  const secret = ecdh.computeSecret(serverPublic)
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), serverPublic])
  const ikm = hkdf(secret, Buffer.from(auth, 'base64url'), keyInfo, 32)
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16)
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12)
  const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce)
  decipher.setAuthTag(cipher.subarray(cipher.length - 16))
  const padded = Buffer.concat([
    decipher.update(cipher.subarray(0, cipher.length - 16)),
    decipher.final(),
  ])
  let end = padded.length
  while (end > 0 && padded[end - 1] === 0) end--
  return padded.subarray(0, end - 1).toString('utf8') // drop the 0x02 delimiter
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
  })
}

const server = https.createServer(
  { key: fs.readFileSync('/tmp/key.pem'), cert: fs.readFileSync('/tmp/cert.pem') },
  async (req, res) => {
    const body = await readBody(req)
    const [, route, id] = req.url.split('/')
    const json = (code, data) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (route === 'push' && req.method === 'POST') {
      const status = statuses.get(id) || 201
      const entry = { id, status, headers: req.headers, at: new Date().toISOString() }
      if (status < 300 && keys.has(id)) {
        try {
          entry.payload = JSON.parse(decrypt(body, keys.get(id)))
        } catch (err) {
          entry.decryptError = err.message
        }
      }
      received.push(entry)
      res.writeHead(status)
      return res.end()
    }
    if (route === 'keys' && req.method === 'PUT') {
      keys.set(id, JSON.parse(body.toString()))
      return json(200, { ok: true })
    }
    if (route === 'status' && req.method === 'PUT') {
      statuses.set(id, JSON.parse(body.toString()).code)
      return json(200, { ok: true })
    }
    if (route === 'received' && req.method === 'GET') return json(200, received)
    if (route === 'received' && req.method === 'DELETE') {
      received = []
      return json(200, { ok: true })
    }
    json(404, { error: 'unknown' })
  }
)
server.listen(8443, () => console.log('fakepush listening on 8443'))
