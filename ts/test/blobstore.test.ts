import fs from "fs"
import {describe, test, after} from "node:test"
import assert from "node:assert/strict"
import {PIECE_SIZE, hash} from "../src/blob.ts"
import BlobStore, {memoryBackend} from "../src/blobstore.ts"
import type {BlobStoreInterface} from "../src/blobstore.ts"

// Bytes that differ from piece to piece, so a piece out of place is noticed.
const bytes = (length: number): Uint8Array =>
  Uint8Array.from({length}, (_, i) => i % 251)

const piece = (data: Uint8Array, index: number): Uint8Array =>
  data.subarray(index * PIECE_SIZE, (index + 1) * PIECE_SIZE)

const wait = (ms: number): Promise<void> =>
  new Promise(resolve => setTimeout(resolve, ms))

const file = "test/blobstore"
const dir = `${file}-blobs`
const path = (root: string): string =>
  `${dir}/${root.slice(0, 2)}/${root.slice(2, 4)}/${root}`
const json = (root: string) =>
  JSON.parse(fs.readFileSync(`${path(root)}.json`, "utf8"))

// The behaviour every backend shares, run against each of them.
const shared = (name: string, open: () => BlobStoreInterface): void => {
  describe(`BlobStore with ${name}`, () => {
    test("stores a blob and reads ranges across its pieces", async () => {
      const store = open()
      const data = bytes(PIECE_SIZE * 2 + 10)
      const {root, list} = await hash(data)

      await store.start(root, list)
      for (let i = 0; i < 3; i++) await store.write(root, i, piece(data, i))

      const has = await store.has(root)
      assert.equal(has!.size, data.length)
      assert.deepEqual(await store.list(root), list)
      assert.deepEqual(
        await store.read(root, PIECE_SIZE - 5, PIECE_SIZE + 5),
        data.subarray(PIECE_SIZE - 5, PIECE_SIZE + 5),
      )
      assert.deepEqual(await store.read(root, 0, data.length), data)
    })

    test("reads a partial blob where its pieces are present", async () => {
      const store = open()
      const data = bytes(PIECE_SIZE * 3)
      const {root, list} = await hash(data)

      await store.start(root, list)
      await store.write(root, 1, piece(data, 1))

      const has = await store.has(root)
      assert.equal(
        has!.size,
        undefined,
        "the size is known from the last piece",
      )
      assert.equal(has!.pieces[0], 0b010)
      assert.deepEqual(
        await store.read(root, PIECE_SIZE + 3, PIECE_SIZE + 9),
        data.subarray(PIECE_SIZE + 3, PIECE_SIZE + 9),
      )
    })

    test("an empty blob is complete once it's started", async () => {
      const store = open()
      const {root, list} = await hash(new Uint8Array(0))

      await store.start(root, list)
      assert.equal((await store.has(root))!.size, 0)
      assert.deepEqual(await store.read(root, 0, 0), new Uint8Array(0))
    })

    test("completes a blob whose pieces are written at the same time", async () => {
      const store = open()
      const data = bytes(3 * PIECE_SIZE + 5)
      const {root, list} = await hash(data)

      await store.start(root, list)
      // The last piece twice, as two reads could.
      await Promise.all(
        [3, 0, 2, 1, 3].map(i => store.write(root, i, piece(data, i))),
      )
      const has = await store.has(root)
      assert.equal(has!.size, data.length)
      assert.deepEqual(await store.read(root, 0, data.length), data)
    })

    test("rejects pieces for a blob that hasn't been started, or out of range", async () => {
      const store = open()
      const data = bytes(10)
      const {root, list} = await hash(data)

      await assert.rejects(store.write(root, 0, data))
      await store.start(root, list)
      await assert.rejects(store.write(root, 1, data))
      assert.equal(await store.has("unknown"), null)
      assert.equal(await store.list("unknown"), null)
    })

    test("counts references by owner, with or without the blob", async () => {
      const store = open()
      const {root} = await hash(bytes(20))

      assert.deepEqual(await store.ref(root, "alice", 1), {total: 1, owned: 1})
      assert.deepEqual(await store.ref(root, "alice", 1), {total: 2, owned: 2})
      assert.deepEqual(await store.ref(root, "", 1), {total: 3, owned: 1})
      assert.deepEqual(await store.ref(root, "alice", 0), {total: 3, owned: 2})
      assert.deepEqual(await store.ref(root, "alice", -2), {total: 1, owned: 0})
      assert.equal(await store.has(root), null, "referred to, not started")
    })

    test("removes a blob", async () => {
      const store = open()
      const data = bytes(30)
      const {root, list} = await hash(data)

      await store.start(root, list)
      await store.write(root, 0, data)
      await store.remove(root)
      assert.equal(await store.has(root), null)
      assert.equal(await store.list(root), null)
    })

    test("saves and reads the removal queue", async () => {
      const store = open()
      assert.deepEqual(await store.queue(), {})
      await store.queue({abc: 1234})
      assert.deepEqual(await store.queue(), {abc: 1234})
    })
  })
}

