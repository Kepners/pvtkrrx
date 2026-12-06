// qBittorrent login across versions.
//
// Before 5.2, login answers 200 "Ok." with a SID cookie, and a request that is
// not logged in gets 403. From 5.2, login answers an empty 204 with a
// QBT_SID_<port> cookie, and both a wrong password and a request that is not
// logged in get 401. PVTKRRX must log in to both, and still report a wrong password.
'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const { QBitClient } = require('../src/clients/qbittorrent')

function startFakeQbit(style) {
  const modern = style === 'modern'
  const cookieName = modern ? 'QBT_SID_8080' : 'SID'
  const sessionId = `${style}-session`
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      if (req.url === '/api/v2/auth/login') {
        const params = new URLSearchParams(body)
        if (params.get('username') === 'admin' && params.get('password') === 'right') {
          res.setHeader('Set-Cookie', `${cookieName}=${sessionId}; HttpOnly; path=/`)
          if (modern) { res.statusCode = 204; return res.end() }
          return res.end('Ok.')
        }
        if (modern) { res.statusCode = 401; return res.end() }
        return res.end('Fails.')
      }
      const loggedIn = String(req.headers.cookie || '').includes(`${cookieName}=${sessionId}`)
      if (!loggedIn) { res.statusCode = modern ? 401 : 403; return res.end() }
      if (req.url === '/api/v2/app/version') return res.end(modern ? 'v5.3.1' : 'v4.6.3')
      res.statusCode = 404
      res.end()
    })
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

async function main() {
  for (const style of ['legacy', 'modern']) {
    const server = await startFakeQbit(style)
    const url = `http://127.0.0.1:${server.address().port}`
    try {
      const good = new QBitClient(url, 'admin', 'right')
      const version = await good.request('/api/v2/app/version', { expect: 'text' })
      assert.equal(version, style === 'modern' ? 'v5.3.1' : 'v4.6.3', `${style}: logs in and reads data`)

      const bad = new QBitClient(url, 'admin', 'wrong')
      await assert.rejects(
        () => bad.request('/api/v2/app/version', { expect: 'text' }),
        /invalid credentials/,
        `${style}: a wrong password is still reported as wrong`
      )
    } finally {
      server.close()
    }
  }
  console.log('Smoke qBit login passed (qBittorrent before 5.2 and 5.2+)')
}

main().then(() => process.exit(0)).catch((error) => {
  console.error(error)
  process.exit(1)
})
