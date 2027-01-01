// Header16. Only issue commands explicitly supported by this remote.
export function frame(code, seq, body = [], payloadOnly = false) {
  const bytes = new Uint8Array(16 + body.length)
  const length = payloadOnly ? body.length : bytes.length
  bytes[0] = length & 255
  bytes[1] = length >> 8
  bytes[4] = 4
  bytes[7] = code & 255
  bytes[8] = code >> 8
  bytes[9] = 2
  bytes[10] = seq
  bytes[13] = 128
  bytes.set(body, 16)
  return bytes.buffer
}

export function decode(buffer) {
  const b = new Uint8Array(buffer)
  if (b.length < 16 || b[4] !== 4 || b[2] || b[3]) return null
  const size = b[0] + 256 * b[1]
  if (size !== b.length && size !== b.length - 16) return null
  return { code: b[7] + b[8] * 256, seq: b[10] + 256 * b[11] + 65536 * b[12], body: b.subarray(16) }
}

// Read a single protobuf field without treating unknown bytes as a state.
function field(b, number) {
  if (!b || typeof b === 'number') return
  let i = 0
  function integer() {
    let value = 0
    for (let scale = 1; i < b.length && scale <= 268435456; scale *= 128) {
      const byte = b[i++]
      value += (byte & 127) * scale
      if (!(byte & 128)) return value
    }
  }
  while (i < b.length) {
    const tag = integer()
    if (!tag) return
    const wire = tag % 8
    const match = Math.floor(tag / 8) === number
    if (wire === 0) {
      const value = integer()
      if (match || value == null) return value
    } else if (wire === 2) {
      const len = integer()
      if (len == null || i + len > b.length) return
      if (match) return b.subarray(i, i + len)
      i += len
    } else if (wire === 1 || wire === 5) i += wire === 1 ? 8 : 4
    else return
  }
}

export function recording(value) {
  return [1, 2, 7, 9, 12, 13, 17, 18, 20, 21, 22, 23, 24].indexOf(value) >= 0
}

export function canPause(code) {
  return [1, 13, 22, 24].indexOf(code) >= 0
}

export function captureSeconds(body) {
  const first = field(body, 1)
  const seconds = field(typeof first === 'number' ? body : first, 2)
  return typeof seconds === 'number' ? seconds : null
}

export function captureState(body) {
  const first = field(body, 1)
  if (typeof first === 'number') return first
  return first && first.length === 0 ? 0 : state(first)
}

export function captureLabel(value) {
  if (recording(value)) return '录像中'
  if (value === 0) return '待机'
  if (value === 4) return '拍照中'
  return value == null ? '状态未知' : '状态 ' + value
}

// GET/SET_OPTIONS use fields 40 (photo) and 41 (video).
const modes = [
  ['普通拍照', 40, 0], ['普通录像', 41, 0], ['延时录像', 41, 2],
  ['循环录像', 41, 6], ['纯净夜景', 41, 11]
]

export function modeBody(name) {
  const mode = modes.filter(item => item[0] === name)[0]
  if (!mode) throw new Error('不支持该模式')
  const option = mode[1]
  return [8, option, 18, 3, option === 40 ? 192 : 200, 2, mode[2]]
}

export function readMode(body, push) {
  const options = push ? body : field(body, 2)
  const photo = field(options, push ? 1 : 40)
  const video = field(options, push ? 2 : 41)
  // The inactive category is 100. Zero can be omitted in protobuf.
  if ((photo === 100) === (video === 100)) return null
  const option = photo === 100 ? 41 : 40
  const value = option === 41 ? video : photo
  const mode = modes.filter(item => item[1] === option && item[2] === (value == null ? 0 : value))[0]
  return mode ? mode[0] : option === 40 ? '照片' : '视频'
}

export function highlight(seconds) {
  const bytes = [8]
  while (seconds >= 128) {
    bytes.push((seconds & 127) | 128)
    seconds = Math.floor(seconds / 128)
  }
  const label = 'com.insta360.keyTime.highlight'
  bytes.push(seconds, 26, label.length)
  for (let i = 0; i < label.length; i++) bytes.push(label.charCodeAt(i))
  return bytes
}

export function state(body) {
  const value = field(body, 1)
  return typeof value === 'number' ? value : null
}

export function battery(body, push) {
  const block = push ? field(body, 1) : field(field(body, 2), 11) || field(body, 11)
  const level = field(block, 2)
  const scale = field(block, 3)
  if (typeof level !== 'number') return null
  if (typeof scale === 'number' && scale > 0) {
    return level <= scale ? Math.round(100 * level / scale) : null
  }
  return level <= 100 ? level : null
}

export function batteryDetail(body) {
  let hex = ''
  for (let i = 0; i < Math.min(body.length, 24); i++) {
    hex += ('0' + body[i].toString(16)).slice(-2)
  }
  return body.length ? '电量包 ' + body.length + 'B ' + hex : '电量回包为空'
}