shared("Node", () => BlobStore({file}))

const memory = memoryBackend()
shared("memory", () => BlobStore({}, memory))

describe("BlobStore keeping metadata in memory", () => {
  // A memory backend that counts how often each blob's metadata is read.
  const counting = () => {
    const backend = memoryBackend()
    const reads = new Map<string, number>()
    return {
      reads: (root: string): number => reads.get(root) ?? 0,
      backend: {
        ...backend,
        readMeta: (root: string) => {
          reads.set(root, (reads.get(root) ?? 0) + 1)
          return backend.readMeta(root)
        },
      },
    }
  }

  test("doesn't keep metadata for a blob it doesn't have", async () => {
    const {reads, backend} = counting()
    const store = BlobStore({}, backend)
    const {root, list} = await hash(bytes(10))

    assert.equal(await store.has("missing"), null)
    assert.equal(await store.list("missing"), null)
    assert.deepEqual(await store.ref("missing", "", 0), {total: 0, owned: 0})
    assert.equal(reads("missing"), 3, "read each time")

    await store.start(root, list)
    await store.has(root)
    await store.list(root)
    assert.equal(reads(root), 1, "kept once there's a blob")
  })

  test("trimCache drops idle metadata, but not what's waiting to be saved", async () => {
    const {reads, backend} = counting()
    const store = BlobStore({}, backend)
    const done = bytes(10)
    const arriving = bytes(PIECE_SIZE + 10)
    const complete = await hash(done)
    const partial = await hash(arriving)
    await store.start(complete.root, complete.list)
    await store.write(complete.root, 0, done)
    // One of two pieces, so the pieces present are saved later.
    await store.start(partial.root, partial.list)
    await store.write(partial.root, 0, piece(arriving, 0))

    store.trimCache(Date.now() + 1)
    await store.has(complete.root)
    await store.has(partial.root)
    assert.equal(reads(complete.root), 2, "read again once dropped")
    assert.equal(reads(partial.root), 1, "kept while waiting to be saved")
  })
})

describe("BlobStore in Node", () => {
  after(() => fs.rmSync(dir, {recursive: true, force: true}))

  test("keeps a blob in one file with a .json file beside it", async () => {
    const store = BlobStore({file})
    const data = bytes(PIECE_SIZE + 7)
    const {root, list} = await hash(data)

    await store.start(root, list)
    // Pieces can arrive in any order.
    await store.write(root, 1, piece(data, 1))
    await store.write(root, 0, piece(data, 0))
    await store.ref(root, "alice", 1)

    assert.deepEqual(new Uint8Array(fs.readFileSync(path(root))), data)
    assert.deepEqual(json(root), {
      size: data.length,
      list: json(root).list,
      refs: {alice: 1},
    })
    assert.equal(json(root).have, undefined, "a complete blob has no bitmap")
  })

  test("saves the pieces present at most once a second", async () => {
    const store = BlobStore({file})
    const data = bytes(PIECE_SIZE * 3)
    const {root, list} = await hash(data)

    await store.start(root, list)
    await store.write(root, 0, piece(data, 0))
    assert.equal(json(root).have, "AA", "not saved straight away")

    await wait(1100)
    assert.equal(json(root).have, "AQ")

    // A store opened again knows which pieces are present.
    const reopened = BlobStore({file})
    assert.equal((await reopened.has(root))!.pieces[0], 0b001)
  })

  test("doesn't save a complete blob again later", async () => {
    const store = BlobStore({file})
    const data = bytes(PIECE_SIZE + 8)
    const {root, list} = await hash(data)

    await store.start(root, list)
    // The last piece first, so the other one completes the blob while the
    // last is still being finished.
    await Promise.all([
      store.write(root, 1, piece(data, 1)),
      store.write(root, 0, piece(data, 0)),
    ])
    fs.rmSync(`${path(root)}.json`)
    await wait(1100)
    assert.equal(fs.existsSync(`${path(root)}.json`), false)
  })

  test("saves reference counts straight away", async () => {
    const store = BlobStore({file})
    const {root} = await hash(bytes(40))

    await store.ref(root, "bob", 1)
    assert.deepEqual(json(root), {refs: {bob: 1}})
  })

  test("keeps the removal queue across a restart", async () => {
    await BlobStore({file}).queue({def: 5678})
    assert.deepEqual(await BlobStore({file}).queue(), {def: 5678})
  })

  test("removes a blob's files", async () => {
    const store = BlobStore({file})
    const data = bytes(50)
    const {root, list} = await hash(data)

    await store.start(root, list)
    await store.write(root, 0, data)
    await store.remove(root)
    assert.equal(fs.existsSync(path(root)), false)
    assert.equal(fs.existsSync(`${path(root)}.json`), false)
  })
})
