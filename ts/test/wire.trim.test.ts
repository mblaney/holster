import fs from "fs"
import {Server} from "mock-socket"
import {describe, test} from "node:test"
import assert from "node:assert/strict"
import Wire from "../src/wire.ts"
import SEA from "../src/sea.ts"
import type {Graph, GraphNode, WireInterface} from "../src/schemas.ts"

const put = (wire: WireInterface, graph: Graph): Promise<unknown> =>
  new Promise(resolve => wire.put(graph, resolve))
const get = (wire: WireInterface, soul: string): Promise<GraphNode> =>
  new Promise(resolve =>
    wire.get({"#": soul}, msg => resolve(msg.put?.[soul] as GraphNode)),
  )

describe("wire after a soul is dropped from memory", () => {
  const file = "test/wire-trim"

  test("an older signed update doesn't replace a newer stored value", async () => {
    const pair = await SEA.pair()
    const soul = "~" + pair.pub
    const older = await SEA.signProperties(soul, {value: "old"}, pair)
    await new Promise(resolve => setTimeout(resolve, 2))
    const newer = await SEA.signProperties(soul, {value: "new"}, pair)

    const first = Wire({file, wss: new Server("ws://localhost:1280")})
    assert.equal(await put(first, newer), null)
    assert.equal((await get(first, soul)).value, "new")

    // A new wire on the same store starts with nothing in memory, as one
    // that's dropped the soul does.
    const second = Wire({file, wss: new Server("ws://localhost:1281")})
    await put(second, older)
    assert.equal((await get(second, soul)).value, "new")
  })

  test("cleanup", async () => {
    await fs.promises.rm(file, {recursive: true, force: true})
  })
})
