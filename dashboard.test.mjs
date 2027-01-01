import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import * as dashboard from './src/dashboard.js'
import { captureLabel, recording, canPause } from './src/protocol.js'

function application(app) {
  const source = readFileSync(new URL('./src/app.js', import.meta.url), 'utf8')
    .replace(/^import .*$/gm, '').replace('export default', 'const lifecycle =')
  return runInNewContext(source + '\nlifecycle', {app, console})
}

test('foreground request survives screen off, renews on return and releases on exit', async () => {
  const manifest = JSON.parse(readFileSync(new URL('./src/manifest.json', import.meta.url)))
  assert.ok(manifest.permissions.some(p => p.name === 'watch.permission.FOREGROUND_SERVICE'))
  const requests = []
  const app = application({keepForeground({enable}) { requests.push(enable) }})
  await app.onShow()
  app.onHide()
  assert.deepEqual(requests, [true])
  await app.onShow()
  await app.onDestroy()
  assert.deepEqual(requests, [true,true,false])
})

test('unavailable or refused foreground request does not break lifecycle', async () => {
  for (const service of [{}, {keepForeground() { throw Error('unsupported') }},
    {async keepForeground() { throw Error('denied') }}]) {
    const app = application(service)
    await app.onShow()
    app.onHide()
    await app.onDestroy()
  }
})

test('repeated pushes do not restart timer, joining mid-recording is labeled', () => {
  const clock = dashboard.recordingClock()
  clock.set(1, 1000, false)
  clock.set(1, 5000, true)
  assert.equal(clock.display(3662000), '01:01:01')
  clock.set(0)
  assert.equal(clock.display(3662000), '')
  clock.set(1, 3000, true)
  assert.equal(clock.display(6000), '接入后 00:00:03')
})

test('only name and ID persist, missing or malformed files allow scanning', async () => {
  const file = {
    async writeText({text}) { this.text = text },
    async readText() { return { text: this.text } }
  }
  assert.equal(await dashboard.loadCamera(file), null)
  const camera = { deviceName: 'Ace Pro XYZ', deviceId: 'abc' }
  await dashboard.remember(file, { ...camera, extra: 1 })
  assert.deepEqual(await dashboard.loadCamera(file), camera)
  file.text = '{}'
  assert.equal(await dashboard.loadCamera(file), null)
})

// Exercise the actual UX page script with simulated Glyphix services.
async function page(t) {
  t.mock.timers.enable({apis:['setTimeout','Date']})
  const ux = readFileSync(new URL('./src/main/index.ux', import.meta.url), 'utf8')
  const code = ux.split('<script>')[1].split('</script>')[0]
    .replace(/^ *import .*$/gm, '').replace('export default', 'const page =')
  const calls = []
  const adapter = {
    ...dashboard, Date, setTimeout, clearTimeout, captureLabel, recording, canPause, console,
    clientId: 'abc', ble: {},
    file: { async readText() { return '{"deviceId":"A","deviceName":"Ace Pro X"}' }, async writeText() {} },
    vibrator: { vibrate({mode}) { calls.push(mode) } },
    async openLink(ble, id) { calls.push(id); return {} },
    async remote() {
      return { async close() {}, async check() {return 0}, autoBattery() {}, async syncState() {},
        async syncTime() {}, async syncMode() {}, async setMode(name) { calls.push(name); return true },
        async action(name) {calls.push(name); return 'OK'} }
    }
  }
  const view = runInNewContext(code + '\nObject.assign({},page,page.data)', adapter)
  view.onShow()
  await new Promise(setImmediate)
  assert.equal(view.status, '上次连接')
  const connect = view.search()
  await new Promise(setImmediate)
  t.mock.timers.tick(500)
  await connect
  return { view, calls, adapter }
}

