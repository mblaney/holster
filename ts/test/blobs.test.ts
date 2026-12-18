import fs from "fs"
import {Server, WebSocket} from "mock-socket"
import {describe, test, after} from "node:test"
import assert from "node:assert/strict"
import util from "node:util"
import {PIECE_SIZE, hash} from "../src/blob.ts"
import Blobs from "../src/blobs.ts"
import BlobStore, {memoryBackend} from "../src/blobstore.ts"
import {decode, encode} from "../src/frame.ts"
import Holster from "../src/holster.ts"
import type {PutValue} from "../src/holster.ts"
import Radisk from "../src/radisk.ts"
import SEA from "../src/sea.ts"
import {fileSystem} from "../src/store.ts"
import Wire from "../src/wire.ts"
import * as utils from "../src/utils.ts"
import type {BlobRequest, EncodedValue, WireMessage} from "../src/schemas.ts"

const enq = String.fromCharCode(5)
const hour = 3600000

const wait = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

// Bytes that differ from piece to piece, so a piece out of place is noticed.
const bytes = (length: number): Uint8Array =>
  Uint8Array.from({length}, (_, i) => i % 251)

// Runs fn as though time had moved on by ms.
const later = async (ms: number, fn: () => Promise<void>): Promise<void> => {
  const now = Date.now
  Date.now = () => now() + ms
  try {
    await fn()
  } finally {
    Date.now = now
  }
}

describe("Blobs removal queue", () => {
  test("queues a blob when its last reference goes, until one arrives", async () => {
    const store = BlobStore({}, memoryBackend())
    const blobs = Blobs(store)

    await blobs.ref("a", "alice", 1)
    assert.deepEqual(await store.queue(), {})
    await blobs.ref("a", "alice", -1)
    assert.ok(((await store.queue()) as Record<string, number>).a)
    await blobs.ref("a", "", 1)
    assert.deepEqual(await store.queue(), {}, "a new reference cancels it")
  })

  test("removes a blob once its grace period is over", async () => {
    const store = BlobStore({}, memoryBackend())
    const blobs = Blobs(store)
    const {root, list} = await hash(bytes(10))
    await blobs.start(root, list)
    await blobs.write(root, 0, bytes(10))

    await blobs.check()
    assert.ok(await store.has(root), "kept during its grace period")

    await later(hour, () => blobs.check())
    assert.equal(await store.has(root), null)
    assert.deepEqual(await store.queue(), {})
  })

  test("keeps a blob referred to again before the check", async () => {
    const store = BlobStore({}, memoryBackend())
    const blobs = Blobs(store)
    const {root, list} = await hash(bytes(10))
    await blobs.start(root, list)
    // Counted without going through the queue, as a reference arriving just
    // as the grace period ends could be.
    await store.ref(root, "alice", 1)

    await later(hour, () => blobs.check())
    assert.ok(await store.has(root))
  })

  test("doesn't queue a blob that's started while referred to", async () => {
    const store = BlobStore({}, memoryBackend())
    const blobs = Blobs(store)
    const {root, list} = await hash(bytes(10))
    await blobs.ref(root, "alice", 1)

    await blobs.start(root, list)
    assert.deepEqual(await store.queue(), {})
  })

  test("a reference counted while the queue is checked isn't lost", async () => {
    // Reading a count takes a while, so a reference can arrive between the
    // check reading a blob's count and removing it.
    const inner = BlobStore({}, memoryBackend())
    const store = {
      ...inner,
      ref: async (root: string, owner: string, change: number) => {
        const counts = await inner.ref(root, owner, change)
        if (change === 0) await wait(50)
        return counts
      },
    }
    const blobs = Blobs(store)
    const {root, list} = await hash(bytes(10))
    await blobs.start(root, list)

    await later(hour, async () => {
      const checking = blobs.check()
      await wait(10)
      await Promise.all([checking, blobs.ref(root, "alice", 1)])
    })
    assert.deepEqual(await inner.ref(root, "", 0), {total: 1, owned: 0})
  })

  test("doesn't remove a blob that's still arriving", async () => {
    const store = BlobStore({}, memoryBackend())
    const blobs = Blobs(store)
    const data = bytes(PIECE_SIZE + 10)
    const {root, list} = await hash(data)
    await blobs.start(root, list)

    // A piece arrives just before the grace period ends.
    await later(hour - 1000, () =>
      blobs.write(root, 0, data.subarray(0, PIECE_SIZE)),
    )
    await later(hour + 1000, () => blobs.check())
    assert.ok(await store.has(root))

    await later(2 * hour, () => blobs.check())
    assert.equal(await store.has(root), null)
  })

  test("starting a queued blob again gives it its grace period again", async () => {
    const store = BlobStore({}, memoryBackend())
    const blobs = Blobs(store)
    const {root, list} = await hash(bytes(10))
    await blobs.start(root, list)

    await later(hour - 1000, () => blobs.start(root, list))
    await later(hour + 1000, () => blobs.check())
    assert.ok(await store.has(root))
  })

  test("tells usage when a blob starts or stops counting for an owner", async () => {
    const store = BlobStore({}, memoryBackend())
    const changes: [string, number][] = []
    const blobs = Blobs(store, false, (owner, bytes) =>
      changes.push([owner, bytes]),
    )
    const data = bytes(10)
    const {root, list} = await hash(data)
    await blobs.start(root, list)
    await blobs.write(root, 0, data)

    await blobs.ref(root, "alice", 1)
    await blobs.ref(root, "alice", 1)
    await blobs.ref(root, "bob", 1)
    await blobs.ref(root, "", 1)
    await blobs.ref(root, "alice", -1)
    await blobs.ref(root, "alice", -1)
    assert.deepEqual(changes, [
      ["alice", 10],
      ["bob", 10],
      ["alice", -10],
    ])
  })

  test("counts a blob for owners who referred to it before it was stored", async () => {
    const store = BlobStore({}, memoryBackend())
    const changes: [string, number][] = []
    const blobs = Blobs(store, false, (owner, bytes) =>
      changes.push([owner, bytes]),
    )
    const data = bytes(10)
    const {root, list} = await hash(data)
    // Its size isn't known yet, so it counts nothing.
    await blobs.ref(root, "alice", 1)
    await blobs.ref(root, "", 1)
    await blobs.start(root, list)
    await blobs.write(root, 0, data)
    await blobs.ref(root, "alice", -1)
    assert.deepEqual(changes, [
      ["alice", 0],
      ["alice", 10],
      ["alice", -10],
    ])
  })

  test("with keepBlobs, never queues anything", async () => {
    const store = BlobStore({}, memoryBackend())
    const blobs = Blobs(store, true)
    const {root, list} = await hash(bytes(10))

    await blobs.start(root, list)
    await blobs.ref("b", "alice", 1)
    await blobs.ref("b", "alice", -1)
    assert.deepEqual(await store.queue(), {})
  })
})

