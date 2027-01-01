export async function scan(ble, wait) {
  const code = await ble.startBLEScan()
  if (code !== 0) throw new Error('启动失败 ' + code)
  try {
    await wait()
    const results = await ble.getBLEScanResults()
    const found = []
    results.forEach(device => {
      const name = (device.deviceName || '').trim()
      if (!/^Ace Pro(\s|$)/i.test(name) || /^Ace Pro\s+[23](\s|$)/i.test(name)) return
      if (device.deviceId && !found.some(item => item.deviceId === device.deviceId)) {
        found.push(device)
      }
    })
    return found
  } finally {
    const stop = await ble.stopBLEScan()
    if (stop !== 0) throw new Error('停止失败 ' + stop)
  }
}