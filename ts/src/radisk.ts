/**
 * Radisk - Persistent radix tree storage
 * Provides disk-backed radix tree with caching and batching
 */

import Radix from "./radix.ts"
import type {RadixFunction} from "./schemas.ts"
import * as utils from "./utils.ts"
import type {
  EncodedValue,
  RadiskOptions,
  GraphValue,
  Relation,
} from "./schemas.ts"

// ASCII character for end of text
const etx = String.fromCharCode(3)
// ASCII character for enquiry
const enq = String.fromCharCode(5)
// ASCII character for unit separator
const unit = String.fromCharCode(31)
// ASCII characters for group and record separators, used in radix trees.
const group = String.fromCharCode(29)
const record = String.fromCharCode(30)

// Returns the root of the blob a stored value is a rel to, or null. A value
// can be stored with its state and signature, as [value, state, sig].
const blobRoot = (value: unknown): string | null => {
  const soul = utils.rel.is(
    (value instanceof Array ? value[0] : value) as GraphValue,
  )
  return soul && soul[0] === "&" ? soul.slice(1) : null
}

export interface RadiskInterface extends RadixFunction {
  // Override call signature to support both get (with callback) and put (with value and optional callback)
  // Accepts GraphValue (raw values) OR EncodedValue (tuples) - see src/radisk.js and tests
  (
    key?: string,
    value?:
      | GraphValue
      | EncodedValue
      | ((
          err?: string | null,
          value?: EncodedValue | Record<string, EncodedValue>,
        ) => void),
    cb?: (err?: string | null) => void,
  ): void

  batch: RadixFunction & {
    acks: Array<(err?: string | null) => void>
    ed: number
    timeout?: NodeJS.Timeout
  }
  thrash: {
    (): void
    at?: RadixFunction
    ing?: boolean
    more?: boolean
  }
  save: (rad: RadixFunction, cb: (err?: string | null) => void) => void
  trimCache: (before?: number) => void
  write: (
    file: string,
    rad: RadixFunction,
    cb: (err?: string | null) => void,
  ) => void
  read: (
    key: string,
    cb: (
      err?: string | null,
      value?: EncodedValue | Record<string, EncodedValue>,
    ) => void,
  ) => void
  parse: (
    file: string,
    cb: (err?: string | null, disk?: RadixFunction) => void,
  ) => void
}

/**
 * Create a Radisk instance with persistent storage
 */
