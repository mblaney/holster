import {describe, test} from "node:test"
import assert from "node:assert/strict"
import SEA from "../src/sea.ts"
import type {
  UserPair,
  EncryptedData,
  SignedData,
  GraphNode,
} from "../src/schemas.ts"

// The JWK format uses "base64url" encoding, which means "+" replaced with "-"
// and "/" with "_" and removing "=" padding. So public and private keys here
// are strings of alphanumeric characters and underscores (regex: \w), as well
// as dashes. The x and y values of public keys are joined by a full stop, so
// these conditions match the following two regular expressions:
const pubRegex = /^(\w|-)+\.(\w|-)+$/
const privRegex = /^(\w|-)+$/

describe("SEA", () => {
  test("pair await", (t, done) => {
    ;(async (): Promise<void> => {
      const pair: UserPair = await SEA.pair()
      assert.match(pair.pub, pubRegex)
      assert.match(pair.priv, privRegex)
      assert.match(pair.epub, pubRegex)
      assert.match(pair.epriv, privRegex)
      done()
    })()
  })

  test("pair callback", (t, done) => {
    SEA.pair((pair: UserPair) => {
      assert.match(pair.pub, pubRegex)
      assert.match(pair.priv, privRegex)
      assert.match(pair.epub, pubRegex)
      assert.match(pair.epriv, privRegex)
      done()
    })
  })

  test("encrypt and decrypt string await", (t, done) => {
    ;(async (): Promise<void> => {
      const pair: UserPair = await SEA.pair()
      const enc = await SEA.encrypt("hello self", pair)
      assert.notEqual(enc, null)
      const dec = await SEA.decrypt(enc!, pair)
      assert.equal(dec, "hello self")
      done()
    })()
  })

  test("encrypt and decrypt with wrong key", (t, done) => {
    ;(async (): Promise<void> => {
      const alice: UserPair = await SEA.pair()
      const bob: UserPair = await SEA.pair()
      const enc = await SEA.encrypt("alice secret", alice)
      const dec = await SEA.decrypt(enc!, bob)
      assert.equal(dec, null)
      done()
    })()
  })

  test("encrypt and decrypt string callback", (t, done) => {
    SEA.pair((pair: UserPair) => {
      SEA.encrypt("hello self", pair, (enc: EncryptedData | null) => {
        SEA.decrypt(enc, pair, (dec: unknown) => {
          assert.equal(dec, "hello self")
          done()
        })
      })
    })
  })

  test("encrypt and decrypt object await", (t, done) => {
    ;(async (): Promise<void> => {
      const pair: UserPair = await SEA.pair()
      const enc = await SEA.encrypt({test: "hello self"}, pair)
      const dec = await SEA.decrypt(enc!, pair)
      assert.deepEqual(dec, {test: "hello self"})
      done()
    })()
  })

  test("encrypt and decrypt object callback", (t, done) => {
    SEA.pair((pair: UserPair) => {
      SEA.encrypt({test: "hello self"}, pair, (enc: EncryptedData | null) => {
        SEA.decrypt(enc, pair, (dec: unknown) => {
          assert.deepEqual(dec, {test: "hello self"})
          done()
        })
      })
    })
  })

  test("encrypt and decrypt bytes await", (t, done) => {
    ;(async (): Promise<void> => {
      const pair: UserPair = await SEA.pair()
      // Larger than SafeBuffer's 10MB limit.
      const data = new Uint8Array(11 * 1024 * 1024)
      for (let i = 0; i < data.length; i += 4096) data[i] = i % 256
      const enc = await SEA.encrypt(data, pair)
      assert.ok(enc instanceof Uint8Array)
      assert.equal(enc.length, data.length + 40)
      const dec = await SEA.decrypt(enc, pair)
      assert.ok(dec instanceof Uint8Array)
      assert.deepEqual(dec, data)
      done()
    })()
  })

  test("encrypt and decrypt bytes callback", (t, done) => {
    SEA.pair((pair: UserPair) => {
      SEA.encrypt(new Uint8Array([1, 2, 3]), pair, (enc: Uint8Array | null) => {
        SEA.decrypt(enc, pair, (dec: unknown) => {
          assert.deepEqual(dec, new Uint8Array([1, 2, 3]))
          done()
        })
      })
    })
  })

  test("encrypt and decrypt empty bytes", (t, done) => {
    ;(async (): Promise<void> => {
      const pair: UserPair = await SEA.pair()
      const enc = await SEA.encrypt(new Uint8Array(0), pair)
      assert.equal(enc?.length, 40)
      const dec = await SEA.decrypt(enc, pair)
      assert.deepEqual(dec, new Uint8Array(0))
      done()
    })()
  })

  test("encrypt and decrypt bytes with wrong key", (t, done) => {
    ;(async (): Promise<void> => {
      const alice: UserPair = await SEA.pair()
      const bob: UserPair = await SEA.pair()
      const enc = await SEA.encrypt(new Uint8Array([1, 2, 3]), alice)
      assert.equal(await SEA.decrypt(enc, bob), null)
      assert.equal(await SEA.decrypt(enc?.subarray(0, 30) ?? null, alice), null)
      done()
    })()
  })

  test("sign and verify string await", (t, done) => {
    ;(async (): Promise<void> => {
      const pair: UserPair = await SEA.pair()
      const signed = await SEA.sign("hello self", pair)
      assert.notEqual(signed, null)
      const verified = await SEA.verify(signed!, pair)
      assert.equal(verified, "hello self")
      done()
    })()
  })

  test("sign and verify with wrong key", (t, done) => {
    ;(async (): Promise<void> => {
      const alice: UserPair = await SEA.pair()
      const bob: UserPair = await SEA.pair()
      const signed = await SEA.sign("signed by alice", alice)
      const verified = await SEA.verify(signed!, bob)
      assert.equal(verified, null)
      done()
    })()
  })

  test("sign and verify string callback", (t, done) => {
    SEA.pair((pair: UserPair) => {
      SEA.sign("hello self", pair, (signed: SignedData | null) => {
        SEA.verify(signed!, pair, (verified: unknown) => {
          assert.equal(verified, "hello self")
          done()
        })
      })
    })
  })

  test("sign and verify object await", (t, done) => {
    ;(async (): Promise<void> => {
      const pair: UserPair = await SEA.pair()
      const signed = await SEA.sign({test: "hello self"}, pair)
      const verified = await SEA.verify(signed!, pair)
      assert.deepEqual(verified, {test: "hello self"})
      done()
    })()
  })

  test("sign and verify object callback", (t, done) => {
    SEA.pair((pair: UserPair) => {
      SEA.sign({test: "hello self"}, pair, (signed: SignedData | null) => {
        SEA.verify(signed!, pair, (verified: unknown) => {
          assert.deepEqual(verified, {test: "hello self"})
          done()
        })
      })
    })
  })

  test("work with salt encrypt string callback", (t, done) => {
    SEA.work("hello", "salt", work => {
      SEA.encrypt("hello work", work, (enc: EncryptedData | null) => {
        SEA.decrypt(enc, work, (dec: unknown) => {
          assert.equal(dec, "hello work")
          done()
        })
      })
    })
  })

  test("work with salt encrypt string await", (t, done) => {
    ;(async (): Promise<void> => {
      const work = await SEA.work("hello", "salt")
      const enc = await SEA.encrypt("hello work", work)
      const dec = await SEA.decrypt(enc!, work)
      assert.equal(dec, "hello work")
      done()
    })()
  })

  test("work with salt encrypt object callback", (t, done) => {
    SEA.work("hello", "salt", work => {
      SEA.encrypt({test: "hello work"}, work, (enc: EncryptedData | null) => {
        SEA.decrypt(enc, work, (dec: unknown) => {
          assert.deepEqual(dec, {test: "hello work"})
          done()
        })
      })
    })
  })

  test("work with salt encrypt object await", (t, done) => {
    ;(async (): Promise<void> => {
      const work = await SEA.work("hello", "salt")
      const enc = await SEA.encrypt({test: "hello work"}, work)
      const dec = await SEA.decrypt(enc!, work)
      assert.deepEqual(dec, {test: "hello work"})
      done()
    })()
  })

  test("work no salt encrypt string callback", (t, done) => {
    SEA.work("hello", work => {
      SEA.encrypt("hello work", work, (enc: EncryptedData | null) => {
        SEA.decrypt(enc, work, (dec: unknown) => {
          assert.equal(dec, "hello work")
          done()
        })
      })
    })
  })

  test("work no salt encrypt string await", (t, done) => {
    ;(async (): Promise<void> => {
      const work = await SEA.work("hello")
      const enc = await SEA.encrypt("hello work", work)
      const dec = await SEA.decrypt(enc!, work)
      assert.equal(dec, "hello work")
      done()
    })()
  })

  test("work no salt encrypt object callback", (t, done) => {
    SEA.work("hello", work => {
      SEA.encrypt({test: "hello work"}, work, (enc: EncryptedData | null) => {
        SEA.decrypt(enc, work, (dec: unknown) => {
          assert.deepEqual(dec, {test: "hello work"})
          done()
        })
      })
    })
  })

  test("work no salt encrypt object await", (t, done) => {
    ;(async (): Promise<void> => {
      const work = await SEA.work("hello")
      const enc = await SEA.encrypt({test: "hello work"}, work)
      const dec = await SEA.decrypt(enc!, work)
      assert.deepEqual(dec, {test: "hello work"})
      done()
    })()
  })

  test("secret string callback", (t, done) => {
    SEA.pair((alice: UserPair) => {
      SEA.pair((bob: UserPair) => {
        SEA.secret(bob, alice, to => {
          SEA.encrypt("shared data", to, (enc: EncryptedData | null) => {
            SEA.secret(alice, bob, from => {
              SEA.decrypt(enc, from, (dec: unknown) => {
                assert.equal(dec, "shared data")
                done()
              })
            })
          })
        })
      })
    })
  })

  test("secret string await", (t, done) => {
    ;(async (): Promise<void> => {
      const alice: UserPair = await SEA.pair()
      const bob: UserPair = await SEA.pair()
      const to = await SEA.secret(bob, alice)
      const enc = await SEA.encrypt("shared data", to)
      const from = await SEA.secret(alice, bob)
      const dec = await SEA.decrypt(enc!, from)
      assert.equal(dec, "shared data")
      done()
    })()
  })

  test("secret object callback", (t, done) => {
    SEA.pair((alice: UserPair) => {
      SEA.pair((bob: UserPair) => {
        SEA.secret(bob, alice, to => {
          SEA.encrypt(
            {test: "shared data"},
            to,
            (enc: EncryptedData | null) => {
              SEA.secret(alice, bob, from => {
                SEA.decrypt(enc, from, (dec: unknown) => {
                  assert.deepEqual(dec, {test: "shared data"})
                  done()
                })
              })
            },
          )
        })
      })
    })
  })

  test("secret object await", (t, done) => {
    ;(async (): Promise<void> => {
      const alice: UserPair = await SEA.pair()
      const bob: UserPair = await SEA.pair()
      const to = await SEA.secret(bob, alice)
      const enc = await SEA.encrypt({test: "shared data"}, to)
      const from = await SEA.secret(alice, bob)
      const dec = await SEA.decrypt(enc!, from)
      assert.deepEqual(dec, {test: "shared data"})
      done()
    })()
  })

  test("verify with an invalid public key", async () => {
    const signed = await SEA.sign("hello", await SEA.pair())
    assert.equal(await SEA.verify(signed!, {pub: "not a key"}), null)
  })

  test("verify a malformed signature", async () => {
    const pair = await SEA.pair()
    const signed = await SEA.sign("hello", pair)
    assert.equal(
      await SEA.verify({...signed!, s: "not a signature"}, pair),
      null,
    )
  })

  test("verifyTimestamp with an invalid public key", async () => {
    assert.equal(await SEA.verifyTimestamp(1, "AAAA", "not a key"), false)
  })

  describe("fingerprint", () => {
    const node: GraphNode = {
      _: {"#": "soul", ">": {title: 10, image: 10}},
      title: "Title",
      image: "data",
    }

    test("doesn't depend on property order or signatures", async () => {
      const reordered: GraphNode = {
        _: {"#": "soul", ">": {image: 10, title: 10}, s: {title: "sig"}},
        image: "data",
        title: "Title",
      }
      assert.equal(
        await SEA.fingerprint(reordered),
        await SEA.fingerprint(node),
      )
    })

    test("changes with a state or value, and only uses selected properties", async () => {
      const whole = await SEA.fingerprint(node)
      const newer: GraphNode = {
        ...node,
        _: {"#": "soul", ">": {title: 11, image: 10}},
      }
      assert.notEqual(await SEA.fingerprint(newer), whole)
      assert.notEqual(await SEA.fingerprint({...node, title: "Other"}), whole)
      assert.equal(
        await SEA.fingerprint(node, {".": "image"}),
        await SEA.fingerprint(newer, {".": "image"}),
      )
    })

    test("callback", (t, done) => {
      SEA.fingerprint(node, {"#": "soul"}, fingerprint => {
        assert.equal(typeof fingerprint, "string")
        done()
      })
    })
  })
})