describe("where blobs are kept", () => {
  const file = "test/blob-custom-store"
  // A graph store that keeps its files in memory.
  const memoryStore = () => {
    const files: Record<string, string> = {}
    return {
      get: (name: string, cb: (err: null, data?: string) => void) =>
        cb(null, files[name]),
      put: (name: string, data: string, cb: (err: null) => void) => {
        files[name] = data
        cb(null)
      },
      list: (cb: (name?: string) => void) => {
        Object.keys(files).sort().forEach(cb)
        cb()
      },
    }
  }

  test("a store given in the options keeps blobs in memory", async () => {
    const wire = Wire({
      file,
      store: memoryStore(),
      wss: new Server("ws://localhost:1307"),
    })
    const data = bytes(10)
    const root = await wire.blob(data)
    assert.deepEqual(await wire.read(root, 0, data.length), data)
    assert.equal(fs.existsSync(`${file}-blobs`), false)
  })

  test("or with its own blob backend", async () => {
    const backend = memoryBackend()
    const wire = Wire({
      file,
      store: {...memoryStore(), blob: backend},
      wss: new Server("ws://localhost:1308"),
    })
    const root = await wire.blob(bytes(10))
    assert.ok(await backend.readMeta(root))
  })

  test("the options given aren't changed", () => {
    const options = {
      file,
      store: memoryStore(),
      indexedDB: false,
      wss: new Server("ws://localhost:1309"),
    }
    const keys = Object.keys(options)
    Holster(options)
    assert.deepEqual(Object.keys(options), keys)
  })
})

describe("radisk counting blob rels", () => {
  const files: Record<string, string> = {}
  const refs: [string, string, number][] = []
  const radisk = Radisk({
    write: 1,
    store: {
      get: (file, cb) => cb(null, files[file]),
      put: (file, data, cb) => {
        files[file] = data as string
        cb(null)
      },
      list: cb => {
        Object.keys(files).sort().forEach(cb)
        cb()
      },
    },
    ref: (root, owner, change) => refs.push([root, owner, change]),
  })
  const write = (key: string, value: unknown): Promise<void> =>
    new Promise(resolve =>
      radisk(key, [value, Date.now()] as EncodedValue, () => resolve()),
    )
  const rel = (root: string) => utils.rel.ify("&" + root)

  test("counts a rel being added, replaced and removed", async () => {
    await write(`node${enq}blob`, rel("one"))
    assert.deepEqual(refs.splice(0), [["one", "", 1]])

    await write(`node${enq}blob`, rel("one"))
    assert.deepEqual(refs.splice(0), [], "the same rel again isn't counted")

    await write(`node${enq}blob`, rel("two"))
    assert.deepEqual(refs.splice(0), [
      ["one", "", -1],
      ["two", "", 1],
    ])

    await write(`node${enq}blob`, null)
    assert.deepEqual(refs.splice(0), [["two", "", -1]])
  })

  test("doesn't count other values or rels to other souls", async () => {
    await write(`node${enq}text`, "&not a rel")
    await write(`node${enq}rel`, utils.rel.ify("other"))
    assert.deepEqual(refs.splice(0), [])
  })

  test("counts a rel for the owner of the node it's in", async () => {
    await write(`owned${enq}${utils.userPublicKey}`, "alice-pub")
    await write(`owned${enq}blob`, rel("three"))
    assert.deepEqual(refs.splice(0), [["three", "alice-pub", 1]])
  })

  test("finds the owner in the same batch as the rel", async () => {
    // Written together, so the public key is only in the batch, and a key
    // starting with a capital letter is reached before it.
    await new Promise<void>(resolve => {
      const now = Date.now()
      radisk(`batched${enq}${utils.userPublicKey}`, [
        "bob-pub",
        now,
      ] as EncodedValue)
      radisk(`batched${enq}Blob`, [rel("four"), now] as EncodedValue, () =>
        resolve(),
      )
    })
    assert.deepEqual(refs.splice(0), [["four", "bob-pub", 1]])
  })
})

