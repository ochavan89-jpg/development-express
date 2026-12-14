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
  delete require.cache[require.resolve('../routes/auth')]
  delete require.cache[require.resolve('../middleware/auth')]
  return require('../server')
}

test('production auth fails closed when the database is unavailable', async () => {
  process.env.NODE_ENV = 'production'
  process.env.JWT_SECRET = 'test-secret'

  const { pool } = require('../config/db')
  pool.query = async () => { throw new Error('db down') }

  const app = loadServer()
  const server = app.listen(0)
  try {
    const login = await request(server, 'POST', '/api/auth/login', {
      username: 'admin',
      password: 'admin123',
    })
    assert.equal(login.status, 503)
    assert.equal(login.body?.data?.token, undefined)

    const token = jwt.sign({
      id: 1,
      username: 'admin',
      role: 'admin',
      full_name: 'Forged Admin',
    }, 'test-secret')
    const profile = await request(server, 'GET', '/api/auth/profile', null, {
      authorization: `Bearer ${token}`,
    })
    assert.equal(profile.status, 503)
  } finally {
    server.close()
  }
})

test('public registration always creates a client user', async () => {
  process.env.NODE_ENV = 'test'
  process.env.JWT_SECRET = 'test-secret'

  const { pool } = require('../config/db')
  pool.query = async (sql, params) => {
    assert.match(String(sql), /INSERT INTO de_users/)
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

  const app = loadServer()
  const server = app.listen(0)
  try {
    const register = await request(server, 'POST', '/api/auth/register', {
      username: 'evil',
      email: 'evil@example.com',
      password: 'secret123',
      full_name: 'Evil User',
      role: 'admin',
    })
    assert.equal(register.status, 201)
    assert.equal(register.body?.data?.user?.role, 'client')
  } finally {
    server.close()
  }
})
