import test from 'node:test'
import assert from 'node:assert/strict'
import { scan } from './src/scan.js'
import { probe } from './src/probe.js'

function camera() {
  return {
    createGattClientDevice() { return this },
    async connect() { return 0 },
    async getServices() {
      return [{ serviceUuid: '0000BE80-0000-1000-8000-00805f9b34fb',
        characteristics: [{ characteristicUuid: 'be81' }, { characteristicUuid: 'BE82' }] }]
    },
    async setCharacteristicChangeNotification(c, enable) {
      assert.equal(enable, true)
      this.notify = c.characteristicUuid
      return 0
    },
    async close() { this.closed = true; return 0 }
  }
}
test('checks camera service, subscribes then releases', async () => {
  const client = camera()
  await probe(client, 'a', () => {})
  assert.equal(client.notify, 'BE82')
  assert.equal(client.closed, true)
})
for (const [method, value, message] of [
  ['connect', 5, /连接码 5/],
  ['getServices', [], /无 BE80/],
  ['setCharacteristicChangeNotification', 7, /订阅码 7/],
  ['connect', new Promise(() => {}), /超时/]
]) {
  test('release after ' + message, async () => {
    const client = camera()
    client[method] = async () => value
    await assert.rejects(probe(client, 'a', () => {}, 20, wait), message)
    assert.equal(client.closed, true)
  })
}

const wait = async () => {}
test('late discovery: empty, incomplete, then full compact UUIDs', async () => {
  const client = camera()
  const list = await client.getServices()
  list[0].serviceUuid = '0000be8000001000800000805f9b34fb'
  const responses = [[], [{serviceUuid:'1800'}], list]
  client.getServices = () => responses.shift()
  const pauses = []
  await probe(client, 'a', () => {}, 50, ms => pauses.push(ms))
  assert.deepEqual(pauses, [500, 1000])
  assert.equal(client.notify, 'BE82')
})
test('missing reply and failed cleanup preserve subscription error', async () => {
  const client = camera()
  client.setCharacteristicChangeNotification = () => undefined
  client.close = () => 6
  await assert.rejects(probe(client, 'a', () => {}), /BE82 接口无返回值/)
})
test('permanent missing service lists counts and UUID without subscribing', async () => {
  const client = camera()
  client.getServices = () => [{serviceUuid:'1800'}]
  await assert.rejects(probe(client, 'a', () => {}, 50, wait), /无 BE80 数量 1\/1\/1 1800/)
  assert.equal(client.notify, undefined)
})
test('synchronous notification status is handled', async () => {
  const client = camera()
  client.setCharacteristicChangeNotification = () => 0
  await probe(client, 'a', () => {})
  assert.equal(client.closed, true)
})
function fake() {
  return {
    stopped: 0,
    startBLEScan: async () => 0,
    getBLEScanResults: async () => [],
    async stopBLEScan() { this.stopped++; return 0 }
  }
}
test('filter and deduplicate candidates', async () => {
  const ble = fake()
  const camera = { deviceName: 'Ace Pro 2100', deviceId: 'a' }
  ble.getBLEScanResults = async () => [camera, camera, {}, { deviceName: 'Ace Pro 2 123', deviceId: 'b' }]
  assert.deepEqual(await scan(ble, wait), [camera])
  assert.equal(ble.stopped, 1)
})
test('failed start leaves other scans alone', async () => {
  const ble = fake()
  ble.startBLEScan = async () => 1
  await assert.rejects(scan(ble, wait), /启动失败 1/)
  assert.equal(ble.stopped, 0)
})
test('result failure still stops scan', async () => {
  const ble = fake()
  ble.getBLEScanResults = async () => { throw Error('denied') }
  await assert.rejects(scan(ble, wait), /denied/)
  assert.equal(ble.stopped, 1)
})
test('report stop failure', async () => {
  const ble = fake()
  ble.stopBLEScan = async () => 8
  await assert.rejects(scan(ble, wait), /停止失败 8/)
})
