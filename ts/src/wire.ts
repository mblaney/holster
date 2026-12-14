/**
 * Wire - WebSocket-based network protocol
 * Handles message routing, rate limiting, and graph synchronization
 */

import {
  PIECE_SIZE,
  hasPiece,
  hash,
  listCount,
  listSize,
  piece,
  pieceCount,
  pieceRange,
  verifyList,
  verifyPiece,
} from "./blob.ts"
import type {Bytes} from "./blob.ts"
import Dup from "./dup.ts"
import * as frame from "./frame.ts"
import Get from "./get.ts"
import Ham, {trimGraph} from "./ham.ts"
import SEA from "./sea.ts"
import Store from "./store.ts"
import * as utils from "./utils.ts"
import type {
  BlobRequest,
  Graph,
  GraphNode,
  WireMessage,
  WireOptions,
  Lex,
  ListenMap,
  HolsterOptions,
  GraphValue,
  StoreOptions,
} from "./schemas.ts"

// Unified WebSocket type that works for both Node.js ws and browser WebSocket
type UnifiedWebSocket = WebSocket & {
  _retryHandler?: ReturnType<typeof createRetryHandler>
  on?: (event: string, cb: (...args: unknown[]) => void) => void
  send: (
    data: string | Buffer | ArrayBuffer | Uint8Array,
    options?: unknown,
    cb?: (err?: Error) => void,
  ) => void
}

const isNode = typeof process !== "undefined" && process.versions?.node != null

// Dynamic import for Node.js ws module - won't execute in browser/service worker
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
// How many blob requests from one connection are answered at once. Blob
// messages skip the rate limit, so this is what bounds them.
const MAX_ANSWERING = 8
// How many blob requests a peer keeps in flight on one connection.
const MAX_ASKING = 4
// How long a peer has to answer a blob request.
const BLOB_TIMEOUT = 10000
// How long a relay remembers which connection has a blob it passes on.
const FOUND_TTL = 5 * 60000
// The largest blob a relay accepts, unless maxBlobSize is set.
const MAX_BLOB_SIZE = 4 * 1024 ** 3
// Room for the JSON in a binary frame, beside its bytes.
const FRAME_JSON_SIZE = 1024

if (typeof globalThis.WebSocket === "undefined" && wsModule) {
  globalThis.WebSocket = wsModule.WebSocket as unknown as typeof WebSocket
}

// ============================================================================
// Rate Limiting
// ============================================================================

interface RateLimiterClient {
  requests: number[]
  lastCleanup: number
  throttleCount: number
}

const createRateLimiter = (isTestEnv: boolean) => {
  const clients = new Map<string, RateLimiterClient>()
  const maxRequests = 1500
  const windowMs = 60000
  const disconnectThreshold = 10
  let cleanupInterval: NodeJS.Timeout | null = null

  const cleanup = (): void => {
    const now = Date.now()
    for (const data of Array.from(clients.values())) {
      if (now - data.lastCleanup > windowMs) {
        data.requests = []
        data.lastCleanup = now
      }
      data.requests = data.requests.filter(time => now - time < windowMs)
      if (now - data.lastCleanup > windowMs * 10) {
        data.throttleCount = 0
      }
    }
  }

  if (!isTestEnv) {
    cleanupInterval = setInterval(cleanup, windowMs / 4)
  }

  return {
    getDelay: (clientId: string): number => {
      const now = Date.now()
      const client = clients.get(clientId) || {
        requests: [],
        lastCleanup: now,
        throttleCount: 0,
      }

      client.requests = client.requests.filter(time => now - time < windowMs)

      if (client.requests.length >= maxRequests) {
        const oldestRequest = Math.min(...client.requests)
        const delay = windowMs - (now - oldestRequest)
        client.throttleCount = (client.throttleCount || 0) + 1
        clients.set(clientId, client)
        return Math.max(0, delay)
      }

      client.requests.push(now)
      clients.set(clientId, client)
      return 0
    },

    getRemainingRequests: (clientId: string): number => {
      const client = clients.get(clientId)
      if (!client) return maxRequests

      const now = Date.now()
      const validRequests = client.requests.filter(
        time => now - time < windowMs,
      )
      return Math.max(0, maxRequests - validRequests.length)
    },

    getThrottleCount: (clientId: string): number => {
      const client = clients.get(clientId)
      return client ? client.throttleCount || 0 : 0
    },

    shouldDisconnect: (clientId: string): boolean => {
      const client = clients.get(clientId)
      if (!client) return false
      return client.throttleCount >= disconnectThreshold
    },

    destroy: (): void => {
      if (cleanupInterval) {
        clearInterval(cleanupInterval)
        cleanupInterval = null
      }
      clients.clear()
    },
  }
}

// ============================================================================
// Message Validation
// ============================================================================

const safeJSONParse = (
  data: string | Buffer,
  maxSize = 1024 * 1024,
): {success: boolean; data?: WireMessage; error?: string} => {
  try {
    if (typeof data === "string" && data.length > maxSize) {
      throw new Error("Message too large")
    }
    return {success: true, data: JSON.parse(data.toString())}
  } catch (error) {
    return {success: false, error: (error as Error).message}
  }
}

const validateMessage = (
  data: string | Buffer | ArrayBuffer,
  maxSize = 1024 * 1024,
): {valid: boolean; error?: string} => {
  if (typeof data === "string" && data.length > maxSize) {
    return {valid: false, error: "Message too large"}
  }
  if (typeof data !== "string" && data.byteLength > maxSize) {
    return {valid: false, error: "Message too large"}
  }
  return {valid: true}
}

// ============================================================================
// Connection Management
// ============================================================================

const createConnectionManager = (maxConnections = 1000) => {
  const connections = new Set<WebSocket>()

  return {
    add: (ws: WebSocket): boolean => {
      if (connections.size >= maxConnections) {
        return false
      }
      connections.add(ws)

      const originalClose = ws.close.bind(ws)
      ws.close = ((...args: unknown[]) => {
        connections.delete(ws)
        return originalClose(...(args as [number?, string?]))
      }) as typeof ws.close

      return true
    },

    remove: (ws: WebSocket): void => {
      connections.delete(ws)
    },

    count: (): number => connections.size,

    isFull: (): boolean => connections.size >= maxConnections,
  }
}

// ============================================================================
// Retry Handler
// ============================================================================

const createRetryHandler = (maxRetries = 5) => {
  let retryCount = 0

  return {
    shouldRetry: (): boolean => retryCount < maxRetries,
    getDelay: (): number => Math.min(1000 * Math.pow(2, retryCount), 30000),
    increment: (): void => {
      retryCount++
    },
    reset: (): void => {
      retryCount = 0
    },
  }
}

// ============================================================================
// Wire Protocol
// ============================================================================

export interface WireAPI {
  get: (lex: Lex, cb: (msg: WireMessage) => void, _opt?: WireOptions) => void
  // Stores bytes in the local blob store and returns their root.
  blob: (bytes: Bytes) => Promise<string>
  // Reads bytes from start to end of a blob, fetching the pieces that aren't
  // stored here, and resolves with them, or null when the range isn't in the
  // blob or no relay could supply it.
  read: (root: string, start: number, end: number) => Promise<Uint8Array | null>
  // Resolves with how much of a blob is stored here, from 0 to 100. With a
  // callback, calls it now and each time a piece is stored, and returns a
  // function that stops it.
  progress: {
    (root: string): Promise<number>
    (root: string, cb: (percent: number) => void): () => void
  }
  // created lists any souls in data that the caller has just made up (see
  // check).
  put: (
    data: Graph,
    cb?: (err?: string | null) => void,
    created?: string[],
  ) => Promise<void> | void
  on: (lex: Lex, cb: () => void, _get?: boolean, _opt?: WireOptions) => void
  off: (lex: Lex, cb: () => void) => void
  // cb is called with the legacy properties by soul (see onLegacy).
  legacy: (cb: (data: LegacyData) => void) => void
}