describe("holster with blobs", () => {
  const file = "test/holster-blobs"
  const holster = Holster({file, wss: new Server("ws://localhost:1285")})
  const path = (root: string): string =>
    `${file}-blobs/${root.slice(0, 2)}/${root.slice(2, 4)}/${root}`
  // References are counted after a put resolves, so they're read until they
  // match or a second has passed.
  const refsAre = async (root: string, expected: Record<string, number>) => {
    let refs: unknown
    for (let tries = 0; tries < 100; tries++) {
      try {
        refs = JSON.parse(fs.readFileSync(`${path(root)}.json`, "utf8")).refs
      } catch {
        refs = null
      }
      if (util.isDeepStrictEqual(refs, expected)) return
      await wait(10)
    }
    assert.deepEqual(refs, expected)
  }

  after(() => {
    fs.rmSync(file, {recursive: true, force: true})
    fs.rmSync(`${file}-blobs`, {recursive: true, force: true})
  })

  test("put stores bytes as a blob and puts a rel to it", async () => {
    const data = bytes(PIECE_SIZE + 20)
    const {root} = await hash(data)
    await holster.get("media").next("one").put({type: "audio", blob: data})

    // Reading the node leaves the rel as it is.
    const node = await holster.get("media").next("one")
    assert.deepEqual(node, {type: "audio", blob: {"#": "&" + root}})
    // Following it gives the blob's node.
    assert.deepEqual(await holster.get("media").next("one").next("blob"), {
      size: data.length,
    })
    assert.deepEqual(new Uint8Array(fs.readFileSync(path(root))), data)

    await refsAre(root, {"": 1})
  })

  test("put stores a Blob, and bytes nested in an object", async () => {
    const data = bytes(100)
    const {root} = await hash(data)
    await holster
      .get("media")
      .next("two")
      .put({inner: {blob: new Blob([data as BlobPart])}})

    const inner = await holster.get("media").next("two").next("inner")
    assert.deepEqual(inner, {blob: {"#": "&" + root}})
    assert.deepEqual(new Uint8Array(fs.readFileSync(path(root))), data)
  })

  test("a copy made through holster is another reference", async () => {
    const data = bytes(200)
    const {root} = await hash(data)
    await holster.get("media").next("three").put({blob: data})

    const node = await holster.get("media").next("three")
    await holster
      .get("copies")
      .next("three")
      .put(node as PutValue)
    await refsAre(root, {"": 2})

    // Replacing one of them removes its reference.
    await holster.get("copies").next("three").next("blob").put("gone")
    await refsAre(root, {"": 1})
  })

  test("a listener waiting for a blob rel gets the blob's node", async () => {
    const data = bytes(50)
    const seen: unknown[] = []
    await holster.get("media").next("four").put({type: "audio"})
    holster
      .get("media")
      .next("four")
      .next("blob")
      .on(node => seen.push(node))
    await wait(50)

    await holster.get("media").next("four").put({blob: data})
    await wait(200)
    assert.deepEqual(seen, [{size: data.length}])
  })

  test("a blob's soul can't be put", async () => {
    const err = await new Promise(resolve =>
      holster.wire.put(
        {"&abc": {_: {"#": "&abc", ">": {size: 1}}, size: 1}},
        resolve,
      ),
    )
    assert.match(err as string, /can't be put/)
  })
})

describe("wire answering gets for blobs", () => {
  const file = "test/wire-blobs"
  const relay = Wire({file, wss: new Server("ws://localhost:1286")})
  const client = Wire({
    file: "test/wire-blobs-client",
    peers: ["ws://localhost:1286"],
  })

  after(() => {
    for (const dir of [file, "test/wire-blobs-client"]) {
      fs.rmSync(dir, {recursive: true, force: true})
      fs.rmSync(`${dir}-blobs`, {recursive: true, force: true})
    }
  })

  test("a client gets a blob's node from a relay that has it", async () => {
    const data = bytes(300)
    const root = await relay.blob(data)
    await wait(100)

    const msg = await new Promise<WireMessage>(resolve =>
      client.get({"#": "&" + root}, resolve),
    )
    assert.equal(
      (msg.put!["&" + root] as Record<string, unknown>).size,
      data.length,
    )
  })

  test("a blob nobody has is null", async () => {
    const msg = await new Promise<WireMessage>(resolve =>
      relay.get({"#": "&missing"}, resolve, {put: true}),
    )
    assert.equal(msg.put!["&missing"], null)
  })
})

interface Reply {
  msg: WireMessage
  bytes: Uint8Array | null
}

// A reply to a blob request, as its message and, in a binary frame, bytes.
const reply = (data: unknown): Reply =>
  typeof data === "string"
    ? {msg: JSON.parse(data), bytes: null}
    : (decode(data as ArrayBuffer) as Reply)

// Opens a socket to a relay, for sending blob requests the way a peer would.
const connect = async (url: string): Promise<WebSocket> => {
  const socket = new WebSocket(url)
  socket.binaryType = "arraybuffer"
  await new Promise(resolve => (socket.onopen = resolve))
  return socket
}

// Sends blob requests on a socket and resolves with their replies, in the
// order they were asked.
const ask = (socket: WebSocket, ...requests: object[]): Promise<Reply[]> =>
  Promise.all(
    requests.map(
      blob =>
        new Promise<Reply>(resolve => {
          const id = utils.text.random(9)
          const answered = (event: MessageEvent): void => {
            const answer = reply(event.data)
            if (answer.msg["@"] !== id) return

            socket.removeEventListener("message", answered as never)
            resolve(answer)
          }
          socket.addEventListener("message", answered as never)
          socket.send(JSON.stringify({"#": id, blob}))
        }),
    ),
  )

describe("wire answering blob requests", () => {
  const file = "test/wire-blob-requests"
  const relay = Wire({file, wss: new Server("ws://localhost:1287")})
  const data = bytes(PIECE_SIZE + 100)
  let root: string
  let list: Uint8Array

  after(() => {
    fs.rmSync(file, {recursive: true, force: true})
    fs.rmSync(`${file}-blobs`, {recursive: true, force: true})
  })

  test("a relay answers with a blob's piece list and its pieces", async () => {
    ;({root, list} = await hash(data))
    await relay.blob(data)
    const socket = await connect("ws://localhost:1287")

    const [listed, first, last] = await ask(
      socket,
      {"#": root, list: true},
      {"#": root, piece: 0},
      {"#": root, piece: 1},
    )
    assert.deepEqual(listed!.msg.blob, {"#": root, list: true})
    assert.deepEqual(new Uint8Array(listed!.bytes!), list)
    assert.deepEqual(first!.msg.blob, {"#": root, piece: 0})
    assert.deepEqual(
      new Uint8Array(first!.bytes!),
      data.subarray(0, PIECE_SIZE),
    )
    assert.deepEqual(new Uint8Array(last!.bytes!), data.subarray(PIECE_SIZE))
    socket.close()
  })

  test("a relay says when it doesn't have what was asked for", async () => {
    const socket = await connect("ws://localhost:1287")
    const answers = await ask(
      socket,
      {"#": "missing", list: true},
      {"#": "missing", piece: 0},
      {"#": root, piece: 2},
      {"#": root, piece: -1},
      {"#": root},
      {list: true},
    )
    for (const answer of answers) {
      assert.equal(answer.msg.err, "not found")
      assert.equal(answer.bytes, null)
    }
    socket.close()
  })
})

describe("wire limiting blob requests", () => {
  const file = "test/wire-blob-busy"
  // A blob backend that's slow to read pieces, so requests pile up.
  const memory = memoryBackend()
  const relay = Wire({
    file,
    wss: new Server("ws://localhost:1288"),
    store: {
      ...fileSystem({file}),
      blob: {
        ...memory,
        readRange: async (root: string, start: number, end: number) => {
          await wait(50)
          return memory.readRange(root, start, end)
        },
      },
    },
  })

  after(() => {
    fs.rmSync(file, {recursive: true, force: true})
  })

  test("a relay answers 8 requests from a connection at once", async () => {
    const root = await relay.blob(bytes(100))
    const socket = await connect("ws://localhost:1288")
    const requests = Array.from({length: 9}, () => ({"#": root, piece: 0}))
    const answers = await ask(socket, ...requests)
    assert.equal(answers.filter(answer => answer.bytes).length, 8)
    assert.deepEqual(
      answers.filter(answer => answer.msg.err).map(answer => answer.msg.err),
      ["busy"],
    )

    // Once they're answered, it takes more.
    const [again] = await ask(socket, {"#": root, piece: 0})
    assert.ok(again!.bytes)
    socket.close()
  })
})

describe("wire checking the size of binary frames", () => {
  const file = "test/wire-blob-frames"
  // Graph messages are limited to 100 bytes, and blobs to 1 byte, so a frame
  // can be at most a piece with its JSON.
  Wire({
    file,
    wss: new Server("ws://localhost:1298"),
    maxMessageSize: 100,
    maxBlobSize: 1,
  })
  // Sends data on a socket and resolves with the next message back.
  const send = (socket: WebSocket, data: string | ArrayBuffer) =>
    new Promise<Reply>(resolve => {
      socket.addEventListener(
        "message",
        (event => resolve(reply((event as MessageEvent).data))) as never,
        {once: true},
      )
      socket.send(data)
    })
  const request = {"#": "frame", blob: {"#": "missing", list: true}}

  after(() => {
    fs.rmSync(file, {recursive: true, force: true})
    fs.rmSync(`${file}-blobs`, {recursive: true, force: true})
  })

  test("a frame is checked against the size of a piece, not maxMessageSize", async () => {
    const socket = await connect("ws://localhost:1298")
    const answer = await send(
      socket,
      encode(request, new Uint8Array(PIECE_SIZE)),
    )
    assert.equal(answer.msg.err, "not found")

    const tooLarge = await send(
      socket,
      encode(request, new Uint8Array(PIECE_SIZE + 2000)),
    )
    assert.equal((tooLarge.msg as {error?: string}).error, "Message too large")
    socket.close()
  })

  test("a graph message is still checked against maxMessageSize", async () => {
    const socket = await connect("ws://localhost:1298")
    const answer = await send(
      socket,
      JSON.stringify({...request, padding: "x".repeat(100)}),
    )
    assert.equal((answer.msg as {error?: string}).error, "Message too large")
    socket.close()
  })
})

describe("wire client answering blob requests", () => {
  const file = "test/wire-blob-client"
  const server = new Server("ws://localhost:1289")
  const connected = new Promise<{
    on: (event: string, cb: (data: unknown) => void) => void
    send: (data: string) => void
  }>(resolve => server.on("connection", resolve as never))
  const client = Wire({file, peers: ["ws://localhost:1289"]})

  after(() => {
    fs.rmSync(file, {recursive: true, force: true})
    fs.rmSync(`${file}-blobs`, {recursive: true, force: true})
  })

  test("a client answers a relay asking for a blob it put", async () => {
    const data = bytes(100)
    const {root, list} = await hash(data)
    await client.blob(data)
    const socket = await connected

    const answer = await new Promise<Reply>(resolve => {
      socket.on("message", data => resolve(reply(data)))
      socket.send(JSON.stringify({"#": "ask", blob: {"#": root, list: true}}))
    })
    assert.equal(answer.msg["@"], "ask")
    assert.deepEqual(new Uint8Array(answer.bytes!), list)
  })
})

describe("wire reading blobs", () => {
  const relayFile = "test/wire-blob-read-relay"
  const clientFile = "test/wire-blob-read-client"
  const wss = new Server("ws://localhost:1290")
  const connected = new Promise(resolve => wss.on("connection", resolve))
  const relay = Wire({file: relayFile, wss})
  const client = Wire({file: clientFile, peers: ["ws://localhost:1290"]})
  const whole = bytes(2 * PIECE_SIZE + 5)
  const ranged = bytes(2 * PIECE_SIZE + 6)

  after(() => {
    for (const dir of [relayFile, clientFile]) {
      fs.rmSync(dir, {recursive: true, force: true})
      fs.rmSync(`${dir}-blobs`, {recursive: true, force: true})
    }
  })

  test("a client reads a whole blob from a relay", async () => {
    const root = await relay.blob(whole)
    await connected

    assert.equal(await client.progress(root), 0)
    assert.deepEqual(await client.read(root, 0, whole.length), whole)
    assert.equal(await client.progress(root), 100)
  })

  test("a range only fetches the pieces it covers", async () => {
    const root = await relay.blob(ranged)
    const start = PIECE_SIZE + 10
    assert.deepEqual(
      await client.read(root, start, start + 10),
      ranged.subarray(start, start + 10),
    )
    // One of its three pieces.
    assert.equal(await client.progress(root), 33)
  })

  test("a progress listener hears each piece stored", async () => {
    const root = (await hash(ranged)).root
    const heard: number[] = []
    const stop = client.progress(root, percent => heard.push(percent))
    await client.read(root, 0, ranged.length)
    stop()
    // Both pieces can be stored before the first percentage is worked out,
    // and a listener is only told when it goes up.
    assert.equal(heard[0], 33)
    assert.equal(heard.at(-1), 100)
    assert.ok(heard.every((percent, i) => i === 0 || percent > heard[i - 1]!))
  })

  test("a blob no relay has reads as null", async () => {
    assert.equal(await client.read("missing", 0, 10), null)
  })
})

interface FakeRelay {
  requests: BlobRequest[]
  asking: number
  most: number
}

type Answer = (
  request: BlobRequest,
) => Uint8Array | string | undefined | Promise<Uint8Array | string | undefined>

// A relay that answers blob requests with answer, which is given each
// request and returns bytes, an error, or undefined to not reply. It records
// every request it's sent, and how many it had in flight at most.
const fakeRelay = (url: string, answer: Answer, delay = 0): FakeRelay => {
  const relay: FakeRelay = {requests: [], asking: 0, most: 0}
  new Server(url).on("connection", socket => {
    socket.on("message", async data => {
      const msg = JSON.parse(data as string) as WireMessage
      if (!msg.blob) return

      relay.requests.push(msg.blob)
      relay.most = Math.max(relay.most, ++relay.asking)
      await wait(delay)
      relay.asking--
      const answered = await answer(msg.blob)
      if (answered === undefined) return

      const reply = {"#": utils.text.random(9), "@": msg["#"], blob: msg.blob}
      if (typeof answered === "string") {
        socket.send(JSON.stringify({...reply, err: answered}))
      } else {
        socket.send(encode(reply, answered))
      }
    })
  })
  return relay
}

// Answers blob requests honestly from data.
const honest = async (data: Uint8Array): Promise<Answer> => {
  const {root, list} = await hash(data)
  return request => {
    if (request["#"] !== root) return "not found"
    if (request.list) return list

    const start = request.piece! * PIECE_SIZE
    return data.subarray(start, start + PIECE_SIZE)
  }
}

describe("wire reading from relays that misbehave", () => {
  const files: string[] = []
  // A client connected to relays at the given ports, once it's connected.
  const reader = async (...ports: number[]) => {
    const file = `test/wire-blob-fake-${ports.join("-")}`
    files.push(file)
    const client = Wire({
      file,
      peers: ports.map(port => `ws://localhost:${port}`),
    })
    await wait(100)
    return client
  }

  after(() => {
    for (const file of files) {
      fs.rmSync(file, {recursive: true, force: true})
      fs.rmSync(`${file}-blobs`, {recursive: true, force: true})
    }
  })

  test("a bad piece is dropped and the next relay is asked", async () => {
    const data = bytes(PIECE_SIZE + 7)
    const {root} = await hash(data)
    const answer = await honest(data)
    const bad = fakeRelay("ws://localhost:1291", request =>
      request.list ? answer(request) : new Uint8Array(10),
    )
    fakeRelay("ws://localhost:1292", answer)
    const client = await reader(1291, 1292)

    assert.deepEqual(await client.read(root, 0, data.length), data)
    assert.equal(bad.requests.filter(request => !request.list).length, 2)
  })

  test("a busy relay is asked again", async () => {
    const data = bytes(PIECE_SIZE + 8)
    const {root} = await hash(data)
    const answer = await honest(data)
    let busy = true
    const relay = fakeRelay("ws://localhost:1293", request => {
      if (request.list || !busy) return answer(request)

      busy = false
      return "busy"
    })
    const client = await reader(1293)

    assert.deepEqual(await client.read(root, 0, data.length), data)
    // The list, then its first piece twice, then the second.
    assert.equal(relay.requests.length, 4)
  })

  test("four requests are in flight at once, taking turns by read", async () => {
    const long = bytes(16 * PIECE_SIZE)
    const short = bytes(9)
    const answers = [await honest(long), await honest(short)]
    const relay = fakeRelay(
      "ws://localhost:1294",
      async request => {
        for (const answer of answers) {
          const answered = await answer(request)
          if (answered !== "not found") return answered
        }
        return "not found"
      },
      // Long enough that each read's own work can't change which finishes
      // first.
      100,
    )
    const client = await reader(1294)
    const longRoot = (await hash(long)).root
    const shortRoot = (await hash(short)).root

    const finished: string[] = []
    const [longRead, shortRead] = await Promise.all([
      client.read(longRoot, 0, long.length).then(read => {
        finished.push("long")
        return read
      }),
      client.read(shortRoot, 0, short.length).then(read => {
        finished.push("short")
        return read
      }),
    ])
    assert.deepEqual(longRead, long)
    assert.deepEqual(shortRead, short)
    assert.equal(relay.most, 4)
    // Without taking turns, the short read's piece would be asked for after
    // all sixteen of the long read's.
    assert.deepEqual(finished, ["short", "long"])
  })

  test("reads needing the same pieces share requests", async () => {
    const data = bytes(PIECE_SIZE + 9)
    const {root} = await hash(data)
    const relay = fakeRelay("ws://localhost:1295", await honest(data), 20)
    const client = await reader(1295)

    const reads = await Promise.all([
      client.read(root, 0, data.length),
      client.read(root, 0, data.length),
    ])
    assert.deepEqual(reads, [data, data])
    assert.equal(relay.requests.length, 3)
  })
})

describe("reading blobs whose node is wrong", () => {
  const file = "test/holster-blob-bad-node"
  const data = bytes(PIECE_SIZE + 13)
  let root: string
  // The node the relay gives for each blob's soul, and the piece requests it
  // gets.
  const nodes: Record<string, object> = {}
  const pieces: number[] = []
  const server = new Server("ws://localhost:1297")
  server.on("connection", socket => {
    socket.on("message", async raw => {
      const msg = JSON.parse(raw as string) as WireMessage
      const reply = {"#": utils.text.random(9), "@": msg["#"]}
      if (msg.get && msg.get["#"][0] === "&") {
        const soul = msg.get["#"]
        const node = Object.hasOwn(nodes, soul)
          ? {_: {"#": soul, ">": {}}, ...nodes[soul]}
          : null
        socket.send(JSON.stringify({...reply, put: {[soul]: node}}))
      }
      if (!msg.blob) return

      if (!msg.blob.list) pieces.push(msg.blob.piece!)
      const answered = await (await honest(data))(msg.blob)
      if (typeof answered === "string") {
        socket.send(JSON.stringify({...reply, blob: msg.blob, err: answered}))
      } else {
        socket.send(encode({...reply, blob: msg.blob}, answered!))
      }
    })
  })
  const reader = Holster({file, peers: ["ws://localhost:1297"]})
  const chain = (key: string) => reader.get("bad").next(key)
  // Puts a rel to the blob at key, with the node the relay gives for it.
  const blob = async (key: string, node: object): Promise<void> => {
    nodes["&" + root] = node
    await chain(key).put({"#": "&" + root})
  }

  after(() => {
    fs.rmSync(file, {recursive: true, force: true})
    fs.rmSync(`${file}-blobs`, {recursive: true, force: true})
  })

  test("a node without a size that's a whole number reads as null", async () => {
    ;({root} = await hash(data))
    await wait(100)
    for (const node of [{}, {size: "big"}, {size: -1}, {size: 1.5}]) {
      await blob("one", node)
      assert.equal(await chain("one"), null)
      assert.equal(await chain("one").read(), null)
    }
    assert.deepEqual(pieces, [])
  })

  test("a size past the piece list asks for nothing", async () => {
    await blob("two", {size: 1e12})
    assert.deepEqual(await chain("two"), {size: 1e12})
    assert.equal(await chain("two").read(), null)
    assert.deepEqual(pieces, [])
  })

  test("a size past the blob's end reads as null", async () => {
    // Within the last piece, so only storing that piece shows it's wrong.
    await blob("three", {size: data.length + 10})
    assert.equal(await chain("three").read(), null)
    // Ranges the blob does have still read.
    assert.deepEqual(await chain("three").read(0, 10), data.subarray(0, 10))
  })

  test("wire reads a range only of whole numbers within the blob", async () => {
    const read = (start: unknown, end: unknown) =>
      reader.wire.read(root, start as number, end as number)
    assert.equal(await read(-1, 10), null)
    assert.equal(await read(0, NaN), null)
    assert.equal(await read(0, "10"), null)
    assert.equal(await read(10, 5), null)
    assert.equal(await read(0, data.length + 1), null)
    assert.deepEqual(await read(5, 5), new Uint8Array(0))
    assert.deepEqual(await read(0, data.length), data)
  })

  test("a store that fails reads as null rather than throwing", async () => {
    fs.rmSync(`${file}-blobs/${root.slice(0, 2)}/${root.slice(2, 4)}/${root}`)
    assert.equal(await reader.wire.read(root, 0, 10), null)
  })
})

describe("holster reading blobs", () => {
  const relayFile = "test/holster-blob-read-relay"
  const readerFile = "test/holster-blob-read-reader"
  const wss = new Server("ws://localhost:1296")
  const connected = new Promise(resolve => wss.on("connection", resolve))
  const relay = Holster({file: relayFile, wss})
  const reader = Holster({file: readerFile, peers: ["ws://localhost:1296"]})
  const data = bytes(PIECE_SIZE + 11)
  const blob = () => reader.get("episodes").next("one").next("audio")

  after(() => {
    for (const dir of [relayFile, readerFile]) {
      fs.rmSync(dir, {recursive: true, force: true})
      fs.rmSync(`${dir}-blobs`, {recursive: true, force: true})
    }
  })

  test("read gives a blob's bytes, or a range of them", async () => {
    await relay.get("episodes").next("one").put({type: "audio", audio: data})
    await connected

    assert.equal(await blob().progress(), 0)
    assert.deepEqual(await blob().read(10, 20), data.subarray(10, 20))
    assert.equal(await blob().progress(), 50)
    assert.deepEqual(await blob().read(), data)
    assert.deepEqual(await new Promise(resolve => blob().read(resolve)), data)
    assert.deepEqual(
      await new Promise(resolve => blob().read(5, 8, resolve)),
      data.subarray(5, 8),
    )
    // A range past the end stops at it.
    assert.deepEqual(
      await blob().read(data.length - 2, data.length + 10),
      data.subarray(data.length - 2),
    )
  })

  test("a chain can start at a blob's own soul", async () => {
    const episode = (await reader.get("episodes").next("one")) as {
      audio: {"#": string}
    }
    const soul = episode.audio["#"]
    assert.deepEqual(await reader.get(soul), {size: data.length})
    assert.deepEqual(await reader.get(soul).read(10, 20), data.subarray(10, 20))
    assert.deepEqual(await reader.get(soul).read(), data)
    assert.equal(await reader.get(soul).progress(), 100)
    assert.equal(await reader.get("&missing").read(), null)
  })

  test("read and progress are null where there's no blob", async () => {
    assert.equal(
      await reader.get("episodes").next("one").next("type").read(),
      null,
    )
    assert.equal(
      await reader.get("episodes").next("none").next("audio").read(),
      null,
    )
    assert.equal(
      await reader.get("episodes").next("one").next("type").progress(),
      null,
    )
  })

  test("a progress listener is stopped by off", async () => {
    const other = bytes(PIECE_SIZE + 12)
    await relay.get("episodes").next("two").put({audio: other})
    const chain = () => reader.get("episodes").next("two").next("audio")
    const heard: (number | null)[] = []
    let started: () => void
    const listening = new Promise<void>(resolve => (started = resolve))
    const listener = (percent: number | null): void => {
      heard.push(percent)
      started()
    }
    chain().progress(listener)
    await listening
    await chain().read(0, 10)
    chain().off(listener)
    await chain().read()
    await wait(50)
    assert.deepEqual(heard, [0, 50])
  })
})

interface Writer {
  requests: BlobRequest[]
  pieces: () => BlobRequest[]
  put: (graph: unknown, ms?: number) => Promise<WireMessage | null>
  close: () => void
}

// A writer that puts graphs on a socket the way a client does, and answers a
// relay's blob requests with answer, which is given each request and returns
// bytes or an error. It records the requests it's sent.
const writer = async (url: string, answer: Answer): Promise<Writer> => {
  const socket = await connect(url)
  const requests: BlobRequest[] = []
  const answers = new Map<string, (msg: WireMessage) => void>()
  socket.addEventListener("message", (async (event: MessageEvent) => {
    const {msg} = reply(event.data)
    if (answers.has(msg["@"]!)) {
      answers.get(msg["@"]!)!(msg)
      return
    }
    if (!msg.blob || msg["@"]) return

    requests.push(msg.blob)
    const answered = await answer(msg.blob)
    const back = {"#": utils.text.random(9), "@": msg["#"], blob: msg.blob}
    socket.send(
      typeof answered === "string"
        ? JSON.stringify({...back, err: answered})
        : encode(back, answered!),
    )
  }) as never)
  return {
    requests,
    pieces: () => requests.filter(request => !request.list),
    // Puts a graph, and resolves with the relay's answer, or null if there
    // isn't one in time.
    put: (graph, ms = 3000) =>
      new Promise(resolve => {
        const id = utils.text.random(9)
        answers.set(id, resolve)
        setTimeout(() => resolve(null), ms)
        socket.send(JSON.stringify({"#": id, put: graph}))
      }),
    close: () => socket.close(),
  }
}

// Reads a property as a relay has it stored.
const stored = (
  relay: ReturnType<typeof Wire>,
  soul: string,
  key: string,
): Promise<unknown> =>
  new Promise(resolve =>
    relay.get({"#": soul, ".": key}, msg =>
      resolve((msg.put?.[soul] as Record<string, unknown> | null)?.[key]),
    ),
  )

const rel = (root: string) => ({"#": "&" + root})

describe("relays holding puts that refer to blobs", () => {
  const file = "test/wire-blob-hold"
  const url = "ws://localhost:1300"
  // Blobs over a piece and five bytes are refused.
  const relay = Wire({file, wss: new Server(url), maxBlobSize: PIECE_SIZE + 5})

  // Radisk counts a rel after the put is answered, so its count is saved a
  // moment later.
  after(async () => {
    await wait(100)
    fs.rmSync(file, {recursive: true, force: true})
    fs.rmSync(`${file}-blobs`, {recursive: true, force: true})
  })

  test("a relay takes a put once it has fetched its blob", async () => {
    const data = bytes(PIECE_SIZE)
    const {root} = await hash(data)
    const writes = await writer(url, await honest(data))

    const answer = await writes.put(utils.graph("one", {audio: rel(root)}))
    assert.equal(answer!.err, null)
    assert.equal(await relay.progress(root), 100)
    assert.deepEqual(await stored(relay, "one", "audio"), rel(root))
    writes.close()
  })

  test("a put whose blob can't be fetched isn't applied", async () => {
    const {root} = await hash(bytes(100))
    const writes = await writer(url, () => "not found")

    const answer = await writes.put(utils.graph("two", {audio: rel(root)}))
    assert.match(answer!.err!, /couldn't be fetched/)
    assert.equal(await stored(relay, "two", "audio"), null)
    writes.close()
  })

  test("a blob over maxBlobSize isn't fetched, but its put is applied", async () => {
    const data = bytes(3 * PIECE_SIZE)
    const {root} = await hash(data)
    const writes = await writer(url, await honest(data))

    const answer = await writes.put(utils.graph("three", {audio: rel(root)}))
    assert.equal(answer!.err, null)
    assert.deepEqual(writes.pieces(), [])
    assert.equal(await relay.progress(root), 0)
    assert.deepEqual(await stored(relay, "three", "audio"), rel(root))
    writes.close()
  })

  test("a blob over maxBlobSize by less than a piece is stored", async () => {
    // The piece list only gives the size to within a piece.
    const data = bytes(PIECE_SIZE + 10)
    const {root} = await hash(data)
    const writes = await writer(url, await honest(data))

    const answer = await writes.put(utils.graph("four", {audio: rel(root)}))
    assert.equal(answer!.err, null)
    assert.equal(await relay.progress(root), 100)
    writes.close()
  })

  test("a relay answers a put it already has", async () => {
    const writes = await writer(url, () => "not found")
    const graph = utils.graph("seven", {x: "same"})

    assert.equal((await writes.put(graph))!.err, null)
    // Nothing changes the second time, but a writer sending it again still
    // needs to know it arrived.
    assert.equal((await writes.put(graph))!.err, null)
    writes.close()
  })

  test("puts referring to the same blob fetch it once", async () => {
    const data = bytes(PIECE_SIZE - 3)
    const {root} = await hash(data)
    const writes = await writer(url, await honest(data))

    const answers = await Promise.all([
      writes.put(utils.graph("five", {audio: rel(root)})),
      writes.put(utils.graph("six", {audio: rel(root)})),
    ])
    assert.deepEqual(
      answers.map(answer => answer!.err),
      [null, null],
    )
    assert.equal(writes.pieces().length, 1)
    writes.close()
  })
})

describe("a secure relay holding puts", () => {
  const file = "test/wire-blob-hold-secure"
  const url = "ws://localhost:1301"
  const relay = Wire({file, wss: new Server(url), secure: true})

  // Radisk counts a rel after the put is answered, so its count is saved a
  // moment later.
  after(async () => {
    await wait(100)
    fs.rmSync(file, {recursive: true, force: true})
    fs.rmSync(`${file}-blobs`, {recursive: true, force: true})
  })

  test("only fetches a blob for a signed rel", async () => {
    const data = bytes(PIECE_SIZE + 1)
    const {root} = await hash(data)
    const writes = await writer(url, await honest(data))

    await writes.put(utils.graph("unsigned", {audio: rel(root)}), 300)
    assert.deepEqual(writes.requests, [])
    assert.equal(await stored(relay, "unsigned", "audio"), null)

    const pair = await SEA.pair()
    const signed = await SEA.signProperties("signed", {audio: rel(root)}, pair)
    const answer = await writes.put(signed)
    assert.equal(answer!.err, null)
    assert.deepEqual(await stored(relay, "signed", "audio"), rel(root))
    writes.close()
  })
})

describe("relays limiting blobs by owner", () => {
  // The relay saves its users' storage beside its data, so it has a folder
  // of its own.
  const dir = "test/wire-blob-limit"
  const file = `${dir}/radata`
  const url = "ws://localhost:1302"
  fs.mkdirSync(dir, {recursive: true})
  // Each owner can store 1MB.
  const relay = Wire({
    file,
    wss: new Server(url),
    secure: true,
    userLimit: true,
    defaultLimit: 1,
  })

  // Radisk counts a rel after the put is answered, so its count is saved a
  // moment later.
  after(async () => {
    await wait(100)
    fs.rmSync(dir, {recursive: true, force: true})
  })

  test("a blob counts once towards its owner, and not past their limit", async () => {
    const first = bytes(600000)
    const second = bytes(600001)
    const answers = [await honest(first), await honest(second)]
    const writes = await writer(url, async request => {
      for (const answer of answers) {
        const answered = await answer(request)
        if (answered !== "not found") return answered
      }
      return "not found"
    })
    const pair = await SEA.pair()
    const put = async (soul: string, data: Uint8Array) =>
      writes.put(
        await SEA.signProperties(
          soul,
          {audio: rel((await hash(data)).root)},
          pair,
        ),
      )

    assert.equal((await put("first", first))!.err, null)
    await wait(50)
    // The same blob again doesn't count again.
    assert.equal((await put("again", first))!.err, null)
    await wait(50)
    // Over the limit, the put is still applied, but the blob isn't fetched.
    const pieces = writes.pieces().length
    assert.equal((await put("second", second))!.err, null)
    assert.equal(writes.pieces().length, pieces, "no pieces asked for")
    assert.equal(await relay.progress((await hash(second)).root), 0)
    writes.close()
  })
})

describe("relays passing blobs on", () => {
  const files = [
    "test/blob-pass-relay",
    "test/blob-pass-writer",
    "test/blob-pass-reader",
  ]
  const url = "ws://localhost:1303"
  const wss = new Server(url)
  let connections = 0
  const connected = new Promise<void>(resolve =>
    wss.on("connection", () => {
      if (++connections === 2) resolve()
    }),
  )
  // The relay stores no blobs, so it passes on every one that's read.
  const relay = Holster({file: files[0], wss, maxBlobSize: 10})
  const holder = Holster({file: files[1], peers: [url]})
  const reader = Holster({file: files[2], peers: [url]})
  const data = bytes(2 * PIECE_SIZE + 7)

  after(() => {
    for (const dir of files) {
      fs.rmSync(dir, {recursive: true, force: true})
      fs.rmSync(`${dir}-blobs`, {recursive: true, force: true})
    }
  })

  test("a read gets a blob from the device that put it", async () => {
    await connected
    await holder.get("episodes").next("one").put({audio: data})
    // The put can resolve before the relay has it.
    type Episode = {audio: {"#": string}}
    let episode: Episode | null = null
    while (!episode) {
      episode = (await reader.get("episodes").next("one")) as Episode | null
      if (!episode) await wait(20)
    }
    const soul = episode.audio["#"]

    assert.deepEqual(await reader.get(soul), {size: data.length})
    assert.deepEqual(
      await reader.get(soul).read(PIECE_SIZE - 5, PIECE_SIZE + 5),
      data.subarray(PIECE_SIZE - 5, PIECE_SIZE + 5),
    )
    assert.deepEqual(await reader.get(soul).read(), data)
    assert.equal(await reader.get(soul).progress(), 100)
    assert.equal(await relay.get(soul).progress(), 0)
  })

  test("pieces that don't match the blob's list aren't passed on", async () => {
    const other = bytes(PIECE_SIZE + 3)
    const {root} = await hash(other)
    const good = await honest(other)
    const writes = await writer(url, request =>
      request.list ? good(request) : new Uint8Array(PIECE_SIZE),
    )
    await writes.put(utils.graph("bad", {audio: rel(root)}))

    // Asked the way a reader would, the list is passed on but the piece isn't.
    const socket = await connect(url)
    const [list, piece] = await ask(
      socket,
      {"#": root, list: true},
      {"#": root, piece: 0},
    )
    assert.ok(list!.bytes)
    assert.equal(piece!.msg.err, "not found")
    socket.close()
    writes.close()
  })

  test("a blob nobody has reads as null", async () => {
    const {root} = await hash(bytes(100))
    assert.equal(await reader.get("&" + root), null)
    assert.equal(await reader.get("&" + root).read(), null)
  })
})
