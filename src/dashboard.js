const uri = 'internal://files/wristcam-last.json'

export async function loadCamera(file) {
  try {
    const result = await file.readText({ uri })
    const c = JSON.parse(typeof result === 'string' ? result : result.text)
    if (typeof c.deviceId === 'string' && c.deviceId &&
        typeof c.deviceName === 'string' && c.deviceName) return c
  } catch (error) { /* First launch or unavailable storage. Scanning still works. */ }
  return null
}

export async function remember(file, camera) {
  const { deviceName, deviceId } = camera
  await file.writeText({ uri, text: JSON.stringify({ deviceName, deviceId }) })
}

function two(n) { return n < 10 ? '0' + n : String(n) }

export function elapsed(start, now) {
  const seconds = Math.max(0, Math.floor((now - start) / 1000))
  return two(Math.floor(seconds / 3600)) + ':' + two(Math.floor(seconds / 60) % 60) + ':' + two(seconds % 60)
}

export function recordingClock() {
  let start = null
  let joined = false
  let frozenAt = null
  let code = null
  return {
    calibrate(seconds, now) {
      if (start == null || seconds == null || seconds <= 0) return false
      const anchor = frozenAt == null ? now : frozenAt
      const local = Math.max(0, anchor - start)
      // A camera sample has whole-second resolution. Keep the fractional
      // phase if the displayed second already agrees with the camera.
      if (Math.floor(local / 1000) !== seconds) {
        start = anchor - seconds * 1000 - (frozenAt == null ? 500 : 0)
      }
      joined = false
      return true
    },
    nextTick(now) {
      return 1000 - Math.max(0, now - start) % 1000
    },
    pause(paused, now) {
      if (start == null) return
      if (paused && frozenAt == null) frozenAt = now
      if (!paused && frozenAt != null) {
        start += Math.max(0, now - frozenAt)
        frozenAt = null
      }
    },
    set(value, now, snapshot) {
      if (value === 1 && code !== 1) {
        start = now
        joined = snapshot
      }
      if (value !== 1) {
        start = null
        frozenAt = null
      }
      code = value
    },
    display(now) {
      if (start == null) return ''
      return (joined ? '接入后 ' : '') + elapsed(start, frozenAt == null ? now : frozenAt)
    }
  }
}
