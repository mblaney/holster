import {describe, test} from "node:test"
import assert from "node:assert/strict"
import {
  PIECE_SIZE,
  hasPiece,
  hash,
  listCount,
  listSize,
  pieceCount,
  pieceRange,
  verifyList,
  verifyPiece,
} from "../src/blob.ts"

// Bytes that differ from piece to piece, so a piece out of place is noticed.
const bytes = (length: number): Uint8Array =>
  Uint8Array.from({length}, (_, i) => i % 251)

describe("blob", () => {
  test("pieceCount and pieceRange map sizes and ranges to pieces", () => {
    assert.equal(pieceCount(0), 0)
    assert.equal(pieceCount(1), 1)
    assert.equal(pieceCount(PIECE_SIZE), 1)
    assert.equal(pieceCount(PIECE_SIZE + 1), 2)

    assert.deepEqual(pieceRange(0, PIECE_SIZE), [0, 0])
    assert.deepEqual(pieceRange(PIECE_SIZE - 1, PIECE_SIZE + 1), [0, 1])
    assert.deepEqual(pieceRange(PIECE_SIZE * 2, PIECE_SIZE * 3 - 1), [2, 2])
  })

  test("listCount and listSize relate piece lists to pieces and sizes", async () => {
    assert.equal(listCount((await hash(new Uint8Array(0))).list), 0)
    const {list, size} = await hash(bytes(PIECE_SIZE * 2 + 1))
    assert.equal(listCount(list), 3)
    assert.equal(listSize(size), list.length)
    assert.equal(listSize(4 * 1024 ** 3), 512 * 1024)
  })

  test("hasPiece reads a bitmap of the pieces present", () => {
    // Pieces 0, 3 and 9.
    const bitmap = Uint8Array.from([0b00001001, 0b00000010])
    const present = [...Array(16).keys()].filter(i => hasPiece(bitmap, i))
    assert.deepEqual(present, [0, 3, 9])
  })

  test("hash gives a root, piece list and size", async () => {
    const data = bytes(PIECE_SIZE * 2 + 10)
    const {root, list, size} = await hash(data)

    assert.match(root, /^[A-Za-z0-9_-]{43}$/)
    assert.equal(size, data.length)
    assert.equal(list.length, 3 * 32)
  })

  test("the same bytes give the same root as a Uint8Array or a Blob", async () => {
    const data = bytes(PIECE_SIZE + 100)
    const fromArray = await hash(data)
    const fromBlob = await hash(new Blob([data as BlobPart]))

    assert.equal(fromBlob.root, fromArray.root)
    assert.deepEqual(fromBlob.list, fromArray.list)
    assert.equal(fromBlob.size, fromArray.size)
  })

  test("an empty blob has an empty piece list", async () => {
    const {root, list, size} = await hash(new Uint8Array(0))

    assert.equal(size, 0)
    assert.equal(list.length, 0)
    assert.equal(await verifyList(root, list), true)
  })

  test("verifyList only accepts the list that belongs to a root", async () => {
    const {root, list} = await hash(bytes(PIECE_SIZE * 2))
    assert.equal(await verifyList(root, list), true)

    const changed = list.slice()
    changed[5]! ^= 1
    assert.equal(await verifyList(root, changed), false)
    assert.equal(await verifyList(root, list.subarray(0, 40)), false)
  })

  test("verifyPiece only accepts a piece at its own index", async () => {
    const data = bytes(PIECE_SIZE * 2 + 10)
    const {list} = await hash(data)
    const pieces = [
      data.subarray(0, PIECE_SIZE),
      data.subarray(PIECE_SIZE, PIECE_SIZE * 2),
      data.subarray(PIECE_SIZE * 2),
    ]

    for (let i = 0; i < pieces.length; i++) {
      assert.equal(await verifyPiece(list, i, pieces[i]!), true)
    }
    assert.equal(await verifyPiece(list, 1, pieces[0]!), false)
    assert.equal(await verifyPiece(list, 2, pieces[2]!.subarray(1)), false)
    assert.equal(await verifyPiece(list, 3, pieces[2]!), false)
  })
})
