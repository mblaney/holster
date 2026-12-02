import {describe, test} from "node:test"
import assert from "node:assert/strict"
import Radisk from "../src/radisk.ts"
import type {
  RadiskInterface,
  RadiskOptions,
  EncodedValue,
} from "../src/schemas.ts"

describe("radisk with cache", () => {
  const puts: Record<string, string> = {}
  const opt: RadiskOptions = {
    write: 1,
    batch: 2,
    size: 100,
    cache: true,
    store: {
      get: (file: string, cb: (err?: string, data?: EncodedValue) => void) => {
        cb(undefined, puts[file] as unknown as EncodedValue | undefined)
      },
      put: (
        file: string,
        data: string | EncodedValue | Record<string, unknown>,
        cb: (err?: string) => void,
      ) => {
        puts[file] = data as unknown as string
        cb(undefined)
      },
      list: (cb: (file?: string) => void) => {
        Object.keys(puts).sort().forEach(cb)
        cb()
      },
    },
  }
  const radisk: RadiskInterface = Radisk(opt)
  const big =
    "file size is only 100 bytes so writing this value requires calling slice"

  test("write and read from memory with cache", (t, done) => {
    radisk("key", "value", () => {})

    // Reading after write means radisk.batch is still available.
    radisk("key", (err, value) => {
      assert.equal(value, "value")
      done()
    })
  })

  test("read from store with cache", (t, done) => {
    // Waiting until after opt.write means radisk.batch has been reset, so a
    // call to radisk.read is required which means the file needs to be parsed.
    setTimeout(() => {
      radisk("key", (err, value) => {
        assert.equal(value, "value")
        done()
      })
    }, opt.write! + 1)
  })

  test("write and read value with state and cache", (t, done) => {
    radisk("key", ["value", 1234])
    setTimeout(() => {
      radisk("key", (err, value) => {
        assert.deepEqual(value, ["value", 1234])
        done()
      })
    }, 10)
  })

  test("write and read a plain object with cache", (t, done) => {
    radisk("key", {object: true})
    setTimeout(() => {
      radisk("key", (err, value) => {
        // With cache enabled, we get the actual object back from memory
        assert.deepEqual(value, {object: true})
        done()
      })
    }, 10)
  })

  test("write a plain object with state and cache", (t, done) => {
    radisk("key", [{object: true}, 1234])
    setTimeout(() => {
      radisk("key", (err, value) => {
        // With cache enabled, we get the actual object back from memory
        assert.deepEqual(value, [{object: true}, 1234])
        done()
      })
    }, 10)
  })

  test("write and read a soul relation with cache", (t, done) => {
    const rel = {"#": "soul"}
    radisk("key", rel)
    setTimeout(() => {
      radisk("key", (err, value) => {
        assert.deepEqual(value, rel)
        done()
      })
    }, 10)
  })

  test("write and read a soul relation with state and cache", (t, done) => {
    const rel: [{"#": string}, number] = [{"#": "soul"}, 1234]
    radisk("key", rel)
    setTimeout(() => {
      radisk("key", (err, value) => {
        assert.deepEqual(value, rel)
        done()
      })
    }, 10)
  })

  test("write and read value with newline and cache", (t, done) => {
    radisk("key", "value\ncontinued")
    setTimeout(() => {
      radisk("key", (err, value) => {
        assert.equal(value, "value\ncontinued")
        done()
      })
    }, 10)
  })

  test("write and read value with newline and state and cache", (t, done) => {
    radisk("key", ["value\ncontinued", 12345])
    setTimeout(() => {
      radisk("key", (err, value) => {
        assert.deepEqual(value, ["value\ncontinued", 12345])
        done()
      })
    }, 10)
  })

  test("write more than batch size with cache", (t, done) => {
    radisk("keyA", "valueA")
    radisk("keyB", "valueB")
    radisk("keyC", "valueC")
    setTimeout(() => {
      radisk("keyA", (err, value) => {
        assert.equal(value, "valueA")
        done()
      })
    }, 10)
  })

  test("write and read value bigger than file size with cache", (t, done) => {
    radisk("newFile", big)
    radisk("newFile", (err, value) => {
      assert.equal(value, big)
    })
    setTimeout(() => {
      radisk("newFile", (err, value) => {
        assert.equal(value, big)
        done()
      })
    }, 10)
  })

  test("write and read a small value after split with cache", (t, done) => {
    radisk("small", "small value")
    radisk("small", (err, value) => {
      assert.equal(value, "small value")
    })
    setTimeout(() => {
      done()
    }, 10)
  })

  test("write small value to newFile with cache", (t, done) => {
    radisk("newFile", "removed...")
    radisk("newFile", (err, value) => {
      assert.equal(value, "removed...")
    })
    setTimeout(() => {
      done()
    }, 10)
  })

  test("write big value to first file with cache", (t, done) => {
    radisk("keyA", big)
    radisk("keyA", (err, value) => {
      assert.equal(value, big)
      done()
    })
  })

  test("add to last file with cache", (t, done) => {
    radisk("smallContinued", "continued value")
    setTimeout(() => {
      radisk("smallContinued", (err, value) => {
        assert.equal(value, "continued value")
        done()
      })
    }, 10)
  })

  test("set a key to null and add a value to that file with cache", (t, done) => {
    radisk("keyC", null)
    radisk("keyC", (err, value) => {
      assert.equal(value, null)
    })
    radisk("keyD", "valueD")
    radisk("keyD", (err, value) => {
      assert.equal(value, "valueD")
      done()
    })
  })

  test("set first keys to null with cache", (t, done) => {
    radisk("key", null)
    radisk("key", (err, value) => {
      assert.equal(value, null)
    })
    radisk("keyA", null)
    radisk("keyA", (err, value) => {
      assert.equal(value, null)
      done()
    })
  })
})

