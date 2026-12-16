const assert = require('node:assert/strict')
const http = require('node:http')
const test = require('node:test')
const jwt = require('jsonwebtoken')

const request = (server, method, path, body, headers = {}) => new Promise((resolve, reject) => {
  const payload = body ? JSON.stringify(body) : undefined
  const req = http.request({
    port: server.address().port,
    method,
    path,
    headers: {
      ...(payload ? {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      } : {}),
      ...headers,
    },
  }, (res) => {
    let data = ''
    res.on('data', (chunk) => { data += chunk })
    res.on('end', () => resolve({
      status: res.statusCode,
      body: data ? JSON.parse(data) : null,
    }))
  })
  req.on('error', reject)
  if (payload) req.write(payload)
  req.end()
})

const loadServer = () => {
  delete require.cache[require.resolve('../server')]
  return require('../server')
}

const authHeader = (user) => ({
  authorization: `Bearer ${jwt.sign(user, 'test-secret')}`,
})

test('booking creation uses the machine rate instead of caller-supplied billing data', async () => {
  process.env.NODE_ENV = 'test'
  process.env.JWT_SECRET = 'test-secret'

  const { pool } = require('../config/db')
  pool.query = async (sql, params) => {
    const text = String(sql)
    if (text.includes('FROM de_users WHERE id = $1')) {
      return { rows: [{ id: 7, username: 'client', role: 'client', full_name: 'Client', is_active: true }] }
    }
    if (text.includes('SELECT rate_per_hour FROM machines')) {
      assert.deepEqual(params, [42])
      return { rows: [{ rate_per_hour: 1500 }] }
    }
    if (text.includes('INSERT INTO bookings')) {
      assert.equal(params[0], 7)
      assert.equal(params[1], 42)
      assert.equal(params[5], 1500)
      return { rows: [{ id: 1, client_id: 7, machine_id: 42, hourly_rate: 1500 }] }
    }
    throw new Error(`Unexpected query: ${text}`)
  }

  const app = loadServer()
  const server = app.listen(0)
  try {
    const response = await request(server, 'POST', '/api/bookings', {
      machine_id: 42,
      start_time: '2026-02-15T08:00:00Z',
      hourly_rate: 1,
    }, authHeader({ id: 7, username: 'client', role: 'client' }))

    assert.equal(response.status, 201)
    assert.equal(response.body?.data?.hourly_rate, 1500)
  } finally {
    server.close()
  }
})

test('completed bookings cannot be completed again and double-debit a wallet', async () => {
  process.env.NODE_ENV = 'test'
  process.env.JWT_SECRET = 'test-secret'

  const { pool } = require('../config/db')
  pool.query = async (sql) => {
    if (String(sql).includes('FROM de_users WHERE id = $1')) {
      return { rows: [{ id: 1, username: 'admin', role: 'admin', full_name: 'Admin', is_active: true }] }
    }
    throw new Error(`Unexpected pool query: ${sql}`)
  }

  const clientQueries = []
  pool.connect = async () => ({
    query: async (sql) => {
      clientQueries.push(String(sql))
      if (String(sql) === 'BEGIN' || String(sql) === 'ROLLBACK') return { rows: [] }
      if (String(sql).includes('SELECT * FROM bookings')) {
        return { rows: [{ id: 99, status: 'completed', hourly_rate: 1500, client_id: 7 }] }
      }
      throw new Error(`Unexpected transaction query: ${sql}`)
    },
    release: () => {},
  })

  const app = loadServer()
  const server = app.listen(0)
  try {
    const response = await request(server, 'PUT', '/api/bookings/99/complete', {
      actual_hours: 8,
    }, authHeader({ id: 1, username: 'admin', role: 'admin' }))

    assert.equal(response.status, 409)
    assert(!clientQueries.some((sql) => sql.includes('UPDATE de_users')))
  } finally {
    server.close()
  }
})

test('machine owners cannot update machines they do not own', async () => {
  process.env.NODE_ENV = 'test'
  process.env.JWT_SECRET = 'test-secret'

  const { pool } = require('../config/db')
  pool.query = async (sql, params) => {
    const text = String(sql)
    if (text.includes('FROM de_users WHERE id = $1')) {
      return { rows: [{ id: 11, username: 'owner', role: 'owner', full_name: 'Owner', is_active: true }] }
    }
    if (text.includes('UPDATE machines SET')) {
      assert.match(text, /AND owner_id=\$3/)
      assert.deepEqual(params, ['maintenance', '55', 11])
      return { rows: [] }
    }
    throw new Error(`Unexpected query: ${text}`)
  }

  const app = loadServer()
  const server = app.listen(0)
  try {
    const response = await request(server, 'PUT', '/api/machines/55', {
      status: 'maintenance',
    }, authHeader({ id: 11, username: 'owner', role: 'owner' }))

    assert.equal(response.status, 404)
  } finally {
    server.close()
  }
})
