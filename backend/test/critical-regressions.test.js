const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const jwt = require('jsonwebtoken')

process.env.JWT_SECRET = 'test-secret'

const { pool } = require('../config/db')
const app = require('../server')

const originalQuery = pool.query
const originalConnect = pool.connect

test.afterEach(() => {
  pool.query = originalQuery
  pool.connect = originalConnect
  delete process.env.DEMO_MODE
  process.env.NODE_ENV = 'test'
})

function request(method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const payload = body ? JSON.stringify(body) : undefined
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port: server.address().port,
          path,
          method,
          headers: {
            ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks = []
          res.on('data', (chunk) => chunks.push(chunk))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            let parsed = text
            try { parsed = JSON.parse(text) } catch {}
            server.close(() => resolve({ status: res.statusCode, body: parsed }))
          })
        }
      )
      req.on('error', (err) => server.close(() => reject(err)))
      if (payload) req.write(payload)
      req.end()
    })
  })
}

test('auth routes are mounted and public registration cannot create privileged users', async () => {
  process.env.NODE_ENV = 'test'
  let insertedParams
  pool.query = async (sql, params) => {
    assert.match(sql, /INSERT INTO de_users/)
    insertedParams = params
    return {
      rows: [{
        id: 42,
        username: params[0],
        email: params[1],
        full_name: params[3],
        role: params[5],
      }],
    }
  }

  const res = await request('POST', '/api/auth/register', {
    body: {
      username: 'attacker',
      email: 'attacker@example.com',
      password: 'pass12345',
      full_name: 'Privileged Attacker',
      role: 'admin',
    },
  })

  assert.equal(res.status, 201)
  assert.equal(insertedParams[5], 'client')
  assert.equal(res.body.data.user.role, 'client')
})

test('production auth does not trust token payload when the user store fails', async () => {
  process.env.NODE_ENV = 'production'
  const token = jwt.sign(
    { id: 1, username: 'admin', role: 'admin', full_name: 'Admin User', email: 'admin@example.com' },
    process.env.JWT_SECRET
  )
  pool.query = async () => {
    throw new Error('database unavailable')
  }

  const res = await request('GET', '/api/auth/profile', {
    headers: { authorization: `Bearer ${token}` },
  })

  assert.equal(res.status, 503)
  assert.equal(res.body.message, 'Authentication temporarily unavailable')
})

test('booking completion is idempotent and debits wallet only once', async () => {
  process.env.NODE_ENV = 'test'
  const token = jwt.sign(
    { id: 1, username: 'admin', role: 'admin', full_name: 'Admin User', email: 'admin@example.com' },
    process.env.JWT_SECRET
  )
  const booking = { id: 9, client_id: 3, operator_id: 4, status: 'active', hourly_rate: 1500 }
  let walletBalance = 10000
  const walletTransactions = []

  pool.query = async () => ({
    rows: [{ id: 1, username: 'admin', email: 'admin@example.com', role: 'admin', full_name: 'Admin User', is_active: true }],
  })
  pool.connect = async () => ({
    query: async (sql, params = []) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] }
      if (/SELECT \* FROM bookings/.test(sql)) return { rows: [booking] }
      if (/SELECT wallet_balance FROM de_users/.test(sql)) return { rows: [{ wallet_balance: walletBalance }] }
      if (/UPDATE bookings/.test(sql)) {
        booking.status = 'completed'
        booking.actual_hours = params[0]
        booking.total_amount = params[1]
        return { rows: [booking] }
      }
      if (/UPDATE de_users/.test(sql)) {
        walletBalance = params[0]
        return { rows: [] }
      }
      if (/INSERT INTO wallet_transactions/.test(sql)) {
        walletTransactions.push(params)
        return { rows: [] }
      }
      throw new Error(`Unexpected SQL: ${sql}`)
    },
    release: () => {},
  })

  const headers = { authorization: `Bearer ${token}` }
  const first = await request('PUT', '/api/bookings/9/complete', { headers, body: { actual_hours: 2 } })
  const second = await request('PUT', '/api/bookings/9/complete', { headers, body: { actual_hours: 2 } })

  assert.equal(first.status, 200)
  assert.equal(second.status, 409)
  assert.equal(walletTransactions.length, 1)
  assert.equal(walletBalance, 7000)
})
