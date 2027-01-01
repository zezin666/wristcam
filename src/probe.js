export function shortId(uuid) {
  const id = String(uuid || '?').trim().toLowerCase().replace(/[{}-]/g, '').replace(/^0x/, '')
  const match = /^0000([a-f0-9]{4})(?:00001000800000805f9b34fb)?$/.exec(id)
  return match ? match[1] : id
}

export function bounded(task, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('超时')), ms)
    Promise.resolve(task).then(value => {
      clearTimeout(timer)
      resolve(value)
    }, error => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function discover(client, progress, timeout, wait) {
  const counts = []
  let missing = ''
  let ids = []
  for (let attempt = 0; attempt < 3; attempt++) {
    progress('读取服务 ' + (attempt + 1) + '/3')
    if (attempt) await wait(500 * attempt)
    const services = await bounded(client.getServices(), timeout)
    if (!Array.isArray(services)) throw new Error('服务列表格式异常')
    counts.push(services.length)
    ids = services.map(s => shortId(s.serviceUuid))
    const service = services[ids.indexOf('be80')]
    const chars = (service && service.characteristics) || []
    const keys = chars.map(c => shortId(c.characteristicUuid))
    if (!service) missing = '无 BE80'
    else if (keys.indexOf('be81') < 0) missing = '缺少 BE81'
    else if (keys.indexOf('be82') < 0) missing = '缺少 BE82'
    else return { notify: chars[keys.indexOf('be82')], write: chars[keys.indexOf('be81')] }
    console.info('GATT ' + ids.join(',') + ' BE80: ' + keys.join(','))
  }
  throw new Error(missing + ' 数量 ' + counts.join('/') + ' ' + ids.join(','))
}

export async function openLink(ble, id, progress, timeout = 12000, wait = delay) {
  progress('建立连接')
  const client = ble.createGattClientDevice(id)
  if (!client) throw new Error('无法创建设备')
  async function close() {
    const result = await bounded(client.close ? client.close() : client.disconnect(), 4000)
    if (result !== 0) throw new Error('断开码 ' + result)
  }
  try {
    const code = await bounded(client.connect(), timeout)
    if (code !== 0) throw new Error('连接码 ' + code)
    const { notify, write } = await discover(client, progress, timeout, wait)
    progress('订阅通知')
    const result = await bounded(client.setCharacteristicChangeNotification(notify, true), timeout)
    if (result == null) throw new Error('BE82 接口无返回值')
    if (result !== 0) throw new Error('订阅码 ' + result)
    return { client, write, close }
  } catch (error) {
    try { await close() } catch (cleanup) { console.error('GATT close: ' + String(cleanup)) }
    throw error
  }
}

export async function probe(ble, id, progress, timeout, wait) {
  const link = await openLink(ble, id, progress, timeout, wait)
  progress('释放连接')
  await link.close()
}
