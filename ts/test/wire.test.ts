import fs from "fs"
import {Server} from "mock-socket"
import {describe, test} from "node:test"
import assert from "node:assert/strict"
import Wire from "../src/wire.ts"
import SEA from "../src/sea.ts"
import type {GraphNode, Lex, WireInterface} from "../src/schemas.ts"

describe("wire", () => {
  // Need different websocket servers otherwise data on file will sync up.
  const wss1: Server = new Server("ws://localhost:1234")
  const kitty: WireInterface = Wire({file: "test/kitty", wss: wss1})

  const wss2: Server = new Server("ws://localhost:1235")
  const wire: WireInterface = Wire({file: "test/wire", wss: wss2})

  const ws: WebSocket = new WebSocket("ws://localhost:1235")

  const wss3: Server = new Server("ws://localhost:1236")
  const batchWire: WireInterface = Wire({file: "test/batch-wire", wss: wss3})

  const wss4: Server = new Server("ws://localhost:1237")
  const secureWire: WireInterface = Wire({file: "test/secure-wire", wss: wss4})

  const wss5: Server = new Server("ws://localhost:1238")
  const reconnectWire: WireInterface = Wire({
    file: "test/reconnect-wire",
    peers: ["ws://localhost:1238"],
  })

  // Client-mode wire connecting to a port with no server — always offline.
  const offlineWire: WireInterface = Wire({
    file: "test/offline-wire",
    peers: ["ws://localhost:1239"],
  })

  // A tiny explicit maxMessageSize so the size-limit test below can trigger
  // it with a small string, rather than needing to actually allocate
  // something near the real (1MB) default just to exceed it.
  const smallLimitWire: WireInterface = Wire({
    file: "test/small-limit-wire",
    peers: ["ws://localhost:1240"],
    maxMessageSize: 100,
  })

  // ws3 responds to a get for "batch_parent" with a put batch where
  // "batch_child" appears before "batch_parent" to exercise the pre-pass.
  // All other gets (e.g. check() public key lookups) receive an empty ack so
  // that check() completes before the 100ms timeout and processMessage fires
  // the queue callback with the full batch data.
  let ackId = 0
  const ws3: WebSocket = new WebSocket("ws://localhost:1236")
  ws3.onmessage = (m: MessageEvent) => {
    const msg = JSON.parse(m.data as string)
    if (!msg.get) return
    if (msg.get["#"] === "batch_parent" && !msg.get["."]) {
      ws3.send(
        JSON.stringify({
          "#": "batch_response",
          "@": msg["#"],
          put: {
            batch_child: {
              _: {"#": "batch_child", ">": {data: 1}},
              data: "child value",
            },
            batch_parent: {
              _: {"#": "batch_parent", ">": {child: 1}},
              child: {"#": "batch_child"},
            },
          },
        }),
      )
    } else {
      ws3.send(
        JSON.stringify({"#": `ack_${++ackId}`, "@": msg["#"], put: null}),
      )
    }
  }
  let ackId4 = 0
  const ws4: WebSocket = new WebSocket("ws://localhost:1237")
  ws4.onmessage = (m: MessageEvent) => {
    const msg = JSON.parse(m.data as string)
    if (!msg.get) return
    if (
      msg.get["#"] === "secure_test_soul" &&
      msg.get["."] === "missing_prop"
    ) {
      ws4.send(
        JSON.stringify({
          "#": "secure_prop_ack",
          "@": msg["#"],
          put: {
            secure_test_soul: {
              _: {"#": "secure_test_soul", ">": {missing_prop: 3}},
              missing_prop: "found_on_wire",
            },
          },
        }),
      )
    } else {
      ws4.send(
        JSON.stringify({"#": `ack4_${++ackId4}`, "@": msg["#"], put: null}),
      )
    }
  }

  ws.onmessage = (m: MessageEvent) => {
    const msg = JSON.parse(m.data as string)
    if (msg.get) {
      const soul = msg.get["#"]
      const put = {
        [soul]: {
          _: {"#": soul, ">": {test: 1}},
          test: "property",
        },
      }
      let track = "item"
      if (!msg.get!["."]) {
        const node = put[soul]! as any
        node._[">"].other = 2
        node.other = "value"
        track = "node"
      }
      ws.send(
        JSON.stringify({
          "#": track,
          "@": msg["#"],
          put: put,
        }),
      )
    }
  }

  test("get node", (t, done) => {
    kitty.get({"#": "FDSA"}, msg => {
      assert.deepEqual(msg, {
        put: {
          FDSA: {
            _: {
              "#": "FDSA",
              ">": {
                color: 3,
                name: 2,
                slave: 2,
                species: 2,
              },
            },
            color: "ginger",
            name: "Fluffy",
            slave: {"#": "ASDF"},
            species: "felis silvestris",
          },
        },
      })
      done()
    })
  })

  test("get item", (t, done) => {
    kitty.get({"#": "FDSA", ".": "species"}, msg => {
      assert.deepEqual(msg, {
        put: {
          FDSA: {
            _: {
              "#": "FDSA",
              ">": {species: 2},
            },
            species: "felis silvestris",
          },
        },
      })
      done()
    })
  })

  test("get node from wire", (t, done) => {
    wire.get({"#": "not on disk"}, msg => {
      assert.deepEqual(msg, {
        put: {
          "not on disk": {
            _: {
              "#": "not on disk",
              ">": {test: 1, other: 2},
            },
            test: "property",
            other: "value",
          },
        },
      })
      done()
    })
  })

  test("get item from wire", (t, done) => {
    wire.get({"#": "not on disk", ".": "test"}, msg => {
      assert.deepEqual(msg, {
        put: {
          "not on disk": {
            _: {
              "#": "not on disk",
              ">": {test: 1},
            },
            test: "property",
          },
        },
      })
      done()
    })
  })

  test("child soul before parent in batch gets stored", (t, done) => {
    batchWire.get({"#": "batch_parent"}, msg => {
      assert.ok(msg.put?.["batch_child"])
      assert.equal((msg.put!["batch_child"] as any).data, "child value")
      done()
    })
  })

  test("put and get new node", (t, done) => {
    const update = {
      key: {
        _: {"#": "key", ">": {value: 1, otherValue: 1}},
        value: "wire test",
        otherValue: false,
      },
    }
    wire.put(update, err => {
      assert.deepEqual(err, null)

      wire.get({"#": "key", ".": "value"}, msg => {
        assert.deepEqual(msg, {
          put: {
            key: {
              _: {
                "#": "key",
                ">": {value: 1},
              },
              value: "wire test",
            },
          },
        })
        done()
      })
    })
  })

  test("targeted store lookup returns userPublicKey for signature verification", (t, done) => {
    const pubKey = "_holster_user_public_key"
    secureWire.put(
      {
        secure_test_soul: {
          _: {"#": "secure_test_soul", ">": {[pubKey]: 1}},
          [pubKey]: "testpubkey",
        },
      },
      err => {
        assert.equal(err, null)
        secureWire.get({"#": "secure_test_soul", ".": "missing_prop"}, msg => {
          assert.equal(
            (msg.put?.["secure_test_soul"] as any)?.["missing_prop"],
            "found_on_wire",
          )
          done()
        })
      },
    )
  })

  test("put with a different key is rejected once a soul has an owner", async () => {
    const soul = "owned_test_soul"
    const pairA = await SEA.pair()
    const pairB = await SEA.pair()

    const graphFor = (pair: {pub: string; priv: string}, value: string) =>
      SEA.signProperties(soul, {value}, pair)

    const first = await graphFor(pairA, "from A")
    await new Promise<void>((resolve, reject) => {
      secureWire.put(first, err => (err ? reject(err) : resolve()))
    })

    // Confirm the soul already has an established owner before attempting
    // the conflicting write, otherwise this isn't testing what it claims to.
    const owned = await new Promise<any>(resolve => {
      secureWire.get({"#": soul}, msg => resolve(msg.put?.[soul]))
    })
    assert.equal(owned?.value, "from A")
    assert.equal(owned?._holster_user_public_key, pairA.pub)

    const second = await graphFor(pairB, "from B")
    const err = await new Promise<string | null | undefined>(resolve => {
      secureWire.put(second, resolve as never)
    })
    assert.equal(
      err,
      `error in wire check public key does not match for soul: ${soul}`,
    )

    const stored = await new Promise<any>(resolve => {
      secureWire.get({"#": soul}, msg => resolve(msg.put?.[soul]))
    })
    assert.equal(stored.value, "from A")
    assert.equal(stored._holster_user_public_key, pairA.pub)
  })

  test("put larger than maxMessageSize is rejected with a clear error, without ever attempting to send", (t, done) => {
    // put()'s callback has no documented once-only contract (same
    // reasoning as on()'s callback, settled earlier) - only assert on the
    // first invocation, which is guaranteed to carry the rejection since
    // send()'s synchronous check runs before store.put's later, async
    // local-persist completion.
    let asserted = false
    smallLimitWire.put(
      {
        oversized_soul: {
          _: {"#": "oversized_soul", ">": {x: 1}},
          x: "well over a hundred bytes once this whole message is built",
        },
      },
      err => {
        if (asserted) return
        asserted = true
        assert.match(err as string, /Message too large/)
        done()
      },
    )
  })

  test("put within maxMessageSize is unaffected by the size check", (t, done) => {
    let asserted = false
    smallLimitWire.put(
      {
        s: {
          _: {"#": "s", ">": {x: 1}},
          x: "hi",
        },
      },
      err => {
        if (asserted) return
        asserted = true
        assert.equal(err, null)
        done()
      },
    )
  })

  test("full-node get after writing one property of a stored node returns every property", async () => {
    const put = (w: WireInterface, data: any) =>
      new Promise(resolve => w.put(data, err => resolve(err)))
    const get = (w: WireInterface, lex: any) =>
      new Promise<any>(resolve => w.get(lex, resolve))

    const first: WireInterface = Wire({
      file: "test/partial-wire",
      wss: new Server("ws://localhost:1241"),
    })
    const stored = {
      partial_soul: {
        _: {"#": "partial_soul", ">": {a: 1, b: 1}},
        a: "on disk",
        b: "also on disk",
      },
    }
    assert.equal(await put(first, stored), null)

    // A fresh instance on the same store starts with an empty graph, like a
    // page load - writing one property mustn't make the rest unreachable.
    const second: WireInterface = Wire({
      file: "test/partial-wire",
      wss: new Server("ws://localhost:1242"),
    })
    const update = {
      partial_soul: {
        _: {"#": "partial_soul", ">": {c: 2}},
        c: "written now",
      },
    }
    assert.equal(await put(second, update), null)

    const msg = await get(second, {"#": "partial_soul"})
    assert.deepEqual(msg, {
      put: {
        partial_soul: {
          _: {"#": "partial_soul", ">": {a: 1, b: 1, c: 2}},
          a: "on disk",
          b: "also on disk",
          c: "written now",
        },
      },
    })
    fs.rmSync("test/partial-wire", {recursive: true, force: true})
  })

  test("offline PUT does not block subsequent GET", (t, done) => {
    offlineWire.put(
      {
        offline_put_soul: {
          _: {"#": "offline_put_soul", ">": {x: 1}},
          x: "queued while offline",
        },
      },
      err => {
        assert.equal(err, null)
      },
    )

    // GET for a soul not in store — before the fix this would hang behind the
    // PUT in the queue; now it resolves via the offline timeout.
    offlineWire.get({"#": "offline_get_soul"}, msg => {
      assert.deepEqual(msg, {put: {offline_get_soul: null}})
      done()
    })
  })

  test("offline PUT is flushed when peer reconnects", (t, done) => {
    let receivedOfflinePut = false

    setTimeout(() => {
      wss5.close()

      reconnectWire.put(
        {
          reconnect_soul: {
            _: {"#": "reconnect_soul", ">": {x: 1}},
            x: "reconnect test",
          },
        },
        () => {},
      )

      const wss5b: Server = new Server("ws://localhost:1238")
      wss5b.on("connection", (ws: any) => {
        ws.on("message", (data: string) => {
          const msg = JSON.parse(data)
          if (msg.put?.reconnect_soul) receivedOfflinePut = true
        })
      })

      setTimeout(() => {
        assert.ok(receivedOfflinePut)
        wss5b.stop()
        done()
      }, 200)
    }, 50)
  })

  test("offline GET for a missing soul answers straight away", (t, done) => {
    const start = Date.now()
    offlineWire.get({"#": "offline_missing_soul"}, msg => {
      assert.deepEqual(msg, {put: {offline_missing_soul: null}})
      assert.ok(Date.now() - start < 40, "answered without queueing")
      done()
    })
  })

  test("a burst is sent straight away, then paced", (t, done) => {
    const wss6: Server = new Server("ws://localhost:1250")
    const burstWire: WireInterface = Wire({
      file: "test/burst-wire",
      peers: ["ws://localhost:1250"],
    })
    let received = 0
    wss6.on("connection", (socket: any) => {
      socket.on("message", () => received++)
    })

    // Wait for the connection before sending.
    setTimeout(() => {
      for (let i = 0; i < 105; i++) {
        burstWire.get({"#": `burst_soul_${i}`}, () => {})
      }
      setTimeout(() => {
        assert.equal(received, 100, "the first 100 go out at once")
        setTimeout(() => {
          assert.equal(received, 105, "the rest follow at 20 a second")
          wss6.stop()
          fs.rmSync("test/burst-wire", {recursive: true, force: true})
          done()
        }, 400)
      }, 30)
    }, 50)
  })

  test("an answer goes only to the client that asked", (t, done) => {
    const wss7: Server = new Server("ws://localhost:1251")
    const routeWire: WireInterface = Wire({file: "test/route-wire", wss: wss7})
    const asker = new WebSocket("ws://localhost:1251")
    const other = new WebSocket("ws://localhost:1251")
    const askerMessages: any[] = []
    const otherMessages: any[] = []
    asker.onmessage = m => askerMessages.push(JSON.parse(m.data))
    other.onmessage = m => otherMessages.push(JSON.parse(m.data))

    let open = 0
    const start = () => {
      if (++open < 2) return

      routeWire.put(
        {route_soul: {_: {"#": "route_soul", ">": {x: 1}}, x: "stored"}},
        err => {
          assert.equal(err, null)
          asker.send(
            JSON.stringify({"#": "route_get", get: {"#": "route_soul"}}),
          )
          asker.send(
            JSON.stringify({
              "#": "route_put",
              put: {
                route_soul: {_: {"#": "route_soul", ">": {y: 2}}, y: "new"},
              },
            }),
          )
          setTimeout(check, 100)
        },
      )
    }
    asker.onopen = start
    other.onopen = start

    const check = () => {
      const answer = askerMessages.find(msg => msg["@"] === "route_get")
      assert.equal(answer?.put?.route_soul?.x, "stored")
      assert.ok(
        !otherMessages.some(msg => msg["@"] === "route_get"),
        "the answer isn't sent to other clients",
      )
      assert.ok(
        otherMessages.some(msg => msg["#"] === "route_get"),
        "the read is still passed on",
      )
      assert.ok(
        otherMessages.some(msg => msg["#"] === "route_put"),
        "a write still reaches every client",
      )
      wss7.stop()
      fs.rmSync("test/route-wire", {recursive: true, force: true})
      done()
    }
  })

  describe("checks for updates with a fingerprint", () => {
    const node: GraphNode = {
      _: {"#": "fp_soul", ">": {title: 10, image: 10}},
      title: "Title",
      image: "base64 data",
    }

    // Sends gets to a relay holding node, and resolves with the ids of the
    // ones it answered.
    const answered = (port: number, gets: Record<string, Lex>) =>
      new Promise<string[]>(resolve => {
        const wss = new Server(`ws://localhost:${port}`)
        const relay = Wire({file: `test/fp-wire-${port}`, wss})
        const asker = new WebSocket(`ws://localhost:${port}`)
        const replies: string[] = []
        asker.onmessage = m => replies.push(JSON.parse(m.data)["@"])
        asker.onopen = () => {
          relay.put({fp_soul: node}, () => {
            for (const [id, get] of Object.entries(gets)) {
              asker.send(JSON.stringify({"#": id, get}))
            }
            setTimeout(() => {
              wss.stop()
              fs.rmSync(`test/fp-wire-${port}`, {recursive: true, force: true})
              resolve(Object.keys(gets).filter(id => replies.includes(id)))
            }, 200)
          })
        }
      })

    test("doesn't send a node back when the copy is unchanged", async () => {
      const same = await SEA.fingerprint(node, {"#": "fp_soul"})
      const title = await SEA.fingerprint(node, {"#": "fp_soul", ".": "title"})
      const result = await answered(1252, {
        whole: {"#": "fp_soul", "=": same},
        property: {"#": "fp_soul", ".": "title", "=": title},
        without: {"#": "fp_soul"},
      })
      assert.deepEqual(result, ["without"])
    })

    test("sends the node when the copy differs", async () => {
      const changed: GraphNode = {...node, title: "Old title"}
      // A property written with an older state reached the relay after the
      // copy was made, so the copy doesn't have it at all.
      const missing: GraphNode = {
        _: {"#": "fp_soul", ">": {title: 10}},
        title: "Title",
      }
      const result = await answered(1253, {
        changed: {"#": "fp_soul", "=": await SEA.fingerprint(changed)},
        missing: {"#": "fp_soul", "=": await SEA.fingerprint(missing)},
      })
      assert.deepEqual(result, ["changed", "missing"])
    })
  })

  test("cleanup", (t, done) => {
    // Timeout to let extra wire sends finish before tests end.
    setTimeout(() => {
      fs.rm("test/wire", {recursive: true, force: true}, err => {
        assert.equal(err, null)
        fs.rm("test/batch-wire", {recursive: true, force: true}, err => {
          assert.equal(err, null)
          fs.rm("test/secure-wire", {recursive: true, force: true}, err => {
            assert.equal(err, null)
            fs.rm("test/offline-wire", {recursive: true, force: true}, err => {
              assert.equal(err, null)
              fs.rm(
                "test/reconnect-wire",
                {recursive: true, force: true},
                err => {
                  assert.equal(err, null)
                  fs.rm(
                    "test/small-limit-wire",
                    {recursive: true, force: true},
                    err => {
                      assert.equal(err, null)
                      done()
                    },
                  )
                },
              )
            })
          })
        })
      })
    }, 100)
  })
})
