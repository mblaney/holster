import fs from "fs"
import {Server} from "mock-socket"
import {describe, test} from "node:test"
import assert from "node:assert/strict"
import Holster from "../src/holster.ts"
import type {HolsterAPI} from "../src/holster.ts"

describe("holster.user.get", () => {
  const wss: Server = new Server("ws://localhost:1234")
  const holster: HolsterAPI = Holster({
    file: "test/holster.user.get",
    wss: wss,
  })
  const user = holster.user()

  test("user is not authenticated", (t, done) => {
    user.get("test", data => {
      assert.equal(data, null)
      done()
    })
  })

  test("user create", (t, done) => {
    user.create("alice", "password", err => {
      assert.equal(err, null)
      done()
    })
  })

  test("user auth", (t, done) => {
    user.auth("alice", "password", err => {
      assert.equal(err, null)
      done()
    })
  })

  test("empty key callback null", (t, done) => {
    user.get("", data => {
      assert.equal(data, null)
      done()
    })
  })

  test("null key callback null", (t, done) => {
    user.get(null, data => {
      assert.equal(data, null)
      done()
    })
  })

  test("underscore as key callback null", (t, done) => {
    user.get("_", data => {
      assert.equal(data, null)
      done()
    })
  })

  test("get unknown key callback null", (t, done) => {
    user.get("unknown", data => {
      assert.equal(data, null)
      done()
    })
  })

  test("get unknown keys in for loop callbacks null", (t, done) => {
    let count = 0
    for (let i = 0; i < 5; i++) {
      user.get("unknown" + i, data => {
        assert.equal(data, null)
        count++
      })
    }
    setTimeout(() => {
      if (count === 5) done()
    }, 200)
  })

  test("nested get unknown key callback null", (t, done) => {
    user.get("unknown", data => {
      assert.equal(data, null)

      user.get("unknown", data => {
        assert.equal(data, null)
        done()
      })
    })
  })

  test("next chained unknown keys callback null", (t, done) => {
    user.get("chained").next("unknown", data => {
      assert.equal(data, null)
      done()
    })
  })

  test("nested next chained unknown keys callback null", (t, done) => {
    user.get("chained").next("unknown", data => {
      assert.equal(data, null)

      user.get("chained").next("unknown", data => {
        assert.equal(data, null)
        done()
      })
    })
  })

  test("progress counts the nodes read and found while resolving", async () => {
    await user.get("projects").put({p1: {name: "one", items: {i1: {x: 1}}}})
    const calls: number[][] = []
    const data = await user.get("projects", {
      progress: (read: number, found: number) => calls.push([read, found]),
    })
    assert.deepEqual(data, {p1: {name: "one", items: {i1: {x: 1}}}})
    // Four nodes: projects, p1, items and i1.
    assert.deepEqual(calls.at(-1), [4, 4])
  })

  test("cleanup", (t, done) => {
    fs.rm("test/holster.user.get", {recursive: true, force: true}, err => {
      assert.equal(err, null)
      done()
    })
  })
})
