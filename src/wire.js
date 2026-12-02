import Dup from "./dup.js"
import Get from "./get.js"
import Ham, {trimGraph} from "./ham.js"
import SEA from "./sea.js"
import Store from "./store.js"
import * as utils from "./utils.js"

const isNode = typeof process !== "undefined" && process.versions?.node != null

const wsModule = isNode ? await import("ws") : undefined
const fs = isNode ? await import(/*webpackIgnore: true*/ "node:fs") : undefined
const os = isNode ? await import(/*webpackIgnore: true*/ "node:os") : undefined
const v8 = isNode ? await import(/*webpackIgnore: true*/ "node:v8") : undefined

// How often memory is checked, at most, as reads and writes happen. Checking
// is cheap, and a fast writer can fill the heap in a few seconds.
const MEMORY_CHECK_INTERVAL = 1000
// V8 runs out of memory before the heap reaches its limit, at around 90%,
// so memory is freed well before that.
const HEAP_THRESHOLD = 0.75
// A browser that stores data in IndexedDB drops what hasn't been read or
// written for this long from memory, since it can be read back when needed.
const IDLE_TIME = 60000

if (typeof globalThis.WebSocket === "undefined") {
  globalThis.WebSocket = wsModule?.WebSocket
}

// Rate limiting with throttling
const createRateLimiter = isTestEnv => {
  const clients = new Map()
  const maxRequests = 1500 // requests per minute
  const windowMs = 60000 // 1 minute window
  const disconnectThreshold = 10 // Disconnect after 10 violations
  let cleanupInterval = null

  const cleanup = () => {
    const now = Date.now()
    for (const data of clients.values()) {
      if (now - data.lastCleanup > windowMs) {
        data.requests = []
        data.lastCleanup = now
      }
      data.requests = data.requests.filter(time => now - time < windowMs)
      // Reset throttle counts periodically
      if (now - data.lastCleanup > windowMs * 10) {
        data.throttleCount = 0
      }
    }
  }

  if (!isTestEnv) {
    cleanupInterval = setInterval(cleanup, windowMs / 4)
  }

  return {
    getDelay: clientId => {
      const now = Date.now()
      const client = clients.get(clientId) || {
        requests: [],
        lastCleanup: now,
        throttleCount: 0,
      }

      // Filter old requests
      client.requests = client.requests.filter(time => now - time < windowMs)

      if (client.requests.length >= maxRequests) {
        // Calculate delay based on oldest request that will expire
        const oldestRequest = Math.min(...client.requests)
        const delay = windowMs - (now - oldestRequest)
        // Increment throttle count and update client data
        client.throttleCount = (client.throttleCount || 0) + 1
        clients.set(clientId, client)
        return Math.max(0, delay)
      }

      // No delay needed, track this request
      client.requests.push(now)
      clients.set(clientId, client)
      return 0
    },

    getRemainingRequests: clientId => {
      const client = clients.get(clientId)
      if (!client) return maxRequests

      const now = Date.now()
      const validRequests = client.requests.filter(
        time => now - time < windowMs,
      )
      return Math.max(0, maxRequests - validRequests.length)
    },

    getThrottleCount: clientId => {
      const client = clients.get(clientId)
      return client ? client.throttleCount || 0 : 0
    },

    shouldDisconnect: clientId => {
      const client = clients.get(clientId)
      if (!client) return false
      return client.throttleCount >= disconnectThreshold
    },

    destroy: () => {
      if (cleanupInterval) {
        clearInterval(cleanupInterval)
        cleanupInterval = null
      }
      clients.clear()
    },
  }
}

// Safe JSON parser with size limit
const safeJSONParse = (data, maxSize = 1024 * 1024) => {
  try {
    if (typeof data === "string" && data.length > maxSize) {
      throw new Error("Message too large")
    }
    return {success: true, data: JSON.parse(data)}
  } catch (error) {
    return {success: false, error: error.message}
  }
}

// Message size validator
const validateMessage = (data, maxSize = 1024 * 1024) => {
  // 1MB default
  if (typeof data === "string" && data.length > maxSize) {
    return {valid: false, error: "Message too large"}
  }
  if (Buffer.isBuffer(data) && data.length > maxSize) {
    return {valid: false, error: "Message too large"}
  }
  return {valid: true}
}

// Connection manager to limit concurrent connections
const createConnectionManager = (maxConnections = 1000) => {
  const connections = new Set()

  return {
    add: ws => {
      if (connections.size >= maxConnections) {
        return false
      }
      connections.add(ws)

      // Clean up on close
      const originalClose = ws.close
      ws.close = (...args) => {
        connections.delete(ws)
        return originalClose.apply(ws, args)
      }

      return true
    },

    remove: ws => {
      connections.delete(ws)
    },

    count: () => connections.size,

    isFull: () => connections.size >= maxConnections,
  }
}

// Enhanced retry mechanism with exponential backoff
const createRetryHandler = (maxRetries = 5) => {
  let retryCount = 0

  return {
    shouldRetry: () => retryCount < maxRetries,
    getDelay: () => Math.min(1000 * Math.pow(2, retryCount), 30000), // Max 30s
    increment: () => retryCount++,
    reset: () => (retryCount = 0),
  }
}

