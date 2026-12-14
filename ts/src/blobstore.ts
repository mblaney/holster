import {PIECE_SIZE, hasPiece, listCount, pieceRange} from "./blob.ts"
import * as utils from "./utils.ts"

const isNode = typeof process !== "undefined" && process.versions?.node != null
const fs = isNode
  ? await import(/*webpackIgnore: true*/ "node:fs/promises")
  : undefined

// The pieces present are saved at most this often while they arrive.
const SAVE_INTERVAL = 1000

// The removal queue, by root.
export type Queue = Record<string, number>

// A blob's metadata, and as it's saved in its .json file.
interface Meta {
  size?: number
  list?: Uint8Array
  have?: Uint8Array
  refs: Record<string, number>
}

interface MetaJson {
  size?: number
  list?: string
  have?: string
  refs: Record<string, number>
}

// Where a BlobStore keeps blobs.
export interface BlobBackend {
  readMeta: (root: string) => Promise<MetaJson | null>
  writeMeta: (root: string, json: MetaJson) => Promise<unknown>
  removeMeta: (root: string) => Promise<unknown>
  create: (root: string, length: number) => Promise<unknown> | void
  writePiece: (
    root: string,
    index: number,
    bytes: Uint8Array,
  ) => Promise<unknown>
  finish: (root: string, size: number) => Promise<unknown> | void
  readRange: (root: string, start: number, end: number) => Promise<Uint8Array>
  removeData: (root: string) => Promise<unknown>
  readQueue: () => Promise<Queue | null>
  writeQueue: (json: Queue) => Promise<unknown>
}

// A blob's reference counts, in total and for one owner.
export interface RefCounts {
  total: number
  owned: number
}

export interface BlobStoreInterface {
  start: (root: string, list: Uint8Array) => Promise<void>
  write: (root: string, index: number, bytes: Uint8Array) => Promise<void>
  has: (root: string) => Promise<{size?: number; pieces: Uint8Array} | null>
  list: (root: string) => Promise<Uint8Array | null>
  owners: (root: string) => Promise<string[]>
  read: (root: string, start: number, end: number) => Promise<Uint8Array>
  ref: (root: string, owner: string, change: number) => Promise<RefCounts>
  remove: (root: string) => Promise<void>
  queue: (entries?: Queue) => Promise<Queue | void>
  trimCache: (before?: number) => void
}

export interface BlobStoreOptions {
  file?: string
  indexedDB?: boolean
}