// Values by soul, each with the public key of the user who signed them.
export type LegacyData = Record<string, Record<string, GraphValue>>

const Wire = (opt: HolsterOptions): WireAPI => {
  // Wire adds options of its own, so the caller's are copied.
  const options: HolsterOptions & Pick<StoreOptions, "blobUsage"> = {...opt}
  // Browsers keep their data in IndexedDB unless indexedDB is false.
  if (options.indexedDB === undefined) {
    options.indexedDB = !isNode && typeof indexedDB !== "undefined"
  }
  const dup = Dup()
  // A blob counts towards its owner's storage while they refer to it, see
  // blobs.ts.
  options.blobUsage = (owner, bytes) => {
    if (!options.userLimit) return

    userStorage.set(owner, Math.max(0, (userStorage.get(owner) ?? 0) + bytes))
    saveUserStorage()
  }
  const store = Store(options)
  const maxBlobSize = options.maxBlobSize ?? MAX_BLOB_SIZE
  // Keyed by soul, so these have no prototype (see utils.obj.own).
  const graph: Graph = Object.create(null)
  const queue: Record<string, (msg: WireMessage) => void> = {}

  // A soul starting with & is a blob's, named by its root. Its node is
  // answered from the blob store rather than the graph, and it can't be put.
  const isBlob = (soul: unknown): soul is string =>
    typeof soul === "string" && soul[0] === "&"

  // Returns a blob's node, {size}, from the local blob store, or from a
  // relay's connection that has it, or null when its size isn't known.
  const blobNode = async (soul: string): Promise<GraphNode | null> => {
    const root = soul.slice(1)
    const size = (await store.blob.has(root))?.size ?? (await find(root))?.size
    if (size === undefined) return null

    return {_: {"#": soul, ">": {size: 0}}, size}
  }

  // How many blob requests from each connection are being answered.
  const answering = new WeakMap<UnifiedWebSocket, number>()

  // Returns a piece of a blob from the local blob store, or null when it
  // isn't present.
  const storedPiece = async (
    root: string,
    index: unknown,
  ): Promise<Uint8Array | null> => {
    const has = await store.blob.has(root)
    if (!has || !Number.isInteger(index) || (index as number) < 0) return null
    const i = index as number
    if (!hasPiece(has.pieces, i)) return null

    // A complete blob's bitmap is filled to the end of its last byte, so a
    // piece past the end has to be checked against its size.
    const start = i * PIECE_SIZE
    if (start >= (has.size ?? Infinity)) return null

    const end = Math.min(start + PIECE_SIZE, has.size ?? Infinity)
    return store.blob.read(root, start, end)
  }

  // Answers a request for a blob's piece list or one of its pieces on the
  // connection it came from, with the bytes in a binary frame. A relay that
  // doesn't have them passes them on from a connection that does.
  const answerBlob = async (
    msg: WireMessage,
    ws: UnifiedWebSocket,
  ): Promise<void> => {
    const request = msg.blob
    const reply: WireMessage = {
      "#": dup.track(utils.text.random(9)),
      "@": msg["#"],
      blob: request,
    }
    const count = answering.get(ws) ?? 0
    if (count >= MAX_ANSWERING) {
      ws.send(JSON.stringify({...reply, err: "busy"}))
      return
    }

    answering.set(ws, count + 1)
    let bytes: Uint8Array | null = null
    try {
      const root = utils.obj.is(request) ? request!["#"] : null
      if (typeof root === "string" && request!.list === true) {
        // The size is sent with the list when it's known, which a relay
        // passing the blob on needs to answer a get for its node.
        bytes = await store.blob.list(root)
        let size = (await store.blob.has(root))?.size
        if (!bytes) {
          const holder = await find(root, ws)
          bytes = holder?.list ?? null
          size = holder?.size
        }
        if (bytes && size !== undefined) reply.size = size
      } else if (typeof root === "string") {
        bytes =
          (await storedPiece(root, request!.piece)) ??
          (await passPiece(root, request!.piece, ws))
      }
    } catch (err) {
      console.log("error answering blob request:", err)
    }
    answering.set(ws, answering.get(ws)! - 1)
    if (bytes) {
      ws.send(frame.encode(reply, bytes))
    } else {
      ws.send(JSON.stringify({...reply, err: "not found"}))
    }
  }

  // Blob requests waiting for their reply, by message id.
  const blobReplies = new Map<
    string,
    (msg: WireMessage, bytes: Uint8Array | null) => void
  >()

  // Passes a reply to the blob request waiting for it.
  const blobReply = (msg: WireMessage, bytes: Uint8Array | null): void => {
    const waiting = blobReplies.get(msg["@"]!)
    if (waiting) waiting(msg, bytes)
  }

  type BlobReply = {bytes: Uint8Array; size?: number}

  // Sends a blob request on a connection, and resolves with the bytes in its
  // reply, and the blob's size when the peer knows it, as {bytes, size}, or
  // null when the peer doesn't have them or doesn't answer in time. A busy
  // peer is asked again after a while.
  const requestBlob = (
    ws: UnifiedWebSocket,
    request: BlobRequest,
  ): Promise<BlobReply | null> =>
    new Promise(resolve => {
      const giveUp = Date.now() + (isTestEnv ? 1000 : BLOB_TIMEOUT)
      let delay = 100
      const ask = (): void => {
        if (ws.readyState !== WebSocket.OPEN) {
          resolve(null)
          return
        }

        const id = dup.track(utils.text.random(9))
        const timer = setTimeout(() => {
          blobReplies.delete(id)
          resolve(null)
        }, giveUp - Date.now())
        blobReplies.set(id, (msg, bytes) => {
          clearTimeout(timer)
          blobReplies.delete(id)
          if (msg.err === "busy" && Date.now() + delay < giveUp) {
            setTimeout(ask, delay)
            delay = Math.min(delay * 2, 1000)
            return
          }

          resolve(msg.err || !bytes ? null : {bytes, size: msg.size})
        })
        ws.send(JSON.stringify({"#": id, blob: request}))
      }
      ask()
    })

  type Ask = (requests: BlobRequest[]) => Promise<BlobReply | null>[]

  // Each connection's requester, see requester.
  const requesters = new WeakMap<UnifiedWebSocket, Ask>()

  // Returns a function that queues blob requests on a connection, keeping at
  // most MAX_ASKING in flight on it, shared by everything asking. Each call's
  // requests wait in their own queue, and the queues take turns, so a short
  // read isn't held up behind a long one. It returns a promise for each
  // request's reply, see requestBlob.
  const requester = (ws: UnifiedWebSocket): Ask => {
    if (requesters.has(ws)) return requesters.get(ws)!

    type Waiting = {
      request: BlobRequest
      resolve: (reply: BlobReply | null) => void
    }
    const turns: Waiting[][] = []
    let asking = 0
    const next = (): void => {
      while (asking < MAX_ASKING && turns.length > 0) {
        const queue = turns.shift()!
        const {request, resolve} = queue.shift()!
        if (queue.length > 0) turns.push(queue)
        asking++
        requestBlob(ws, request).then(reply => {
          asking--
          resolve(reply)
          next()
        })
      }
    }
    const ask: Ask = requests => {
      const queue: Waiting[] = []
      const replies = requests.map(
        request =>
          new Promise<BlobReply | null>(resolve =>
            queue.push({request, resolve}),
          ),
      )
      if (queue.length > 0) {
        turns.push(queue)
        next()
      }
      return replies
    }
    requesters.set(ws, ask)
    return ask
  }

  // Listeners for how much of each blob is stored here, by root.
  const progressing = new Map<string, Set<(percent: number) => void>>()

  // Returns how much of a blob is stored here, as a whole number from 0 to
  // 100, which is only 100 once every piece is.
  const progress = async (root: string): Promise<number> => {
    const list = await store.blob.list(root)
    if (!list) return 0

    const count = listCount(list)
    if (count === 0) return 100

    const {pieces} = (await store.blob.has(root))!
    let present = 0
    for (let i = 0; i < count; i++) {
      if (hasPiece(pieces, i)) present++
    }
    return Math.floor((present * 100) / count)
  }

  // Writes a checked piece to the blob store, and tells anything listening
  // for the blob's progress.
  const writePiece = async (
    root: string,
    index: number,
    bytes: Uint8Array,
  ): Promise<void> => {
    await store.blob.write(root, index, bytes)
    const listeners = progressing.get(root)
    if (!listeners) return

    const percent = await progress(root)
    listeners.forEach(cb => cb(percent))
  }

  // Piece lists and pieces being fetched, by root and index, so reads needing
  // the same one share a request.
  const fetching = new Map<string, Promise<unknown>>()

  // Fetches a blob's piece list from a connection, and resolves with it once
  // it's checked against the root, or null. The blob isn't started with it,
  // so a relay can check its size first.
  const fetchList = (
    ws: UnifiedWebSocket,
    root: string,
  ): Promise<Uint8Array | null> => {
    const key = `${root}:list`
    if (fetching.has(key)) {
      return fetching.get(key) as Promise<Uint8Array | null>
    }

    const [asked] = requester(ws)([{"#": root, list: true}])
    const listed = asked!
      .then(async reply => {
        if (!reply || !(await verifyList(root, reply.bytes))) return null

        // Copied, so the frame it arrived in isn't kept.
        return new Uint8Array(reply.bytes)
      })
      .finally(() => fetching.delete(key))
    fetching.set(key, listed)
    return listed
  }

  // Fetches pieces of a blob from a connection, checking and storing each
  // one, and resolves once they're all done, whether or not they arrived.
  const fetchPieces = async (
    ws: UnifiedWebSocket,
    root: string,
    list: Uint8Array,
    indices: number[],
  ): Promise<void> => {
    const key = (index: number): string => `${root}:${index}`
    const missing = indices.filter(index => !fetching.has(key(index)))
    const replies = requester(ws)(missing.map(piece => ({"#": root, piece})))
    missing.forEach((index, i) => {
      const stored = replies[i]!.then(async reply => {
        if (!reply || !(await verifyPiece(list, index, reply.bytes))) return

        await writePiece(root, index, reply.bytes)
      })
        .catch(err => console.log("error storing blob piece:", err))
        .finally(() => fetching.delete(key(index)))
      fetching.set(key(index), stored)
    })
    await Promise.all(indices.map(index => fetching.get(key(index))))
  }

  // The connections a read asks, in order, which a client sets to its open
  // relays.
  let readFrom = (): UnifiedWebSocket[] => []
  // The connections a relay asks for a blob it doesn't have, which it sets to
  // its open connections. A client asks nobody.
  let findFrom = (): UnifiedWebSocket[] => []

  type Holder = {
    ws: UnifiedWebSocket
    list: Uint8Array
    size?: number
    at: number
  }

  // Blobs a relay has found on one of its connections, by root, so their
  // pieces can be passed on from there. They're forgotten once unused for
  // FOUND_TTL, or when the connection closes.
  const found = new Map<string, Holder>()
  const finding = new Map<string, Promise<Holder | null>>()
  const pruneFound = setInterval(() => {
    for (const [root, holder] of found) {
      if (Date.now() - holder.at > FOUND_TTL) found.delete(root)
    }
  }, FOUND_TTL)
  if (pruneFound.unref) pruneFound.unref()

  // Asks each of a relay's connections, except the one asking, for a blob's
  // piece list, and resolves with the first connection whose list is checked
  // against the root, or null when none has it. Nothing is stored, see
  // passPiece.
  const find = (
    root: string,
    asking?: UnifiedWebSocket,
  ): Promise<Holder | null> => {
    const known = found.get(root)
    if (known?.ws.readyState === WebSocket.OPEN) {
      known.at = Date.now()
      return Promise.resolve(known)
    }
    found.delete(root)
    if (finding.has(root)) return finding.get(root)!

    const search = new Promise<Holder | null>(resolve => {
      const connections = findFrom().filter(ws => ws !== asking)
      let left = connections.length
      if (left === 0) resolve(null)
      for (const ws of connections) {
        const [asked] = requester(ws)([{"#": root, list: true}])
        asked!.then(async reply => {
          if (reply && (await verifyList(root, reply.bytes))) {
            const list = new Uint8Array(reply.bytes)
            const size = reply.size
            resolve({ws, list, size, at: Date.now()})
          }
          if (--left === 0) resolve(null)
        })
      }
    })
      .then(holder => {
        if (holder) found.set(root, holder)
        return holder
      })
      .finally(() => finding.delete(root))
    finding.set(root, search)
    return search
  }

  // Gets a piece of a blob a relay doesn't have from the connection that
  // has it, checked against its piece list, without storing it.
  const passPiece = async (
    root: string,
    index: unknown,
    asking: UnifiedWebSocket,
  ): Promise<Uint8Array | null> => {
    const holder = await find(root, asking)
    if (!holder || !Number.isInteger(index) || (index as number) < 0) {
      return null
    }

    const piece = index as number
    const [asked] = requester(holder.ws)([{"#": root, piece}])
    const reply = await asked!
    if (!reply || !(await verifyPiece(holder.list, piece, reply.bytes))) {
      return null
    }

    return reply.bytes
  }

  // Fetches a blob a put refers to from the connection the put came from,
  // unless it's complete here, and returns an error when it can't be
  // fetched. maxBlobSize and storage limits only decide what a relay stores,
  // so a blob over either isn't fetched, but the put is still applied, and
  // the blob is passed on from a connection that has it when it's read.
  const fetchBlob = async (
    ws: UnifiedWebSocket,
    root: string,
    owners: Set<string>,
  ): Promise<string | null> => {
    if ((await progress(root)) === 100) return null

    const list = (await store.blob.list(root)) ?? (await fetchList(ws, root))
    if (!list) return `error blob ${root} couldn't be fetched`

    // The list gives the blob's size to within a piece, and its last piece
    // gives the rest.
    const count = listCount(list)
    const size =
      (await store.blob.has(root))?.size ??
      (count === 0 ? 0 : (count - 1) * PIECE_SIZE + 1)
    if (size > maxBlobSize) return null

    // A blob counts once towards each owner of a rel to it, so only an owner
    // who doesn't refer to it yet has it added.
    for (const owner of owners) {
      if (!options.userLimit || !owner) continue

      const {owned} = await store.blob.ref(root, owner, 0)
      const limit = userLimits.get(owner) ?? defaultLimit
      if (owned === 0 && (userStorage.get(owner) ?? 0) + size > limit) {
        return null
      }
    }

    await store.blob.start(root, list)
    // Pieces another put is already fetching are waited for, and any it
    // didn't get are asked for again here.
    for (let tries = 0; tries < 2; tries++) {
      const {pieces} = (await store.blob.has(root))!
      const missing = [...Array(count).keys()].filter(i => !hasPiece(pieces, i))
      if (missing.length === 0) break

      await fetchPieces(ws, root, list, missing)
    }
    if ((await progress(root)) !== 100) {
      return `error blob ${root} couldn't be fetched`
    }

    return null
  }

  // A relay only takes a rel to a blob once it has the whole blob, which it
  // fetches from the connection the put came from, unless it doesn't store
  // the blob (see fetchBlob). Where a property needs a signature, it's
  // checked first, so an unsigned put can't make a relay download anything.
  // Returns an error when a blob can't be fetched, so the put isn't applied.
  const holdBlobs = async (
    data: Graph,
    ws: UnifiedWebSocket,
  ): Promise<string | null> => {
    // The owners of the rels to each blob, by root.
    const owners = new Map<string, Set<string>>()
    for (const [soul, node] of Object.entries(data)) {
      if (!utils.obj.is(node) || !utils.obj.is(node._)) continue

      // The root each blob rel refers to, by key.
      const rels = new Map<string, string>()
      for (const key of Object.keys(node)) {
        const id = utils.rel.is(node[key])
        if (key !== "_" && isBlob(id)) rels.set(key, id.slice(1))
      }
      if (rels.size === 0) continue

      // Ham.mix drops a property without the signature it needs, so a blob
      // isn't fetched for it.
      const own = utils.obj.own(node, utils.userPublicKey)
      const pub = typeof own === "string" ? own : ""
      if (pub || options.secure || soul[0] === "~") {
        if (!pub) continue

        const keys = [...rels.keys()]
        const signed = await SEA.verifyProperties(soul, node, keys, pub, false)
        for (const key of keys) if (!signed.has(key)) rels.delete(key)
      }
      for (const root of rels.values()) {
        if (!owners.has(root)) owners.set(root, new Set())
        owners.get(root)!.add(pub)
      }
    }

    for (const [root, rootOwners] of owners) {
      const err = await fetchBlob(ws, root, rootOwners)
      if (err) return err
    }
    return null
  }

  const listen: ListenMap = Object.create(null)

  const pendingReferences = new Set<string>()
  const hasNode = new Set<string>()
  // When each soul in the graph was last read or written, so the ones used
  // longest ago are removed first when memory is freed. Only souls in the
  // graph are recorded, since trimGraph forgets them as they're removed.
  const used = new Map<string, number>()
  const use = (souls: string[]): void => {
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
  const checkMemory = (): void => {
    const now = Date.now()
    if (now - lastMemoryCheck < MEMORY_CHECK_INTERVAL) return

    lastMemoryCheck = now
    if (!isNode || !os || !v8) {
      if (!options.indexedDB) return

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

  const isServer =
    isNode && !!(options.wss || options.server || options.port != null)
  // Called with the properties a client has read that are still signed the
  // way they were before property signatures, so their owner can sign them
  // again. Servers don't accept them from the network, they only serve what
  // they've already stored.
  let onLegacy: ((data: LegacyData) => void) | null = null

  // Debounce client-side wire update checks: skip if the same lex was checked
  // recently. Keyed by "soul" or "soul.property", and cleared on connect so
  // updates missed while offline are always checked for.
  const recentChecks = new Map<string, number>()
  const recentCheckTTL = 10000 // 10 seconds

  // Whether a client should check peers for updates to data it has just
  // answered locally. Other kinds of lex query are always checked.
  const shouldCheck = (lex: Lex): boolean => {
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

  const pendingTimeouts = new Map<string, Lex>()
  const offlineTimeouts = new Map<string, ReturnType<typeof setTimeout>>()

  const hasSoul = async (soul: string): Promise<boolean> => {
    if (graph[soul]) return true
    return new Promise(resolve => {
      store.get({"#": soul}, (err, data) => {
        resolve(!err && !!data && !!data[soul])
      })
    })
  }

  const isTestEnv =
    isNode && (globalThis.WebSocket as unknown) !== wsModule?.WebSocket
  const rateLimiter = createRateLimiter(isTestEnv)
  const connectionManager = createConnectionManager(
    options.maxConnections || 1000,
  )

  // User storage limiting — server-side only, requires options.userLimit: true.
  const DEFAULT_STORAGE_LIMIT = 1 // 1 MB
  const defaultLimit =
    (typeof options.defaultLimit === "number"
      ? options.defaultLimit
      : DEFAULT_STORAGE_LIMIT) * 1048576
  const userStorage = new Map<string, number>() // Map<pubkey, totalBytes>
  const userLimits = new Map<string, number>() // Map<pubkey, maxBytes> converted from MB in .user_limit.json
  let saveStorageTimer: ReturnType<typeof setTimeout> | null = null

  const loadUserStorage = (cb?: () => void): void => {
    fs!.readFile(
      `${options.file}/../.user_storage.json`,
      "utf8",
      (err: NodeJS.ErrnoException | null, raw: string) => {
        if (err) {
          if (cb) cb()
          return
        }
        try {
          const data = JSON.parse(raw) as Record<string, unknown>
          userStorage.clear()
          for (const [pub, total] of Object.entries(data)) {
            if (typeof total === "number") userStorage.set(pub, total)
          }
        } catch {
          // Invalid JSON — start with empty map.
        }
        if (cb) cb()
      },
    )
  }

  const saveUserStorage = (): void => {
    if (saveStorageTimer) return
    const t = setTimeout(() => {
      saveStorageTimer = null
      const data: Record<string, number> = {}
      for (const [pub, total] of userStorage) {
        data[pub] = total
      }
      fs!.writeFile(
        `${options.file}/../.user_storage.json`,
        JSON.stringify(data),
        (err: NodeJS.ErrnoException | null) => {
          if (err) console.warn("saveUserStorage error:", err)
        },
      )
    }, 5000)
    if ((t as unknown as {unref?: () => void}).unref)
      (t as unknown as {unref: () => void}).unref()
    saveStorageTimer = t
  }

  const loadUserLimits = (cb?: () => void): void => {
    fs!.readFile(
      `${options.file}/../.user_limit.json`,
      "utf8",
      (err: NodeJS.ErrnoException | null, raw: string) => {
        if (err) {
          if (cb) cb()
          return
        }
        try {
          const data = JSON.parse(raw) as Record<string, unknown>
          userLimits.clear()
          for (const [pub, limit] of Object.entries(data)) {
            if (typeof limit === "number") userLimits.set(pub, limit * 1048576)
            // Non-numeric values silently ignored — fall back to defaultLimit at use time.
          }
        } catch {
          // Invalid JSON — userLimits stays empty.
        }
        if (cb) cb()
      },
    )
  }

  const formatBytes = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`
    if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`
    return `${(bytes / 1073741824).toFixed(1)} GB`
  }

  const logStorageSummary = (): void => {
    const userCount = userStorage.size
    const defLimitStr =
      defaultLimit === 0 ? "unlisted users blocked" : formatBytes(defaultLimit)
    console.log(
      `[HOLSTER] Per-user storage limits enabled (${userCount} user${userCount !== 1 ? "s" : ""}, default: ${defLimitStr})`,
    )
    const sorted = [...userStorage.entries()].sort(([, a], [, b]) => b - a)
    const logUser = (pub: string): void => {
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
  const check = async (
    data: Graph,
    send: (msg: string) => {err?: string} | void,
    cb?: (err?: string | null) => void,
    created?: string[],
  ): Promise<boolean> => {
    const key = utils.userPublicKey

    for (const soul of Object.keys(data)) {
      if (created && created.includes(soul)) continue

      const pub = utils.obj.own(data[soul] as Record<string, unknown>, key)
      // An update without a public key only needs to know whether the stored
      // node has one, so that one property is looked up rather than the whole
      // node. An update with a public key also needs to tell a new soul apart
      // from an existing node without one, which only a full-node lookup can.
      const lex: Lex = pub === undefined ? {"#": soul, ".": key} : {"#": soul}
      const msg = await new Promise<WireMessage>(res => {
        getWithCallback(lex, res, send, {put: true})
      })
      if (msg.err) {
        if (cb) cb(msg.err)
        return false
      }

      const existing = msg.put && msg.put[soul]
      if (!existing) continue

      // A lookup for one property gives it as null when it isn't stored.
      const owner =
        utils.obj.own(existing as Record<string, unknown>, key) ?? undefined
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
  const accepted = (msg: WireMessage): WireMessage => {
    if (!msg.put) return msg

    const put: Graph = {}
    for (const [soul, node] of Object.entries(msg.put)) {
      // A blob's node is never in the graph, so it's passed on as it is when
      // its size is one a blob can have, and as null otherwise.
      if (isBlob(soul)) {
        const size = utils.obj.is(node)
          ? (node as Record<string, unknown>).size
          : undefined
        put[soul] =
          Number.isSafeInteger(size) && (size as number) >= 0
            ? node
            : (null as never)
        continue
      }

      const current = utils.obj.own(graph, soul)
      if (!utils.obj.is(node) || !current) {
        put[soul] = null as never
        continue
      }

      const result: GraphNode = {_: {"#": soul, ">": {}}}
      for (const key of Object.keys(node)) {
        if (key === "_" || !Object.hasOwn(current, key)) continue

        result[key] = current[key]!
        result._[">"][key] = current._[">"][key]!
        const sig = utils.obj.own(current._.s, key)
        if (sig) {
          if (!result._.s) result._.s = {}
          result._.s[key] = sig
        }
      }
      put[soul] = (Object.keys(result).length > 1 ? result : null) as never
    }
    return {...msg, put}
  }

  const get = (
    msg: {get: Lex; "#": string},
    send: (msg: string) => void,
  ): void => {
    const reply = async (ack?: Graph, err?: string | null): Promise<void> => {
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

    const soul = msg.get["#"]
    if (isBlob(soul)) {
      blobNode(soul).then(node => reply(node ? {[soul]: node} : undefined))
      return
    }

    use([soul])
    const ack = Get(msg.get, graph)
    if (ack) {
      reply(ack)
      return
    }

    store.get(msg.get, (err, ack) => reply(ack, err))
  }

  // from is the connection a put arrived on, which a relay fetches the blobs
  // it refers to from, and answers on.
  const put = async (
    msg: {put: Graph; "#": string},
    send: (msg: string) => void,
    from?: UnifiedWebSocket,
  ): Promise<void> => {
    // A blob's node only comes from the blob store, so it's never put.
    for (const soul of Object.keys(msg.put)) {
      if (isBlob(soul)) delete msg.put[soul]
    }
    if (Object.keys(msg.put).length === 0) return

    // Fetching blobs can take longer than a relay remembers where a message
    // came from, so it answers on the put's connection directly.
    const reply =
      isServer && from
        ? (data: string): void => {
            if (from.readyState === WebSocket.OPEN) from.send(data)
          }
        : send
    if (isServer && from) {
      let err: string | null = null
      try {
        err = await holdBlobs(msg.put, from)
      } catch (error) {
        err = `error fetching blobs: ${error}`
      }
      if (err) {
        reply(
          JSON.stringify({
            "#": dup.track(utils.text.random(9)),
            "@": msg["#"],
            err,
          }),
        )
        return
      }
    }

    // Capture old graph sizes for user souls before Ham.mix updates graph in place.
    const oldGraphBytes: Record<string, number> = {}
    if (options.userLimit) {
      for (const [soul, node] of Object.entries(msg.put)) {
        if (node && node[utils.userPublicKey] && graph[soul]) {
          oldGraphBytes[soul] = JSON.stringify(graph[soul]).length
        }
      }
    }

    if (!(await check(msg.put, send as never))) return

    const update = await Ham.mix(
      msg.put,
      graph,
      options.secure || false,
      listen,
      !isServer,
    )
    use(Object.keys(update.now))
    checkMemory()
    if (onLegacy && Object.keys(update.legacy).length !== 0) {
      // Each value is the one the graph now has for its key.
      const legacy: LegacyData = {}
      for (const [soul, keys] of Object.entries(update.legacy)) {
        const node = msg.put[soul]!
        const data: Record<string, GraphValue> = {
          [utils.userPublicKey]: node[utils.userPublicKey]!,
        }
        for (const key of keys) data[key] = node[key]!
        legacy[soul] = data
      }
      onLegacy(legacy)
    }
    if (Object.keys(update.now).length === 0) {
      if (Object.keys(update.defer).length !== 0) {
        setTimeout(
          () => put({put: update.defer, "#": msg["#"]}, send),
          update.wait,
        )
      } else if (isServer && from) {
        // A relay answers a put it already has too, so a writer that sends a
        // put again knows it arrived.
        reply(
          JSON.stringify({
            "#": dup.track(utils.text.random(9)),
            "@": msg["#"],
            err: null,
          }),
        )
      }
      return
    }

    const finish = (err?: string | null): void => {
      if (err) console.warn("store.put", err)
      reply(
        JSON.stringify({
          "#": dup.track(utils.text.random(9)),
          "@": msg["#"],
          err: err,
        }),
      )
      update.listeners.forEach(cb => cb())
    }

    if (!options.userLimit) {
      store.put(update.now, finish)
    } else {
      const toStore: Graph = {}
      for (const [soul, node] of Object.entries(update.now)) {
        const pub = node![utils.userPublicKey] as string | undefined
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

  // Gets a blob's node from the local blob store, or asks peers when it isn't
  // known here. Their reply isn't stored, see put.
  const getBlob = async (
    lex: Lex,
    cb: (msg: WireMessage) => void,
    send: (msg: string) => {err?: string} | void,
    opts: WireOptions,
  ): Promise<void> => {
    const soul = lex["#"]
    const node = await blobNode(soul)
    if (node || opts?.put) {
      cb({put: {[soul]: node}} as WireMessage)
      return
    }

    const track = utils.text.random(9)
    queue[track] = cb
    pendingTimeouts.set(track, lex)
    const sent = send(JSON.stringify({"#": dup.track(track), get: lex}))
    if (sent && sent.err) {
      cb({err: sent.err})
      delete queue[track]
      pendingTimeouts.delete(track)
    }
  }

  const getWithCallback = (
    lex: Lex,
    cb: (msg: WireMessage) => void,
    send: (msg: string) => {err?: string} | void,
    _opt?: WireOptions,
  ): void => {
    if (!cb) return

    const opts = _opt || {}
    if (isBlob(lex["#"])) {
      getBlob(lex, cb, send, opts)
      return
    }

    checkMemory()
    use([lex["#"]])

    const fast = opts.fast || (!lex["."] && hasNode.has(lex["#"]))
    const ack = Get(lex, graph, fast)
    const track = utils.text.random(9)
    const request = JSON.stringify({
      "#": dup.track(track),
      get: lex,
    })

    // Asks peers for anything newer than the local copy, which was already
    // used to answer, so nothing waits on the reply. The fingerprint lets a
    // relay skip the reply when the copy is unchanged.
    const checkForUpdates = async (node: GraphNode): Promise<void> => {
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
      if (!isNode && !opts.put && shouldCheck(lex)) {
        checkForUpdates(ack[lex["#"]]!)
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
            graph[soul] = {...node} as unknown as Graph[string]
            continue
          }
          for (const [key, value] of Object.entries(node)) {
            if (key === "_" || key === "__proto__") continue
            const gNode = graph[soul] as unknown as Record<string, unknown>
            if (typeof utils.obj.own(gNode, key) !== "undefined") continue
            gNode[key] = value
            const meta = (node as unknown as GraphNode)._
            const state = utils.obj.own(meta?.[">"], key)
            if (typeof state !== "undefined") {
              const gMeta = (graph[soul] as unknown as GraphNode)._
              gMeta[">"][key] = state
              const sig = utils.obj.own(meta.s, key)
              if (sig) {
                if (!gMeta.s) gMeta.s = {}
                gMeta.s[key] = sig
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

      if (err) console.log(err)

      // Put requests only need a local answer — skip the wire round-trip.
      if (opts && opts.put) {
        const id = lex["#"]
        const ack: Record<string, null | Record<string, null>> = {[id]: null}
        if (typeof lex["."] === "string") {
          ack[id] = {[lex["."]]: null}
        }
        cb({put: ack as never})
        return
      }

      queue[track] = cb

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

  const api = (send: (msg: string) => {err?: string} | void): WireAPI => {
    return {
      get: (lex, cb, _opt) => {
        if (lex && typeof lex["."] === "number") {
          lex = {...lex, ".": String(lex["."])}
        }
        if (lex && lex["#"]) {
          pendingReferences.add(lex["#"])
        }
        getWithCallback(lex, cb, send, _opt)
      },
      // Stores bytes, a Uint8Array or a Blob, in the local blob store and
      // returns their root. A Blob is read a piece at a time, once to hash it
      // and again to store it, so it's never held in memory.
      blob: async bytes => {
        const {root, list, size} = await hash(bytes)
        // Nothing refers to it until a rel to it is written.
        await store.blob.start(root, list)
        for (let i = 0; i < pieceCount(size); i++) {
          await writePiece(root, i, await piece(bytes, i))
        }
        return root
      },
      read: async (root, start, end) => {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) {
          return null
        }
        if (start < 0 || end < start) return null
        if (start === end) return new Uint8Array(0)

        const [first, last] = pieceRange(start, end)
        // The piece list is checked against the root, so unlike a size from
        // a relay it's known to be right. A range past its last piece, or
        // past the blob's size once its last piece is stored, isn't asked
        // for.
        const inBlob = async (list: Uint8Array): Promise<boolean> => {
          if (last >= listCount(list)) return false

          const has = await store.blob.has(root)
          return has!.size === undefined || end <= has!.size
        }
        const missing = async (): Promise<number[]> => {
          const has = await store.blob.has(root)
          const indices: number[] = []
          for (let i = first; i <= last; i++) {
            if (!hasPiece(has!.pieces, i)) indices.push(i)
          }
          return indices
        }

        try {
          let list = await store.blob.list(root)
          if (list && !(await inBlob(list))) return null

          let needed = list ? await missing() : null
          for (const ws of readFrom()) {
            if (needed?.length === 0) break

            if (!list) {
              list = await fetchList(ws, root)
              if (!list) continue

              await store.blob.start(root, list)
              if (!(await inBlob(list))) return null

              needed = await missing()
            }
            await fetchPieces(ws, root, list, needed!)
            needed = await missing()
          }
          // The last piece gives the blob's size, which the range is checked
          // against again.
          if (needed?.length !== 0 || !(await inBlob(list!))) return null

          return await store.blob.read(root, start, end)
        } catch (err) {
          console.log("error reading blob:", err)
          return null
        }
      },
      progress: ((root: string, cb?: (percent: number) => void) => {
        if (!cb) return progress(root)

        // Pieces are stored at the same time, so their percentages can
        // arrive out of order. A listener is only told one higher than the
        // last.
        let told = -1
        const tell = (percent: number): void => {
          if (percent <= told) return

          told = percent
          cb(percent)
        }
        if (!progressing.has(root)) progressing.set(root, new Set())
        progressing.get(root)!.add(tell)
        progress(root).then(tell)
        return () => {
          const listeners = progressing.get(root)!
          listeners.delete(tell)
          if (listeners.size === 0) progressing.delete(root)
        }
      }) as WireAPI["progress"],
      put: async (data, cb, created) => {
        if (Object.keys(data).some(isBlob)) {
          if (cb) cb("error a blob's soul can't be put")
          return
        }

        const oldGraphBytes: Record<string, number> = {}
        if (options.userLimit) {
          for (const [soul, node] of Object.entries(data)) {
            if (node && node[utils.userPublicKey] && graph[soul]) {
              oldGraphBytes[soul] = JSON.stringify(graph[soul]).length
            }
          }
        }
        if (!(await check(data, send as never, cb, created))) {
          return
        }

        const update = await Ham.mix(
          data,
          graph,
          options.secure || false,
          listen,
          !isServer,
        )
        use(Object.keys(update.now))
        checkMemory()
        if (Object.keys(update.now).length === 0) {
          if (cb) cb(null)
          return
        }

        if (options.userLimit) {
          for (const [soul, node] of Object.entries(update.now)) {
            const pub = node![utils.userPublicKey] as string | undefined
            if (!pub) continue
            const limit = userLimits.get(pub) ?? defaultLimit
            const current = userStorage.get(pub) ?? 0
            const oldBytes = oldGraphBytes[soul] ?? 0
            const newBytes = graph[soul]
              ? JSON.stringify(graph[soul]).length
              : 0
            const updated = Math.max(0, current - oldBytes + newBytes)
            // A write that doesn't grow this user's total usage (e.g. a
            // delete) is always let through, even past the limit -
            // otherwise a user already over quota could never delete
            // anything to get back under it. Only a write that both grows
            // usage and pushes the total past the limit is rejected.
            if (updated > current && updated > limit) {
              if (cb) cb("storage limit exceeded")
              return
            }
            userStorage.set(pub, updated)
            saveUserStorage()
          }
        }

        for (const node of Object.values(update.now)) {
          if (utils.obj.is(node)) {
            for (const value of Object.values(node)) {
              const soulId = utils.rel.is(value as GraphValue)
              if (soulId) {
                pendingReferences.add(soulId)
              }
            }
          }
        }

        store.put(update.now, err => {
          if (cb) cb(err)
          update.listeners.forEach(l => l())
        })

        const sendResult = send(
          JSON.stringify({
            "#": dup.track(utils.text.random(9)),
            put: data,
          }),
        )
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
          listen[soul]!.push({".": lex["."], cb: cb as never})
        } else {
          listen[soul] = [{".": lex["."], cb: cb as never}]
        }
        if (_get) getWithCallback(lex, cb as never, send, _opt)
      },
      off: (lex, cb) => {
        const soul = lex && lex["#"]
        if (!soul || !listen[soul]) return

        if (cb) {
          const found = listen[soul]!.find(l => l.cb === (cb as never))
          if (found) {
            listen[soul]!.splice(listen[soul]!.indexOf(found), 1)
          }
        } else {
          delete listen[soul]
        }
      },
      legacy: cb => {
        onLegacy = cb
      },
    }
  }

  if (isServer) {
    let wss = options.wss
    let clients = (): WebSocket[] =>
      (wss as {clients?: () => WebSocket[]}).clients?.() || []
    if (!wss) {
      const config = options.server
        ? {server: options.server}
        : {port: options.port}
      wss = new wsModule!.WebSocketServer(config)
      clients = () =>
        Array.from((wss as {clients: Set<WebSocket>}).clients || [])
    }

    // The largest binary frame a relay takes: a piece, or the piece list of
    // the largest blob it accepts, with room for the frame's JSON.
    const maxFrameSize =
      Math.max(PIECE_SIZE, listSize(maxBlobSize)) + FRAME_JSON_SIZE

    // Which client each message came from, so an answer to it goes back only
    // to that client rather than to every connected client.
    const origins = new Map<string, {ws: WebSocket; at: number}>()
    const originTTL = 30000
    const pruneOrigins = setInterval(() => {
      const now = Date.now()
      for (const [id, origin] of origins) {
        if (now - origin.at > originTTL) origins.delete(id)
      }
    }, originTTL)
    if (pruneOrigins.unref) pruneOrigins.unref()

    const send = (data: string, isBinary?: boolean): void => {
      const msg = JSON.parse(data) as WireMessage
      const trackId = msg["#"]
      if (trackId && pendingTimeouts.has(trackId)) {
        const lex = pendingTimeouts.get(trackId)!
        pendingTimeouts.delete(trackId)

        setTimeout(
          () => {
            const cb = queue[trackId]
            if (cb) {
              const id = lex["#"]
              const ack: Graph = {[id]: null as never}
              if (typeof lex["."] === "string") {
                ack[id] = {[lex["."]]: null} as never
              }
              cb({put: ack})
              delete queue[trackId]
            }
          },
          isTestEnv ? 100 : 10000,
        )
      }

      const origin = msg["@"] ? origins.get(msg["@"]) : undefined
      const targets = origin ? [origin.ws] : clients()
      targets.forEach(client => {
        const ws = client as UnifiedWebSocket
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(data, {binary: isBinary})
        } else if (ws) {
          const retryHandler = ws._retryHandler || createRetryHandler()
          ws._retryHandler = retryHandler

          if (retryHandler.shouldRetry()) {
            const delay = retryHandler.getDelay()
            retryHandler.increment()

            setTimeout(() => {
              if (ws && ws.readyState === WebSocket.OPEN) {
                retryHandler.reset()
                ws.send(data, {binary: isBinary})
              }
            }, delay)
          }
        }
      })
    }

    if (options.userLimit) {
      loadUserStorage(() => loadUserLimits(() => logStorageSummary()))
      setInterval(loadUserLimits, 60000).unref()
    }
    findFrom = () =>
      clients().filter(
        client => client.readyState === WebSocket.OPEN,
      ) as unknown as UnifiedWebSocket[]
    ;(
      wss as unknown as {
        on: (event: string, cb: (ws: UnifiedWebSocket) => void) => void
      }
    ).on("connection", (ws: UnifiedWebSocket) => {
      if (!connectionManager.add(ws)) {
        console.log("Connection limit reached, rejecting connection")
        ws.close(1013, "Connection limit reached - try again later")
        return
      }

      const clientId = utils.text.random(9)
      console.log(`New WebSocket client connected: ${clientId}`)

      ws.on?.("error", ((...args: unknown[]) => {
        const error = args[0] as Error
        console.log("WebSocket error:", error)
        connectionManager.remove(ws)
      }) as (...args: unknown[]) => void)

      ws.on?.("close", (() => {
        console.log(`WebSocket client disconnected: ${clientId}`)
        connectionManager.remove(ws)
      }) as (...args: unknown[]) => void)

      ws.on?.("message", ((...args: unknown[]) => {
        const data = args[0] as Buffer
        const isBinary = args[1] as boolean | undefined
        // Binary frames carry a blob's bytes, everything else is JSON. Node's
        // websocket server says which a message is, mock-socket doesn't.
        const binary = isBinary ?? typeof data !== "string"
        // maxMessageSize is for graph messages. A binary frame holds a piece
        // or a piece list, so it's checked against the larger of those.
        const validation = validateMessage(
          data,
          binary ? maxFrameSize : options.maxMessageSize,
        )
        if (!validation.valid) {
          console.warn(`Invalid message: ${validation.error}`)
          ws.send(JSON.stringify({error: validation.error}))
          return
        }

        let msg: WireMessage
        let bytes: Uint8Array | null = null
        if (binary) {
          const decoded = frame.decode(data)
          if (!decoded) {
            ws.send(JSON.stringify({error: "Invalid frame"}))
            return
          }
          msg = decoded.msg as WireMessage
          bytes = decoded.bytes
        } else {
          const parseResult = safeJSONParse(data, options.maxMessageSize)
          if (!parseResult.success) {
            console.warn(`JSON parse error: ${parseResult.error}`)
            ws.send(JSON.stringify({error: "Invalid JSON"}))
            return
          }
          msg = parseResult.data!
        }
        if (!utils.obj.is(msg)) return
        if (!msg["#"]) return // Incoming messages must have '#'
        if (dup.check(msg["#"])) return

        // Blob messages go to and from this connection only, and are bounded
        // by how many are answered at once rather than by the rate limit.
        if (msg.blob) {
          dup.track(msg["#"])
          if (msg["@"]) blobReply(msg, bytes)
          else answerBlob(msg, ws)
          return
        }

        const delay = rateLimiter.getDelay(clientId)
        if (delay > 0) {
          const throttleCount = rateLimiter.getThrottleCount(clientId)
          console.log(
            `Client ${clientId}: rate limit exceeded, delay would be ${delay}ms, dropping message (throttle count: ${throttleCount})`,
          )
          if (rateLimiter.shouldDisconnect(clientId)) {
            console.log(
              `Client ${clientId}: Disconnecting after ${throttleCount} throttle violations`,
            )
            ws.close(1008, "Rate limit violations")
            return
          }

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

        const processMessage = async (): Promise<void> => {
          dup.track(msg["#"]!)
          origins.set(msg["#"]!, {ws: ws as WebSocket, at: Date.now()})

          if (msg.get) get(msg as never, send)
          if (msg.put) await put(msg as never, send, ws)

          // An answer to this relay's own request stops here, and anything
          // else is passed on, except a get for a blob's node, which this
          // relay answers itself (see blobNode). A peer without the blob
          // would answer null.
          const id = msg["@"]
          const cb = queue[id!]
          if (cb) {
            delete (msg as {"#"?: string})["#"]
            delete (msg as {"@"?: string})["@"]
            cb(accepted(msg))
            delete queue[id!]
          } else if (!isBlob(msg.get?.["#"])) {
            send(data.toString(), isBinary)
          }
        }

        if (delay > 0) {
          setTimeout(processMessage, delay)
        } else {
          processMessage()
        }
      }) as (...args: unknown[]) => void)
    })
    return api(send)
  }

  // Browser logic
  const peers: WebSocket[] = []
  readFrom = () =>
    peers.filter(
      peer => peer.readyState === WebSocket.OPEN,
    ) as UnifiedWebSocket[]
  let clientThrottled = false
  let throttleUntil = 0
  let messageQueue: string[] = []
  let offlinePuts: string[] = []
  // In a browser with IndexedDB, the souls written while offline are listed
  // in localStorage. Their data is already in the store, so it can still be
  // sent if the app restarts before it's back online. The list is cleared
  // once every write made offline has been sent, and every write that refers
  // to a blob has been acknowledged.
  const offlineKey = "holster-offline-" + options.file
  const keepOffline = !!options.indexedDB && typeof localStorage !== "undefined"
  const unsent = new Set<string>()
  // Writes that refer to blobs, by message id, until a relay acknowledges
  // them. A relay only does once it has fetched the blobs, which can take a
  // while, so they're sent again if the connection drops first.
  const unacknowledged = new Map<string, string>()
  const refersToBlob = (put: Graph): boolean =>
    Object.values(put).some(
      node =>
        utils.obj.is(node) &&
        Object.values(node).some(value =>
          isBlob(utils.rel.is(value as GraphValue)),
        ),
    )
  let loadingOffline = 0
  const offlineSouls = (): string[] => {
    try {
      return JSON.parse(localStorage.getItem(offlineKey) as string) ?? []
    } catch {
      return []
    }
  }
  const listOffline = (souls: string[]): void => {
    try {
      const list = new Set([...offlineSouls(), ...souls])
      localStorage.setItem(offlineKey, JSON.stringify([...list]))
    } catch (err) {
      console.log("error listing offline souls:", err)
    }
  }
  const clearOffline = (): void => {
    if (unsent.size > 0 || loadingOffline > 0) return

    try {
      localStorage.removeItem(offlineKey)
    } catch (err) {
      console.log("error clearing offline souls:", err)
    }
  }
  let queueProcessor: NodeJS.Timeout | null = null
  const maxQueueLength = options.maxQueueLength || 10000

  const startResponseTimeout = (
    trackId: string,
    lex: Lex,
    delay = isTestEnv ? 100 : 10000,
  ): ReturnType<typeof setTimeout> => {
    return setTimeout(() => {
      offlineTimeouts.delete(trackId)
      pendingTimeouts.delete(trackId)
      const cb = queue[trackId]
      if (cb) {
        const id = lex["#"]
        const ack: Graph = {[id]: null as never}
        if (typeof lex["."] === "string") {
          ack[id] = {[lex["."]]: null} as never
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

  const takeToken = (): boolean => {
    const now = Date.now()
    tokens = Math.min(burstSize, tokens + ((now - tokensAt) * sendRate) / 1000)
    tokensAt = now
    if (tokens < 1) return false

    tokens--
    return true
  }

  const scheduleQueue = (delay: number): void => {
    if (!queueProcessor) queueProcessor = setTimeout(processQueue, delay)
  }

  const isOnline = (): boolean =>
    peers.some(peer => peer && peer.readyState === WebSocket.OPEN)

  // Sends the message at the front of the queue, or sets it aside when
  // offline.
  const processMessage = (): void => {
    const data = messageQueue.shift()!
    const sent = sendToPeers(data)
    const msg = JSON.parse(data) as WireMessage
    const trackId = msg["#"]

    const blobs = !!msg.put && refersToBlob(msg.put)
    if (blobs) unacknowledged.set(trackId!, data)
    // Hold offline PUTs separately so they don't block GET messages behind
    // them. They'll be flushed back to the front of the queue on reconnect.
    if (!sent && msg.put) {
      offlinePuts.push(data)
      if (keepOffline) {
        unsent.add(data)
        listOffline(Object.keys(msg.put))
      }
    } else if (sent && blobs && keepOffline) {
      // Kept listed until it's acknowledged.
      unsent.add(data)
      listOffline(Object.keys(msg.put!))
    } else if (sent && keepOffline && unsent.delete(data)) {
      clearOffline()
    }

    // A GET with no pending callback was already served from the local
    // store, so nothing is waiting for its response.
    if (!trackId || !pendingTimeouts.has(trackId)) return

    const lex = pendingTimeouts.get(trackId)!
    if (sent) {
      if (offlineTimeouts.has(trackId)) {
        clearTimeout(offlineTimeouts.get(trackId)!)
        offlineTimeouts.delete(trackId)
      }
      startResponseTimeout(trackId, lex)
    } else if (!offlineTimeouts.has(trackId)) {
      // Offline, so answer straight away that nothing was found.
      offlineTimeouts.set(trackId, startResponseTimeout(trackId, lex, 0))
    }
  }

  const processQueue = (): void => {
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

  const sendToPeers = (data: string): boolean => {
    let sentToAtLeastOne = false
    peers.forEach(peer => {
      const ws = peer as UnifiedWebSocket
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(data)
        sentToAtLeastOne = true
      } else if (ws) {
        const retryHandler = ws._retryHandler || createRetryHandler()
        ws._retryHandler = retryHandler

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

  const send = (data: string): {err?: string} | void => {
    // Reject client-side, before ever attempting to send, rather than
    // silently succeeding locally while the receiving peer's own
    // validateMessage (wire.ts's server-side inbound check) drops it and
    // replies with an error nothing here is listening for - so a save
    // that's too big to ever sync would otherwise look like it worked.
    const maxMessageSize = options.maxMessageSize || 1024 * 1024
    if (data.length > maxMessageSize) {
      return {
        err: `Message too large (${data.length} > ${maxMessageSize} bytes). Reduce the size of the data being saved.`,
      }
    }
    if (messageQueue.length >= maxQueueLength) {
      return {
        err: `Message queue exceeded maximum length (${maxQueueLength}). Update query logic to request less data.`,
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

  if (!(options.peers instanceof Array) || options.peers.length === 0) {
    options.peers = [`ws://localhost:${options.port || 8765}`]
  }

  options.peers.forEach((peer: string) => {
    // Kept across attempts, so a client waits longer each time it fails to
    // connect, and never stops trying.
    const retryHandler = createRetryHandler(Infinity)
    const start = (): void => {
      let ws: WebSocket | null = new WebSocket(peer)
      // Binary frames arrive as an ArrayBuffer rather than a Blob.
      ws.binaryType = "arraybuffer"
      peers.push(ws)

      ws.onclose = () => {
        if (ws && peers.indexOf(ws) !== -1) {
          peers.splice(peers.indexOf(ws), 1)
        }
        ws = null
        // Writes no relay has acknowledged are sent again once a connection
        // opens.
        for (const data of unacknowledged.values()) {
          if (!offlinePuts.includes(data)) offlinePuts.push(data)
        }

        if (retryHandler.shouldRetry()) {
          const delay = isTestEnv ? 50 : retryHandler.getDelay()
          retryHandler.increment()
          const t = setTimeout(start, delay)
          if ((t as unknown as {unref?: () => void}).unref)
            (t as unknown as {unref: () => void}).unref()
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

      ws.onerror = (e: Event) => {
        console.log(e)
      }

      ws.onmessage = async (m: MessageEvent) => {
        // Binary frames carry a blob's bytes, everything else is JSON.
        const decoded =
          typeof m.data === "string"
            ? {msg: JSON.parse(m.data), bytes: null}
            : frame.decode(m.data as ArrayBuffer)
        const msg = decoded?.msg as WireMessage
        const bytes = decoded?.bytes ?? null
        if (!utils.obj.is(msg)) return
        if (!msg["#"]) return // Incoming messages must have '#'
        if (dup.check(msg["#"])) return

        // Blob messages go to and from this connection only.
        if (msg.blob) {
          dup.track(msg["#"])
          if (msg["@"]) blobReply(msg, bytes)
          else answerBlob(msg, ws as UnifiedWebSocket)
          return
        }

        if (msg.throttle && msg.err) {
          console.log(`Server throttling: ${msg.err}`)
          clientThrottled = true
          throttleUntil = Date.now() + msg.throttle
          return
        }

        dup.track(msg["#"]!)
        if (msg.get) get(msg as never, send as never)
        if (msg.put) {
          // Pre-pass: expand pendingReferences to include rels of every soul
          // that will be stored in this batch. This handles the case where a
          // server batch contains both a parent soul (e.g. day_soul with item
          // rels) and its child souls (item_souls), in any order — without the
          // pre-pass, a child soul that appears before its parent in the batch
          // would be missed because pendingReferences hasn't been updated yet.
          const hasSoulMap = new Map<string, boolean>()
          for (const [soul, node] of Object.entries(msg.put)) {
            const known = await hasSoul(soul)
            hasSoulMap.set(soul, known)
            if ((!known && !pendingReferences.has(soul)) || !utils.obj.is(node))
              continue
            for (const [, value] of Object.entries(node)) {
              const soulId = utils.rel.is(value as GraphValue)
              if (soulId) pendingReferences.add(soulId)
            }
          }

          // Main pass: filter using cached hasSoul results and the now-complete
          // pendingReferences set.
          const filteredPut: Graph = {}
          const pendingToDelete: string[] = []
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
            const filteredMsg = {put: filteredPut, "#": msg["#"]!}
            await put(filteredMsg, send as never)
          }

          // Safe to delete now — put() has run Ham.mix which updates graph
          // in-place, so hasSoul() will return true for these souls going
          // forward, making pendingReferences no longer needed for them.
          pendingToDelete.forEach(soul => pendingReferences.delete(soul))
        }

        const id = msg["@"]
        const acknowledged = unacknowledged.get(id!)
        if (acknowledged) {
          // A relay's error is final, so the write isn't sent again either
          // way.
          if (msg.err) console.log("error putting data:", msg.err)
          unacknowledged.delete(id!)
          offlinePuts = offlinePuts.filter(data => data !== acknowledged)
          if (keepOffline && unsent.delete(acknowledged)) clearOffline()
        }
        const cb = queue[id!]
        if (cb) {
          delete (msg as {"#"?: string})["#"]
          delete (msg as {"@"?: string})["@"]
          cb(accepted(msg))
          delete queue[id!]
        }
      }
    }
    start()
  })

  return api(send)
}

export default Wire
