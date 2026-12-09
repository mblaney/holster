// A binary frame carries a message with bytes: the length of the message's
// JSON as 4 bytes, big endian, then the JSON, then the bytes. It's made as an
// ArrayBuffer, which every websocket implementation sends unchanged.
export const encode = (msg: unknown, bytes: Uint8Array): ArrayBuffer => {
  const json = new TextEncoder().encode(JSON.stringify(msg))
  const frame = new Uint8Array(4 + json.length + bytes.length)
  new DataView(frame.buffer).setUint32(0, json.length)
  frame.set(json, 4)
  frame.set(bytes, 4 + json.length)
  return frame.buffer
}

// Returns the message and bytes in a frame, which is an ArrayBuffer, or a
// Uint8Array such as a Node Buffer, or null when it isn't a frame.
export const decode = (
  data: ArrayBuffer | Uint8Array,
): {msg: unknown; bytes: Uint8Array} | null => {
  const frame =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (frame.length < 4) return null

  const length = new DataView(frame.buffer, frame.byteOffset).getUint32(0)
  if (4 + length > frame.length) return null

  try {
    const json = new TextDecoder().decode(frame.subarray(4, 4 + length))
    return {msg: JSON.parse(json), bytes: frame.subarray(4 + length)}
  } catch {
    return null
  }
}