test('wake keeps the mode, recording timer, pause and active session without issuing controls', async t => {
  const {view,calls} = await page(t)
  view.update('mode', '普通录像')
  view.onHide()
  t.mock.timers.tick(60000)
  view.onShow()
  assert.equal(view.showVideo, true)
  assert.equal(view.unknownMode, false)
  view.update('state', 1)
  view.onHide()
  t.mock.timers.tick(65000)
  view.onShow()
  assert.equal(view.duration, '00:01:05')
  assert.equal(view.videoLabel, '停止录像')
  await view.togglePause()
  view.onHide()
  t.mock.timers.tick(30000)
  view.onShow()
  assert.equal(view.duration, '00:01:05')
  assert.equal(view.pauseLabel, '继续录像')
  assert.deepEqual(calls, ['A','short','暂停续录','short'])
  view.onDestroy()
})

test('camera duration repairs late join and drift without losing pause time', () => {
  const clock = dashboard.recordingClock()
  clock.set(1, 1000, true)
  clock.calibrate(72, 1400)
  assert.equal(clock.display(1400), '00:01:12')
  clock.pause(true, 2200)
  clock.calibrate(74, 2800)
  assert.equal(clock.display(15200), '00:01:14')
  clock.pause(false, 15200)
  assert.equal(clock.display(16200), '00:01:15')
  clock.calibrate(0, 16340)
  assert.equal(clock.nextTick(16340), 860)
  clock.set(0)
  assert.equal(clock.calibrate(77, 16400), false)
})

test('page updates on camera seconds and uses fractional tick after resume', async t => {
  const {view} = await page(t)
  view.update('state', 1, true)
  view.update('duration', 21)
  t.mock.timers.tick(300)
  await view.togglePause()
  t.mock.timers.tick(3000)
  assert.equal(view.duration, '00:00:21')
  await view.togglePause()
  t.mock.timers.tick(200)
  assert.equal(view.duration, '00:00:22')
  view.onDestroy()
})

test('pause control follows camera mode, freezes time and excludes the gap', async t => {
  const {view,calls} = await page(t)
  view.update('state', 18)
  assert.equal(view.pauseVisible, false)
  view.update('state', 0)
  view.update('state', 1)
  assert.equal(view.pauseVisible, true)
  t.mock.timers.tick(5000)
  const first = view.togglePause()
  await view.togglePause()
  await first
  assert.equal(calls.filter(c => c === '暂停续录').length, 1)
  assert.equal(view.busy, false)
  t.mock.timers.tick(9000)
  assert.equal(view.duration, '00:00:05')
  assert.equal(view.pauseLabel, '继续录像')
  await view.togglePause()
  assert.equal(view.pauseLabel, '暂停录像')
  t.mock.timers.tick(3000)
  assert.equal(view.duration, '00:00:08')
  await view.togglePause()
  t.mock.timers.tick(5000)
  await view.togglePause()
  t.mock.timers.tick(2000)
  assert.equal(view.duration, '00:00:10')
  assert.equal(view.checkingPause, false)
  view.update('state', 0)
  assert.equal(view.pauseVisible, false)
  view.onDestroy()
})

test('physical button switches controls, time and vibration without replaying commands', async t => {
  const {view,calls} = await page(t)
  view.update('state', 0, true)
  view.update('state', 1)
  view.update('state', 1)
  t.mock.timers.tick(2000)
  assert.equal(view.duration, '00:00:02')
  assert.equal(view.videoLabel, '停止录像')
  assert.equal(view.auxLabel, '精彩标记')
  view.update('state', 0)
  assert.equal(view.timing, false)
  assert.equal(view.videoLabel, '开始录像')
  assert.deepEqual(calls, ['A','short','short'])
  await view.disconnect()
  t.mock.timers.tick(60000)
  assert.equal(calls.length, 3)
})

test('loss keeps camera selection with no automatic reconnect on resume', async t => {
  const {view,calls} = await page(t)
  view.update('lost')
  view.onHide()
  t.mock.timers.tick(60000)
  view.onShow()
  t.mock.timers.tick(60000)
  assert.deepEqual(calls, ['A','short'])
  assert.equal(view.button, '连接相机')
  assert.equal(view.online, false)
  view.onDestroy()
})

