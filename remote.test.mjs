import test from 'node:test'
import assert from 'node:assert/strict'
import { frame, decode, battery, state, captureLabel } from './src/protocol.js'

test('recording and photo states have distinct labels', () => {
  assert.equal(captureLabel(1), '录像中')
  assert.equal(captureLabel(0), '待机')
  assert.equal(captureLabel(24), '录像中')
  assert.equal(captureLabel(4), '拍照中')
  assert.equal(captureLabel(null), '状态未知')
})
import { remote } from './src/remote.js'

test('mode readback and camera pushes identify the shutter category', async () => {
  const {session,client,events} = await setup()
  const read = session.syncMode()
  client.reply(200, [18, 3, 192, 2, 100])
  await read
  client.reply(0x2053, [16,100])
  client.reply(0x2053, [8,3,16,100])
  client.reply(0x2053, [8,100,16,13])
  assert.deepEqual(events, [['mode','普通录像'], ['mode','普通拍照'], ['mode','照片'], ['mode','视频']])
  await session.close()
})

test('nested capture state on connection', async () => {
  const {session, client, events} = await setup()
  const initial = session.syncState()
  client.reply(200, [10, 4, 8, 0, 16, 0])
  await initial
  assert.deepEqual(events, [['state',0,true]])
  await session.close()
})

test('mode uses only SET_OPTIONS and GET_OPTIONS and checks actual readback', async () => {
  const {session, client, sent, events} = await setup()
  const change = session.setMode('循环录像')
  assert.deepEqual([...sent[0].body], [8,41,18,3,200,2,6])
  client.reply(200)
  await Promise.resolve()
  assert.deepEqual(sent.map(m => m.code), [7,8])
  client.reply(200, [18,6,192,2,100,200,2,6])
  assert.equal(await change, true)
  assert.deepEqual(events, [['mode','循环录像']])
  const photo = session.setMode('普通拍照')
  client.reply(200)
  await Promise.resolve()
  client.reply(200, [18,6,192,2,100,200,2,6])
  assert.equal(await photo, false)
  await session.close()
})

test('mode push confirms selection, no mode write during recording', async () => {
  const {session, client, sent} = await setup()
  const change = session.setMode('普通拍照')
  assert.deepEqual([...sent[0].body], [8,40,18,3,192,2,0])
  client.reply(0x2053,[8,0,16,100])
  client.reply(200)
  assert.equal(await change, true)
  client.reply(0x2010,[8,1])
  await assert.rejects(session.setMode('延时录像'), /停止录像/)
  await assert.rejects(session.setMode('未知'), /不支持/)
  assert.equal(sent.length, 1)
  await session.close()
})

test('status push wins over stale status read and capture commands preempt sync', async () => {
  const { session, client, events } = await setup()
  const sync = session.syncState()
  client.reply(0x2010, [8,1])
  client.reply(200, [8,0])
  await sync
  assert.deepEqual(events, [['state',1]])
  const second = session.syncState()
  const stop = session.action('停止录像')
  client.reply(200)
  await Promise.all([stop, second])
  await session.close()
})

test('highlight is a single 0x3c request with a time and a highlight label', async () => {
  const { session, client, sent } = await setup()
  const marker = session.action('精彩标记')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].code, 60)
  assert.equal(sent[0].body[0], 8)
  assert.equal(Buffer.from(sent[0].body.slice(8)).toString(), 'com.insta360.keyTime.highlight')
  client.reply(200)
  await marker
  await session.close()
})

const flush = async () => { await Promise.resolve(); await Promise.resolve() }

test('camera seconds are decoded from pushes and nested snapshots, stale reads ignored', async () => {
  const {session,client,events} = await setup()
  client.reply(0x2010,[8,1,16,5])
  const sync = session.syncTime()
  client.reply(200,[10,5,8,1,16,130,1])
  await sync
  assert.deepEqual(events, [['state',1],['duration',5],['duration',130]])
  const late = session.syncTime()
  client.reply(0x2010,[8,0])
  client.reply(200,[10,4,8,1,16,45])
  await late
  assert.deepEqual(events.at(-1), ['state',0])
  await session.close()
})

