import fs from "fs"
import {Server} from "mock-socket"
import {describe, test} from "node:test"
import assert from "node:assert/strict"
import Holster from "../src/holster.ts"
import type {HolsterAPI} from "../src/holster.ts"

describe("holster.get", () => {
  const wss: Server = new Server("ws://localhost:1234")
  const holster: HolsterAPI = Holster({file: "test/holster.get", wss: wss})

  test("empty key callback null", (t, done) => {
    holster.get("", data => {
      assert.equal(data, null)
      done()
    })
  })

  test("null key callback null", (t, done) => {
    holster.get(null, data => {
      assert.equal(data, null)
      done()
    })
  })

  test("underscore as key callback null", (t, done) => {
    holster.get("_", data => {
      assert.equal(data, null)
      done()
    })
  })

  test("get unknown key callback null", (t, done) => {
    holster.get("unknown", data => {
      assert.equal(data, null)
      done()
    })
  })

  test("get unknown keys in for loop callbacks null", (t, done) => {
    let count = 0
    for (let i = 0; i < 5; i++) {
      holster.get("unknown" + i, data => {
        assert.equal(data, null)
        count++
      })
    }
    setTimeout(() => {
      if (count === 5) done()
    }, 200)
  })

  test("nested unknown keys both callbacks null", (t, done) => {
    holster.get("unknown", data => {
      assert.equal(data, null)

      holster.get("unknown", data => {
        assert.equal(data, null)
        done()
      })
    })
  })

  test("get already called callback null", (t, done) => {
    holster.get("chained").get("unknown", data => {
      assert.equal(data, null)
      done()
    })
  })

  test("next chained unknown keys callback null", (t, done) => {
    holster.get("chained").next("unknown", data => {
      assert.equal(data, null)
      done()
    })
  })

  test("nested next chained unknown keys callback null", (t, done) => {
    holster.get("chained").next("unknown", data => {
      assert.equal(data, null)

      holster.get("chained").next("unknown", data => {
        assert.equal(data, null)
        done()
      })
    })
  })

  test("get with no callback can be awaited, resolving to the same value a callback would receive", async () => {
    const data = await holster.get("unknown")
    assert.equal(data, null)
  })

  test("next with no callback can be awaited, resolving to the current chain's value", async () => {
    const data = await holster.get("chained").next("unknown")
    assert.equal(data, null)
  })

  test("put then awaiting get sees the put's own value, without either call passing a callback", async () => {
    await holster.get("awaited").put("value")
    const data = await holster.get("awaited")
    assert.equal(data, "value")
  })

  test("progress counts the nodes read and found while resolving", async () => {
    await holster.get("tree").put({a: {x: 1}, b: {y: {z: 2}}, c: 3})
    const calls: number[][] = []
    const data = await holster.get("tree", {
      progress: (read: number, found: number) => calls.push([read, found]),
    })
    assert.deepEqual(data, {a: {x: 1}, b: {y: {z: 2}}, c: 3})
    // Four nodes: tree, a, b and y. Found is never behind read.
    assert.equal(calls.length, 4)
    assert.deepEqual(calls.at(-1), [4, 4])
    for (const [read, found] of calls) assert.ok(read! <= found!)
  })

  test("progress with a callback and on next", (t, done) => {
    const calls: number[][] = []
    holster.get("tree").next(
      "b",
      (data: unknown) => {
        assert.deepEqual(data, {y: {z: 2}})
        assert.deepEqual(calls, [
          [1, 2],
          [2, 2],
        ])
        done()
      },
      {progress: (read: number, found: number) => calls.push([read, found])},
    )
  })

  test("progress when awaiting next", async () => {
    const calls: number[][] = []
    const data = await holster.get("tree").next("b", {
      progress: (read: number, found: number) => calls.push([read, found]),
    })
    assert.deepEqual(data, {y: {z: 2}})
    assert.deepEqual(calls.at(-1), [2, 2])
  })

  test("options can follow lex, or take the place of the callback", async () => {
    const calls: number[][] = []
    const progress = (read: number, found: number) => calls.push([read, found])
    const tree = await holster.get("tree", null, null, {progress})
    assert.deepEqual(tree, {a: {x: 1}, b: {y: {z: 2}}, c: 3})
    assert.deepEqual(calls.at(-1), [4, 4])

    calls.length = 0
    const a = await holster.get("tree").next("a", {".": "x"}, {progress})
    assert.deepEqual(a, {x: 1})
    assert.deepEqual(calls, [[1, 1]])
  })

  test("cleanup", (t, done) => {
    fs.rm("test/holster.get", {recursive: true, force: true}, err => {
      assert.equal(err, null)
      done()
    })
  })
})