const toBase64url = (bytes: Uint8Array): string => {
  let text = ""
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

const fromBase64url = (text: string): Uint8Array => {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"))
  return Uint8Array.from(binary, c => c.charCodeAt(0))
}

const encode = (meta: Meta): MetaJson => {
  const json: MetaJson = {refs: meta.refs}
  if (meta.size !== undefined) json.size = meta.size
  if (meta.list) json.list = toBase64url(meta.list)
  if (meta.have) json.have = toBase64url(meta.have)
  return json
}

const decode = (json: MetaJson | null): Meta => ({
  size: json?.size,
  list: json?.list === undefined ? undefined : fromBase64url(json.list),
  have: json?.have === undefined ? undefined : fromBase64url(json.have),
  refs: json?.refs ?? {},
})

// Reads a range from pieces stored separately, given a function that reads
// one piece.
const readPieces = async (
  readPiece: (index: number) => Promise<Uint8Array>,
  start: number,
  end: number,
): Promise<Uint8Array> => {
  const [first, last] = pieceRange(start, end)
  const parts: Uint8Array[] = []
  for (let i = first; i <= last; i++) parts.push(await readPiece(i))
  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
  let offset = 0
  for (const part of parts) {
    bytes.set(part, offset)
    offset += part.length
  }
  const skip = start - first * PIECE_SIZE
  return bytes.subarray(skip, skip + end - start)
}

// Node keeps each blob in one file, with each piece at its offset, beside a
// .json file. The .json files and the queue are written to a temporary file
// in the same folder and renamed, so a crash never leaves one half written.
const nodeBackend = (dir: string): BlobBackend => {
  const files = fs!
  const path = (root: string): string =>
    `${dir}/${root.slice(0, 2)}/${root.slice(2, 4)}/${root}`
  const folder = (file: string): string => file.slice(0, file.lastIndexOf("/"))

  const readJson = async <T>(file: string): Promise<T | null> => {
    try {
      return JSON.parse(await files.readFile(file, "utf8")) as T
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null

      throw err
    }
  }

  const writeJson = async (file: string, json: unknown): Promise<void> => {
    await files.mkdir(folder(file), {recursive: true})
    const tmp = `${file}.${utils.text.random(9)}.tmp`
    await files.writeFile(tmp, JSON.stringify(json))
    await files.rename(tmp, file)
  }

  const open = async <T>(
    root: string,
    flags: string,
    use: (handle: import("node:fs/promises").FileHandle) => Promise<T>,
  ): Promise<T> => {
    const handle = await files.open(path(root), flags)
    try {
      return await use(handle)
    } finally {
      await handle.close()
    }
  }

  return {
    readMeta: root => readJson<MetaJson>(`${path(root)}.json`),
    writeMeta: (root, json) => writeJson(`${path(root)}.json`, json),
    removeMeta: root => files.rm(`${path(root)}.json`, {force: true}),
    create: async (root, length) => {
      await files.mkdir(folder(path(root)), {recursive: true})
      await open(root, "w", handle => handle.truncate(length))
    },
    writePiece: (root, index, bytes) =>
      open(root, "r+", handle =>
        handle.write(bytes, 0, bytes.length, index * PIECE_SIZE),
      ),
    finish: (root, size) => open(root, "r+", handle => handle.truncate(size)),
    readRange: (root, start, end) =>
      open(root, "r", async handle => {
        const bytes = new Uint8Array(end - start)
        const {bytesRead} = await handle.read(bytes, 0, bytes.length, start)
        return bytes.subarray(0, bytesRead)
      }),
    removeData: root => files.rm(path(root), {force: true}),
    readQueue: () => readJson<Queue>(`${dir}/queue`),
    writeQueue: json => writeJson(`${dir}/queue`, json),
  }
}

// The Origin Private File System keeps each piece as its own file, since
// writing into the middle of a large file copies all of it first. Closing a
// createWritable stream replaces a file in one step, so nothing is ever half
// written.
const opfsBackend = (dir: string): BlobBackend => {
  const missing = (err: unknown): boolean =>
    (err as DOMException).name === "NotFoundError"

  const folder = async (
    names: string[],
    create: boolean,
  ): Promise<FileSystemDirectoryHandle> => {
    let handle = await navigator.storage.getDirectory()
    for (const name of [dir, ...names]) {
      handle = await handle.getDirectoryHandle(name, {create})
    }
    return handle
  }

  const parent = (root: string): string[] => [
    root.slice(0, 2),
    root.slice(2, 4),
  ]

  const readText = async (
    names: string[],
    name: string,
  ): Promise<string | null> => {
    try {
      const file = await (await folder(names, false)).getFileHandle(name)
      return await (await file.getFile()).text()
    } catch (err) {
      if (missing(err)) return null

      throw err
    }
  }

  const write = async (
    names: string[],
    name: string,
    data: string | Uint8Array,
  ): Promise<void> => {
    const file = await (
      await folder(names, true)
    ).getFileHandle(name, {
      create: true,
    })
    const writable = await file.createWritable()
    await writable.write(data as FileSystemWriteChunkType)
    await writable.close()
  }

  const remove = async (
    names: string[],
    name: string,
    options?: FileSystemRemoveOptions,
  ): Promise<void> => {
    try {
      await (await folder(names, false)).removeEntry(name, options)
    } catch (err) {
      if (!missing(err)) throw err
    }
  }

  const readPiece = async (
    root: string,
    index: number,
  ): Promise<Uint8Array> => {
    const pieces = await folder([...parent(root), root], false)
    const file = await (await pieces.getFileHandle(String(index))).getFile()
    return new Uint8Array(await file.arrayBuffer())
  }

  return {
    readMeta: async root => {
      const text = await readText(parent(root), `${root}.json`)
      return text === null ? null : (JSON.parse(text) as MetaJson)
    },
    writeMeta: (root, json) =>
      write(parent(root), `${root}.json`, JSON.stringify(json)),
    removeMeta: root => remove(parent(root), `${root}.json`),
    create: root => folder([...parent(root), root], true),
    writePiece: (root, index, bytes) =>
      write([...parent(root), root], String(index), bytes),
    finish: () => {},
    readRange: (root, start, end) =>
      readPieces(index => readPiece(root, index), start, end),
    removeData: root => remove(parent(root), root, {recursive: true}),
    readQueue: async () => {
      const text = await readText([], "queue")
      return text === null ? null : (JSON.parse(text) as Queue)
    },
    writeQueue: json => write([], "queue", JSON.stringify(json)),
  }
}

// IndexedDB keeps the same entries as the Origin Private File System, for
// browsers without createWritable.
const indexedDBBackend = (dir: string): BlobBackend => {
  const name = "blobs"
  const db = new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open(dir, 1)
    open.onupgradeneeded = () => open.result.createObjectStore(name)
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })

  const request = async <T>(
    mode: IDBTransactionMode,
    use: (store: IDBObjectStore) => IDBRequest,
  ): Promise<T> => {
    const store = (await db).transaction(name, mode).objectStore(name)
    return new Promise<T>((resolve, reject) => {
      const req = use(store)
      req.onsuccess = () => resolve(req.result as T)
      req.onerror = () => reject(req.error)
    })
  }

  const get = <T>(key: string): Promise<T> =>
    request<T>("readonly", store => store.get(key))
  const put = (key: string, value: unknown): Promise<unknown> =>
    request("readwrite", store => store.put(value, key))
  const remove = (key: string | IDBKeyRange): Promise<unknown> =>
    request("readwrite", store => store.delete(key))

  return {
    readMeta: async root => (await get<MetaJson>(`${root}:json`)) ?? null,
    writeMeta: (root, json) => put(`${root}:json`, json),
    removeMeta: root => remove(`${root}:json`),
    create: () => {},
    writePiece: (root, index, bytes) => put(`${root}:${index}`, bytes),
    finish: () => {},
    readRange: (root, start, end) =>
      readPieces(index => get<Uint8Array>(`${root}:${index}`), start, end),
    removeData: root =>
      remove(IDBKeyRange.bound(`${root}:0`, `${root}:9999999999`)),
    readQueue: async () => (await get<Queue>("queue")) ?? null,
    writeQueue: json => put("queue", json),
  }
}

