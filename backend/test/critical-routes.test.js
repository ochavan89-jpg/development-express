const assert = require('node:assert/strict')
const { after, afterEach, before, test } = require('node:test')
const jwt = require('jsonwebtoken')

process.env.NODE_ENV = 'test'
process.env.JWT_SECRET = 'test-secret'

const { pool } = require('../config/db')
const app = require('../server')
const { protect } = require('../middleware/auth')

const originalQuery = pool.query
const originalConnect = pool.connect
const originalEnv = { NODE_ENV: process.env.NODE_ENV, JWT_SECRET: process.env.JWT_SECRET }

let server
let baseUrl

before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`
      resolve()
    })
  })
})

after(async () => {
  await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
  pool.query = originalQuery
  pool.connect = originalConnect
  process.env.NODE_ENV = originalEnv.NODE_ENV
  process.env.JWT_SECRET = originalEnv.JWT_SECRET
})

afterEach(() => {
  pool.query = originalQuery
  pool.connect = originalConnect
  process.env.NODE_ENV = originalEnv.NODE_ENV
  process.env.JWT_SECRET = originalEnv.JWT_SECRET
})

test('auth router is mounted and public registration cannot create privileged users', async () => {
  const calls = []
  pool.query = async (sql, params) => {
    calls.push({ sql, params })
    assert.match(sql, /INSERT INTO de_users/)
    return {
      rows: [{
        id: 101,
        username: params[0],
        email: params[1],
        full_name: params[3],
        role: params[5],
      }],
    }
  }

  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      username: 'new-admin',
      email: 'new-admin@example.com',
      password: 'pass12345',
      full_name: 'New Admin',
      role: 'admin',
    }),
  })

  const body = await res.json()
  assert.equal(res.status, 201)
  assert.equal(body.data.user.role, 'client')
  assert.equal(calls[0].params[5], 'client')
})

test('production auth rejects token payload fallback when the database lookup fails', async () => {
  process.env.NODE_ENV = 'production'
  process.env.JWT_SECRET = 'prod-secret'
  pool.query = async () => { throw new Error('database unavailable') }

  const token = jwt.sign(
    { id: 1, username: 'admin', role: 'admin', full_name: 'Admin', email: 'admin@example.com' },
    process.env.JWT_SECRET
  )

  let nextCalled = false
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    json(payload) {
      this.body = payload
      return this
    },
  }

  await protect({ headers: { authorization: `Bearer ${token}` } }, res, () => { nextCalled = true })

  assert.equal(nextCalled, false)
  assert.equal(res.statusCode, 503)
  assert.equal(res.body.message, 'Authentication store unavailable')
})

test('completed bookings cannot be completed again and debit the wallet twice', async () => {
  const token = jwt.sign(
    { id: 7, username: 'operator', role: 'operator', full_name: 'Operator', email: 'operator@example.com' },
    process.env.JWT_SECRET
  )
  const clientCalls = []

  pool.query = async () => ({
    rows: [{ id: 7, username: 'operator', role: 'operator', full_name: 'Operator', is_active: true }],
  })
  pool.connect = async () => ({
    query: async (sql) => {
      clientCalls.push(sql)
      if (/SELECT \* FROM bookings/.test(sql)) {
        return { rows: [{ id: 10, status: 'completed', operator_id: 7, client_id: 3, hourly_rate: 1000 }] }
      }
      return { rows: [] }
    },
    release() {},
  })

  const res = await fetch(`${baseUrl}/api/bookings/10/complete`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ actual_hours: 2 }),
  })
  const body = await res.json()

  assert.equal(res.status, 409)
  assert.equal(body.message, 'Booking already completed')
  assert.equal(clientCalls.some((sql) => /UPDATE de_users/.test(sql)), false)
})
