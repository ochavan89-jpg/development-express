const router = require('express').Router()
const { pool } = require('../config/db')
const { protect, authorize } = require('../middleware/auth')

const DEMO = [
  { id:1, client:'ABC Construction', machine:'JCB Backhoe 3DX', reg:'MH12AB1234', start_time:'2026-02-15T08:00:00Z', status:'active', hourly_rate:1500, actual_hours:6.5, site_address:'Karad Site A' },
  { id:2, client:'XYZ Builders', machine:'Excavator CAT 320', reg:'MH14CD5678', start_time:'2026-02-15T07:30:00Z', status:'active', hourly_rate:2000, actual_hours:8.0, site_address:'Satara Highway' },
]

router.get('/', protect, async (req, res) => {
  try {
    const { status } = req.query
    let q = `SELECT b.*, uc.full_name client_name, uc.company_name, m.machine_type, m.registration_number FROM bookings b LEFT JOIN de_users uc ON b.client_id=uc.id LEFT JOIN machines m ON b.machine_id=m.id WHERE 1=1`
    const params = []
    if (req.user.role === 'client') { params.push(req.user.id); q += ` AND b.client_id=$${params.length}` }
    if (req.user.role === 'owner') { params.push(req.user.id); q += ` AND m.owner_id=$${params.length}` }
    if (req.user.role === 'operator') { params.push(req.user.id); q += ` AND b.operator_id=$${params.length}` }
    if (status) { params.push(status); q += ` AND b.status=$${params.length}` }
    q += ' ORDER BY b.created_at DESC'
    const { rows } = await pool.query(q, params)
    res.json({ success:true, data: rows })
  } catch { res.json({ success:true, data: DEMO }) }
})

router.post('/', protect, authorize('admin','client'), async (req, res) => {
  try {
    const { machine_id, operator_id, start_time, estimated_hours, site_address, work_description } = req.body
    const client_id = req.user.role === 'client' ? req.user.id : req.body.client_id
    if (!client_id || !machine_id || !start_time) {
      return res.status(400).json({ success:false, message:'client_id, machine_id, and start_time are required' })
    }
    const { rows: machines } = await pool.query(
      'SELECT rate_per_hour FROM machines WHERE id=$1 AND is_available=true',
      [machine_id]
    )
    if (!machines.length) return res.status(404).json({ success:false, message:'Machine not found or unavailable' })
    const hourly_rate = machines[0].rate_per_hour
    if (hourly_rate == null) return res.status(400).json({ success:false, message:'Machine rate is not configured' })
    const { rows } = await pool.query(
      `INSERT INTO bookings (client_id,machine_id,operator_id,start_time,estimated_hours,hourly_rate,site_address,work_description)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [client_id, machine_id, operator_id, start_time, estimated_hours, hourly_rate, site_address, work_description]
    )
    res.status(201).json({ success:true, data: rows[0] })
  } catch (err) { res.status(500).json({ success:false, message:err.message }) }
})

router.put('/:id/complete', protect, authorize('admin','operator'), async (req, res) => {
  let client
  try {
    client = await pool.connect()
    const { actual_hours, end_fuel_reading, end_hmr } = req.body
    const hours = Number(actual_hours)
    if (!Number.isFinite(hours) || hours <= 0) {
      return res.status(400).json({ success:false, message:'actual_hours must be greater than zero' })
    }
    await client.query('BEGIN')
    const bookingParams = [req.params.id]
    let bookingQuery = 'SELECT * FROM bookings WHERE id=$1'
    if (req.user.role === 'operator') {
      bookingParams.push(req.user.id)
      bookingQuery += ` AND operator_id=$${bookingParams.length}`
    }
    bookingQuery += ' FOR UPDATE'
    const { rows: br } = await client.query(bookingQuery, bookingParams)
    if (!br.length) {
      await client.query('ROLLBACK')
      return res.status(404).json({ success:false, message:'Booking not found' })
    }
    if (br[0].status === 'completed') {
      await client.query('ROLLBACK')
      return res.status(409).json({ success:false, message:'Booking already completed' })
    }
    if (br[0].status === 'cancelled') {
      await client.query('ROLLBACK')
      return res.status(409).json({ success:false, message:'Cancelled booking cannot be completed' })
    }
    const totalAmount = hours * Number(br[0].hourly_rate)
    const { rows } = await client.query(
      `UPDATE bookings SET status='completed', end_time=NOW(), actual_hours=$1, total_amount=$2, end_fuel_reading=$3, end_hmr=$4 WHERE id=$5 RETURNING *`,
      [hours, totalAmount, end_fuel_reading, end_hmr, req.params.id]
    )
    const { rows: users } = await client.query(
      'UPDATE de_users SET wallet_balance=COALESCE(wallet_balance,0)-$1 WHERE id=$2 RETURNING wallet_balance+$1 AS balance_before, wallet_balance AS balance_after',
      [totalAmount, br[0].client_id]
    )
    if (users.length) {
      await client.query(
        `INSERT INTO wallet_transactions (user_id,transaction_type,amount,balance_before,balance_after,description,booking_id)
         VALUES ($1,'debit',$2,$3,$4,'Work Session',$5)`,
        [br[0].client_id, totalAmount, users[0].balance_before, users[0].balance_after, req.params.id]
      )
    }
    await client.query('COMMIT')
    res.json({ success:true, data: rows[0] })
  } catch (err) {
    try { if (client) await client.query('ROLLBACK') } catch {}
    res.status(500).json({ success:false, message:err.message })
  } finally {
    if (client) client.release()
  }
})

router.put('/:id/cancel', protect, async (req, res) => {
  try {
    if (!['admin', 'client', 'owner'].includes(req.user.role)) {
      return res.status(403).json({ success:false, message:'Access denied' })
    }
    const params = [req.params.id]
    let q = "UPDATE bookings b SET status='cancelled' WHERE b.id=$1 AND b.status NOT IN ('completed','cancelled')"
    if (req.user.role === 'client') {
      params.push(req.user.id)
      q += ` AND b.client_id=$${params.length}`
    }
    if (req.user.role === 'owner') {
      params.push(req.user.id)
      q += ` AND EXISTS (SELECT 1 FROM machines m WHERE m.id=b.machine_id AND m.owner_id=$${params.length})`
    }
    q += ' RETURNING *'
    const { rows } = await pool.query(q, params)
    if (!rows.length) return res.status(404).json({ success:false, message:'Booking not found or cannot be cancelled' })
    res.json({ success:true, message:'Booking cancelled' })
  } catch (err) { res.status(500).json({ success:false, message:err.message }) }
})

module.exports = router
