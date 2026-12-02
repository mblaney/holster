import {describe, test} from "node:test"
import assert from "node:assert/strict"
import Ham, {trimGraph} from "../src/ham.ts"
import type {Graph} from "../src/schemas.ts"

// A change setting one property on soul, with a state in the past so it's
// applied rather than deferred.
const change = (soul: string, age: number): Graph => ({
  [soul]: {_: {"#": soul, ">": {value: Date.now() - age}}, value: soul},
})

describe("trimGraph", () => {
  test("removes the half of the souls used longest ago", async () => {
    const graph: Graph = {}
    const hasNode = new Set<string>()
    const used = new Map<string, number>()
    for (let i = 0; i < 150; i++) {
      hasNode.add(`soul${i}`)
      used.set(`soul${i}`, 1000 + i)
      await Ham.mix(change(`soul${i}`, 1000 - i), graph, false, {})
    }

    assert.equal(trimGraph(graph, hasNode, used), 75)
    assert.equal(Object.keys(graph).length, 75)
    assert.ok(graph.soul149, "the most recently used soul is kept")
    assert.equal(graph.soul0, undefined, "the soul used longest ago is removed")
    assert.equal(hasNode.has("soul0"), false)
    assert.equal(hasNode.has("soul149"), true)
    assert.equal(used.has("soul0"), false)
  })

  test("orders souls by when they were used, not their state", async () => {
    const graph: Graph = {}
    // Written long ago but just read, as media being played is.
    await Ham.mix(change("read", 5000), graph, false, {})
    await Ham.mix(change("idle", 0), graph, false, {})
    const used = new Map([
      ["read", 2000],
      ["idle", 1000],
    ])

    trimGraph(graph, new Set(), used)
    assert.ok(graph.read)
    assert.equal(graph.idle, undefined)
  })

  test("removes souls not used since a time", async () => {
    const graph: Graph = {}
    for (const soul of ["old", "recent", "unknown"]) {
      await Ham.mix(change(soul, 0), graph, false, {})
    }
    const used = new Map([
      ["old", 1000],
      ["recent", 3000],
    ])

    assert.equal(trimGraph(graph, new Set(), used, 2000), 2)
    assert.ok(graph.recent)
    assert.equal(graph.old, undefined)
    assert.equal(graph.unknown, undefined, "a soul with no use is removed")
  })
})

describe("Ham.mix souls and keys named after Object.prototype properties", () => {
  // Parsed the way a peer's message arrives, since an object literal would
  // set the prototype rather than add a __proto__ property.
  const message = (state: number): Graph =>
    JSON.parse(`{
      "__proto__": {
        "_": {"#": "__proto__", ">": {"x": ${state}}},
        "x": "dropped"
      },
      "constructor": {
        "_": {"#": "constructor", ">": {"toString": ${state}}},
        "toString": "kept"
      },
      "node": {
        "_": {
          "#": "node",
          ">": {"constructor": ${state}, "valueOf": ${state}, "__proto__": ${state}}
        },
        "constructor": "kept",
        "valueOf": "kept",
        "__proto__": "dropped"
      }
    }`)

  test("stores them, and drops __proto__ without changing Object.prototype", async () => {
    const graph: Graph = Object.create(null)
    const before = Object.getOwnPropertyNames(Object.prototype)
    const change = message(Date.now() - 1000)
    assert.ok(Object.hasOwn(change, "__proto__"), "the message has the soul")
    await Ham.mix(change, graph, false, Object.create(null))
    assert.equal(graph.constructor!.toString, "kept")
    assert.equal(graph.node!.constructor, "kept")
    assert.equal(graph.node!.valueOf, "kept")
    assert.ok(!Object.hasOwn(graph, "__proto__"))
    assert.ok(!Object.hasOwn(graph.node!, "__proto__"))
    assert.deepEqual(Object.getOwnPropertyNames(Object.prototype), before)
    assert.equal(({} as Record<string, unknown>).x, undefined)
  })
})
