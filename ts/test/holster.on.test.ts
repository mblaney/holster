import fs from "fs"
import {Server} from "mock-socket"
import {describe, test} from "node:test"
import assert from "node:assert/strict"
import Holster from "../src/holster.ts"
import type {HolsterAPI} from "../src/holster.ts"

describe("holster.on", () => {
  const wss: Server = new Server("ws://localhost:1234")
  const holster: HolsterAPI = Holster({file: "test/holster.on", wss: wss})

  test("calling on without get callback null", (t, done) => {
    holster.on(data => {
      assert.equal(data, null)
      done()
    })
  })

  test("on for property on root then update - event", (t, done) => {
    // Listener is now called for initial put and updates
    let callCount = 0
    holster.get("key").on(data => {
      callCount++
      if (callCount === 1) {
        assert.equal(data, "value")
      } else if (callCount === 2) {
        assert.equal(data, "update")
        done()
      }
    })

    holster.get("key").put("value", err => {
      assert.equal(err, null)

      holster.get("key").put("update", err => {
        assert.equal(err, null)
      })
    })
  })

  test("on for property then update - two listeners", (t, done) => {
    let done1 = false
    let done2 = false

    let callback1Count = 0
    const callback1 = data => {
      callback1Count++
      if (callback1Count === 2) {
        assert.equal(data, "update")
        holster.get("two").off(callback1)
        if (done2) done()
        else done1 = true
      }
    }
    holster.get("two").on(callback1)

    let callback2Count = 0
    const callback2 = data => {
      callback2Count++
      if (callback2Count === 2) {
        assert.equal(data, "update")
        holster.get("two").off(callback2)
        if (done1) done()
        else done2 = true
      }
    }
    holster.get("two").on(callback2)

    holster.get("two").put("value", err => {
      assert.equal(err, null)

      holster.get("two").put("update", err => {
        assert.equal(err, null)
      })
    })
  })

  test("on for different property on root - no event", (t, done) => {
    holster.get("key1").on(data => {
      console.log("should not be called for key1:", data)
      done() // This done is not called and test would fail if it was.
    })

    setTimeout(() => {
      holster.get("key2").put("value2", err => {
        assert.equal(err, null)
        done()
      })
    }, 100)
  })

  test("on for property on root two updates - two events", (t, done) => {
    holster.get("key3").put("value3", err => {
      assert.equal(err, null)

      let callCount = 0
      holster.get("key3").on(data => {
        callCount++
        if (callCount === 1) {
          assert.equal(data, "update1")
          // The listener reads the latest value when it fires, so the second
          // update waits for the first to be seen.
          holster.get("key3").put("update2", err => {
            assert.equal(err, null)
          })
        } else if (callCount === 2) {
          assert.equal(data, "update2")
          done()
        }
      })

      holster.get("key3").put("update1", err => {
        assert.equal(err, null)
      })
    })
  })

  test("on for properties on root in for loop", (t, done) => {
    for (let i = 0; i < 5; i++) {
      holster.get("for" + i).put(i, err => {
        assert.equal(err, null)
      })
    }

    // Need to wait until after all initial puts are done to set on listeners.
    setTimeout(() => {
      let completed = 0
      for (let i = 0; i < 5; i++) {
        const idx = i // Capture value
        holster.get("for" + idx).on(data => {
          // Listener fires for updates (initial puts already completed before listener setup)
          assert.equal(data, "update" + idx)
          completed++
          if (completed === 5) done()
        })
      }

      setTimeout(() => {
        for (let i = 0; i < 5; i++) {
          holster.get("for" + i).put("update" + i, err => {
            assert.equal(err, null)
          })
        }
      }, 100)
    }, 500)
  })

  test("on with get flag set - data returned", (t, done) => {
    holster.get("key4").put("value4", err => {
      assert.equal(err, null)

      setTimeout(() => {
        holster.get("key4").on(data => {
          assert.equal(data, "value4")
          done()
        }, true)
      }, 100)
    })
  })

  test("chained next before on", (t, done) => {
    // The node needs to exist before it can be listend to for updates.
    holster
      .get("hello")
      .next("world!")
      .put("ok", err => {
        assert.equal(err, null)

        holster
          .get("hello")
          .next("world!")
          .on(data => {
            // Listener fires for updates (initial put already completed before listener setup)
            assert.equal(data, "update")
            holster.get("hello").next("world!").off()
            done()
          })

        setTimeout(() => {
          holster
            .get("hello")
            .next("world!")
            .put("update", err => {
              assert.equal(err, null)
            })
        }, 10)
      })
  })

  test("on and put object on root in graph format", (t, done) => {
    const plain = {
      key: "plain value",
      number: 42,
    }
    holster.get("plain").put(plain, err => {
      assert.equal(err, null)

      const update = {
        key: "update",
        number: 42,
      }
      holster.get("plain").on(data => {
        // Listener fires for updates (initial put already completed before listener setup)
        assert.deepEqual(data, update)
        done()
      })

      setTimeout(() => {
        holster.get("plain").put(update, err => {
          assert.equal(err, null)
        })
      }, 10)
    })
  })

  test("on and put nested object", (t, done) => {
    const nested = {
      key: "nested key",
      child: {
        has: "child key",
      },
    }
    // The node needs to exist before it can be listend to for updates.
    holster.get("nested").put(nested, err => {
      assert.equal(err, null)

      const update = {
        child: {
          has: "child update",
        },
      }
      let parentFired = false
      holster.get("nested").on(data => {
        // Listener fires for updates (initial put already completed before listener setup)
        if (!parentFired) {
          parentFired = true
          assert.deepEqual(data, {key: nested.key, ...update})
        }
      })

      holster
        .get("nested")
        .next("child")
        .on(data => {
          // Listener fires for updates (initial put already completed before listener setup)
          assert.deepEqual(data, update.child)
          done()
        })

      setTimeout(() => {
        holster.get("nested").put(update, err => {
          assert.equal(err, null)
        })
      }, 10)
    })
  })

  test("on for existing nested child key, two updates - two events", (t, done) => {
    const nested = {
      key: "nested key 2",
      child: {
        has: "child key",
      },
    }
    // The node needs to exist before it can be listened to for updates.
    holster.get("nested2").put(nested, err => {
      assert.equal(err, null)

      // on() only promises eventual delivery of each update, not exactly
      // one callback per write, so just collect what arrives and check
      // that both updates show up rather than enforcing a call count.
      const seen: {has: string}[] = []
      const childCallback = data => {
        seen.push(data as {has: string})
      }
      holster.get("nested2").next("child").on(childCallback)

      const checkDone = (): void => {
        const hasFirst = seen.some(data => data.has === "child update 1")
        const hasSecond = seen.some(data => data.has === "child update 2")
        if (hasFirst && hasSecond) {
          holster.get("nested2").next("child").off(childCallback)
          done()
        } else {
          setTimeout(checkDone, 50)
        }
      }
      checkDone()

      setTimeout(() => {
        holster.get("nested2").put({child: {has: "child update 1"}}, err => {
          assert.equal(err, null)

          setTimeout(() => {
            holster
              .get("nested2")
              .put({child: {has: "child update 2"}}, err => {
                assert.equal(err, null)
              })
          }, 200)
        })
      }, 10)
    })
  })

  // A single put can create several missing levels of a path at once.
  // Resolving the first missing level recurses into resolving the next -
  // but by then the next level may already exist too, so a listener
  // registered for it at that point misses the creation entirely.
  test("nested on() still fires when a put creates several missing levels at once", (t, done) => {
    let fired = false
    const cb = (data: unknown): void => {
      if (data && !fired) {
        fired = true
        assert.equal((data as {first: {has: string}}).first.has, "value")
        holster.get("nested3").next("inner").off(cb)
        done()
      }
    }
    holster.get("nested3").next("inner").on(cb, true, {nested: true})

    setTimeout(() => {
      holster
        .get("nested3")
        .next("inner")
        .next("first")
        .put({has: "value"}, err => {
          assert.equal(err, null)
        })
    }, 10)
  })

  // The node and the value being listened for can be created by the same
  // put, so there's no later change for the listener to hear.
  test("on fires when a put creates the node and value together", async () => {
    const values: unknown[] = []
    const objects: unknown[] = []
    holster
      .get("together")
      .next("plain")
      .next("x")
      .on(data => values.push(data))
    holster
      .get("together")
      .next("object")
      .next("x")
      .on(data => objects.push(data))
    await new Promise(resolve => setTimeout(resolve, 50))

    await holster.get("together").next("plain").put({x: "hi"})
    await holster
      .get("together")
      .next("object")
      .put({x: {y: 1}})
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.deepEqual(values, ["hi"])
    assert.deepEqual(objects, [{y: 1}])
  })

  test("on with get after writing one property of a stored node - every property", async () => {
    const first: HolsterAPI = Holster({
      file: "test/holster.on.partial",
      wss: new Server("ws://localhost:1243"),
    })
    await first.get("partial").put({one: "a", two: "b"})

    // A fresh instance on the same store starts with an empty graph, like a
    // page load - writing one property mustn't hide the others from on().
    const second: HolsterAPI = Holster({
      file: "test/holster.on.partial",
      wss: new Server("ws://localhost:1244"),
    })
    await second.get("partial").next("three").put("c")

    const data = await new Promise(resolve =>
      second.get("partial").on(resolve, true),
    )
    assert.deepEqual(data, {one: "a", two: "b", three: "c"})
    fs.rmSync("test/holster.on.partial", {recursive: true, force: true})
  })

  test("cleanup", (t, done) => {
    fs.rm("test/holster.on", {recursive: true, force: true}, err => {
      assert.equal(err, null)
      done()
    })
  })
})
