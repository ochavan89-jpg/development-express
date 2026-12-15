const assert = require('node:assert/strict')
const http = require('node:http')
const test = require('node:test')
const jwt = require('jsonwebtoken')

const app = require('../server')
const { pool } = require('../config/db')

const originalEnv = { ...process.env }
const originalQuery = pool.query

const request = (method, path, { body, token } = {}) => new Promise((resolve, reject) => {
  const server = app.listen(0, () => {
    const payload = body ? JSON.stringify(body) : undefined
    const options = {
      method,
      port: server.address().port,
      path,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    }
    const req = http.request(options, (res) => {
      let raw = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { raw += chunk })
      res.on('end', () => {
        server.close()
        resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null })
      })
    })
    req.on('error', (err) => {
      server.close()
      reject(err)
    })
    if (payload) req.write(payload)
    req.end()
  })
})

test.afterEach(() => {
  process.env = { ...originalEnv }
  pool.query = originalQuery
})

test('production login does not fall back to demo users when the database fails', async () => {
  process.env.NODE_ENV = 'production'
  process.env.JWT_SECRET = 'test-secret'
  pool.query = async () => { throw new Error('database unavailable') }

  const res = await request('POST', '/api/auth/login', {
    body: { username: 'admin', password: 'admin123' },
  })

  assert.equal(res.status, 503)
  assert.equal(res.body.success, false)
})

test('production auth does not trust token payloads when the database lookup fails', async () => {
  process.env.NODE_ENV = 'production'
  process.env.JWT_SECRET = 'test-secret'
  pool.query = async () => { throw new Error('database unavailable') }
  const token = jwt.sign({ id: 1, username: 'admin', role: 'admin' }, process.env.JWT_SECRET)

  const res = await request('GET', '/api/auth/profile', { token })

  assert.equal(res.status, 503)
  assert.equal(res.body.success, false)
})

test('public registration always creates a client account', async () => {
  process.env.NODE_ENV = 'production'
  process.env.JWT_SECRET = 'test-secret'
  let insertedRole
  pool.query = async (sql, params) => {
    insertedRole = params[5]
    return {
      rows: [{
        id: 42,
        username: params[0],
        email: params[1],
        full_name: params[3],
        role: insertedRole,
      }],
    }
  }

  const res = await request('POST', '/api/auth/register', {
    body: {
      username: 'attacker',
      email: 'attacker@example.com',
      password: 'secret123',
      full_name: 'Attacker',
      role: 'admin',
    },
  })

  assert.equal(res.status, 201)
  assert.equal(insertedRole, 'client')
  assert.equal(res.body.data.user.role, 'client')
})