describe("radisk trimCache", () => {
  const puts: Record<string, string> = {}
  let gets = 0
  const radisk: RadiskInterface = Radisk({
    write: 1,
    cache: true,
    store: {
      get: (file: string, cb: (err?: string, data?: EncodedValue) => void) => {
        gets++
        cb(undefined, puts[file] as unknown as EncodedValue | undefined)
      },
      put: (
        file: string,
        data: string | EncodedValue | Record<string, unknown>,
        cb: (err?: string) => void,
      ) => {
        puts[file] = data as unknown as string
        cb(undefined)
      },
      list: (cb: (file?: string) => void) => {
        Object.keys(puts).sort().forEach(cb)
        cb()
      },
    },
  })
  const read = (key: string): Promise<unknown> =>
    new Promise(resolve => radisk(key, (err, v) => resolve(v)))

  test("keeps files used since the time and drops the rest", async () => {
    await new Promise(resolve => radisk("key", "value", resolve))
    assert.equal(await read("key"), "value")
    const before = gets

    radisk.trimCache(Date.now() - 60000)
    assert.equal(await read("key"), "value")
    assert.equal(gets, before, "a recently used file stays cached")

    radisk.trimCache(Date.now() + 1)
    assert.equal(await read("key"), "value")
    assert.equal(gets, before + 1, "a dropped file is read from the store")
  })

  test("without a time drops the half of the files used longest ago", async () => {
    // A small file size splits these values across files.
    const files: Record<string, string> = {}
    const small: RadiskInterface = Radisk({
      size: 30,
      cache: true,
      store: {
        get: (
          file: string,
          cb: (err?: string, data?: EncodedValue) => void,
        ) => {
          gets++
          cb(undefined, files[file] as unknown as EncodedValue | undefined)
        },
        put: (
          file: string,
          data: string | EncodedValue | Record<string, unknown>,
          cb: (err?: string) => void,
        ) => {
          files[file] = data as unknown as string
          cb(undefined)
        },
        list: (cb: (file?: string) => void) => {
          Object.keys(files).sort().forEach(cb)
          cb()
        },
      },
    })
    const readSmall = (key: string): Promise<unknown> =>
      new Promise(resolve => small(key, (err, v) => resolve(v)))
    const keys = ["a", "b", "c", "d"]
    for (const key of keys) {
      await new Promise(resolve =>
        small(key, "value " + key.repeat(20), resolve),
      )
    }
    assert.ok(Object.keys(files).length > 2, "the values are in several files")
    for (const key of keys) await readSmall(key)
    await new Promise(resolve => setTimeout(resolve, 2))
    // Reading "d" again makes its file the most recently used.
    await readSmall("d")
    const before = gets

    small.trimCache()
    await readSmall("d")
    assert.equal(gets, before, "the most recently used file stays cached")
    await readSmall("a")
    assert.equal(gets, before + 1, "the file used longest ago is dropped")
  })
})
