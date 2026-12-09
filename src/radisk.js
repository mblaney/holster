import Radix from "./radix.js"
import * as utils from "./utils.js"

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
const blobRoot = value => {
  const soul = utils.rel.is(value instanceof Array ? value[0] : value)
  return soul && soul[0] === "&" ? soul.slice(1) : null
}

// Radisk provides access to a radix tree that is stored in the provided
// opt.store interface
const Radisk = opt => {
  var u

  // Multi-file cache for all parsed radix trees, and when each was last used.
  const cache = new Map()
  const cacheUsed = new Map()
  const useCache = (file, disk) => {
    if (disk) cache.set(file, disk)
    cacheUsed.set(file, Date.now())
    return cache.get(file)
  }
  // File listing cache to avoid repeated directory scans
  let fileListCache = null
  let fileListCacheTime = 0
  const FILE_LIST_CACHE_TTL = 10000 // 10 seconds
  // Pending reads queue to avoid duplicate reads for the same key
  const pendingReads = new Map()

  if (!opt) opt = {}
  if (!opt.log) opt.log = console.log
  if (!opt.batch) opt.batch = 10000 // Most writes to batch before flushing
  if (!opt.write) opt.write = 1 // Wait time before write in milliseconds
  if (!opt.size) opt.size = 1024 * 1024 // File size on disk, default 1MB
  if (typeof opt.cache === "undefined") opt.cache = true // Used in tests

  if (!opt.store) {
    opt.log(
      "Radisk needs `store` interface with `{get: fn, put: fn, list: fn}`",
    )
    return
  }
  if (!opt.store.get) {
    opt.log("Radisk needs `store.get` interface with `(file, cb)`")
    return
  }
  if (!opt.store.put) {
    opt.log("Radisk needs `store.put` interface with `(file, data, cb)`")
    return
  }
  if (!opt.store.list) {
    opt.log("Radisk needs a streaming `store.list` interface with `(cb)`")
    return
  }

  // Any and all storage adapters should:
  // 1. Because writing to disk takes time, we should batch data to disk.
  //    This improves performance, and reduces potential disk corruption.
  // 2. If a batch exceeds a certain number of writes, we should immediately
  //    write to disk when physically possible. This caps total performance,
  //    but reduces potential loss.
  const radisk = (key, value, cb) => {
    key = "" + key

    // If no value is provided then the second parameter is the callback
    // function. Read value from memory or disk and call callback with it.
    if (typeof value === "function") {
      cb = value
      value = radisk.batch(key)
      if (typeof value !== "undefined") {
        return cb(u, value)
      }

      if (radisk.thrash.at) {
        value = radisk.thrash.at(key)
        if (typeof value !== "undefined") {
          return cb(u, value)
        }
      }

      if (pendingReads.has(key)) {
        pendingReads.get(key).push(cb)
        return
      }

      pendingReads.set(key, [cb])
      // If radisk.read genuinely hangs (fd leak, stuck I/O), recover
      // callbacks as a cache miss so callers can fall through to the wire path.
      // 30s is long enough to distinguish a hang from a slow-but-healthy read.
      const timeout = setTimeout(() => {
        const callbacks = pendingReads.get(key)
        if (!callbacks) return
        opt.log(`radisk read hang detected for key: ${key}`)
        pendingReads.delete(key)
        callbacks.forEach(callback => callback(null, null))
      }, 30000)
      return radisk.read(key, (err, result) => {
        clearTimeout(timeout)
        const callbacks = pendingReads.get(key) || []
        pendingReads.delete(key)
        callbacks.forEach(callback => callback(err, result))
      })
    }

    // Otherwise store the value provided.
    radisk.batch(key, value)
    if (cb) {
      radisk.batch.acks.push(cb)
    }
    // Don't wait if we have batched too many.
    if (++radisk.batch.ed >= opt.batch) {
      return radisk.thrash()
    }

    // Otherwise wait for more updates before writing. The timer isn't reset by
    // later writes, so a steady stream of them can't hold the batch back.
    if (radisk.batch.timeout) return

    radisk.batch.timeout = setTimeout(radisk.thrash, opt.write)
  }

  radisk.batch = Radix()
  radisk.batch.acks = []
  radisk.batch.ed = 0

  radisk.thrash = () => {
    if (radisk.thrash.ing) {
      return (radisk.thrash.more = true)
    }

    clearTimeout(radisk.batch.timeout)
    radisk.thrash.more = false
    radisk.thrash.ing = true
    var batch = (radisk.thrash.at = radisk.batch)
    radisk.batch = null
    radisk.batch = Radix()
    radisk.batch.acks = []
    radisk.batch.ed = 0
    radisk.save(batch, err => {
      if (err) opt.log(err)
      batch.acks.forEach(cb => cb(err))
      radisk.thrash.at = null
      radisk.thrash.ing = false
      if (radisk.thrash.more) radisk.thrash()
    })
  }

  // 1. Find the first radix item in memory
  // 2. Use that as the starting index in the directory of files
  // 3. Find the first file that is lexically larger than it
  // 4. Read the previous file into memory
  // 5. Scan through in memory radix for all values lexically less than limit
  // 6. Merge and write all of those to the in-memory file and back to disk
  radisk.save = (rad, cb) => {
    const save = {
      find: (tree, key) => {
        // This is false for any key until save.start is set to an initial key.
        if (key < save.start) return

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
        const files = []
        opt.store.list(file => {
          if (file) {
            files.push(file)
            return
          }
          files.sort()
          save.lex(files)
        })
        return true
      },
      lex: files => {
        // save.start can be set to undefined by a previous call to
        // save.mix, so don't continue in this case.
        if (!save.start) return

        let candidate = null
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
        save.mix(candidate || "!", save.start, u)
      },
      // Writes a key from the batch into a file's tree. A rel to a blob that's
      // added or replaced is reported to opt.ref, with the owner of the node
      // it's in, which is the only place that sees the old and new values.
      put: (disk, key, value) => {
        const before = blobRoot(disk(key, value))
        const after = blobRoot(value)
        if (!opt.ref || before === after) return

        const soul = key.slice(0, key.indexOf(enq))
        const pubKey = soul + enq + utils.userPublicKey
        const pub = rad(pubKey) ?? disk(pubKey)
        const owner = (pub instanceof Array ? pub[0] : pub) || ""
        if (before) opt.ref(before, owner, -1)
        if (after) opt.ref(after, owner, 1)
      },
      mix: (file, start, end) => {
        save.start = u
        // Use cache if available, otherwise parse from disk
        if (cache.has(file)) {
          const disk = useCache(file)
          Radix.map(rad, (value, key) => {
            if (key < start) return

            // A key equal to the next file's name belongs in that file, as
            // radisk.read and radisk.write's splits both expect.
            if (end && end <= key) {
              // Found where the next file segment starts - stop here (the
              // non-undefined return is what actually stops Radix.map's
              // own iteration). Without it, the scan kept going through
              // every remaining entry in the whole batch, each one
              // overwriting save.start in turn, so save.next's own resume
              // point ended up as the LAST key in the batch rather than
              // the very next one - silently skipping every entry in
              // between as "already processed" when none of them ever
              // were.
              save.start = key
              return true
            }

            save.put(disk, key, value)
          })
          radisk.write(file, disk, save.next)
        } else {
          radisk.parse(file, (err, disk) => {
            if (err) return cb(err)

            Radix.map(rad, (value, key) => {
              if (key < start) return

              if (end && end <= key) {
                save.start = key
                return true
              }

              save.put(disk, key, value)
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
            if (opt.cache) useCache(file, disk)
            radisk.write(file, disk, save.next)
          })
        }
      },
      next: err => {
        if (err) return cb(err)

        if (save.start) return Radix.map(rad, save.find)

        cb(err)
      },
    }
    Radix.map(rad, save.find)
  }

  radisk.write = (file, rad, cb) => {
    // A split produces two independent opt.store.put calls - this file's
    // own (truncated) remainder below, and the recursive call for the
    // split-off sub-file. pending starts at 1 for this file's own write,
    // and is bumped to 2 the moment a split is decided, so cb only fires
    // once both halves are actually durable - calling it as soon as
    // whichever one finishes first (the previous behavior) let a caller
    // continue - including resolving the original put()'s own callback -
    // before the other half's data had actually been written.
    let pending = 1
    let firstErr = null
    const settle = err => {
      if (err && !firstErr) firstErr = err
      if (--pending > 0) return
      cb(firstErr)
    }
    const write = {
      text: "",
      limit: "",
      done: false,
      count: 0,
      halfKey: "", // soul ID at the ~opt.size/2 mark for a balanced split
      halfOffset: 0, // write.text.length before that entry
      soul: null, // the previous entry's soul
      each: (value, key, k, pre) => {
        // each is called for all keys, but stop adding to write.text when
        // write.slice is called, then the current contents of write.text
        // will be written to file.
        if (write.done) return

        write.count++
        // Radix.map's key only includes k for entries that have a value.
        const fullKey = typeof value === "undefined" ? key + k : key
        value = typeof value === "undefined" ? "" : "=" + Radisk.encode(value)
        const enc = depth(pre.length) + "#" + Radisk.encode(k) + value + "\n"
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
        // halves near opt.size/2 rather than leaving the file always full.
        if (
          !write.halfKey &&
          write.count > 1 &&
          write.text.length > opt.size / 2 &&
          validBoundary
        ) {
          write.halfKey = soul
          write.halfOffset = write.text.length
        }

        if (
          write.count > 1 &&
          write.text.length + enc.length > opt.size &&
          validBoundary
        ) {
          write.limit = write.halfKey || soul
          // Cannot split if the key is the same as the current file name.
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
            return
          }
        }

        write.text += enc
      },
      slice: (value, key) => {
        if (key < write.limit) return

        write.sub(key, value)
      },
    }
    Radix.map(rad, write.each, true)
    // There is always accumulated write.text to store once write.each has
    // finished.
    opt.store.put(file, write.text, err => {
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
    // Only the soul of the key is compared to filenames (see radisk.write).
    const end = key.indexOf(enq)
    const soul = end === -1 ? key : key.substring(0, end)

    // Binary search for largest filename <= soul in a sorted array.
    const findFile = files => {
      let lo = 0,
        hi = files.length - 1,
        result = null
      while (lo <= hi) {
        const mid = (lo + hi) >> 1
        if (files[mid] <= soul) {
          result = files[mid]
          lo = mid + 1
        } else {
          hi = mid - 1
        }
      }
      return result
    }

    const read = file => {
      if (!file) {
        cb("no file found", u)
        return
      }
      if (opt.cache && cache.has(file)) {
        return cb(u, useCache(file)(key))
      }
      radisk.parse(file, (err, disk) => {
        if (err) opt.log(err)
        // Never overwrite an existing cache entry from a plain read - it
        // can't tell whether it raced ahead of a concurrent write (started
        // before that write, but resolving after the write already
        // installed its own authoritative, freshly-merged entry - see
        // save.mix's own matching change). Only populate the cache when
        // nothing beat this read to it.
        if (disk && opt.cache && !cache.has(file)) useCache(file, disk)
        cb(err, disk ? disk(key) : u)
      })
    }

    const now = Date.now()
    if (
      opt.cache &&
      fileListCache &&
      now - fileListCacheTime < FILE_LIST_CACHE_TTL
    ) {
      read(findFile(fileListCache, soul))
    } else {
      const files = []
      opt.store.list(file => {
        if (file) {
          files.push(file)
          return
        }
        files.sort()
        if (opt.cache) {
          fileListCache = files
          fileListCacheTime = now
        }
        read(findFile(files, soul))
      })
    }
  }

  // Let us start by assuming we are the only process that is
  // changing the directory or bucket. Not because we do not want
  // to be multi-process/machine, but because we want to experiment
  // with how much performance and scale we can get out of only one.
  // Then we can work on the harder problem of being multi-process.
  radisk.parse = (file, cb) => {
    const parse = {
      disk: Radix(),
      read: (err, data) => {
        if (err) return cb(err)

        if (!data) return cb(u, parse.disk)

        // The file is the radix tree written out in order, each key with its
        // depth, so the tree is rebuilt by adding each key to its parent
        // rather than inserting full keys from the top. nodes holds the
        // current node at each depth.
        const root = parse.disk()
        const nodes = []
        // Work though data by splitting into 3 values. The first value says
        // if the second value is one of: the radix level for a key, the key
        // iteself, or a value. The third is the rest of the data to work with.
        let tmp = parse.split(data)
        while (tmp) {
          let node
          let i = tmp[1]
          tmp = parse.split(tmp[2]) || ""
          if (tmp[0] === "#") {
            const parent = i === 0 ? root : nodes[i - 1]
            if (parent) {
              const tree =
                i === 0 ? root : parent[group] || (parent[group] = Radix.tree())
              node = Object.hasOwn(tree, tmp[1])
                ? tree[tmp[1]]
                : (tree[tmp[1]] = {})
              nodes[i] = node
              nodes.length = i + 1
            }
          }
          tmp = parse.split(tmp[2]) || ""
          if (tmp[0] === "\n") continue

          if (tmp[0] === "=" && node) node[record] = tmp[1]
          tmp = parse.split(tmp[2])
        }
        cb(u, parse.disk)
      },
      split: data => {
        if (!data) return

        const i = data.indexOf(unit)
        if (i === -1) return

        const a = data.slice(0, i)
        let o = {key: a === "#"}
        return [a, Radisk.decode(data.slice(i), o), data.slice(i + o.i)]
      },
    }
    opt.store.get(file, parse.read)
  }

  // Drops parsed files kept in memory, for wire.js to free memory. With
  // before, files not used since then are dropped, otherwise the half used
  // longest ago.
  radisk.trimCache = before => {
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

  return radisk
}

// Encoded radix depths, which start every line of a file.
const depths = []
const depth = n => depths[n] || (depths[n] = Radisk.encode(n))

Radisk.encode = data => {
  // A key should be passed in as a string to encode, a value can optionally be
  // an array of 2-3 items: [value, state] or [value, state, signature].
  let state = ""
  let sig = ""
  if (data instanceof Array && (data.length === 2 || data.length === 3)) {
    state = etx + data[1]
    if (data.length === 3 && data[2]) {
      sig = etx + data[2]
    }
    data = data[0]
  }

  if (typeof data === "string") {
    // One more unit separator at the start for each one in the string.
    let text = unit
    for (let i = data.indexOf(unit); i !== -1; i = data.indexOf(unit, i + 1)) {
      text += unit
    }
    return text + '"' + data + state + sig + unit
  }

  const rel = utils.rel.is(data)
  if (rel) return unit + "#" + rel + state + sig + unit

  if (utils.num.is(data)) return unit + "+" + (data || 0) + state + sig + unit

  if (data === true) return unit + "+" + state + sig + unit

  if (data === false) return unit + "-" + state + sig + unit

  if (data === null) return unit + " " + state + sig + unit
}

Radisk.decode = (data, obj) => {
  if (data[0] !== unit) return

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
  let parts = obj && obj.key ? [text] : text.split(etx)
  let sig =
    parts.length > 2 && Number.isNaN(Number(parts[parts.length - 1]))
      ? parts.pop()
      : undefined
  let state = parts.length > 1 ? parts.pop() : undefined
  let value = parts.join(etx)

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
    state = parseFloat(state)
    // If state was found then return an array with [value, state] or [value, state, sig]
    if (sig) {
      if (previous === '"') return [value, state, sig]

      if (previous === "#") return [utils.rel.ify(value), state, sig]

      if (previous === "+") {
        if (value.length === 0) return [true, state, sig]

        return [parseFloat(value), state, sig]
      }

      if (previous === "-") return [false, state, sig]

      if (previous === " ") return [null, state, sig]
    } else {
      if (previous === '"') return [value, state]

      if (previous === "#") return [utils.rel.ify(value), state]

      if (previous === "+") {
        if (value.length === 0) return [true, state]

        return [parseFloat(value), state]
      }

      if (previous === "-") return [false, state]

      if (previous === " ") return [null, state]
    }
  }
}

export default Radisk