test('vibration diagnostics report failures without affecting camera actions', async t => {
  const {view,calls,adapter} = await page(t)
  view.toggleTools()
  await view.testPulse()
  assert.equal(view.hint, '接口无返回值')
  adapter.vibrator.vibrate = async () => { throw Error('denied') }
  await view.testPulse()
  assert.match(view.hint, /denied/)
  view.toggleTools()
  await view.run('拍照')
  assert.equal(view.hint, 'OK')
  assert.deepEqual(calls, ['A','short','拍照'])
  view.onDestroy()
})

test('round screen controls remain centered and within the circular safe area', async t => {
  const {view} = await page(t)
  const ux = readFileSync(new URL('./src/main/index.ux', import.meta.url), 'utf8')
  const rows = [...ux.matchAll(/<(?:p|div) (?:if="(\w+)" )?class="(\w+)"/g)].filter(row => row[2] !== 'screen')
  function layout() {
    let y = 0
    for (const [, condition, name] of rows) {
      if (condition && !view[condition]) continue
      const css = ux.split('.' + name + ' {')[1].split('}')[0]
      const size = key => Number(css.split(key + ': ')[1]?.split('px')[0] || 0)
      y += size('margin-top')
      const h = size('height')
      const w = size('width')
      const x = size('margin-left')
      if (w) {
        assert.equal(x + w / 2, 232, name)
        for (const edge of [y, y + h]) {
          assert.ok(Math.hypot(w / 2, edge - 232) <= 228, name + ' at ' + edge)
        }
      }
      if (name === 'brand') assert.ok(y >= 32)
      y += h
    }
    assert.ok(y <= 430)
  }
  assert.ok(rows.length >= 15)
  layout()
  view.openModes()
  layout()
  view.toggleTools()
  view.update('state', 0, true)
  view.update('mode', '普通拍照')
  layout()
  view.update('mode', '普通录像')
  layout()
  view.update('state', 1)
  layout()
  view.toggleTools()
  layout()
  await view.disconnect()
  layout()
  view.onDestroy()
})

test('only the shutter matching the current camera mode is visible and usable', async t => {
  const {view, calls} = await page(t)
  assert.equal(view.unknownMode, true)
  assert.equal(view.showVideo || view.showAux, false)
  for (const mode of ['普通录像', '延时录像', '循环录像', '纯净夜景', '视频']) {
    view.update('mode', mode)
    assert.equal(view.showVideo, true)
    assert.equal(view.showAux, false)
    await view.auxiliary()
  }
  view.openModes()
  await view.normalPhoto()
  assert.equal(view.showVideo, false)
  assert.equal(view.showAux, true)
  await view.video()
  assert.deepEqual(calls, ['A','普通拍照'])
  view.update('mode', '普通录像')
  view.update('state', 1)
  assert.equal(view.showVideo, true)
  assert.equal(view.showAux, true)
  assert.equal(view.auxLabel, '精彩标记')
  view.update('state', 0)
  assert.equal(view.showAux, false)
  view.onDestroy()
})

test('photo transitions never expose a separate stop button, only idle modes are selectable', async t => {
  const {view,calls} = await page(t)
  view.update('mode', '普通拍照')
  for (const value of [-1, 4, 0]) {
    view.update('state', value)
    assert.equal(view.showVideo, false)
    assert.equal(view.showAux, true)
    assert.equal(view.auxLabel, '拍照')
    assert.ok(view.canSelect)
  }
  view.openModes()
  await view.normalPhoto()
  assert.equal(view.shooting, true)
  assert.deepEqual(calls, ['A','普通拍照'])
  view.openModes()
  view.update('state', 1)
  assert.equal(view.choosing, false)
  assert.equal(view.canSelect, false)
  assert.equal(view.videoLabel, '停止录像')
  assert.equal(view.auxLabel, '精彩标记')
  view.onDestroy()
})
