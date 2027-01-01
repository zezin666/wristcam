import { shortId, bounded } from './probe.js'
import { captureState, captureSeconds, canPause, modeBody, readMode, recording } from './protocol.js'
import { frame, decode, state, battery, batteryDetail, captureLabel, highlight } from './protocol.js'

export async function remote(link, id, update, timeout = 6000) {
  const { client, write } = link
  let seq = 0
  let pending
  let closed = false
  let listener
  let connection
  let payloadOnly = false
  let last = ''
  let batteryTimer
  let autoPower = false
  let reading = false
  let failures = 0
  let revision = 0
  let capture = null
  let modeSerial = 0
  let mode = null

  function showMode(value) {
    mode = value
    modeSerial++
    update('mode', mode)
  }
  async function queryMode(background) {
    const before = modeSerial
    const response = await send(8, [8, 40, 8, 41], background)
    if (before === modeSerial && !closed) showMode(readMode(response, false))
    return mode
  }

  function reportTime(body) {
    const seconds = captureSeconds(body)
    if (recording(capture) && seconds > 0) update('duration', seconds)
  }

  async function readState(background, timeOnly = false) {
    const before = revision
    const sentAt = Date.now()
    const body = await send(15, [], background)
    const value = captureState(body)
    if (before !== revision) return '已收到新状态'
    if (timeOnly) {
      if (!closed && value === capture && Date.now() - sentAt < 1500) reportTime(body)
      return
    }
    if (!closed && value != null) {
      capture = value
      update('state', value, true)
      if (Date.now() - sentAt < 1500) reportTime(body)
    }
    return captureLabel(value)
  }

  function schedulePower(ms) {
    clearTimeout(batteryTimer)
    if (autoPower && !closed) batteryTimer = setTimeout(refreshPower, ms)
  }
  async function refreshPower() {
    if (closed || !autoPower || reading) return
    if (pending) return schedulePower(1000)
    reading = true
    try {
      const result = await readPower(true)
      failures = result.level == null ? failures + 1 : 0
    } catch (error) {
      failures++
    } finally {
      reading = false
      schedulePower(failures === 1 ? 3000 : 60000)
    }
  }
  async function readPower(background) {
    // Accept packed and unpacked option lists for GET_OPTIONS.
    let response = await send(8, [10, 1, 11], background)
    let level = battery(response, false)
    if (level == null) {
      const alternate = await send(8, [8, 11], background)
      level = battery(alternate, false)
      if (!response.length) response = alternate
    }
    if (!closed && level != null) update('battery', level)
    return { level, response }
  }

  function finish(error, value) {
    const job = pending
    if (!job) return
    pending = null
    clearTimeout(job.timer)
    if (error) job.reject(error)
    else job.resolve(value)
  }
  async function close() {
    if (closed) return
    closed = true
    clearTimeout(batteryTimer)
    finish(new Error('连接已断开'))
    try {
      if (listener != null) client.unsubscribeBLECharacteristicChange(listener)
      if (connection != null) client.unsubscribeBLEConnectionStateChange(connection)
    } finally {
      await link.close()
    }
  }
  function receive(c) {
    if (closed || shortId(c.characteristicUuid) !== 'be82' || !c.characteristicValue) return
    const msg = decode(c.characteristicValue)
    if (!msg) {
      const raw = new Uint8Array(c.characteristicValue)
      last = '帧长 ' + raw.length
      if (raw.length >= 16) last += ' 声明 ' + (raw[0] + 256 * raw[1])
      return
    }
    const { code, body } = msg
    last = 'RX ' + code.toString(16) + '/' + msg.seq
    if (code === 0x2003) update('battery', battery(body, true))
    if (code === 0x2053) {
      showMode(readMode(body, true))
      if (mode && pending && pending.modeRead) finish(null, body)
    }
    if (code === 0x2010) {
      const value = captureState(body)
      if (value != null) {
        revision++
        capture = value
        update('state', capture)
        reportTime(body)
      }
    }
    if (code === 0x2011) {
      update('auth', state(body))
      schedulePower(500)
      if (pending && pending.code === 86) finish(null, body)
    }
    if (!pending || msg.seq !== pending.seq || code >= 0x2000) return
    if (code === 200 || (pending.code === 39 && code === 139)) finish(null, body)
    else if (code >= 400) finish(new Error('相机返回 ' + code))
  }
  function send(code, body, background = false) {
    // Stop waiting for an automatic read before sending a user command.
    // Its late response has a different sequence number.
    if (!background && pending && pending.background) finish(new Error('手动操作优先'))
    if (closed || pending) throw new Error(closed ? '已断开' : '正在等待相机')
    seq = seq % 254 + 1
    last = '未收到 BE82'
    const props = write.properties || write.characteristicProperties || {}
    const mode = props.writeNoResponse && !props.write ? 2 : 1
    write.characteristicValue = frame(code, seq, body, payloadOnly)
    return new Promise((resolve, reject) => {
      const job = { seq, code, resolve, reject, background, modeRead: code === 8 && body[1] === 40 }
      pending = job
      const limit = code === 0xa4 ? Math.min(timeout, 2000) : timeout
      job.timer = setTimeout(() => finish(new Error('超时 ' + last)), limit)
      try {
        Promise.resolve(client.writeCharacteristicValue(write, mode)).then(result => {
          if (pending === job && result !== 0) finish(new Error('写入码 ' + result))
        }, error => { if (pending === job) finish(error) })
      } catch (error) { finish(error) }
    })
  }
  try {
    listener = client.subscribeBLECharacteristicChange(receive)
    if (client.subscribeBLEConnectionStateChange) {
      connection = client.subscribeBLEConnectionStateChange(event => {
        if (event.state === 0 && !closed) {
          update('lost')
          close().catch(error => console.error(String(error)))
        }
      })
    }
    if (client.setBLEMtuSize) {
      try { await bounded(client.setBLEMtuSize(247), 2500) }
      catch (error) { console.info('MTU ' + String(error)) }
    }
  } catch (error) {
    await close()
    throw error
  }
  return {
    close,
    async syncTime() {
      if (closed || pending || !recording(capture)) return
      try { await readState(true, true) }
      catch (error) { console.info('Clock: ' + String(error)) }
    },
    async syncMode() {
      if (closed || pending) return
      try { await queryMode(true) }
      catch (error) { console.info('Mode: ' + String(error)) }
    },
    async setMode(name) {
      const data = modeBody(name)
      if (recording(capture)) throw new Error('请先停止录像')
      const before = modeSerial
      await send(7, data)
      if (modeSerial !== before && mode === name) return true
      return (await queryMode(false)) === name
    },
    async syncState() {
      if (closed || pending) return
      try { await readState(true) }
      catch (error) { console.info('Status: ' + String(error)) }
    },
    autoBattery(enabled) {
      if (closed || enabled === autoPower) return
      autoPower = enabled
      failures = 0
      schedulePower(0)
    },
    async check() {
      const body = [10, id.length]
      for (let i = 0; i < id.length; i++) body.push(id.charCodeAt(i))
      body.push(16, 17)
      try {
        return state(await send(39, body))
      } catch (error) {
        // Only retry a read-only check with the other length convention.
        if (closed || error.message !== '超时 未收到 BE82' || payloadOnly) throw error
        payloadOnly = true
        try {
          return state(await send(39, body))
        } catch (alternateError) {
          payloadOnly = false
          throw alternateError
        }
      }
    },
    async action(name) {
      if (name === '暂停续录') {
        if (!canPause(capture)) throw new Error('当前模式不可暂停')
        // One toggle only. A duplicate command would reverse the first.
        await send(0xa4)
        return '相机已应答'
      }
      if (name === '授权') { await send(86, [8, 1]); return '请在相机确认后查状态' }
      if (name === '电量') {
        const { response, level } = await readPower(false)
        if (level == null) return batteryDetail(response)
        return '电量 ' + level + '%'
      }
      if (name === '状态') return readState(false)
      if (name === '精彩标记') {
        await send(60, highlight(Math.floor(Date.now() / 1000)))
        return '标记指令已应答'
      }
      const command = name === '拍照' ? 3 : name === '开始录像' ? 4 : name === '停止录像' ? 5 : 0
      if (!command) throw new Error('未知操作')
      const body = command === 4 ? [8, 1] : command === 5 ? [16, 1] : []
      await send(command, body)
      return name + ' · 相机已应答'
    }
  }
}