test('timer calibration never blocks pause or applies late seconds', async () => {
  const {session,client,events,sent} = await setup()
  client.reply(0x2010,[8,1])
  const sync = session.syncTime()
  const pause = session.action('暂停续录')
  client.reply(200,[10,4,8,1,16,45],1)
  client.reply(200)
  await Promise.all([pause,sync])
  assert.deepEqual(sent.map(s => s.code), [15,164])
  assert.deepEqual(events, [['state',1]])
  await session.close()
})

test('pause and resume finish on ACK with no extra reads', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {session,client,sent} = await setup()
  await assert.rejects(session.action('暂停续录'), /不可暂停/)
  client.reply(0x2010, [8,1])
  for (let i = 0; i < 4; i++) {
    const toggle = session.action('暂停续录')
    client.reply(200)
    await toggle
  }
  t.mock.timers.tick(10000)
  assert.deepEqual(sent.map(s => s.code), [164,164,164,164])
  await session.close()
})

test('pause timeout after two seconds frees controls and ignores late ACK', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  const {session,client,sent} = await setup(6000)
  client.reply(0x2010, [8,1])
  const toggle = session.action('暂停续录')
  t.mock.timers.tick(2000)
  await assert.rejects(toggle,/超时/)
  const stop = session.action('停止录像')
  client.reply(200, [], 1)
  client.reply(400)
  await assert.rejects(stop,/400/)
  assert.deepEqual(sent.map(s => s.code), [164,5])
  await session.close()
})

test('automatic battery on connect, periodic refresh, pause and reconnect to page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, sent, client, events } = await setup()
  session.autoBattery(true)
  t.mock.timers.tick(0)
  assert.deepEqual(sent.map(m => m.code), [8])
  client.reply(0x2010, [8,1])
  client.reply(200, [18,4,90,2,16,73])
  await flush()
  assert.deepEqual(events, [['state',1],['battery',73]])
  t.mock.timers.tick(60000)
  assert.equal(sent.length, 2)
  client.reply(200, [18,4,90,2,16,72])
  await flush()
  session.autoBattery(false)
  t.mock.timers.tick(60000)
  assert.equal(sent.length, 2)
  session.autoBattery(true)
  t.mock.timers.tick(0)
  assert.equal(sent.length, 3)
  await session.close()
  await flush()
  t.mock.timers.tick(120000)
  assert.equal(sent.length, 3)
})

test('shutter takes priority, stale battery reply ignored and automatic retry succeeds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, sent, client, events } = await setup()
  session.autoBattery(true)
  t.mock.timers.tick(0)
  const photo = session.action('拍照')
  assert.deepEqual(sent.map(m => m.code), [8,3])
  client.reply(200, [18,4,90,2,16,85], 1)
  client.reply(200)
  assert.match(await photo, /相机已应答/)
  assert.deepEqual(events, [])
  t.mock.timers.tick(3000)
  assert.deepEqual(sent.map(m => m.code), [8,3,8])
  client.reply(200, [18,4,90,2,16,84])
  await flush()
  assert.deepEqual(events, [['battery',84]])
  await session.close()
})

async function setup(timeout = 100) {
  const sent = []
  const events = []
  const client = {
    subscribeBLECharacteristicChange(fn) { this.rx = fn; return 0 },
    unsubscribeBLECharacteristicChange(id) { assert.equal(id, 0); this.rx = null },
    subscribeBLEConnectionStateChange(fn) { this.change = fn; return 1 },
    unsubscribeBLEConnectionStateChange() { this.change = null },
    writeCharacteristicValue(c, mode) {
      assert.equal(mode, 2)
      sent.push(decode(c.characteristicValue))
      return 0
    },
    reply(code, body = [], seq = sent.length) {
      this.rx({ characteristicUuid: 'BE82', characteristicValue: frame(code, seq, body) })
    }
  }
  const link = { client, write: { properties: { writeNoResponse: true } }, close() { this.closed = true } }
  const session = await remote(link, '123456789abc', (...event) => events.push(event), timeout)
  return { client, link, sent, events, session }
}