const Radisk = (opt: RadiskOptions) => {
  // Multi-file cache for all parsed radix trees, and when each was last used.
  const cache = new Map<string, RadixFunction>()
  const cacheUsed = new Map<string, number>()
  const useCache = (file: string, disk?: RadixFunction): RadixFunction => {
    if (disk) cache.set(file, disk)
    cacheUsed.set(file, Date.now())
    return cache.get(file)!
  }
  let fileListCache: string[] | null = null
  let fileListCacheTime = 0
  const FILE_LIST_CACHE_TTL = 10000

  const pendingReads = new Map<
    string,
    Array<
      (
        err?: string | null,
        result?: EncodedValue | Record<string, EncodedValue>,
      ) => void
    >
  >()

  const options = {
    log: opt.log || console.log,
    batch: opt.batch || 10000,
    write: opt.write || 1,
    size: opt.size || 1024 * 1024,
    cache: opt.cache !== undefined ? opt.cache : true,
    store: opt.store,
    ref: opt.ref,
  }

  if (!options.store) {
    throw new Error(
      "Radisk needs `store` interface with `{get: fn, put: fn, list: fn}`",
    )
  }
  if (!options.store.get) {
    throw new Error("Radisk needs `store.get` interface with `(file, cb)`")
  }
  if (!options.store.put) {
    throw new Error(
      "Radisk needs `store.put` interface with `(file, data, cb)`",
    )
  }
  if (!options.store.list) {
    throw new Error(
      "Radisk needs a streaming `store.list` interface with `(cb)`",
    )
  }

  // After validation, store is guaranteed to be defined
  const store = options.store

  const radisk = ((
    key?: string,
    value?:
      | GraphValue
      | EncodedValue
      | ((
          err?: string | null,
          value?: EncodedValue | Record<string, EncodedValue>,
        ) => void),
    cb?: (err?: string | null) => void,
  ) => {
    if (typeof key !== "string") return undefined

    if (typeof value === "function") {
      const callback = value
      const batchValue = radisk.batch(key)
      if (typeof batchValue !== "undefined") {
        return callback(undefined, batchValue as EncodedValue)
      }

      if (radisk.thrash.at) {
        const thrashValue = radisk.thrash.at(key)
        if (typeof thrashValue !== "undefined") {
          return callback(undefined, thrashValue as EncodedValue)
        }
      }

      if (pendingReads.has(key)) {
        pendingReads.get(key)!.push(callback)
        return
      }

      pendingReads.set(key, [callback])
      const timeout = setTimeout(() => {
        const callbacks = pendingReads.get(key)
        if (!callbacks) return
        options.log(`radisk read hang detected for key: ${key}`)
        pendingReads.delete(key)
        callbacks.forEach(cb => cb(null, null as unknown as undefined))
      }, 30000)
      return radisk.read(key, (err, result) => {
        clearTimeout(timeout)
        const callbacks = pendingReads.get(key) || []
        pendingReads.delete(key)
        callbacks.forEach(callback => callback(err, result))
      })
    }

    radisk.batch(key, value as EncodedValue)
    if (cb) {
      radisk.batch.acks.push(cb)
    }
    if (++radisk.batch.ed >= options.batch) {
      return radisk.thrash()
    }

    // The timer isn't reset by later writes, so a steady stream of them can't
    // hold the batch back.
    if (radisk.batch.timeout) return undefined

    radisk.batch.timeout = setTimeout(radisk.thrash, options.write)
    return undefined
  }) as unknown as RadiskInterface

  radisk.batch = Radix() as RadiskInterface["batch"]
  radisk.batch.acks = []
  radisk.batch.ed = 0

  radisk.thrash = (() => {
    if (radisk.thrash.ing) {
      radisk.thrash.more = true
      return
    }

    clearTimeout(radisk.batch.timeout)
    radisk.thrash.more = false
    radisk.thrash.ing = true
    const batch = (radisk.thrash.at = radisk.batch)
    radisk.batch = Radix() as RadiskInterface["batch"]
    radisk.batch.acks = []
    radisk.batch.ed = 0
    radisk.save(batch, err => {
      if (err) options.log(err)
      batch.acks.forEach(cb => cb(err))
      radisk.thrash.at = undefined
      radisk.thrash.ing = false
      if (radisk.thrash.more) radisk.thrash()
    })
  }) as RadiskInterface["thrash"]

  radisk.save = (rad, cb) => {
    const save = {
      find: (_tree: unknown, key: string): boolean | undefined => {
        if (key < (save.start || "")) return undefined
        save.start = key
        // store.list's own streamed order isn't guaranteed to be sorted -
        // fs.readdir in particular makes no such promise, unlike
        // radisk.read's own file lookup, which already sorts before
        // searching. Collect the full list and sort it first, rather
        // than scanning the raw stream as it arrives, since save.lex's
        // own boundary search below only works correctly over genuinely
        // sorted input - fed an unsorted stream, it can match the wrong
        // file, or stop tracking new candidates the moment the stream
        // stops looking monotonic, silently losing track of files that
        // arrive afterward.
        const files: string[] = []
        store.list(file => {
          if (file) {
            files.push(file)
            return
          }
          files.sort()
          save.lex(files)
        })
        return true
      },
      lex: (files: string[]): void => {
        // save.start can be set to undefined by a previous call to
        // save.mix, so don't continue in this case.
        if (!save.start) return

        let candidate: string | null = null
        for (const file of files) {
          if (file > save.start) {
            // ! is used as the first file name as it's the first
            // printable character, so always matches as lexically less
            // than any node.
            save.mix(candidate || "!", save.start, file)
            return
          }
          candidate = file
        }
        save.mix(candidate || "!", save.start, undefined)
      },
      // Writes a key from the batch into a file's tree. A rel to a blob that's
      // added or replaced is reported to opt.ref, with the owner of the node
      // it's in, which is the only place that sees the old and new values.
      put: (disk: RadixFunction, key: string, value: unknown): void => {
        const before = blobRoot(disk(key, value as EncodedValue))
        const after = blobRoot(value)
        if (!options.ref || before === after) return

        const soul = key.slice(0, key.indexOf(enq))
        const pubKey = soul + enq + utils.userPublicKey
        const pub = rad(pubKey) ?? disk(pubKey)
        const owner = ((pub instanceof Array ? pub[0] : pub) as string) || ""
        if (before) options.ref(before, owner, -1)
        if (after) options.ref(after, owner, 1)
      },
      mix: (file: string, start: string, end?: string): void => {
        save.start = undefined
        if (cache.has(file)) {
          const disk = useCache(file)
          Radix.map(rad, (value, key) => {
            if (key < start) return undefined
            // A key equal to the next file's name belongs in that file, as
            // radisk.read and radisk.write's splits both expect.
            if (end && end <= key) {
              save.start = key
              return true
            }
            save.put(disk, key, value)
            return undefined
          })
          radisk.write(file, disk, save.next)
        } else {
          radisk.parse(file, (err, disk) => {
            if (err) return cb(err)
            Radix.map(rad, (value, key) => {
              if (key < start) return undefined
              if (end && end <= key) {
                save.start = key
                return true
              }
              save.put(disk!, key, value)
              return undefined
            })
            // Populate the cache with this merge synchronously, before the
            // async store.put below even starts - a write's own merged
            // result is always authoritative (it's this batch's actual
            // content), unlike a plain read's parse, which can't tell
            // whether it raced ahead of a write. Closes the window where a
            // concurrent read's own parse-from-disk (started before this
            // write, resolving after it) would otherwise be free to
            // populate the cache with stale, pre-write data - see
            // radisk.read's own matching change below.
            if (options.cache) useCache(file, disk!)
            radisk.write(file, disk!, save.next)
          })
        }
      },
      next: (err?: string | null): void => {
        if (err) return cb(err)
        if (save.start) {
          Radix.map(rad, save.find)
          return
        }
        cb(err)
      },
      start: undefined as string | undefined,
    }
    Radix.map(rad, save.find)
  }

  radisk.write = (file, rad, cb) => {
    // A split produces two independent store.put calls - this file's own
    // (truncated) remainder below, and the recursive call for the
    // split-off sub-file. pending starts at 1 for this file's own write,
    // and is bumped to 2 the moment a split is decided, so cb only fires
    // once both halves are actually durable - calling it as soon as
    // whichever one finishes first (the previous behavior) let a caller
    // continue - including resolving the original put()'s own callback -
    // before the other half's data had actually been written.
    let pending = 1
    let firstErr: string | null = null
    const settle = (err?: string | null): void => {
      if (err && !firstErr) firstErr = err
      if (--pending > 0) return
      cb(firstErr)
    }
    const write = {
      text: "",
      limit: "",
      done: false,
      count: 0,
      sub: undefined as RadixFunction | undefined,
      halfKey: "", // soul ID at the ~options.size/2 mark for a balanced split
      halfOffset: 0, // write.text.length before that entry
      soul: null as string | null, // the previous entry's soul
      each: (
        value: EncodedValue,
        key: string,
        k: string,
        pre: string[],
      ): void | boolean => {
        if (write.done) return
        write.count++
        // Radix.map's key only includes k for entries that have a value.
        const fullKey = typeof value === "undefined" ? key + k : key
        const valueStr =
          typeof value === "undefined" ? "" : "=" + Radisk.encode(value)
        const enc = depth(pre.length) + "#" + Radisk.encode(k) + valueStr + "\n"
        // A file can only be split where one soul ends and the next begins,
        // so a soul's properties all stay in the same file. That's found by
        // comparing souls rather than radix depth, since souls that share a
        // prefix, such as item1 and item2, start deep in the tree and would
        // otherwise never be split.
        const soulEnd = fullKey.indexOf(enq)
        const soul = soulEnd === -1 ? fullKey : fullKey.substring(0, soulEnd)
        const validBoundary = soul !== write.soul
        write.soul = soul

        // Record the first valid split boundary past the halfway mark so a
        // full overflow can split here instead of at the tail, keeping both
        // halves near options.size/2 rather than leaving the file always full.
        if (
          !write.halfKey &&
          write.count > 1 &&
          write.text.length > options.size / 2 &&
          validBoundary
        ) {
          write.halfKey = soul
          write.halfOffset = write.text.length
        }

        if (
          write.count > 1 &&
          write.text.length + enc.length > options.size &&
          validBoundary
        ) {
          write.limit = write.halfKey || soul
          if (write.limit !== file) {
            // Truncate to the balanced split point — text after halfOffset is
            // handled by the write.slice call below, which reads from rad.
            if (write.halfKey) {
              write.text = write.text.substring(0, write.halfOffset)
            }
            write.done = true
            write.sub = Radix()
            Radix.map(rad, write.slice)
            pending++
            radisk.write(write.limit, write.sub, settle)
            return undefined
          }
        }
        write.text += enc
      },
      slice: (value: EncodedValue, key: string): void => {
        if (key < write.limit) return
        write.sub!(key, value)
      },
    }
    Radix.map(rad, write.each, true)
    store.put(file, write.text, err => {
      // If a split occurred the cached radix tree still contains entries that
      // were moved to the sub-file. Invalidate so the next save.mix re-reads
      // from disk rather than re-writing those entries back to this file.
      if (write.done) {
        cache.delete(file)
        fileListCache = null
      }
      settle(err)
    })
  }

  radisk.read = (key, cb) => {
    const endIdx = key.indexOf(enq)
    const soul = endIdx === -1 ? key : key.substring(0, endIdx)

    const findFile = (files: string[]): string | null => {
      let lo = 0,
        hi = files.length - 1,
        result: string | null = null
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        const f = files[mid]!
        if (f <= soul) {
          result = f
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      return result
    }

    const read = (file: string | null): void => {
      if (!file) {
        cb("no file found", undefined)
        return
      }
      if (options.cache && cache.has(file)) {
        return cb(
          undefined,
          useCache(file)(key) as
            | EncodedValue
            | Record<string, EncodedValue>
            | undefined,
        )
      }
      radisk.parse(file, (err, disk) => {
        if (err) options.log(err)
        // Never overwrite an existing cache entry from a plain read - it
        // can't tell whether it raced ahead of a concurrent write (started
        // before that write, but resolving after the write already
        // installed its own authoritative, freshly-merged entry - see
        // save.mix's own matching change). Only populate the cache when
        // nothing beat this read to it.
        if (disk && options.cache && !cache.has(file)) useCache(file, disk)
        cb(
          err,
          disk
            ? (disk(key) as
                | EncodedValue
                | Record<string, EncodedValue>
                | undefined)
            : undefined,
        )
      })
    }

    const now = Date.now()
    if (
      options.cache &&
      fileListCache &&
      now - fileListCacheTime < FILE_LIST_CACHE_TTL
    ) {
      read(findFile(fileListCache))
    } else {
      const files: string[] = []
      store.list((file?: string) => {
        if (file) {
          files.push(file)
          return
        }
        files.sort()
        if (options.cache) {
          fileListCache = files
          fileListCacheTime = now
        }
        read(findFile(files))
      })
    }
  }

  radisk.parse = (file, cb) => {
    const parse = {
      disk: Radix(),
      read: (
        err?: string | null,
        data?: string | EncodedValue | Record<string, unknown>,
      ): void => {
        if (err) return cb(err)
        if (!data) return cb(null, parse.disk)

        // The file is the radix tree written out in order, each key with its
        // depth, so the tree is rebuilt by adding each key to its parent
        // rather than inserting full keys from the top. nodes holds the
        // current node at each depth.
        type Node = Record<string, unknown>
        const root = parse.disk() as unknown as Record<string, Node>
        const nodes: Node[] = []
        let tmp = parse.split(data as string)
        while (tmp) {
          let node: Node | undefined
          const tmpVal = tmp[1]
          const i =
            typeof tmpVal === "number"
              ? tmpVal
              : typeof tmpVal === "string"
                ? parseInt(tmpVal, 10)
                : 0
          tmp = parse.split(tmp[2]) || ("" as never)
          if (tmp[0] === "#") {
            const key = String(tmp[1])
            const parent = i === 0 ? root : nodes[i - 1]
            if (parent) {
              const tree = (
                i === 0 ? root : (parent[group] ??= Radix.tree())
              ) as Record<string, Node>
              node = Object.hasOwn(tree, key) ? tree[key] : (tree[key] = {})
              nodes[i] = node!
              nodes.length = i + 1
            }
          }
          tmp = parse.split(tmp[2]) || ("" as never)
          if (tmp[0] === "\n") continue

          if (tmp[0] === "=" && node) node[record] = tmp[1]
          tmp = parse.split(tmp[2])
        }
        cb(null, parse.disk)
      },
      split: (data: string): [string, unknown, string] | undefined => {
        if (!data) return undefined

        const i = data.indexOf(unit)
        if (i === -1) return undefined

        const a = data.slice(0, i)
        const o: {i?: number; key?: boolean} = {key: a === "#"}
        return [a, Radisk.decode(data.slice(i), o), data.slice(i + o.i!)]
      },
    }
    store.get(file, parse.read)
  }

  // Drops parsed files kept in memory, for wire.ts to free memory. With
  // before, files not used since then are dropped, otherwise the half used
  // longest ago.
  radisk.trimCache = (before?: number) => {
    let remove = [...cacheUsed]
    if (before === undefined) {
      remove.sort((a, b) => a[1] - b[1])
      remove = remove.slice(0, Math.floor(remove.length / 2))
    } else {
      remove = remove.filter(([, time]) => time < before)
    }
    for (const [file] of remove) {
      cache.delete(file)
      cacheUsed.delete(file)
    }
  }

  // TypeScript can't verify all properties are added dynamically, but they are at runtime
  return radisk as unknown as RadiskInterface
}

// Encoded radix depths, which start every line of a file.
const depths: string[] = []
const depth = (n: number): string => depths[n] || (depths[n] = Radisk.encode(n))

/**
 * Encode value for storage
 */
Radisk.encode = (input: EncodedValue | GraphValue): string => {
  let state = ""
  let sig = ""
  let data: GraphValue

  if (Array.isArray(input) && (input.length === 2 || input.length === 3)) {
    // input is EncodedValue - extract the GraphValue and metadata
    state = etx + input[1]
    if (input.length === 3 && input[2]) {
      sig = etx + input[2]
    }
    data = input[0]!
  } else {
    // input is already a GraphValue
    data = input as GraphValue
  }

  if (typeof data === "string") {
    // One more unit separator at the start for each one in the string.
    let text = unit
    for (let i = data.indexOf(unit); i !== -1; i = data.indexOf(unit, i + 1)) {
      text += unit
    }
    return text + '"' + data + state + sig + unit
  }

  const relId = utils.rel.is(data)
  if (relId) return unit + "#" + relId + state + sig + unit

  if (utils.num.is(data)) return unit + "+" + (data || 0) + state + sig + unit

  if (data === true) return unit + "+" + state + sig + unit

  if (data === false) return unit + "-" + state + sig + unit

  if (data === null) return unit + " " + state + sig + unit

  return undefined as never
}

/**
 * Decode value from storage
 */
Radisk.decode = (
  data: string,
  obj?: {i?: number; key?: boolean},
): EncodedValue | GraphValue | Relation | null | undefined => {
  if (data[0] !== unit) return undefined

  // n unit separators come before the type character, and the text ends at
  // the nth unit separator after it.
  let n = 0
  while (data[n] === unit) n++
  const previous = data[n]
  let textEnd = n
  for (let k = 0; k < n && textEnd !== -1; k++) {
    textEnd = data.indexOf(unit, textEnd + 1)
  }
  if (textEnd === -1) textEnd = data.length
  const text = data.slice(n + 1, textEnd)

  if (obj) obj.i = textEnd + 1

  // Keys don't have a state. A value's state and signature are taken from the
  // end, so the value can contain etx. A signature is never a number.
  const parts = obj?.key ? [text] : text.split(etx)
  const sig =
    parts.length > 2 && Number.isNaN(Number(parts[parts.length - 1]))
      ? parts.pop()
      : undefined
  const state = parts.length > 1 ? parts.pop() : undefined
  const value = parts.join(etx)

  if (!state) {
    if (previous === '"') return text

    if (previous === "#") return utils.rel.ify(text)

    if (previous === "+") {
      if (text.length === 0) return true
      return parseFloat(text)
    }

    if (previous === "-") return false

    if (previous === " ") return null
  } else {
    const stateNum = parseFloat(state)
    if (sig) {
      if (previous === '"') return [value, stateNum, sig]

      if (previous === "#") return [utils.rel.ify(value), stateNum, sig]

      if (previous === "+") {
        if (value.length === 0) return [true, stateNum, sig]
        return [parseFloat(value), stateNum, sig]
      }

      if (previous === "-") return [false, stateNum, sig]

      if (previous === " ") return [null, stateNum, sig]
    } else {
      if (previous === '"') return [value, stateNum]

      if (previous === "#") return [utils.rel.ify(value), stateNum]

      if (previous === "+") {
        if (value.length === 0) return [true, stateNum]
        return [parseFloat(value), stateNum]
      }

      if (previous === "-") return [false, stateNum]

      if (previous === " ") return [null, stateNum]
    }
  }
  return undefined
}

export default Radisk