// Keeps blobs in memory, for a browser that doesn't store data.
export const memoryBackend = (): BlobBackend => {
  const metas = new Map<string, MetaJson>()
  const data = new Map<string, Map<number, Uint8Array>>()
  let queue: Queue | null = null
  const pieces = (root: string): Map<number, Uint8Array> =>
    data.get(root) ?? new Map()

  return {
    readMeta: async root => metas.get(root) ?? null,
    writeMeta: async (root, json) => {
      metas.set(root, structuredClone(json))
    },
    removeMeta: async root => {
      metas.delete(root)
    },
    create: async root => {
      data.set(root, pieces(root))
    },
    writePiece: async (root, index, bytes) => {
      pieces(root).set(index, bytes.slice())
    },
    finish: () => {},
    readRange: (root, start, end) =>
      readPieces(async index => pieces(root).get(index)!, start, end),
    removeData: async root => {
      data.delete(root)
    },
    readQueue: async () => queue,
    writeQueue: async json => {
      queue = structuredClone(json)
    },
  }
}

const backend = (opt: BlobStoreOptions): BlobBackend => {
  const dir = `${opt.file}-blobs`
  if (isNode) return nodeBackend(dir)

  if (!opt.indexedDB) return memoryBackend()

  const opfs =
    typeof navigator.storage?.getDirectory === "function" &&
    typeof FileSystemFileHandle !== "undefined" &&
    "createWritable" in FileSystemFileHandle.prototype
  return opfs ? opfsBackend(dir) : indexedDBBackend(dir)
}

