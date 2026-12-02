import {Server} from "mock-socket"
import {describe, test, before, after} from "node:test"
import assert from "node:assert/strict"
import Wire from "../src/wire.js"

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// Starts a relay on port, returning the souls of the writes it receives.
const relay = port => {
  const received = []
  const wss = new Server(`ws://localhost:${port}`)
  wss.on("connection", ws => {
    ws.on("message", data => {
      const msg = JSON.parse(data)
      if (msg.put) received.push(...Object.keys(msg.put))
    })
  })
  return {received}
}

describe("wire writes made offline", () => {
  // The browser's localStorage, and a store that keeps its files in memory
  // for every wire in the test, as IndexedDB does across restarts.
  const items = new Map()
  const files = {}
  const store = {
    get: (file, cb) => cb(null, files[file]),
    put: (file, data, cb) => {
      files[file] = data
      cb(null)
    },
    list: cb => {
      Object.keys(files).sort().forEach(cb)
      cb()
    },
  }
  const opt = peer => ({
    file: "offline",
    indexedDB: true,
    store,
    peers: [`ws://localhost:${peer}`],
  })

  before(() => {
    globalThis.localStorage = {
      getItem: key => items.get(key) ?? null,
      setItem: (key, value) => items.set(key, String(value)),
      removeItem: key => items.delete(key),
    }
  })

  after(() => {
    delete globalThis.localStorage
  })

  test("are sent from the store after the app restarts", async () => {
    // The relays start first and keep running, so every wire uses
    // mock-socket's WebSocket. A real one keeps retrying and the test never
    // exits.
    const first = relay(1283)
    const second = relay(1284)

    // Nothing is listening on this port, so the write can't be sent.
    const offline = Wire(opt(1282))
    await new Promise(resolve =>
      offline.put(
        {
          offline_soul: {
            _: {"#": "offline_soul", ">": {x: 1}},
            x: "written offline",
          },
        },
        resolve,
      ),
    )
    await wait(50)
    assert.deepEqual(JSON.parse(items.get("holster-offline-offline")), [
      "offline_soul",
    ])

    // A new wire on the same store, as the app has when it starts again.
    Wire(opt(1283))
    await wait(200)
    assert.ok(first.received.includes("offline_soul"))
    assert.equal(items.has("holster-offline-offline"), false)

    // Once it's been sent, it isn't sent again on the next start.
    Wire(opt(1284))
    await wait(200)
    assert.equal(second.received.includes("offline_soul"), false)
  })
})
