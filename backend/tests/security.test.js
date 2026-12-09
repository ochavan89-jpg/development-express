const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const express = require('express')
const jwt = require('jsonwebtoken')

const app = require('../server')
const { pool } = require('../config/db')
const { protect } = require('../middleware/auth')

const restoreEnv = (key, value) => {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

const request = async (handler, path, options = {}) => {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, resolve))
  const { port } = server.address()

  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...options,
      headers: {
        ...(options.body ? { 'content-type': 'application/json' } : {}),
        ...options.headers,
      },
    })
    const body = await response.json().catch(() => null)
    return { status: response.status, body }
  } finally {
    await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()))
  }
}

test('API routers are mounted under /api and protected', async () => {
  const machines = await request(app, '/api/machines')
  assert.equal(machines.status, 401)
  assert.equal(machines.body.success, false)

  const wallet = await request(app, '/api/wallet/balance')
  assert.equal(wallet.status, 401)
  assert.equal(wallet.body.success, false)
})

test('public registration always creates a client account', async (t) => {
  const originalQuery = pool.query
  const originalSecret = process.env.JWT_SECRET
  const originalNodeEnv = process.env.NODE_ENV

  process.env.NODE_ENV = 'test'
  process.env.JWT_SECRET = 'test-secret'

  t.after(() => {
    pool.query = originalQuery
    restoreEnv('JWT_SECRET', originalSecret)
    restoreEnv('NODE_ENV', originalNodeEnv)
  })

  let insertedParams
  pool.query = async (sql, params) => {
    if (!String(sql).includes('INSERT INTO de_users')) {
      throw new Error(`unexpected query: ${sql}`)
    }
    insertedParams = params
    return {
      rows: [{
        id: 10,
        username: params[0],
        email: params[1],
        full_name: params[3],
        role: params[5],
      }],
    }
  }

  const response = await request(app, '/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      username: 'attacker',
      email: 'attacker@example.com',
      password: 'pass12345',
      full_name: 'Attacker',
      role: 'admin',
    }),
  })

  assert.equal(response.status, 201)
  assert.equal(insertedParams[5], 'client')
  assert.equal(response.body.data.user.role, 'client')
})

test('production auth rejects token payload fallback when the database is unavailable', async (t) => {
  const originalQuery = pool.query
  const originalSecret = process.env.JWT_SECRET
  const originalNodeEnv = process.env.NODE_ENV
  const originalDemoAuth = process.env.ENABLE_DEMO_AUTH

  process.env.NODE_ENV = 'production'
  process.env.JWT_SECRET = 'production-secret'
  delete process.env.ENABLE_DEMO_AUTH

  t.after(() => {
    pool.query = originalQuery
    restoreEnv('JWT_SECRET', originalSecret)
    restoreEnv('NODE_ENV', originalNodeEnv)
    restoreEnv('ENABLE_DEMO_AUTH', originalDemoAuth)
  })

  pool.query = async () => {
    throw new Error('database unavailable')
  }

  const protectedApp = express()
  protectedApp.get('/secure', protect, (req, res) => {
    res.json({ success: true, user: req.user })
  })

  const token = jwt.sign({ id: 1, username: 'admin', role: 'admin' }, process.env.JWT_SECRET)
  const response = await request(protectedApp, '/secure', {
    headers: { authorization: `Bearer ${token}` },
  })

  assert.equal(response.status, 503)
  assert.equal(response.body.success, false)
})