// BlobStore keeps blobs beside radisk's files, given its options, or a
// backend to store them with. A blob's piece list has to be checked against
// its root before it's started, and each piece against the list before it's
// written, since the store only stores what it's given.
const BlobStore = (
  opt: BlobStoreOptions,
  store: BlobBackend = backend(opt),
): BlobStoreInterface => {
  // Metadata by root, loaded from the backend the first time it's used, and
  // kept in memory until trimCache drops it.
  const metas = new Map<string, Promise<Meta>>()
  // When each root's metadata was last used.
  const metasUsed = new Map<string, number>()
  // How many calls are using each root's metadata, which is kept while any
  // are.
  const busy = new Map<string, number>()
  // The latest save of each blob's metadata while it's being saved, so saves
  // happen in order.
  const saves = new Map<string, Promise<void>>()
  // Blobs whose pieces present are waiting to be saved.
  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  const load = (root: string): Promise<Meta> => {
    metasUsed.set(root, Date.now())
    if (!metas.has(root)) metas.set(root, store.readMeta(root).then(decode))
    return metas.get(root)!
  }

  // Calls use with a root's metadata, which is kept in memory until it's
  // done.
  const using = async <T>(
    root: string,
    use: (meta: Meta) => Promise<T>,
  ): Promise<T> => {
    busy.set(root, (busy.get(root) ?? 0) + 1)
    try {
      return await use(await load(root))
    } finally {
      const count = busy.get(root)! - 1
      if (count === 0) busy.delete(root)
      else busy.set(root, count)
    }
  }

  // Returns a root's metadata for reading, which is only kept in memory when
  // there is some, so asking about blobs that aren't here doesn't fill it.
  const look = async (root: string): Promise<Meta> => {
    if (metas.has(root)) return load(root)

    const meta = decode(await store.readMeta(root))
    if (!meta.list && Object.keys(meta.refs).length === 0) return meta

    if (!metas.has(root)) metas.set(root, Promise.resolve(meta))
    return load(root)
  }

  const save = (root: string): Promise<void> => {
    clearTimeout(timers.get(root))
    timers.delete(root)
    const previous = saves.get(root) ?? Promise.resolve()
    const next = previous.then(async () => {
      await store.writeMeta(root, encode(await load(root)))
    })
    const saved = next.catch(() => {})
    saves.set(root, saved)
    saved.then(() => {
      if (saves.get(root) === saved) saves.delete(root)
    })
    return next
  }

  const saveLater = (root: string): void => {
    if (timers.has(root)) return

    const timer = setTimeout(() => {
      save(root).catch(err => console.log("error saving blob:", err))
    }, SAVE_INTERVAL)
    if (typeof timer === "object" && "unref" in timer) timer.unref()
    timers.set(root, timer)
  }

  const total = (refs: Record<string, number>): number =>
    Object.values(refs).reduce((n, count) => n + count, 0)

  return {
    // Starts a blob whose piece list has been checked, so its pieces can be
    // written. Starting one that's already started does nothing.
    start: (root, list) =>
      using(root, async meta => {
        if (meta.list) return

        const count = listCount(list)
        meta.list = list
        if (count === 0) {
          meta.size = 0
        } else {
          meta.have = new Uint8Array(Math.ceil(count / 8))
        }
        await store.create(root, count * PIECE_SIZE)
        await save(root)
      }),
    // Writes a piece that's been checked against the blob's piece list. The
    // last piece gives the blob its exact size.
    write: (root, index, bytes) =>
      using(root, async meta => {
        if (!meta.list) throw new Error(`blob ${root} hasn't been started`)

        const count = listCount(meta.list)
        if (index < 0 || index >= count) {
          throw new Error(`blob ${root} has no piece ${index}`)
        }
        if (!meta.have || hasPiece(meta.have, index)) return

        await store.writePiece(root, index, bytes)
        // Pieces are written at the same time, so another write may have
        // completed the blob meanwhile. The rest is done without waiting, so
        // no other write can come between this piece being marked present and
        // the check for whether that completes the blob.
        if (!meta.have) return

        meta.have[index >> 3]! |= 1 << (index & 7)
        const last = index === count - 1
        if (last) meta.size = index * PIECE_SIZE + bytes.length
        let complete = true
        for (let i = 0; i < count && complete; i++) {
          complete = hasPiece(meta.have, i)
        }
        // Once every piece is present, the blob is complete, and its save
        // replaces any saved for later.
        if (complete) delete meta.have
        else saveLater(root)
        if (last) await store.finish(root, meta.size!)
        if (complete) await save(root)
      }),
    // Returns a started blob's size, once it's known, and which pieces are
    // present, or null when it hasn't been started.
    has: async root => {
      const meta = await look(root)
      if (!meta.list) return null

      const count = listCount(meta.list)
      return {
        size: meta.size,
        pieces: meta.have ?? new Uint8Array(Math.ceil(count / 8)).fill(255),
      }
    },
    list: async root => (await look(root)).list ?? null,
    // The owners referring to a blob, with "" for unsigned data.
    owners: async root => Object.keys((await look(root)).refs),
    // Reads bytes from start to end, which should be present.
    read: (root, start, end) => store.readRange(root, start, end),
    // Adds or removes a reference to a blob for an owner, with "" for
    // unsigned data, and returns the blob's new counts, its total and the
    // owner's own, which a change of 0 just reads. A blob doesn't need to be
    // started to be referred to.
    ref: async (root, owner, change) => {
      const counts = (meta: Meta): RefCounts => ({
        total: total(meta.refs),
        owned: meta.refs[owner] ?? 0,
      })
      if (change === 0) return counts(await look(root))

      return using(root, async meta => {
        const count = (meta.refs[owner] ?? 0) + change
        if (count > 0) meta.refs[owner] = count
        else delete meta.refs[owner]
        await save(root)
        return counts(meta)
      })
    },
    remove: async root => {
      clearTimeout(timers.get(root))
      timers.delete(root)
      await saves.get(root)
      metas.delete(root)
      metasUsed.delete(root)
      await store.removeData(root)
      await store.removeMeta(root)
    },
    // Drops metadata kept in memory, for wire.ts to free memory, the same way
    // radisk.trimCache does. With before, what hasn't been used since then is
    // dropped, otherwise the half used longest ago. Metadata that's in use or
    // waiting to be saved is kept.
    trimCache: before => {
      let remove = [...metasUsed].filter(
        ([root]) => !busy.has(root) && !timers.has(root) && !saves.has(root),
      )
      if (before === undefined) {
        remove.sort((a, b) => a[1] - b[1])
        remove = remove.slice(0, Math.floor(remove.length / 2))
      } else {
        remove = remove.filter(([, time]) => time < before)
      }
      for (const [root] of remove) {
        metas.delete(root)
        metasUsed.delete(root)
      }
    },
    // Returns the removal queue, or saves it when entries are given.
    queue: async entries => {
      if (entries === undefined) return (await store.readQueue()) ?? {}

      await store.writeQueue(entries)
      return undefined
    },
  }
}

export default BlobStore
