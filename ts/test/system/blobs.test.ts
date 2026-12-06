import fs from "fs"
import {Server} from "mock-socket"
import {after, before, describe, test} from "node:test"
import type {TestContext} from "node:test"
import assert from "node:assert/strict"
import {hash} from "../../src/blob.ts"
import Holster from "../../src/holster.ts"
import type {HolsterAPI} from "../../src/holster.ts"
import SEA from "../../src/sea.ts"

type Pair = Awaited<ReturnType<typeof SEA.pair>>

const hour = 3600000

const wait = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

// Waits up to a second for done to return true.
const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 20 && !done(); i++) await wait(50)
}

// Bytes that differ from one test to the next, so each gets its own blob.
const bytes = (length: number, seed: number): Uint8Array =>
  Uint8Array.from({length}, (_, i) => (i + seed) % 251)

// Where a blob's bytes are kept in Node, with its counts in path + ".json".
const path = (file: string, root: string): string =>
  `${file}-blobs/${root.slice(0, 2)}/${root.slice(2, 4)}/${root}`

const refs = (file: string, root: string): Record<string, number> =>
  JSON.parse(fs.readFileSync(`${path(file, root)}.json`, "utf8")).refs

const remove = (file: string): void => {
  fs.rmSync(file, {recursive: true, force: true})
  fs.rmSync(`${file}-blobs`, {recursive: true, force: true})
}

// Runs the removal queue's check, which the test's mocked timers control, as
// though time had moved on by ms.
const check = async (t: TestContext, ms: number): Promise<void> => {
  const now = Date.now
  Date.now = () => now() + ms
  try {
    t.mock.timers.tick(60000)
    await wait(100)
  } finally {
    Date.now = now
  }
}

describe("system - blob lifecycle", () => {
  const file = "test/system/blob-lifecycle"
  after(() => remove(file))

  test("a blob that's no longer referred to is removed after its grace period", async t => {
    t.mock.timers.enable({apis: ["setInterval"]})
    const holster: HolsterAPI = Holster({
      file,
      wss: new Server("ws://localhost:9031"),
    })
    const data = bytes(100, 1)
    const {root} = await hash(data)

    await holster.get("episodes").next("one").put({audio: data})
    await wait(50)
    assert.deepEqual(refs(file, root), {"": 1})

    await holster.get("episodes").next("one").next("audio").put(null)
    await wait(50)
    assert.deepEqual(refs(file, root), {})

    await check(t, 0)
    assert.ok(fs.existsSync(path(file, root)), "kept during its grace period")

    await check(t, hour)
    assert.equal(fs.existsSync(path(file, root)), false)
    assert.equal(fs.existsSync(`${path(file, root)}.json`), false)
  })
})

describe("system - blobs after a restart", () => {
  const file = "test/system/blob-restart"
  after(() => remove(file))

  test("counts and the removal queue are kept", async t => {
    // The first holster's timers are real, so only the second one checks
    // the queue.
    const first: HolsterAPI = Holster({
      file,
      wss: new Server("ws://localhost:9032"),
    })
    const kept = bytes(100, 2)
    const dropped = bytes(100, 3)
    const keptRoot = (await hash(kept)).root
    const droppedRoot = (await hash(dropped)).root
    await first.get("episodes").next("kept").put({audio: kept})
    await first.get("episodes").next("dropped").put({audio: dropped})
    await first.get("episodes").next("dropped").next("audio").put(null)
    await wait(50)

    t.mock.timers.enable({apis: ["setInterval"]})
    const second: HolsterAPI = Holster({
      file,
      wss: new Server("ws://localhost:9033"),
    })
    assert.deepEqual(await second.get("episodes").next("kept").next("audio"), {
      size: kept.length,
    })

    await check(t, hour)
    assert.ok(fs.existsSync(path(file, keptRoot)))
    assert.deepEqual(refs(file, keptRoot), {"": 1})
    assert.equal(fs.existsSync(path(file, droppedRoot)), false)
  })
})

describe("system - user blobs", () => {
  const relayFile = "test/system/blob-user-relay"
  const clientFile = "test/system/blob-user-client"
  const wss = new Server("ws://localhost:9034")
  const connected = new Promise(resolve => wss.on("connection", resolve))
  Holster({file: relayFile, wss, secure: true})
  const client: HolsterAPI = Holster({
    file: clientFile,
    peers: ["ws://localhost:9034"],
  })
  const user = client.user()
  let pair: Pair

  before(async () => {
    pair = await SEA.pair()
    user.is = {...pair, username: "writer"}
    await connected
  })

  after(() => {
    remove(relayFile)
    remove(clientFile)
  })

  test("a user's rel is signed, accepted by a relay and counted for them", async () => {
    const data = bytes(100, 4)
    const {root} = await hash(data)
    await user.get("episodes").next("one").put({audio: data})

    assert.deepEqual(await user.get("episodes").next("one"), {
      audio: {"#": "&" + root},
    })
    await wait(50)
    assert.deepEqual(refs(clientFile, root), {[pair.pub]: 1})

    // The relay only stores the rel once it's checked the signature over it.
    // It doesn't have the blob's bytes, which it fetches in stage 3.
    await until(() => fs.existsSync(`${path(relayFile, root)}.json`))
    assert.deepEqual(refs(relayFile, root), {[pair.pub]: 1})
  })
})
