import {Server} from "mock-socket"
import {describe, test, before, after} from "node:test"
import assert from "node:assert/strict"
import Wire from "../src/wire.ts"
import type {GraphValue, HolsterOptions} from "../src/schemas.ts"

const wait = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

// Starts a relay on port, returning the souls of the writes it receives.
const relay = (port: number): {received: string[]} => {
  const received: string[] = []
  const wss = new Server(`ws://localhost:${port}`)
  wss.on("connection", ws => {
    ws.on("message", data => {
      const msg = JSON.parse(data as string)
      if (msg.put) received.push(...Object.keys(msg.put))
    })
  })
  return {received}
}

describe("wire writes made offline", () => {
  // The browser's localStorage, and a store that keeps its files in memory
  // for every wire in the test, as IndexedDB does across restarts.
  const items = new Map<string, string>()
  const files: Record<string, string> = {}
  const store = {
    get: (file: string, cb: (err: null, data?: string) => void) =>
      cb(null, files[file]),
    put: (file: string, data: string, cb: (err: null) => void) => {
      files[file] = data
      cb(null)
    },
    list: (cb: (file?: string) => void) => {
      Object.keys(files).sort().forEach(cb)
      cb()
    },
  }
  const opt = (peer: number): HolsterOptions =>
    ({
      file: "offline",
      indexedDB: true,
      store,
      peers: [`ws://localhost:${peer}`],
    }) as unknown as HolsterOptions

  before(() => {
    globalThis.localStorage = {
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => items.set(key, String(value)),
      removeItem: (key: string) => items.delete(key),
    } as unknown as Storage
  })

  after(() => {
    delete (globalThis as {localStorage?: Storage}).localStorage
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
    assert.deepEqual(JSON.parse(items.get("holster-offline-offline")!), [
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

  interface Socket {
    on: (event: string, cb: (data: string) => void) => void
    send: (data: string) => void
    close: () => void
  }
  type Message = {"#": string; put?: Record<string, unknown>}

  // A relay that passes each write it receives to receive, with the socket
  // it came on, and returns the souls of the writes.
  const answering = (
    port: number,
    receive: (ws: Socket, msg: Message) => void,
  ): string[] => {
    const received: string[] = []
    new Server(`ws://localhost:${port}`).on("connection", (ws => {
      ws.on("message", data => {
        const msg = JSON.parse(data) as Message
        if (!msg.put) return

        received.push(...Object.keys(msg.put))
        receive(ws, msg)
      })
    }) as never)
    return received
  }
  const acknowledge = (ws: Socket, msg: Message): void =>
    ws.send(JSON.stringify({"#": "ack" + msg["#"], "@": msg["#"], err: null}))
  const write = (
    wire: ReturnType<typeof Wire>,
    soul: string,
    value: GraphValue,
  ): Promise<unknown> =>
    new Promise(resolve =>
      wire.put({[soul]: {_: {"#": soul, ">": {x: 1}}, x: value}}, resolve),
    )
  const blobRel = {"#": "&someblob"}
  const listed = (): string[] =>
    JSON.parse(items.get("holster-offline-offline") ?? "[]")

  test("a write that refers to a blob is sent until it's acknowledged", async () => {
    // The relay drops the connection the first time, before acknowledging
    // the write, and acknowledges it the second time.
    let sends = 0
    const received = answering(1303, (ws, msg) => {
      if (++sends === 1) ws.close()
      else acknowledge(ws, msg)
    })
    const wire = Wire(opt(1303))
    await wait(100)

    await write(wire, "blob_soul", blobRel)
    await wait(20)
    assert.ok(listed().includes("blob_soul"), "listed until acknowledged")
    await wait(300)
    assert.deepEqual(received, ["blob_soul", "blob_soul"])
    assert.equal(listed().includes("blob_soul"), false)
  })

  test("a write without blobs isn't sent again when the connection drops", async () => {
    const received = answering(1304, ws => ws.close())
    const wire = Wire(opt(1304))
    await wait(100)

    await write(wire, "plain_soul", "plain")
    await wait(300)
    assert.deepEqual(received, ["plain_soul"])
  })

  test("a write that refers to a blob is sent again after the app restarts", async () => {
    // The first relay never acknowledges anything.
    answering(1305, () => {})
    const second = answering(1306, acknowledge)
    const first = Wire(opt(1305))
    await wait(100)

    await write(first, "restart_soul", blobRel)
    await wait(100)
    assert.ok(listed().includes("restart_soul"))

    // A new wire on the same store, as the app has when it starts again.
    Wire(opt(1306))
    await wait(200)
    assert.ok(second.includes("restart_soul"))
    assert.equal(listed().includes("restart_soul"), false)
  })
})