test('header bytes, two lengths and truncated data', () => {
  assert.deepEqual([...new Uint8Array(frame(4, 5, [8,1]))], [18,0,0,0,4,0,0,4,0,2,5,0,0,128,0,0,8,1])
  assert.equal(decode(frame(200, 12, [8,2], true)).seq, 12)
  assert.equal(decode(frame(200, 1, [8,2]).slice(0,17)), null)
  assert.equal(state(new Uint8Array([8,128])), null)
  assert.equal(battery(new Uint8Array([10,2,16,101]), true), null)
})

test('auth and camera controls require matching response, unrelated pushes update UI', async () => {
  const { client, session, sent, events } = await setup()
  const check = session.check()
  client.reply(200, [8,9], 9)
  client.reply(0x2010, [8,24])
  client.reply(0x2003, [10,2,16,77])
  client.reply(200, [8,1])
  assert.equal(await check, 1)
  assert.deepEqual(events, [['state',24],['battery',77]])
  for (const name of ['授权','状态','电量','拍照','开始录像','停止录像']) {
    const result = session.action(name)
    client.reply(200, name === '电量' ? [18,4,90,2,16,64] : [8,0])
    await result
  }
  assert.deepEqual(events.slice(-2), [['state',0,true],['battery',64]])
  assert.deepEqual(sent.map(m => m.code), [39,86,15,8,3,4,5])
  await session.close()
})

test('timeout never repeats capture, late ACK cannot complete another request', async () => {
  const { session, sent, client } = await setup(15)
  await assert.rejects(session.action('拍照'), /超时/)
  assert.equal(sent.length, 1)
  const next = session.action('状态')
  client.reply(200, [8,1], 1)
  client.reply(400)
  await assert.rejects(next, /400/)
  await session.close()
})

test('link loss rejects pending command and closes listeners', async () => {
  const { session, client, link } = await setup()
  const next = session.action('开始录像')
  await assert.rejects(session.action('拍照'), /正在等待/)
  client.change({state:0})
  await assert.rejects(next, /断开/)
  assert.equal(client.rx, null)
  assert.equal(link.closed, true)
})

test('only read-only authorization retries alternate framing', async () => {
  const { session, client, sent } = await setup(10)
  const original = client.writeCharacteristicValue
  client.writeCharacteristicValue = (c, mode) => {
    original(c, mode)
    if (sent.length === 2) {
      assert.equal(new Uint8Array(c.characteristicValue)[0], 16)
      client.reply(200, [8,0])
    }
    return 0
  }
  assert.equal(await session.check(), 0)
  await session.close()
})

test('two silent checks do not switch later commands to unconfirmed framing', async () => {
  const { session, client } = await setup(8)
  await assert.rejects(session.check(), /未收到 BE82/)
  client.writeCharacteristicValue = c => {
    assert.equal(new Uint8Array(c.characteristicValue)[0], 16)
    client.reply(200, [8,1], 3)
    return 0
  }
  assert.equal(await session.action('状态'), '录像中')
  await session.close()
})
test('battery options accept scaled levels, raw options and a real zero', () => {
  assert.equal(battery(new Uint8Array([18,6,90,4,16,3,24,4]), false), 75)
  assert.equal(battery(new Uint8Array([90,2,16,0]), false), 0)
  assert.equal(battery(new Uint8Array([18,4,90,2,16]), false), null)
})

test('empty battery reply retries with unpacked option 11', async () => {
  const { session, client, sent } = await setup()
  const result = session.action('电量')
  client.reply(200)
  await Promise.resolve()
  assert.deepEqual([...sent[1].body], [8,11])
  client.reply(200, [18,4,90,2,16,85])
  assert.equal(await result, '电量 85%')
  await session.close()
})

test('unknown battery payload is diagnosable and does not erase the last push', async () => {
  const { session, client, events } = await setup()
  const result = session.action('电量')
  client.reply(0x2003, [10,2,16,42])
  client.reply(200, [8,11])
  await Promise.resolve()
  client.reply(200)
  assert.match(await result, /080b/)
  assert.deepEqual(events, [['battery',42]])
  await session.close()
})
