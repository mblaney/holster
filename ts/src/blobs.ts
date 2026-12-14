import type {BlobStoreInterface, Queue, RefCounts} from "./blobstore.ts"

// A blob nothing refers to is removed once it's been unreferenced this long,
// in case a new reference is on its way.
const GRACE_PERIOD = 3600000
// How often the removal queue is checked.
const CHECK_INTERVAL = 60000

export interface BlobsInterface extends BlobStoreInterface {
  check: () => Promise<void>
}

// Told when a blob starts or stops counting towards an owner's storage.
export type BlobUsage = (owner: string, bytes: number) => void

// Blobs wraps a blob store to keep reference counts for its blobs, from the
// changes radisk reports, and removes blobs nothing refers to once their
// grace period is over. With keepBlobs set, blobs are kept whatever their
// count. usage is told when a blob starts or stops counting towards an
// owner's storage, with its size in bytes, positive or negative.
const Blobs = (
  store: BlobStoreInterface,
  keepBlobs?: boolean,
  usage?: BlobUsage,
): BlobsInterface => {
  // The removal queue, by root, with when each blob was added to it. It's
  // loaded from the store before it's first changed, and saved after.
  let queue: Queue | null = null
  // Changes to counts and the queue are made one at a time, so a count can't
  // change while the queue is checked, and the queue is never saved out of
  // order.
  let working: Promise<unknown> = Promise.resolve()
  // When each blob on the queue last had a piece written, so one that's
  // still arriving isn't removed, however long it takes.
  const written = new Map<string, number>()

  // Calls update with the queue, and a function to call when it changes it
  // so it's saved, and resolves with what update returns, or rejects with
  // its error.
  const change = <T>(
    update: (q: Queue, changed: () => void) => Promise<T>,
  ): Promise<T> => {
    const result = working.then(async () => {
      if (!queue) queue = (await store.queue()) as Queue
      let changed = false
      const value = await update(queue, () => (changed = true))
      if (changed) await store.queue(queue)
      return value
    })
    working = result.catch(() => {})
    return result
  }

  // Removes blobs whose grace period is over, unless something has referred
  // to them since.
  const check = (): Promise<void> =>
    change(async (q, changed) => {
      for (const [root, time] of Object.entries(q)) {
        const last = Math.max(time, written.get(root) ?? 0)
        if (Date.now() - last < GRACE_PERIOD) continue

        delete q[root]
        written.delete(root)
        changed()
        // A change of 0 reads the counts without changing them.
        const {total} = await store.ref(root, "", 0)
        if (total === 0) await store.remove(root)
      }
    }).catch(err => console.log("error checking blob queue:", err))

  if (!keepBlobs) {
    const timer = setInterval(check, CHECK_INTERVAL)
    if (typeof timer === "object" && "unref" in timer) timer.unref()
  }

  return {
    ...store,
    // A blob that's just been stored has no references yet, so it starts on
    // the queue, and comes off it when a rel to it is written. One that was
    // already on the queue starts its grace period again, so it isn't
    // removed while a put that refers to it is waiting for it.
    start: async (root, list) => {
      if (!keepBlobs) {
        await change(async (q, changed) => {
          if ((await store.ref(root, "", 0)).total > 0) return

          q[root] = Date.now()
          changed()
        })
      }
      await store.start(root, list)
    },
    write: async (root, index, bytes) => {
      if (queue?.[root]) written.set(root, Date.now())
      const before = (await store.has(root))?.size
      await store.write(root, index, bytes)
      if (!usage || before !== undefined) return

      // Owners referred to a blob before it was stored here when it was over
      // their limit, so its size counts towards them once it's known.
      const size = (await store.has(root))?.size
      if (size === undefined) return

      for (const owner of await store.owners(root)) {
        if (owner) usage(owner, size)
      }
    },
    // Records a reference to a blob being added or removed, for an owner,
    // with "" for unsigned data, and returns the new counts as the store
    // does.
    ref: (root, owner, delta) => {
      if (delta === 0) return store.ref(root, owner, 0)

      return change(async (q, changed): Promise<RefCounts> => {
        const counts = await store.ref(root, owner, delta)
        const before = counts.owned - delta
        if (usage && owner && (before === 0) !== (counts.owned === 0)) {
          const size = (await store.has(root))?.size ?? 0
          usage(owner, counts.owned > 0 ? size : -size)
        }
        if (keepBlobs) return counts

        if (counts.total === 0) {
          q[root] = Date.now()
          changed()
        } else if (q[root]) {
          delete q[root]
          written.delete(root)
          changed()
        }
        return counts
      })
    },
    // Checks the queue straight away, for tests.
    check,
  }
}

export default Blobs
