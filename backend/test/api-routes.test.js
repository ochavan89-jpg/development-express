const assert = require('node:assert/strict')
const { after, before, test } = require('node:test')

process.env.JWT_SECRET = 'test-secret'

const app = require('../server')
const { pool } = require('../config/db')

let server
let baseUrl

const request = async (path, options = {}) => {
  const res = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
  })
  const body = await res.json()
  return { res, body }
}

before(() => {
  server = app.listen(0)
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  await pool.end()
})

test('auth and protected API routers are mounted', async () => {
  pool.query = async () => {
    throw new Error('test database unavailable')
  }

  const login = await request('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  })

  assert.equal(login.res.status, 200)
  assert.equal(login.body.success, true)
  assert.ok(login.body.data.token)

  const authHeaders = { authorization: `Bearer ${login.body.data.token}` }
  const profile = await request('/api/auth/profile', { headers: authHeaders })
  assert.equal(profile.res.status, 200)
  assert.equal(profile.body.data.username, 'admin')

  const machines = await request('/api/machines', { headers: authHeaders })
  assert.equal(machines.res.status, 200)
  assert.equal(machines.body.success, true)
  assert.ok(Array.isArray(machines.body.data))
})

test('public registration cannot create privileged users', async () => {
  let insertedRole
  pool.query = async (_sql, params) => {
    insertedRole = params[5]
    return {
      rows: [{
        id: 99,
        username: params[0],
        email: params[1],
        full_name: params[3],
        role: params[5],
      }],
    }
  }

  const registration = await request('/api/auth/register', {
    method: 'POST',
    body: JSON.stringify({
      username: 'attacker',
      email: 'attacker@example.com',
      password: 'secret123',
      full_name: 'Privileged Attacker',
      role: 'admin',
    }),
  })

  assert.equal(registration.res.status, 201)
  assert.equal(insertedRole, 'client')
  assert.equal(registration.body.data.user.role, 'client')
})
