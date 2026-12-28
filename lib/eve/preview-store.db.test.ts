import assert from 'node:assert/strict'
import {randomInt} from 'node:crypto'
import test from 'node:test'
import {Pool} from 'pg'
import {previewStoreQuery} from '@mikka/protocol/eve-preview-store'
import {isE2eTarget} from '../../tests/helpers/e2e-target.mjs'

const url=process.env.E2E_DATABASE_URL
const valid=isE2eTarget(url)&&url===process.env.MIKKA_DATABASE_URL&&url===process.env.DATABASE_URL
if(process.env.REQUIRE_DB==='1'&&!valid)throw Error('Preview database identity requires a disposable loopback E2E database')

test('the real SQL witness uniquely binds an open transaction, its backend and its database; leaving no rows or locks', {skip:!valid},async t=>{
  const pool=new Pool({connectionString:url,max:3}),alternate=new URL(url!)
  alternate.pathname='/postgres'
  const wrong=new Pool({connectionString:alternate.href,max:1})
  t.after(async()=>{await Promise.all([pool.end(),wrong.end()])})
  const db=await pool.connect()
  const keys=[randomInt(1,0x7fffffff),randomInt(1,0x7fffffff)]
  const verdict=async(reader:Pick<Pool,'query'>,values:number[])=>(await reader.query(previewStoreQuery,values)).rows[0].proof
  try {
    await db.query('BEGIN READ ONLY')
    const {rows:[row]}=await db.query('SELECT pg_backend_pid() AS pid, pg_try_advisory_xact_lock($1::int,$2::int) AS acquired',keys)
    assert.equal(row.acquired,true)
    const challenge=[...keys,row.pid]
    assert.equal(await verdict(pool,challenge),'verified')
    assert.equal(await verdict(wrong,challenge),'different','another DB on the same PostgreSQL cluster can see pg_locks, but must not qualify')
    assert.equal(await verdict(db,challenge),'different','the verifier cannot satisfy its own witness')
    assert.equal(await verdict(pool,[keys[0]!,0,row.pid]),'different')
    assert.equal(await verdict(pool,[...keys,row.pid+1]),'different')
    await db.query('ROLLBACK')
    assert.equal(await verdict(pool,challenge),'different','a cached/stale challenge cannot pass')
  }finally{try{await db.query('ROLLBACK')}finally{db.release(true)}}
})
