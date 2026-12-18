import fs from "fs"
import {Server} from "mock-socket"
import {describe, test} from "node:test"
import assert from "node:assert/strict"
import Holster from "../src/holster.ts"

// Unlike every other holster.on.*.test.ts (all single-instance, writer and
// listener on the same holster), the bug this covers only reproduces
// across a real connection: a plain on() only resolves the node it's
// given, so a value-only change to a child whose own value is an object
// (and so has its own soul, unlike a plain scalar) never reaches a
// listener on the parent - nothing on the parent's own soul actually
// changed, only the child's did. A server holster (owns the data) and a
// separate connecting client holster (the listener) exercise the real
// cross-connection path this depends on.
describe("holster.on nested", () => {
  const wss = new Server("ws://localhost:1262")
  const server = Holster({wss, file: "test/holster.on.nested-server"})
  const serverUser = server.user()

  const client = Holster({
    peers: ["ws://localhost:1262"],
    file: "test/holster.on.nested-client",
  })
  const clientUser = client.user()

  let host: string

  test("setup", async () => {
    await new Promise<void>((resolve, reject) => {
      serverUser.create("host", "password", (err?: string | null) => {
        if (err && !err.includes("already exists")) reject(new Error(err))
        else resolve()
      })
    })
    await new Promise<void>((resolve, reject) => {
      serverUser.auth("host", "password", (err?: string | null) => {
        if (err) reject(new Error(err))
        else resolve()
      })
    })
    await new Promise<void>((resolve, reject) => {
      clientUser.create(
        "browseruser",
        "browserpassword",
        (err?: string | null) => {
          if (err && !err.includes("already exists")) reject(new Error(err))
          else resolve()
        },
      )
    })
    await new Promise<void>((resolve, reject) => {
      clientUser.auth(
        "browseruser",
        "browserpassword",
        (err?: string | null) => {
          if (err) reject(new Error(err))
          else resolve()
        },
      )
    })
    host = serverUser.is!.pub
  })

  test("sees a value-only update to an already-known object-valued child", async () => {
    await new Promise<void>(resolve => {
      serverUser
        .get("shared")
        .next("nested1")
        .next("a")
        .put({ct: "1"}, resolve as never)
    })

    const events: Record<string, {ct: string}>[] = []
    const cb = (data: unknown) =>
      events.push(data as Record<string, {ct: string}>)
    await new Promise<void>(resolve => {
      clientUser
        .get([host, "shared"])
        .next("nested1")
        .on(
          (data: unknown) => {
            cb(data)
            if (events.length === 1) resolve()
          },
          true,
          {nested: true},
        )
    })

    await new Promise(r => setTimeout(r, 200))

    await new Promise<void>(resolve => {
      serverUser
        .get("shared")
        .next("nested1")
        .next("a")
        .put({ct: "2"}, resolve as never)
    })

    await new Promise(r => setTimeout(r, 300))

    const last = events[events.length - 1]!
    assert.equal(last.a!.ct, "2")

    clientUser.get([host, "shared"]).next("nested1").off(cb)
  })

  test("still fires for a newly added object-valued child", async t => {
    const events: Record<string, {ct: string}>[] = []
    const cb = (data: unknown) =>
      events.push(data as Record<string, {ct: string}>)
    clientUser
      .get([host, "shared"])
      .next("nested2")
      .on(cb, true, {nested: true})

    t.after(() => {
      clientUser.get([host, "shared"]).next("nested2").off(cb)
    })

    await new Promise(r => setTimeout(r, 200))

    await new Promise<void>(resolve => {
      serverUser
        .get("shared")
        .next("nested2")
        .next("first")
        .put({ct: "p1"}, resolve as never)
    })

    await new Promise(r => setTimeout(r, 300))

    const last = events[events.length - 1]!
    assert.equal(last.first!.ct, "p1")
  })

  test("options can take the place of get, and existing children are still watched", async t => {
    await new Promise(resolve => {
      serverUser.get("shared").next("nested6").next("a").put({ct: "1"}, resolve)
    })

    const events: Record<string, {ct: string}>[] = []
    const cb = (data: unknown) =>
      events.push(data as Record<string, {ct: string}>)
    clientUser.get([host, "shared"]).next("nested6").on(cb, {nested: true})

    t.after(() => {
      clientUser.get([host, "shared"]).next("nested6").off(cb)
    })

    await new Promise(r => setTimeout(r, 200))
    // Without get there's no call for the data already there.
    assert.equal(events.length, 0)

    await new Promise(resolve => {
      serverUser.get("shared").next("nested6").next("a").put({ct: "2"}, resolve)
    })

    await new Promise(r => setTimeout(r, 300))

    const last = events[events.length - 1]!
    assert.equal(last.a!.ct, "2")
  })

  test("off() stops both top-level and child updates", async () => {
    const events: unknown[] = []
    const cb = (data: unknown) => events.push(data)
    clientUser
      .get([host, "shared"])
      .next("nested3")
      .on(cb, true, {nested: true})

    await new Promise<void>(resolve => {
      serverUser
        .get("shared")
        .next("nested3")
        .next("x")
        .put({ct: "1"}, resolve as never)
    })
    await new Promise(r => setTimeout(r, 300))

    clientUser.get([host, "shared"]).next("nested3").off(cb)
    const countAfterOff = events.length

    await new Promise<void>(resolve => {
      serverUser
        .get("shared")
        .next("nested3")
        .next("x")
        .put({ct: "2"}, resolve as never)
    })
    await new Promise<void>(resolve => {
      serverUser
        .get("shared")
        .next("nested3")
        .next("y")
        .put({ct: "1"}, resolve as never)
    })
    await new Promise(r => setTimeout(r, 300))

    assert.equal(events.length, countAfterOff)
  })

  test("a child set to null isn't restored by an earlier update's read finishing last", async t => {
    await new Promise<void>(resolve => {
      serverUser
        .get("shared")
        .next("nested4")
        .next("a")
        .put({ct: "1"}, resolve as never)
    })

    const events: any[] = []
    const cb = (data: unknown) => events.push(data)
    serverUser.get("shared").next("nested4").on(cb, true, {nested: true})
    t.after(() => serverUser.get("shared").next("nested4").off(cb))
    await new Promise(r => setTimeout(r, 200))

    await new Promise<void>(resolve => {
      serverUser
        .get("shared")
        .next("nested4")
        .next("b")
        .put({ct: "1"}, resolve as never)
    })
    await new Promise<void>(resolve => {
      serverUser
        .get("shared")
        .next("nested4")
        .next("a")
        .put(null, resolve as never)
    })
    await new Promise(r => setTimeout(r, 1000))

    const last = events[events.length - 1]
    assert.equal(last.a, null)
    assert.equal(last.b.ct, "1")
  })

  test("still sees a child's updates after it's set to null and back", async t => {
    const put = (value: Record<string, string> | null) =>
      new Promise<void>(resolve => {
        serverUser
          .get("shared")
          .next("nested5")
          .next("a")
          .put(value, resolve as never)
      })
    await put({name: "one", type: "file"})

    const events: Record<string, {name: string; type: string}>[] = []
    const cb = (data: unknown) =>
      events.push(data as Record<string, {name: string; type: string}>)
    clientUser
      .get([host, "shared"])
      .next("nested5")
      .on(cb, true, {nested: true})
    t.after(() => {
      clientUser.get([host, "shared"]).next("nested5").off(cb)
    })
    await new Promise(r => setTimeout(r, 200))

    await put(null)
    await new Promise(r => setTimeout(r, 300))
    await put({name: "one", type: "file"})
    await new Promise(r => setTimeout(r, 300))
    // A later change to the child, which a listener left on its old node
    // never hears about.
    await put({name: "two"})
    await new Promise(r => setTimeout(r, 300))

    const last = events[events.length - 1]!
    assert.equal(last.a!.name, "two")
    assert.equal(last.a!.type, "file")
  })

  test("cleanup", (t, done) => {
    fs.rm(
      "test/holster.on.nested-server",
      {recursive: true, force: true},
      () => {
        fs.rm(
          "test/holster.on.nested-client",
          {recursive: true, force: true},
          () => {
            done()
          },
        )
      },
    )
  })
})