// Wire starts a websocket client or server and returns get and put methods
// for access to the wire spec and storage.
const Wire = opt => {
  // Browsers keep their data in IndexedDB unless indexedDB is false.
  if (opt.indexedDB === undefined) {
    opt = {...opt, indexedDB: !isNode && typeof indexedDB !== "undefined"}
  }
  const dup = Dup()
  const store = Store(opt)
  // Keyed by soul, so these have no prototype (see utils.obj.own).
  const graph = Object.create(null)
  const queue = {}
  const listen = Object.create(null)
  // Tracks souls that have had a complete full-node store fetch, so subsequent
  // full-node requests can read directly from the in-memory graph without a
  // redundant store round-trip. Kept in sync with trimGraph.
  const hasNode = new Set()
  // When each soul in the graph was last read or written, so the ones used
  // longest ago are removed first when memory is freed. Only souls in the
  // graph are recorded, since trimGraph forgets them as they're removed.
  const used = new Map()
  const use = souls => {
    const now = Date.now()
    for (const soul of souls) {
      if (graph[soul]) used.set(soul, now)
    }
  }

  // A browser can't tell how much memory it has, so with IndexedDB it drops
  // what's idle, and otherwise keeps everything, since there's no other copy.
  // In Node, when the heap nears V8's limit, or the machine runs low on
  // available memory, the half of the store's cache and of the graph used
  // longest ago are dropped.
  let lastMemoryCheck = 0
  const checkMemory = () => {
    const now = Date.now()
    if (now - lastMemoryCheck < MEMORY_CHECK_INTERVAL) return

    lastMemoryCheck = now
    if (!isNode) {
      if (!opt.indexedDB) return

      trimGraph(graph, hasNode, used, now - IDLE_TIME)
      store.trimCache(now - IDLE_TIME)
      return
    }

    const heap = v8.getHeapStatistics()
    // A runtime that doesn't report a heap limit relies on available memory.
    const heapHigh =
      heap.heap_size_limit > 0 &&
      heap.used_heap_size > heap.heap_size_limit * HEAP_THRESHOLD
    const available = process.availableMemory?.() ?? os.freemem()
    const memoryLow = available < os.totalmem() * 0.1
    if (!heapHigh && !memoryLow) return

    store.trimCache()
    const removed = trimGraph(graph, hasNode, used)
    const reason = heapHigh ? "Heap near its limit" : "Available memory low"
    console.log(
      `[HOLSTER-MEMORY] ${reason}: trimmed the store's cache and removed ${removed} souls from the graph`,
    )
  }
  const isServer = isNode && (opt.wss || opt.server || opt.port != null)
  // Called with the properties a client has read that are still signed the
  // way they were before property signatures, so their owner can sign them
  // again. Servers don't accept them from the network, they only serve what
  // they've already stored.
  let onLegacy = null

  // Track references we want but don't have yet
  const pendingReferences = new Set()

  // Debounce client-side wire update checks: skip if the same lex was checked
  // recently. Keyed by "soul" or "soul.property", and cleared on connect so
  // updates missed while offline are always checked for.
  const recentChecks = new Map()
  const recentCheckTTL = 10000 // 10 seconds

  // Whether a client should check peers for updates to data it has just
  // answered locally. Other kinds of lex query are always checked.
  const shouldCheck = lex => {
    if (lex["."] && typeof lex["."] !== "string") return true

    const key = lex["#"] + (lex["."] ? "." + lex["."] : "")
    const now = Date.now()
    const last = recentChecks.get(key)
    if (last && now - last <= recentCheckTTL) return false

    if (recentChecks.size > 1000) {
      for (const [k, at] of recentChecks) {
        if (now - at > recentCheckTTL) recentChecks.delete(k)
      }
    }
    recentChecks.set(key, now)
    return true
  }

  // Track pending timeouts that should start when message is sent
  const pendingTimeouts = new Map()

  // Track offline null-response timeouts so they can be cancelled if the WS
  // connects before they fire. Keyed by the same trackId as pendingTimeouts.
  const offlineTimeouts = new Map()

  // Helper to check if we have a soul in memory or storage
  const hasSoul = async soul => {
    if (graph[soul]) return true
    return new Promise(resolve => {
      store.get({"#": soul}, (err, data) => {
        resolve(!err && data && data[soul])
      })
    })
  }

  // Initialize rate limiting and connection management
  // Check if test environment (mock-socket usage)
  const isTestEnv = isNode && globalThis.WebSocket !== wsModule?.WebSocket
  const rateLimiter = createRateLimiter(isTestEnv)
  const connectionManager = createConnectionManager(opt.maxConnections || 1000)

  // User storage limiting — server-side only, requires opt.userLimit: true.
  const DEFAULT_STORAGE_LIMIT = 1 // 1 MB
  const defaultLimit =
    (typeof opt.defaultLimit === "number"
      ? opt.defaultLimit
      : DEFAULT_STORAGE_LIMIT) * 1048576
  const userStorage = new Map() // Map<pubkey, totalBytes>
  const userLimits = new Map() // Map<pubkey, maxBytes> converted from MB in .user_limit.json
  let saveStorageTimer = null

  const loadUserStorage = cb => {
    fs.readFile(`${opt.file}/../.user_storage.json`, "utf8", (err, raw) => {
      if (err) {
        if (cb) cb()
        return
      }

      try {
        const data = JSON.parse(raw)
        userStorage.clear()
        for (const [pub, total] of Object.entries(data)) {
          if (typeof total === "number") userStorage.set(pub, total)
        }
      } catch {
        // Invalid JSON — start with empty map.
      }
      if (cb) cb()
    })
  }

  const saveUserStorage = () => {
    if (saveStorageTimer) return

    const t = setTimeout(() => {
      saveStorageTimer = null
      const data = {}
      for (const [pub, total] of userStorage) {
        data[pub] = total
      }
      fs.writeFile(
        `${opt.file}/../.user_storage.json`,
        JSON.stringify(data),
        err => {
          if (err) console.warn("saveUserStorage error:", err)
        },
      )
    }, 5000)
    if (t.unref) t.unref()
    saveStorageTimer = t
  }

  const loadUserLimits = cb => {
    fs.readFile(`${opt.file}/../.user_limit.json`, "utf8", (err, raw) => {
      if (err) {
        if (cb) cb()
        return
      }
      try {
        const data = JSON.parse(raw)
        userLimits.clear()
        for (const [pub, limit] of Object.entries(data)) {
          if (typeof limit === "number") userLimits.set(pub, limit * 1048576)
          // Non-numeric values ignored, falls back to defaultLimit.
        }
      } catch {
        // Invalid JSON — userLimits stays empty.
      }
      if (cb) cb()
    })
  }

  const formatBytes = bytes => {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`
    if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`
    return `${(bytes / 1073741824).toFixed(1)} GB`
  }

  const logStorageSummary = () => {
    const userCount = userStorage.size
    const defLimitStr =
      defaultLimit === 0 ? "unlisted users blocked" : formatBytes(defaultLimit)
    console.log(
      `[HOLSTER] Per-user storage limits enabled (${userCount} user${userCount !== 1 ? "s" : ""}, default: ${defLimitStr})`,
    )
    const sorted = [...userStorage.entries()].sort(([, a], [, b]) => b - a)
    const logUser = pub => {
      const total = userStorage.get(pub) ?? 0
      const limit = userLimits.get(pub) ?? defaultLimit
      const limitStr = limit === 0 ? "blocked" : formatBytes(limit)
      console.log(
        `  ${pub.slice(0, 16)}... used: ${formatBytes(total)} / limit: ${limitStr}`,
      )
    }
    if (userCount <= 5) {
      sorted.forEach(([pub]) => logUser(pub))
    } else {
      console.log("  Top 5 by storage used:")
      sorted.slice(0, 5).forEach(([pub]) => logUser(pub))
    }
    console.log("Run npx holster-user-storage to view full keys and all users")
  }

  // Whether a soul is user data is decided by the public key already stored on
  // it, not by the update: an update to user data must carry the same public
  // key, so that Ham.mix verifies it against that key, and a public key can't
  // be added to an existing node that doesn't have one. A new soul can be
  // created with or without one. This must run before Ham.mix, which updates
  // graph in place. created lists souls this instance has just made up, which
  // can't be stored yet, so they aren't looked up.
  const check = async (data, send, cb, created) => {
    const key = utils.userPublicKey

    for (const soul of Object.keys(data)) {
      if (created && created.includes(soul)) continue

      const pub = utils.obj.own(data[soul], key)
      // An update without a public key only needs to know whether the stored
      // node has one, so that one property is looked up rather than the whole
      // node. An update with a public key also needs to tell a new soul apart
      // from an existing node without one, which only a full-node lookup can.
      const lex = pub === undefined ? {"#": soul, ".": key} : {"#": soul}
      const msg = await new Promise(res => {
        getWithCallback(lex, res, send, {put: true})
      })
      if (msg.err) {
        if (cb) cb(msg.err)
        return false
      }

      const existing = msg.put && msg.put[soul]
      if (!existing) continue

      // A lookup for one property gives it as null when it isn't stored.
      const owner = utils.obj.own(existing, key) ?? undefined
      if (owner === pub) continue

      // Only an error when called through the API, which provides cb. Updates
      // from peers are dropped.
      if (cb) {
        cb(`error in wire check public key does not match for soul: ${soul}`)
      }
      return false
    }

    return true
  }

  // A reply from a peer is passed to its request's callback from the graph,
  // after put has merged it, so the callback only gets what check and
  // Ham.mix accepted. A soul with nothing accepted reads as not found.
  const accepted = msg => {
    if (!msg.put) return msg

    const put = {}
    for (const [soul, node] of Object.entries(msg.put)) {
      const current = utils.obj.own(graph, soul)
      if (!utils.obj.is(node) || !current) {
        put[soul] = null
        continue
      }

      const result = {_: {"#": soul, ">": {}}}
      for (const key of Object.keys(node)) {
        if (key === "_" || !Object.hasOwn(current, key)) continue

        result[key] = current[key]
        result._[">"][key] = current._[">"][key]
        const sig = utils.obj.own(current._.s, key)
        if (sig) {
          if (!result._.s) result._.s = {}
          result._.s[key] = sig
        }
      }
      put[soul] = Object.keys(result).length > 1 ? result : null
    }
    return {...msg, put}
  }

  const get = (msg, send) => {
    const reply = async (ack, err) => {
      // Nothing is sent when the requester's copy is unchanged.
      const hash = msg.get["="]
      const node = ack && ack[msg.get["#"]]
      if (hash && node && (await SEA.fingerprint(node, msg.get)) === hash) {
        return
      }

      send(
        JSON.stringify({
          "#": dup.track(utils.text.random(9)),
          "@": msg["#"],
          put: ack,
          err: err,
        }),
      )
    }

    use([msg.get["#"]])
    const ack = Get(msg.get, graph)
    if (ack) {
      reply(ack)
      return
    }

    store.get(msg.get, (err, ack) => reply(ack, err))
  }

  const put = async (msg, send) => {
    // Capture old graph sizes before Ham.mix updates graph in place.
    const oldGraphBytes = {}
    if (opt.userLimit) {
      for (const [soul, node] of Object.entries(msg.put)) {
        if (node && node[utils.userPublicKey] && graph[soul]) {
          oldGraphBytes[soul] = JSON.stringify(graph[soul]).length
        }
      }
    }

    if (!(await check(msg.put, send))) return

    // Store updates returned from Ham.mix and defer updates if required.
    const update = await Ham.mix(msg.put, graph, opt.secure, listen, !isServer)
    use(Object.keys(update.now))
    checkMemory()
    if (onLegacy && Object.keys(update.legacy).length !== 0) {
      // Each value is the one the graph now has for its key.
      const legacy = {}
      for (const [soul, keys] of Object.entries(update.legacy)) {
        const node = msg.put[soul]
        legacy[soul] = {[utils.userPublicKey]: node[utils.userPublicKey]}
        for (const key of keys) legacy[soul][key] = node[key]
      }
      onLegacy(legacy)
    }
    if (Object.keys(update.now).length === 0) {
      // No updates to store, check deferred.
      if (Object.keys(update.defer).length !== 0) {
        setTimeout(
          () => put({put: update.defer, "#": msg["#"]}, send),
          update.wait,
        )
      }
      return
    }

    const finish = err => {
      if (err) console.warn("store.put", err)
      send(
        JSON.stringify({
          "#": dup.track(utils.text.random(9)),
          "@": msg["#"],
          err: err,
        }),
      )
      // Fire listeners after data is stored
      update.listeners.forEach(cb => cb())
    }

    if (!opt.userLimit) {
      store.put(update.now, finish)
    } else {
      const toStore = {}
      for (const [soul, node] of Object.entries(update.now)) {
        const pub = node[utils.userPublicKey]
        if (!pub) {
          toStore[soul] = node
          continue
        }
        const limit = userLimits.get(pub) ?? defaultLimit
        const current = userStorage.get(pub) ?? 0
        const oldBytes = oldGraphBytes[soul] ?? 0
        const newBytes = graph[soul] ? JSON.stringify(graph[soul]).length : 0
        const updated = Math.max(0, current - oldBytes + newBytes)
        // A write that doesn't grow this user's total usage (e.g. a
        // delete) is always let through, even past the limit - otherwise
        // a user already over quota could never delete anything to get
        // back under it. Only a write that both grows usage and pushes
        // the total past the limit is rejected.
        if (updated > current && updated > limit) continue
        toStore[soul] = node
        userStorage.set(pub, updated)
        saveUserStorage()
      }
      if (Object.keys(toStore).length > 0) {
        store.put(toStore, finish)
      } else {
        finish(null)
      }
    }

    if (Object.keys(update.defer).length !== 0) {
      setTimeout(
        () => put({put: update.defer, "#": msg["#"]}, send),
        update.wait,
      )
    }
  }

  const getWithCallback = (lex, cb, send, _opt) => {
    if (!cb) return

    checkMemory()
    use([lex["#"]])
    if (!utils.obj.is(_opt)) _opt = {}

    // For full-node requests on souls that have been fully fetched from store,
    // treat the graph as authoritative — skip the redundant store round-trip.
    const fast = _opt.fast || (!lex["."] && hasNode.has(lex["#"]))
    const ack = Get(lex, graph, fast)
    const track = utils.text.random(9)
    const request = JSON.stringify({
      "#": dup.track(track),
      get: lex,
    })

    // Asks peers for anything newer than the local copy, which was already
    // used to answer, so nothing waits on the reply. The fingerprint lets a
    // relay skip the reply when the copy is unchanged.
    const checkForUpdates = async node => {
      // api.get marks the soul to be stored when a reply arrives, but there's
      // no reply when the copy is unchanged. The soul is already in the graph,
      // so a reply is stored without it.
      pendingReferences.delete(lex["#"])
      const hash = await SEA.fingerprint(node, lex)
      const sent = send(
        JSON.stringify({"#": dup.track(track), get: {...lex, "=": hash}}),
      )
      if (sent && sent.err) console.log(sent.err)
    }

    if (ack) {
      // Put requests only need a local answer - skip the wire round-trip
      // (matches the same check below, once store.get is reached instead
      // of this fast graph path). Without this, check()'s own bare
      // full-node lookup - always {put: true} - re-sends on the wire every
      // time it's called once the soul's been through store.get once (see
      // hasNode above), and since its own reply re-enters put() and calls
      // check() again, this becomes a self-sustaining loop: a get every
      // ~recentCheckTTL, forever, per soul, for every soul ever fetched.
      // Client: check for updates on the wire, since it may have missed puts
      // while disconnected.
      if (!isNode && !_opt.put && shouldCheck(lex)) {
        checkForUpdates(ack[lex["#"]])
      }
      cb({put: ack})
      return
    }

    store.get(lex, (err, stored) => {
      if (stored) {
        // Populate in-memory graph from store data before sending the server
        // request, so stale server responses with older state are correctly
        // rejected by ham.mix.
        for (const [soul, node] of Object.entries(stored)) {
          if (!node) continue
          if (!graph[soul]) {
            graph[soul] = {...node}
            continue
          }
          // Merge properties absent from the current graph entry. Only add
          // missing keys — existing entries were set by ham.mix and represent
          // the authoritative merged state for those properties.
          for (const [key, value] of Object.entries(node)) {
            if (key === "_" || key === "__proto__") continue
            if (typeof utils.obj.own(graph[soul], key) !== "undefined") continue
            graph[soul][key] = value
            const state = utils.obj.own(node._ && node._[">"], key)
            if (typeof state !== "undefined") {
              graph[soul]._[">"][key] = state
              const sig = utils.obj.own(node._.s, key)
              if (sig) {
                if (!graph[soul]._.s) graph[soul]._.s = {}
                graph[soul]._.s[key] = sig
              }
            }
          }
        }
        // Full-node fetch: the graph is now complete for this soul.
        if (!lex["."] && stored[lex["#"]]) hasNode.add(lex["#"])
        use([lex["#"]])
      }

      // Answered from the graph rather than the raw store result: the merge
      // above keeps any newer in-memory values, so a local put that store
      // hasn't finished persisting yet is still included, while everything
      // already on disk fills in the rest of the node.
      const ack = {...stored, ...Get(lex, graph, true)}
      // Only serve locally if the requested property is present.
      const node = ack[lex["#"]]
      const hasProperty =
        node &&
        Object.keys(node).some(key => key !== "_" && utils.match(lex["."], key))
      if (hasProperty) {
        // Public keys are immutable once written - never need a wire check.
        if (!isNode && lex["."] !== utils.userPublicKey && shouldCheck(lex)) {
          checkForUpdates(node)
        }
        cb(err ? {put: ack, err: err} : {put: ack})
        return
      }

      // Data wasn't found locally, log errors and call back after a timeout.
      if (err) console.log(err)

      // Put requests only need a local answer — skip the wire round-trip.
      if (_opt && _opt.put) {
        const id = lex["#"]
        const ack = {[id]: null}
        if (typeof lex["."] === "string") {
          ack[id] = {[lex["."]]: null}
        }
        cb({put: ack})
        return
      }

      queue[track] = cb

      // Store lex to construct the null ack when the timeout fires
      pendingTimeouts.set(track, lex)

      // Ensure the requested soul is stored when the response arrives.
      pendingReferences.add(lex["#"])

      const sendResult = send(request)
      if (sendResult && sendResult.err) {
        cb({err: sendResult.err})
        delete queue[track]
        pendingTimeouts.delete(track)
        return
      }
    })
  }

  const api = send => {
    return {
      get: (lex, cb, _opt) => {
        if (lex && typeof lex["."] === "number") {
          lex = {...lex, ".": String(lex["."])}
        }
        // Mark requested soul as something we want to store
        if (lex && lex["#"]) {
          pendingReferences.add(lex["#"])
        }
        getWithCallback(lex, cb, send, _opt)
      },
      // created lists any souls in data that the caller has just made up (see
      // check).
      put: async (data, cb, created) => {
        // Deferred updates are only stored using wire spec, they're ignored
        // here using the api. This is ok because correct timestamps should be
        // used whereas wire spec needs to handle clock skew for updates
        // across the network.
        const oldGraphBytes = {}
        if (opt.userLimit) {
          for (const [soul, node] of Object.entries(data)) {
            if (node && node[utils.userPublicKey] && graph[soul]) {
              oldGraphBytes[soul] = JSON.stringify(graph[soul]).length
            }
          }
        }
        if (!(await check(data, send, cb, created))) {
          return
        }

        const update = await Ham.mix(data, graph, opt.secure, listen, !isServer)
        use(Object.keys(update.now))
        checkMemory()
        if (Object.keys(update.now).length === 0) {
          // No updates, still respond to callback.
          if (cb) cb(null)
          return
        }

        if (opt.userLimit) {
          for (const [soul, node] of Object.entries(update.now)) {
            const pub = node[utils.userPublicKey]
            if (!pub) continue
            const limit = userLimits.get(pub) ?? defaultLimit
            const current = userStorage.get(pub) ?? 0
            const oldBytes = oldGraphBytes[soul] ?? 0
            const newBytes = graph[soul]
              ? JSON.stringify(graph[soul]).length
              : 0
            const updated = Math.max(0, current - oldBytes + newBytes)
            // A write that doesn't grow this user's total usage (e.g. a
            // delete) is always let through, even past the limit - otherwise
            // a user already over quota could never delete anything to get
            // back under it. Only a write that both grows usage and pushes
            // the total past the limit is rejected.
            if (updated > current && updated > limit) {
              if (cb) cb("storage limit exceeded")
              return
            }

            userStorage.set(pub, updated)
            saveUserStorage()
          }
        }

        // Seed pendingReferences with any new references from API calls
        for (const node of Object.values(update.now)) {
          if (utils.obj.is(node)) {
            for (const value of Object.values(node)) {
              const soulId = utils.rel.is(value)
              if (soulId) {
                // Add referenced soul to pending list
                pendingReferences.add(soulId)
              }
            }
          }
        }

        store.put(update.now, err => {
          if (cb) cb(err)
          // Fire listeners after data is stored
          update.listeners.forEach(l => l())
        })

        // Always put data on the wire spec even if no local update needed
        const sendResult = send(
          JSON.stringify({
            "#": dup.track(utils.text.random(9)),
            put: data,
          }),
        )
        // Handle queue overflow error.
        if (sendResult && sendResult.err) {
          if (cb) cb(sendResult.err)
          return
        }
      },
      on: (lex, cb, _get, _opt) => {
        if (lex && typeof lex["."] === "number") {
          lex = {...lex, ".": String(lex["."])}
        }
        const soul = lex && lex["#"]
        if (!soul || !cb) return

        if (listen[soul]) {
          listen[soul].push({".": lex["."], cb: cb})
        } else {
          listen[soul] = [{".": lex["."], cb: cb}]
        }
        if (_get) getWithCallback(lex, cb, send, _opt)
      },
      off: (lex, cb) => {
        const soul = lex && lex["#"]
        if (!soul || !listen[soul]) return

        if (cb) {
          const found = listen[soul].find(l => l.cb === cb)
          if (found) {
            listen[soul].splice(listen[soul].indexOf(found), 1)
          }
        } else {
          // Remove all callbacks when none provided.
          delete listen[soul]
        }
      },
      // cb is called with the legacy properties by soul (see onLegacy).
      legacy: cb => {
        onLegacy = cb
      },
    }
  }

  if (isServer) {
    let wss = opt.wss
    // Node's websocket server provides clients as an array, whereas
    // mock-sockets provides clients as a function that returns an array.
    let clients = () => wss.clients()
    if (!wss) {
      const config = opt.server ? {server: opt.server} : {port: opt.port}
      wss = new wsModule.WebSocketServer(config)
      clients = () => wss.clients
    }

    // Which client each message came from, so an answer to it goes back only
    // to that client rather than to every connected client.
    const origins = new Map()
    const originTTL = 30000
    const pruneOrigins = setInterval(() => {
      const now = Date.now()
      for (const [id, origin] of origins) {
        if (now - origin.at > originTTL) origins.delete(id)
      }
    }, originTTL)
    if (pruneOrigins.unref) pruneOrigins.unref()

    const send = (data, isBinary) => {
      // Start timeout for this message now that it's being sent
      const msg = JSON.parse(data)
      const trackId = msg["#"]
      if (trackId && pendingTimeouts.has(trackId)) {
        const lex = pendingTimeouts.get(trackId)
        pendingTimeouts.delete(trackId)

        setTimeout(
          () => {
            const cb = queue[trackId]
            if (cb) {
              const id = lex["#"]
              const ack = {[id]: null}
              if (typeof lex["."] === "string") {
                ack[id] = {[lex["."]]: null}
              }
              cb({put: ack})
              delete queue[trackId]
            }
          },
          isTestEnv ? 100 : 10000,
        )
      }

      const origin = msg["@"] && origins.get(msg["@"])
      const targets = origin ? [origin.ws] : clients()
      targets.forEach(client => {
        if (client && client.readyState === WebSocket.OPEN) {
          client.send(data, {binary: isBinary})
        } else {
          const retryHandler = client._retryHandler || createRetryHandler()
          client._retryHandler = retryHandler

          if (retryHandler.shouldRetry()) {
            const delay = retryHandler.getDelay()
            retryHandler.increment()

            setTimeout(() => {
              if (client && client.readyState === WebSocket.OPEN) {
                retryHandler.reset()
                client.send(data, {binary: isBinary})
              }
            }, delay)
          }
        }
      })
    }
    if (opt.userLimit) {
      loadUserStorage(() => loadUserLimits(() => logStorageSummary()))
      setInterval(loadUserLimits, 60000).unref()
    }

    wss.on("connection", ws => {
      // Check connection limit
      if (!connectionManager.add(ws)) {
        console.log("Connection limit reached, rejecting connection")
        ws.close(1013, "Connection limit reached - try again later")
        return
      }

      // Generate unique client ID for rate limiting
      const clientId = utils.text.random(9)
      console.log(`New WebSocket client connected: ${clientId}`)

      ws.on("error", error => {
        console.log("WebSocket error:", error)
        connectionManager.remove(ws)
      })

      ws.on("close", () => {
        console.log(`WebSocket client disconnected: ${clientId}`)
        connectionManager.remove(ws)
      })

      ws.on("message", (data, isBinary) => {
        // Validate message size
        const validation = validateMessage(data, opt.maxMessageSize)
        if (!validation.valid) {
          console.warn(`Invalid message: ${validation.error}`)
          ws.send(JSON.stringify({error: validation.error}))
          return
        }

        // Safe JSON parsing
        const parseResult = safeJSONParse(data, opt.maxMessageSize)
        if (!parseResult.success) {
          console.warn(`JSON parse error: ${parseResult.error}`)
          ws.send(JSON.stringify({error: "Invalid JSON"}))
          return
        }

        const msg = parseResult.data
        if (dup.check(msg["#"])) return

        // Check rate limit and get delay
        const delay = rateLimiter.getDelay(clientId)
        // Log rate limiting activity and enforce stricter limits
        if (delay > 0) {
          const throttleCount = rateLimiter.getThrottleCount(clientId)
          console.log(
            `Client ${clientId}: rate limit exceeded, delay would be ${delay}ms, dropping message (throttle count: ${throttleCount})`,
          )
          // Check if we should disconnect the bad actor
          if (rateLimiter.shouldDisconnect(clientId)) {
            console.log(
              `Client ${clientId}: Disconnecting after ${throttleCount} throttle violations`,
            )
            ws.close(1008, "Rate limit violations")
            return
          }

          // Send throttle warning back to client instead of processing
          ws.send(
            JSON.stringify({
              "#": dup.track(utils.text.random(9)),
              "@": msg["#"],
              err: `Rate limit exceeded. Slow down requests. Wait ${Math.ceil(delay / 1000)}s`,
              throttle: delay,
            }),
          )
          return
        }

        const processMessage = async () => {
          dup.track(msg["#"])
          if (msg["#"]) origins.set(msg["#"], {ws, at: Date.now()})

          if (msg.get) get(msg, send)
          if (msg.put) await put(msg, send)

          // An answer to this relay's own request stops here, and anything
          // else is passed on.
          const id = msg["@"]
          const cb = queue[id]
          if (cb) {
            delete msg["#"]
            delete msg["@"]
            cb(accepted(msg))

            delete queue[id]
          } else {
            send(data, isBinary)
          }
        }

        if (delay > 0) {
          // Throttle the client by delaying message processing
          setTimeout(processMessage, delay)
        } else {
          // Process immediately
          processMessage()
        }
      })
    })
    return api(send)
  }

  // Browser logic.
  const peers = []
  // Client-side throttling state
  let clientThrottled = false
  let throttleUntil = 0
  let messageQueue = []
  let offlinePuts = []
  // In a browser with IndexedDB, the souls written while offline are listed
  // in localStorage. Their data is already in the store, so it can still be
  // sent if the app restarts before it's back online. The list is cleared
  // once every write made offline has been sent.
  const offlineKey = "holster-offline-" + opt.file
  const keepOffline = !!opt.indexedDB && typeof localStorage !== "undefined"
  const unsent = new Set()
  let loadingOffline = 0
  const offlineSouls = () => {
    try {
      return JSON.parse(localStorage.getItem(offlineKey)) ?? []
    } catch {
      return []
    }
  }
  const listOffline = souls => {
    try {
      const list = new Set([...offlineSouls(), ...souls])
      localStorage.setItem(offlineKey, JSON.stringify([...list]))
    } catch (err) {
      console.log("error listing offline souls:", err)
    }
  }
  const clearOffline = () => {
    if (unsent.size > 0 || loadingOffline > 0) return

    try {
      localStorage.removeItem(offlineKey)
    } catch (err) {
      console.log("error clearing offline souls:", err)
    }
  }
  let queueProcessor = null
  const maxQueueLength = opt.maxQueueLength || 10000

  const startResponseTimeout = (
    trackId,
    lex,
    delay = isTestEnv ? 100 : 10000,
  ) => {
    return setTimeout(() => {
      offlineTimeouts.delete(trackId)
      pendingTimeouts.delete(trackId)
      const cb = queue[trackId]
      // No-op on successful send as callback is removed from the queue.
      if (cb) {
        const id = lex["#"]
        const ack = {[id]: null}
        if (typeof lex["."] === "string") {
          ack[id] = {[lex["."]]: null}
        }
        cb({put: ack})
        delete queue[trackId]
      }
    }, delay)
  }

  // Messages go out straight away in bursts of up to burstSize, then at
  // sendRate a second once a burst is used up, so a busy client doesn't
  // overload the browser or reach the server's rate limit.
  const burstSize = 100
  const sendRate = 20
  let tokens = burstSize
  let tokensAt = Date.now()

  const takeToken = () => {
    const now = Date.now()
    tokens = Math.min(burstSize, tokens + ((now - tokensAt) * sendRate) / 1000)
    tokensAt = now
    if (tokens < 1) return false

    tokens--
    return true
  }

  const scheduleQueue = delay => {
    if (!queueProcessor) queueProcessor = setTimeout(processQueue, delay)
  }

  const isOnline = () =>
    peers.some(peer => peer && peer.readyState === WebSocket.OPEN)

  // Sends the message at the front of the queue, or sets it aside when
  // offline.
  const processMessage = () => {
    const data = messageQueue.shift()
    const sent = sendToPeers(data)
    const msg = JSON.parse(data)
    const trackId = msg["#"]

    // Hold offline PUTs separately so they don't block GET messages behind
    // them. They'll be flushed back to the front of the queue on reconnect.
    if (!sent && msg.put) {
      offlinePuts.push(data)
      if (keepOffline) {
        unsent.add(data)
        listOffline(Object.keys(msg.put))
      }
    } else if (sent && keepOffline && unsent.delete(data)) {
      clearOffline()
    }

    // A GET with no pending callback was already served from the local
    // store, so nothing is waiting for its response.
    if (!trackId || !pendingTimeouts.has(trackId)) return

    const lex = pendingTimeouts.get(trackId)
    if (sent) {
      if (offlineTimeouts.has(trackId)) {
        clearTimeout(offlineTimeouts.get(trackId))
        offlineTimeouts.delete(trackId)
      }
      startResponseTimeout(trackId, lex)
    } else if (!offlineTimeouts.has(trackId)) {
      // Offline, so answer straight away that nothing was found.
      offlineTimeouts.set(trackId, startResponseTimeout(trackId, lex, 0))
    }
  }

  const processQueue = () => {
    queueProcessor = null
    while (messageQueue.length > 0) {
      const now = Date.now()
      if (clientThrottled && now < throttleUntil) {
        scheduleQueue(Math.min(1000, throttleUntil - now))
        return
      }

      if (clientThrottled) {
        console.log(`Throttle period ended, resuming queue processing`)
        clientThrottled = false
        throttleUntil = 0
      }

      // Nothing goes out while offline, so there's nothing to pace.
      if (isOnline() && !takeToken()) {
        scheduleQueue(Math.ceil(((1 - tokens) * 1000) / sendRate))
        return
      }

      processMessage()
    }
  }

  const sendToPeers = data => {
    let sentToAtLeastOne = false
    peers.forEach(peer => {
      if (peer && peer.readyState === WebSocket.OPEN) {
        peer.send(data)
        sentToAtLeastOne = true
      } else {
        const retryHandler = peer._retryHandler || createRetryHandler()
        peer._retryHandler = retryHandler

        if (retryHandler.shouldRetry()) {
          const delay = retryHandler.getDelay()
          retryHandler.increment()

          setTimeout(() => {
            if (peer && peer.readyState === WebSocket.OPEN) {
              retryHandler.reset()
              peer.send(data)
            }
          }, delay)
        }
      }
    })
    return sentToAtLeastOne
  }

  const send = data => {
    // Reject client-side, before ever attempting to send, rather than
    // silently succeeding locally while the receiving peer's own
    // validateMessage (wire.js's server-side inbound check) drops it and
    // replies with an error nothing here is listening for - so a save
    // that's too big to ever sync would otherwise look like it worked.
    const maxMessageSize = opt.maxMessageSize || 1024 * 1024
    if (data.length > maxMessageSize) {
      return {
        err: `Message too large (${data.length} > ${maxMessageSize} bytes). Reduce the size of the data being saved.`,
        size: data.length,
        maxMessageSize,
      }
    }
    if (messageQueue.length >= maxQueueLength) {
      return {
        err: `Message queue exceeded maximum length (${maxQueueLength}). Update query logic to request less data.`,
        queueLength: messageQueue.length,
        maxQueueLength: maxQueueLength,
      }
    }

    messageQueue.push(data)
    scheduleQueue(0)
  }

  // Sends the stored data of souls written while offline the last time the
  // app ran. Properties the relay already has are ignored.
  if (keepOffline) {
    for (const soul of offlineSouls()) {
      loadingOffline++
      store.get({"#": soul}, (_err, graph) => {
        loadingOffline--
        const node = graph && graph[soul]
        if (!node) {
          clearOffline()
          return
        }

        const data = JSON.stringify({
          "#": dup.track(utils.text.random(9)),
          put: {[soul]: node},
        })
        unsent.add(data)
        send(data)
      })
    }
  }

  if (!(opt.peers instanceof Array) || opt.peers.length === 0) {
    opt.peers = [`ws://localhost:${opt.port || 8765}`]
  }
  opt.peers.forEach(peer => {
    // Kept across attempts, so a client waits longer each time it fails to
    // connect, and never stops trying.
    const retryHandler = createRetryHandler(Infinity)
    const start = () => {
      let ws = new WebSocket(peer)
      peers.push(ws)

      ws.onclose = () => {
        if (peers.indexOf(ws) !== -1) {
          peers.splice(peers.indexOf(ws), 1)
        }
        ws = null

        if (retryHandler.shouldRetry()) {
          const delay = isTestEnv ? 50 : retryHandler.getDelay()
          retryHandler.increment()
          const t = setTimeout(start, delay)
          if (t.unref) t.unref()
        }
      }

      ws.onopen = () => {
        retryHandler.reset()
        recentChecks.clear()
        if (offlinePuts.length > 0) {
          messageQueue = offlinePuts.concat(messageQueue)
          offlinePuts = []
          scheduleQueue(0)
        }
      }

      ws.onerror = e => {
        console.log(e)
      }
      ws.onmessage = async m => {
        const msg = JSON.parse(m.data)
        if (dup.check(msg["#"])) return

        // Handle throttle messages from server
        if (msg.throttle && msg.err) {
          console.log(`Server throttling: ${msg.err}`)
          clientThrottled = true
          throttleUntil = Date.now() + msg.throttle
          return
        }

        dup.track(msg["#"])
        if (msg.get) get(msg, send)
        if (msg.put) {
          // Pre-pass: expand pendingReferences to include rels of every soul
          // that will be stored in this batch. This handles the case where a
          // server batch contains both a parent soul (e.g. day_soul with item
          // rels) and its child souls (item_souls), in any order — without the
          // pre-pass, a child soul that appears before its parent in the batch
          // would be missed because pendingReferences hasn't been updated yet.
          const hasSoulMap = new Map()
          for (const [soul, node] of Object.entries(msg.put)) {
            const known = await hasSoul(soul)
            hasSoulMap.set(soul, known)
            if ((!known && !pendingReferences.has(soul)) || !utils.obj.is(node))
              continue
            for (const [, value] of Object.entries(node)) {
              const soulId = utils.rel.is(value)
              if (soulId) pendingReferences.add(soulId)
            }
          }

          // Main pass: filter using cached hasSoul results and the now-complete
          // pendingReferences set.
          const filteredPut = {}
          const pendingToDelete = []
          for (const [soul, node] of Object.entries(msg.put)) {
            let shouldStore = hasSoulMap.get(soul)
            if (pendingReferences.has(soul)) {
              shouldStore = true
              // Don't delete from pendingReferences yet — concurrent onmessage
              // handlers for the same soul may have yielded at await hasSoul()
              // before this pass ran. Deleting here would cause those handlers
              // to see shouldStore=false and skip storing the soul's data.
              // Instead, defer the delete until after put() updates the graph,
              // so any concurrent handler can find the soul via hasSoul(graph).
              pendingToDelete.push(soul)
            }
            if (shouldStore) filteredPut[soul] = node
          }

          // Store filtered data if any
          if (Object.keys(filteredPut).length > 0) {
            // Create filtered message for Ham.mix with original message ID
            const filteredMsg = {put: filteredPut, "#": msg["#"]}
            await put(filteredMsg, send)
          }

          // Safe to delete now — put() has run Ham.mix which updates graph
          // in-place, so hasSoul() will return true for these souls going
          // forward, making pendingReferences no longer needed for them.
          pendingToDelete.forEach(soul => pendingReferences.delete(soul))
        }

        const id = msg["@"]
        const cb = queue[id]
        if (cb) {
          delete msg["#"]
          delete msg["@"]
          cb(accepted(msg))

          delete queue[id]
        }
      }
    }
    start()
  })

  return api(send)
}

export default Wire
