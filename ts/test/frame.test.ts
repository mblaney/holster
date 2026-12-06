import {describe, test} from "node:test"
import assert from "node:assert/strict"
import {decode, encode} from "../src/frame.ts"

describe("frame", () => {
  const msg = {"#": "a", "@": "b", blob: {"#": "root", piece: 3}}
  const bytes = Uint8Array.from({length: 1000}, (_, i) => i % 251)

  test("decodes the message and bytes it was made from", () => {
    const frame = encode(msg, bytes)
    assert.ok(frame instanceof ArrayBuffer)
    const decoded = decode(frame)!
    assert.deepEqual(decoded.msg, msg)
    assert.deepEqual(decoded.bytes, bytes)
  })

  test("decodes a frame in a Node Buffer", () => {
    // A Buffer from Node's websocket can sit at an offset in a larger one.
    const frame = new Uint8Array(encode(msg, bytes))
    const pool = Buffer.alloc(frame.length + 10)
    pool.set(frame, 10)
    const decoded = decode(pool.subarray(10))!
    assert.deepEqual(decoded.msg, msg)
    assert.deepEqual(new Uint8Array(decoded.bytes), bytes)
  })

  test("decodes a frame with no bytes", () => {
    const decoded = decode(encode(msg, new Uint8Array(0)))!
    assert.deepEqual(decoded.msg, msg)
    assert.equal(decoded.bytes.length, 0)
  })

  test("isn't fooled by something that isn't a frame", () => {
    assert.equal(decode(new ArrayBuffer(2)), null)
    // A length longer than the frame.
    const long = new Uint8Array(8)
    new DataView(long.buffer).setUint32(0, 100)
    assert.equal(decode(long.buffer), null)
    // JSON that doesn't parse.
    const bad = new Uint8Array(7)
    new DataView(bad.buffer).setUint32(0, 3)
    bad.set(new TextEncoder().encode("{x}"), 4)
    assert.equal(decode(bad.buffer), null)
  })
})
