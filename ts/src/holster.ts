/**
 * Holster - Main API for graph database operations
 * Provides chainable interface for get, put, on, off operations
 */

import type {Bytes} from "./blob.ts"
import * as utils from "./utils.ts"
import Wire, {type WireAPI} from "./wire.ts"
import User, {type UserInterface} from "./user.ts"
import SEA from "./sea.ts"
import {attachNested} from "./nested.ts"
import type {
  HolsterOptions,
  ChainItem,
  ApiContext,
  Graph,
  GraphValue,
  Lex,
  LexFilter,
  LexWithDot,
  UserIdentity,
  WireOptions,
} from "./schemas.ts"

/**
 * Holster API interface
 */
export interface HolsterAPI {
  get: {
    (
      key: string | null,
      lex: LexWithDot,
      cb: (data: unknown) => void,
      _opt?: WireOptions,
    ): HolsterAPI
    (
      key: string | null,
      cb: (data: unknown) => void,
      _opt?: WireOptions,
    ): HolsterAPI
    (
      key: string | null,
      lex: LexWithDot,
      cb?: null,
      _opt?: WireOptions,
    ): Promise<unknown>
    (key: string | null, lex: LexWithDot, _opt: WireOptions): Promise<unknown>
    (
      key: string | null,
      lex?: null,
      cb?: null,
      _opt?: WireOptions,
    ): AwaitableHolsterAPI
    (key: string | null, _opt: WireOptions): AwaitableHolsterAPI
  }
  next: {
    (
      key: string | null,
      lex: LexWithDot,
      cb: (data: unknown) => void,
      _opt?: WireOptions,
    ): HolsterAPI
    (
      key: string | null,
      cb: (data: unknown) => void,
      _opt?: WireOptions,
    ): HolsterAPI
    (
      key: string | null,
      lex: LexWithDot,
      cb?: null,
      _opt?: WireOptions,
    ): Promise<unknown>
    (key: string | null, lex: LexWithDot, _opt: WireOptions): Promise<unknown>
    (
      key: string | null,
      lex?: null,
      cb?: null,
      _opt?: WireOptions,
    ): AwaitableHolsterAPI
    (key: string | null, _opt: WireOptions): AwaitableHolsterAPI
  }
  put: {
    (data: PutValue, set: boolean, cb: (data?: string | null) => void): void
    (data: PutValue, cb: (data?: string | null) => void): void
    (data: PutValue, set?: boolean): Promise<void>
  }
  on: {
    (
      lex: LexWithDot,
      cb: (data: unknown) => void,
      _get?: boolean,
      _opt?: WireOptions,
    ): void
    (lex: LexWithDot, cb: (data: unknown) => void, _opt: WireOptions): void
    (cb: (data: unknown) => void, _get?: boolean, _opt?: WireOptions): void
    (cb: (data: unknown) => void, _opt: WireOptions): void
  }
  read: {
    (start?: number, end?: number): Promise<Uint8Array | null>
    (cb: (bytes: Uint8Array | null) => void): void
    (start: number, end: number, cb: (bytes: Uint8Array | null) => void): void
  }
  progress: {
    (): Promise<number | null>
    (cb: (percent: number | null) => void): void
  }
  off: {
    (cb?: (data: unknown) => void): HolsterAPI | void
    // Stops a listener given to progress.
    (cb: (percent: number | null) => void): void
  }
  user: () => UserInterface & HolsterAPI
  wire: WireAPI
  SEA: typeof SEA
}

// Deliberately not the built-in PromiseLike<T> - that also requires a
// return value and an onrejected param awaitable's own then() never uses
// (there's no separate error channel on this path, see awaitable's own
// comment). TS's Awaited<T> only needs a callable then(onfulfilled, ...)
// to recognize something as thenable - this minimal shape is enough for
// `await` to work and to correctly infer the resolved type as unknown.
interface Thenable {
  then: (resolve: (data: unknown) => void) => void
}

// A chain object (api(ctxid), returned wherever no callback was given to
// resolve it yet) with a .then added, so `await`-ing it resolves the same
// way a callback given right here would (see awaitable in holster.ts).
// Only the "no callback given" get/next overloads above return this -
// the "has a real callback" ones genuinely don't have a .then.
export type AwaitableHolsterAPI = HolsterAPI & Thenable

// What put accepts: graph values, and bytes at any depth, which are stored as
// blobs and put as rels to them.
export type PutValue = GraphValue | Bytes | {[key: string]: PutValue}

const Holster = (opt?: HolsterOptions | string | string[]): HolsterAPI => {
  let options: HolsterOptions
  if (typeof opt === "string") options = {peers: [opt]}
  else if (opt instanceof Array) options = {peers: opt}
  else if (!utils.obj.is(opt)) options = {}
  else options = opt

  const wire = Wire(options)
  const user = User(options, wire as never)
  const map = new Map<(data: unknown) => void, () => void>()
  const allctx = new Map<string, ApiContext>()
  // Tracks on(..., {nested: true}) subscriptions, keyed by the caller's
  // own callback (the same reference off() will be called with) - see
  // attachNested in nested.ts. The actual top-level/child listeners it
  // creates use their own, separate contexts, so off() just needs to
  // call the detach function this stores to tear the whole thing down.
  const nested = new Map<(data: unknown) => void, () => void>()
  // Blob progress listeners, keyed by the caller's callback, with the
  // function that stops each one, or null until it's started.
  const progressing = new Map<object, (() => void) | null>()
  // Serializes concurrent creation of a missing rel for the same
  // soul+item, so only the first caller creates it and the rest reuse
  // its result rather than each minting a competing soul. Map<soul,
  // Map<item, promise resolving to the soul id>>.
  const pendingRel = new Map<string, Map<string, Promise<string>>>()

  const ok = (data: GraphValue): boolean => {
    return (
      data === null ||
      data === true ||
      data === false ||
      typeof data === "string" ||
      !!utils.rel.is(data) ||
      utils.num.is(data)
    )
  }

  const check = (
    data: GraphValue | Record<string, GraphValue>,
  ): true | string | string[] => {
    if (ok(data as GraphValue)) return true

    if (utils.obj.is(data)) {
      const keys: string[] = []
      for (const [key, value] of Object.entries(data)) {
        if (key === "_") {
          return "error underscore cannot be used as a property name"
        }
        // A plain object can't hold __proto__ as its own property.
        if (key === "__proto__") {
          return "error __proto__ cannot be used as a property name"
        }
        if (utils.obj.is(value) || ok(value as GraphValue)) {
          keys.push(key)
          continue
        }
        if (typeof value === "undefined") {
          return `error undefined ${key} cannot be converted to a graph`
        }
        const error = JSON.stringify({[key]: value})
        return `error ${error} cannot be converted to a graph`
      }
      if (keys.length !== 0) return keys
    }
    const error = JSON.stringify(data)
    return `error ${error} cannot be converted to a graph`
  }

  const isBytes = (data: unknown): data is Bytes =>
    data instanceof Uint8Array ||
    (typeof Blob !== "undefined" && data instanceof Blob)

  const hasBytes = (data: unknown): boolean =>
    isBytes(data) ||
    (utils.obj.is(data) &&
      Object.values(data as Record<string, unknown>).some(hasBytes))

  // Returns data with any bytes in it stored as blobs, and replaced by rels
  // to them.
  const withBlobs = async (data: unknown): Promise<unknown> => {
    if (isBytes(data)) return utils.rel.ify("&" + (await wire.blob(data)))
    if (!utils.obj.is(data)) return data

    const converted: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(
      data as Record<string, unknown>,
    )) {
      converted[key] = await withBlobs(value)
    }
    return converted
  }

  // get, next and on take lex, a callback and options, each of them optional
  // but in that order, and on also takes a boolean get after the callback.
  // Lex is a string, an array or an object with lex keys, so it can be told
  // apart from options.
  const lexKeys = [".", "*", ">", "<"]
  const isLex = (value: unknown): value is LexFilter =>
    typeof value === "string" ||
    Array.isArray(value) ||
    (utils.obj.is(value) && lexKeys.some(key => key in (value as object)))
  const readArgs = (
    ...args: unknown[]
  ): {
    lexFilter: LexFilter | null
    callback: ((data: unknown) => void) | undefined
    _get: boolean | undefined
    opts: WireOptions | undefined
  } => {
    args = args.filter(arg => arg !== null && typeof arg !== "undefined")
    return {
      lexFilter: isLex(args[0]) ? (args.shift() as LexFilter) : null,
      callback:
        typeof args[0] === "function"
          ? (args.shift() as (data: unknown) => void)
          : undefined,
      _get:
        typeof args[0] === "boolean" ? (args.shift() as boolean) : undefined,
      opts: args[0] as WireOptions | undefined,
    }
  }

  // Reads the current data at a rel's target soul, retrying briefly since a
  // freshly created rel's target can still be mid-flight when first read.
  // Shared by a one-off get() resolving rels found on the returned node,
  // and by on()'s live retry when a watched property turns out to be a rel.
  const readRelTarget = async (
    id: string,
    ctxUser: UserIdentity | null | undefined,
    opt: WireOptions | undefined,
    retries = 0,
  ): Promise<unknown> => {
    const data = await new Promise<unknown>(res => {
      const _ctxid = utils.text.random()
      allctx.set(_ctxid, {chain: [{item: null, soul: id}], user: ctxUser})
      api(_ctxid).next(null as never, res as never, opt as never)
    })
    const progress = opt?.progress
    if (data === null && retries >= 5 && typeof progress === "object") {
      progress.update(++progress.read, progress.found)
    }
    if (data !== null || retries >= 5) return data
    await new Promise(resolve => setTimeout(resolve, 50))
    return readRelTarget(id, ctxUser, opt, retries + 1)
  }

  // Wraps a not-yet-terminal chain object (api(ctxid), returned wherever no
  // callback was given to resolve it yet) with a .then, so awaiting it
  // resolves the same way a callback given right here would - mirrors
  // readRelTarget's own api(ctxid).next(null, cb) idiom, which resolves the
  // current chain without pushing a new key onto it. There's no separate
  // error channel on this path (get/next's own callback only ever receives
  // a value, never an error), so reject is simply never called - a
  // rejection-less promise is still a valid one. Deliberately only applied
  // at these specific "chain not yet resolved" return points, not to
  // api()'s own bare object (see holster.user(), which Object.assigns that
  // onto the long-lived user object) - that object has no chain to resolve
  // at all, and giving user itself a .then would make a bare `await user`
  // (or passing it to Promise.all, etc) silently try to resolve one.
  const awaitable = (
    chainApi: HolsterAPI,
    opt?: WireOptions,
  ): AwaitableHolsterAPI => ({
    ...chainApi,
    then: (resolve: (data: unknown) => void) =>
      chainApi.next(null, resolve as never, opt),
  })

  const api = (initCtxid?: string): HolsterAPI => {
    let ctxid = initCtxid
    const get = (
      lex: LexFilter,
      soul: string,
      ack: (data: unknown) => void,
      _opt?: WireOptions,
    ): void => {
      // The progress option is given a count of the nodes read and found so
      // far, shared by the reads of the rels below.
      if (typeof _opt?.progress === "function") {
        _opt = {..._opt, progress: {update: _opt.progress, read: 0, found: 1}}
      }
      wire.get(
        utils.obj.put(lex as never, "#", soul) as Lex,
        async msg => {
          if (msg.err) console.log(msg.err)
          if (msg.put && msg.put[soul]) {
            delete (msg.put[soul] as {_?: unknown})._
            delete (msg.put[soul] as Record<string, unknown>)[
              utils.userPublicKey
            ]
            delete (msg.put[soul] as Record<string, unknown>)[
              utils.userSignature
            ]
            const node = msg.put[soul]!
            const progress = _opt?.progress
            if (typeof progress === "object") {
              for (const value of Object.values(node)) {
                const id = utils.rel.is(value as GraphValue)
                if (id && id[0] !== "&") progress.found++
              }
              progress.update(++progress.read, progress.found)
            }
            // Rels to blobs are left as they are, so data that's copied
            // somewhere else still refers to the blob.
            await Promise.all(
              Object.keys(node).map(async key => {
                const id = utils.rel.is(node[key] as GraphValue)
                if (!id || id[0] === "&") return
                const ctx = allctx.get(ctxid!)
                node[key] = (await readRelTarget(
                  id,
                  ctx ? ctx.user : null,
                  _opt,
                )) as GraphValue
              }),
            )
            ack(msg.put[soul])
          } else {
            ack(null)
          }
        },
        _opt,
      )
    }

    const graph = async (
      soul: string,
      data: Record<string, GraphValue>,
      userctx?: UserIdentity | null,
      cb?: (err?: string) => void,
    ): Promise<Graph | null> => {
      if (userctx) return SEA.signProperties(soul, data, userctx as never)

      if (options.secure) {
        if (!cb) cb = console.log
        cb(`error putting data on ${soul}: user required in secure mode`)
        return null
      }

      return utils.graph(soul, data)
    }

    const done = (ctxid: string) => {
      return (data: unknown): void => {
        const ctx = allctx.get(ctxid)
        if (ctx && typeof ctx.cb !== "undefined") {
          // Queued so that the context can be removed before data is returned
          // to the callback (allows nested get calls). A timeout used to add
          // a millisecond to every call.
          queueMicrotask(() => ctx.cb!(data as never))
        } else if (data) {
          console.log("error no callback for data", data, "ctx", ctx)
        }
        if (ctx && !ctx.on) allctx.delete(ctxid)
      }
    }

    const watchForRel = (
      soul: string,
      item: string,
      ctx: ApiContext,
      i: number,
      request: {
        on?: LexFilter
        get?: LexFilter
        _get?: boolean
        _opt?: WireOptions
      },
      cb: (data: unknown) => void,
      on = true,
    ): void => {
      let timer: ReturnType<typeof setTimeout> | null = null
      const handler = (): void => {
        // Bail out if the context was removed by off().
        if (!allctx.has(ctxid!)) {
          wire.off({"#": soul, ".": item}, handler)
          if (timer) clearTimeout(timer)
          return
        }
        wire.get(
          {"#": soul, ".": item},
          msg => {
            const node = msg.put && msg.put[soul]
            const id = utils.rel.is(node && (node[item] as GraphValue))
            if (!id) {
              // If it's a plain value (not a rel) and this is a get, deliver it.
              // node._ guards against timeout null-acks which lack metadata.
              if (!on && node && node._ && typeof node[item] !== "undefined") {
                if (timer) clearTimeout(timer)
                wire.off({"#": soul, ".": item}, handler)
                cb(node[item])
              }
              return
            }
            if (timer) clearTimeout(timer)
            wire.off({"#": soul, ".": item}, handler)
            ctx.chain[i]!.soul = id
            allctx.set(ctxid!, {...ctx})
            if (on) {
              // The node is read straight away, since what's being waited for
              // can arrive in the same put as the rel, and a blob's node is
              // never put at all.
              api(ctxid).on(request.on!, cb, true, request._opt)
            } else {
              api(ctxid).next(
                null as never,
                request.get as never,
                cb as never,
                request._opt,
              )
            }
          },
          {
            ...request._opt,
            secure:
              (typeof ctx.user === "boolean" ? ctx.user : !!ctx.user) ||
              options.secure,
          },
        )
      }
      // The get parameter is set to true to call handler immediately for
      // listeners set on nested properties.
      wire.on({"#": soul, ".": item}, handler, true, request._opt)
      // Time out after the same total duration as the on() retry loop
      // (1+2+4+8+16 = 31s) so callers are not blocked forever if the node
      // genuinely doesn't exist.
      if (!on) {
        timer = setTimeout(() => {
          wire.off({"#": soul, ".": item}, handler)
          if (cb) cb(null)
        }, 31000)
      }
    }

    // Creates a rel for item on soul, or reuses one already being created
    // by a concurrent caller for the same soul+item (see pendingRel above).
    // Optional values for the new node are written in the same graph as the
    // rel, so both are saved together. Calls cb(err, id, stored) with a
    // ready-to-display err, already prefixed where needed - callers should
    // pass it straight through, not wrap it again. stored is false when a
    // pending rel was reused, since values weren't written then.
    const createRel = (
      soul: string,
      item: string,
      node: Record<string, GraphValue>,
      user: UserIdentity | null | undefined,
      cb: (err?: string | null, id?: string, stored?: boolean) => void,
      values?: Record<string, GraphValue>,
    ): void => {
      let bySoul = pendingRel.get(soul)
      const pending = bySoul && bySoul.get(item)
      if (pending) {
        pending.then(
          id => cb(undefined, id, false),
          err => cb(err as string),
        )
        return
      }

      const id = utils.text.random()
      node[item] = utils.rel.ify(id)
      let settle!: (id: string) => void
      let fail!: (err: unknown) => void
      const promise = new Promise<string>((res, rej) => {
        settle = res
        fail = rej
      })
      promise.catch(() => {})
      if (!bySoul) {
        bySoul = new Map()
        pendingRel.set(soul, bySoul)
      }
      bySoul.set(item, promise)
      const clear = () => {
        bySoul!.delete(item)
        if (bySoul!.size === 0) pendingRel.delete(soul)
      }

      void (async () => {
        // graph() itself calls cb with an already-formatted message when it
        // fails (secure mode, no user) - pass cb straight through rather
        // than wrapping, so that message isn't prefixed a second time.
        const g = await graph(soul, node, user, cb)
        const v = g && values && (await graph(id, values, user, cb))
        if (g === null || v === null) {
          clear()
          fail(new Error("secure mode"))
          return
        }

        // id was just made up here, so wire doesn't need to check whether it's
        // already stored.
        const created = [id]
        wire.put(
          v ? Object.assign(g, v) : g,
          err => {
            clear()
            if (err) {
              const message = `error putting ${item} on ${soul}: ${err}`
              fail(message)
              cb(message)
              return
            }

            settle(id)
            cb(undefined, id, !!values)
          },
          created,
        )
      })()
    }

    const resolve = (
      request: {
        get?: LexFilter
        put?: GraphValue | Record<string, GraphValue>
        on?: LexFilter
        off?: boolean
        blob?: boolean
        _opt?: WireOptions
        _get?: boolean
      },
      cb?: (data: unknown) => void,
    ): ChainItem | false => {
      if (!request) {
        console.log("error resolve request parameter required")
        return false
      }

      const get = typeof request.get !== "undefined"
      const put = typeof request.put !== "undefined"
      const on = typeof request.on !== "undefined"
      const off = typeof request.off !== "undefined"
      const blob = typeof request.blob !== "undefined"

      let found = false
      const ctx = allctx.get(ctxid!)
      if (!ctx) return {item: null, soul: null}
      for (let i = 1; i < ctx.chain.length; i++) {
        if (ctx.chain[i]!.soul !== null) continue
        found = true
        break
      }

      if (found) {
        let i = 1
        while (i < ctx.chain.length && ctx.chain[i]!.soul !== null) i++
        const {item, soul} = ctx.chain[i - 1]!
        wire.get(
          {"#": soul!, ".": item!},
          async msg => {
            if (msg.err) {
              console.log(`error getting ${item} on ${soul}: ${msg.err}`)
              if (cb) cb(null)
              return
            }

            let node = msg.put && msg.put[soul!]
            if (node && typeof node[item!] !== "undefined") {
              let id = utils.rel.is(node[item!] as GraphValue)
              if (id) {
                ctx.chain[i]!.soul = id
                allctx.set(ctxid!, {...ctx})
                if (get) {
                  api(ctxid).next(
                    null as never,
                    request.get as never,
                    cb as never,
                    request._opt,
                  )
                } else if (put) {
                  api(ctxid).put(request.put!, cb as never)
                } else if (on) {
                  api(ctxid).on(request.on!, cb!, request._get, request._opt)
                } else if (off) {
                  api(ctxid).off(cb as never)
                } else if (blob) {
                  blobSoul(cb!)
                }
              } else if (get) {
                cb!(node[item!])
              } else if (blob) {
                // A plain value on the way to the blob.
                cb!(null)
              } else if (put) {
                createRel(
                  soul!,
                  item!,
                  node as never,
                  ctx.user,
                  (err, relId) => {
                    if (err) {
                      ;(cb as (err: string) => void)(err)
                      return
                    }
                    ctx.chain[i]!.soul = relId!
                    api(ctxid).put(request.put!, cb as never)
                  },
                )
              } else if (on) {
                // Item is not a rel yet — watch the parent soul for when it
                // becomes one, then retry chain resolution.
                watchForRel(soul!, item!, ctx, i, request, cb!)
                if (request._get) cb!(null)
              } else if (off) {
                if (cb) cb(null)
              }
            } else if (put) {
              if (!node) node = {} as never
              createRel(soul!, item!, node as never, ctx.user, (err, relId) => {
                if (err) {
                  ;(cb as (err: string) => void)(err)
                  return
                }
                ctx.chain[i]!.soul = relId!
                api(ctxid).put(request.put!, cb as never)
              })
            } else {
              if (on) {
                // Node doesn't exist yet — watch for it to appear.
                watchForRel(soul!, item!, ctx, i, request, cb!)
                if (request._get) cb!(null)
              } else if (get && node) {
                const sv = (
                  node as Record<string, unknown> & {
                    _?: {">": Record<string, unknown>}
                  }
                )._?.[">"]
                if (
                  sv &&
                  Object.keys(sv).length > 0 &&
                  typeof sv[item!] === "undefined"
                ) {
                  // State vector has other properties but not this one — never written.
                  if (cb) cb(null)
                } else {
                  // Empty state vector or item is tracked — may arrive via push.
                  watchForRel(soul!, item!, ctx, i, request, cb!, false)
                }
              } else {
                // Soul doesn't exist or no get — return null.
                if (cb) cb(null)
              }
            }
          },
          {
            ...request._opt,
            secure:
              (typeof ctx.user === "boolean" ? ctx.user : !!ctx.user) ||
              options.secure,
          },
        )
        return false
      }

      if (get && ctx.chain[ctx.chain.length - 1]!.item !== null) {
        ctx.chain.push({item: null, soul: null})
        api(ctxid).next(
          null as never,
          request.get as never,
          cb as never,
          request._opt,
        )
        return false
      }

      return ctx.chain[ctx.chain.length - 1]!
    }

    // Resolves the chain, calling cb with the soul of the blob it ends at, or
    // null when it doesn't end at one. Reads leave rels to blobs as they are,
    // so the rel is read from the parent node.
    const blobSoul = (cb: (soul: string | null) => void): void => {
      // resolve calls back with null, or with a soul when it calls this
      // again with the chain resolved further.
      const resolved = resolve({blob: true}, found =>
        cb(typeof found === "string" ? found : null),
      )
      if (!resolved) return

      const {item, soul} = resolved
      if (!soul) {
        cb(null)
        return
      }

      // The chain starts at the blob itself, get("&<root>").
      if (soul[0] === "&") {
        cb(soul)
        return
      }

      const ctx = allctx.get(ctxid!)
      wire.get(
        {"#": soul, ".": item!},
        msg => {
          const node = msg.put && msg.put[soul]
          const id = utils.rel.is(node && node[item!])
          cb(id && id[0] === "&" ? id : null)
        },
        {secure: !!ctx?.user || !!options.secure},
      )
    }

    return {
      get: function (
        this: HolsterAPI,
        key: string | null,
        lex?: LexFilter | ((data: unknown) => void) | WireOptions,
        cb?: ((data: unknown) => void) | WireOptions | null,
        _opt?: WireOptions,
      ): HolsterAPI {
        let {lexFilter, callback, opts} = readArgs(lex, cb, _opt)

        if (key === null || key === "" || key === "_" || key === "__proto__") {
          console.log("error please provide a key")
          if (callback) callback(null)
          return this
        }

        // lex isn't part of the chain below, so without a callback the
        // result is returned as a promise instead.
        if (lexFilter && typeof callback !== "function") {
          return new Promise(resolve =>
            api(ctxid).get(key, lexFilter, resolve, opts),
          ) as never
        }

        // A blob's soul, "&<root>", starts the chain at the blob itself.
        ctxid = utils.text.random()
        allctx.set(ctxid, {
          chain: [
            String(key)[0] === "&"
              ? {item: null, soul: String(key)}
              : {item: String(key), soul: "root"},
          ],
          cb: callback,
        })
        if (!callback) return awaitable(api(ctxid), opts)

        const _done = done(ctxid)
        const result = resolve({get: lexFilter, _opt: opts}, _done)
        if (result) get(lexFilter as never, result.soul!, _done, opts)
        return this
      } as HolsterAPI["get"],

      next: function (
        this: HolsterAPI,
        key: string | null,
        lex?: LexFilter | ((data: unknown) => void) | WireOptions,
        cb?: ((data: unknown) => void) | WireOptions | null,
        _opt?: WireOptions,
      ): HolsterAPI {
        let {lexFilter, callback, opts} = readArgs(lex, cb, _opt)

        const ack = (ctxid: string) => {
          return (data: unknown): void => {
            if (callback) {
              callback(data)
            } else {
              done(ctxid)(data)
            }
          }
        }

        if (!ctxid) {
          console.log("error please provide a key using get(key)")
          if (callback) callback(null)
          return this
        }

        const _ack = ack(ctxid)
        if (key === "" || key === "_" || key === "__proto__") {
          _ack(null)
          return this
        }

        // lex isn't part of the chain below, so without a callback the
        // result is returned as a promise instead.
        if (lexFilter && typeof callback !== "function") {
          return new Promise(resolve =>
            api(ctxid).next(key, lexFilter, resolve, opts),
          ) as never
        }

        const ctx = allctx.get(ctxid)
        if (!ctx) return this

        if (callback && typeof ctx.cb === "undefined") {
          ctx.cb = callback
          callback = undefined
        }

        if (key !== null) ctx.chain.push({item: String(key), soul: null})
        if (!ctx.cb) return awaitable(api(ctxid), opts)

        const result = resolve({get: lexFilter, _opt: opts}, _ack)
        if (result) get(lexFilter as never, result.soul!, _ack, opts)
        return this
      } as HolsterAPI["next"],

      put: function (
        value: PutValue,
        set?: boolean | ((data?: string | null) => void),
        cb?: (data?: string | null) => void,
      ): void | Promise<void> {
        let isSet = false
        let callback: ((data?: string | null) => void) | undefined

        if (typeof set === "function") {
          callback = set
          isSet = false
        } else {
          isSet = set || false
          callback = cb
        }

        // Unlike get/next (see awaitable above), put's own callback always
        // receives an error channel - an error string, or undefined on
        // success - so a promise here can reject, not just resolve.
        if (!callback) {
          const promise = new Promise<void>((promiseResolve, reject) => {
            api(ctxid).put(value, isSet, err =>
              err ? reject(new Error(err)) : promiseResolve(),
            )
          })
          // A caller using the old fire-and-forget idiom (put(data) with
          // no callback, result never touched) shouldn't crash the
          // process on an unhandled rejection if something genuinely
          // fails now that this returns a promise - doesn't suppress the
          // rejection for a caller that does await/catch it, since a
          // promise can have more than one handler attached (same
          // pattern as createRel's own promise above).
          promise.catch(() => {})
          return promise
        }

        const ack = (ctxid: string) => {
          return (data?: string | null): void => {
            if (callback) {
              callback(data)
            } else {
              done(ctxid)(data)
            }
          }
        }

        if (!ctxid) {
          if (callback) callback("error please provide a key using get(key)")
          return
        }

        // Bytes are stored as blobs, and put as rels to them.
        if (hasBytes(value)) {
          withBlobs(value).then(
            converted =>
              api(ctxid).put(converted as PutValue, isSet, callback!),
            err => callback?.(`error storing blob: ${(err as Error).message}`),
          )
          return
        }

        // Without bytes, it's graph data.
        let data = value as GraphValue | Record<string, GraphValue>

        const ctx = allctx.get(ctxid!)
        if (!ctx) return

        if (!ctx.cb && callback) {
          ctx.cb = callback as never
          callback = undefined
        }

        if (isSet)
          data = {[utils.text.random()]: data} as Record<string, GraphValue>

        const _ack = ack(ctxid)
        const result = check(data)
        if (typeof result === "string") {
          _ack(result)
          return
        }

        const resolved = resolve({put: data, _opt: {put: true}}, _ack as never)
        if (!resolved) return

        const {item, soul} = resolved
        if (!soul) return

        if (result === true) {
          wire.get(
            {"#": soul, ".": item!},
            async msg => {
              if (msg.err) {
                _ack(`error getting ${soul}: ${msg.err}`)
                return
              }

              let node = msg.put && msg.put[soul]
              const current = node && node[item!]
              const id = utils.rel.is(current as GraphValue)
              // A blob's node isn't graph data, so a rel to one is replaced
              // like any other value.
              if (!id || id[0] === "&") {
                if (!node) node = {} as never
                node[item!] = (isSet ? data : data) as GraphValue
                const g = await graph(
                  soul,
                  node as never,
                  ctx.user,
                  _ack as never,
                )
                if (g === null) return

                wire.put(g, _ack as never)
                return
              }

              wire.get({"#": id}, async msg => {
                if (msg.err) {
                  _ack(`error getting ${id}: ${msg.err}`)
                  return
                }

                // A rel can point to a node that was never stored, which has
                // nothing to null.
                const target = msg.put?.[id] ?? {}
                for (const key of Object.keys(target)) {
                  if (
                    key === "_" ||
                    key === utils.userPublicKey ||
                    key === utils.userSignature
                  ) {
                    continue
                  }

                  const err = await new Promise<string | null | undefined>(
                    res => {
                      const _ctxid = utils.text.random()
                      const chain: ChainItem[] = [{item: key, soul: id}]
                      allctx.set(_ctxid, {chain: chain, user: ctx.user})
                      api(_ctxid).put(null!, res as never)
                    },
                  )
                  if (err) {
                    _ack(err)
                    return
                  }
                }
                if (!node) node = {} as never
                node[item!] = data as GraphValue
                const g = await graph(
                  soul,
                  node as never,
                  ctx.user,
                  _ack as never,
                )
                if (g === null) return

                wire.put(g, _ack as never)
              })
            },
            {
              secure:
                (typeof ctx.user === "boolean" ? ctx.user : !!ctx.user) ||
                options.secure,
              put: true,
            },
          )
          return
        }

        // Concurrent puts creating the same rel share it (see createRel).
        wire.get(
          {"#": soul, ".": item!},
          async msg => {
            if (msg.err) {
              _ack(`error getting ${soul}.${item}: ${msg.err}`)
              return
            }

            let node = msg.put && msg.put[soul]
            const current = node && node[item!]

            const id = utils.rel.is(current as GraphValue)
            // A rel to a blob is replaced by a rel to a new node.
            if (!id || id[0] === "&") {
              if (!node) node = {} as never
              // The current rel doesn't exist, so add it first, along with
              // the data's values. Nested objects need rels of their own, so
              // they're put afterwards.
              const values: Record<string, GraphValue> = {}
              const nested: Record<string, GraphValue> = {}
              for (const key of result as string[]) {
                const value = (data as Record<string, GraphValue>)[key]!
                if (utils.obj.is(value) && !utils.rel.is(value)) {
                  nested[key] = value
                } else {
                  values[key] = value
                }
              }
              const hasValues = Object.keys(values).length !== 0
              createRel(
                soul,
                item!,
                node as never,
                ctx.user,
                (err, _relId, stored) => {
                  if (err) {
                    _ack(err)
                    return
                  }

                  const rest = stored ? nested : data
                  if (Object.keys(rest as object).length === 0) {
                    _ack(null)
                    return
                  }

                  const _ctxid = utils.text.random()
                  const chain: ChainItem[] = [{item: item!, soul: soul}]
                  allctx.set(_ctxid, {chain: chain, user: ctx.user})
                  // Pass on the previous ctx's own callback (if any)
                  // positionally rather than pre-registering it via
                  // allctx - otherwise it's invisible to put's own "no cb
                  // given" check above, which would then wrap this retry
                  // in a brand new promise competing with (and never
                  // actually calling) the real one.
                  api(_ctxid).put(rest, ctx.cb as never)
                },
                hasValues ? values : undefined,
              )
              return
            }

            const update: string[] = []
            for (const key of result as string[]) {
              const err = await new Promise<string | null | undefined>(res => {
                if (
                  utils.obj.is((data as Record<string, unknown>)[key]) &&
                  !utils.rel.is((data as Record<string, GraphValue>)[key])
                ) {
                  const _ctxid = utils.text.random()
                  const chain: ChainItem[] = [{item: key, soul: id}]
                  allctx.set(_ctxid, {chain: chain, user: ctx.user})
                  api(_ctxid).put(
                    (data as Record<string, GraphValue>)[key]!,
                    res as never,
                  )
                } else {
                  update.push(key)
                  res(null)
                }
              })
              if (err) {
                _ack(err)
                return
              }
            }

            if (update.length === 0) {
              _ack(null)
              return
            }

            // Only write the primitive update keys. Rels created by the
            // recursive puts above are already in the in-memory graph.
            const updateNode: Record<string, GraphValue> = {}
            update.forEach(key => {
              updateNode[key] = (data as Record<string, GraphValue>)[key]!
            })
            const g = await graph(
              id,
              updateNode as never,
              ctx.user,
              _ack as never,
            )
            if (g === null) return

            wire.put(g, _ack as never)
          },
          {
            secure:
              (typeof ctx.user === "boolean" ? ctx.user : !!ctx.user) ||
              options.secure,
            put: true,
          },
        )
      } as HolsterAPI["put"],

      on: function (
        lex: LexWithDot | ((data: unknown) => void),
        cb?: ((data: unknown) => void) | boolean | WireOptions,
        get?: boolean | WireOptions,
        opt?: WireOptions,
      ): void {
        const {lexFilter, callback, _get, opts} = readArgs(lex, cb, get, opt)

        if (typeof callback !== "function") {
          console.log("error on() requires a callback function")
          return
        }

        if (!ctxid) {
          console.log("error please provide a key using get(key)")
          callback(null)
          return
        }

        const resolved = resolve(
          {on: lexFilter, _get: _get, _opt: opts},
          callback,
        )
        if (!resolved) return

        const {item, soul} = resolved
        if (!soul) return

        const ctx = allctx.get(ctxid)

        if (opts && opts.nested) {
          // attachNested calls this once for the top level and again for
          // every discovered child, each needing its own independent
          // context - a single shared _ctxid would accumulate .next()
          // calls onto the same path instead of giving sibling paths.
          const factory = (): HolsterAPI => {
            const _ctxid = utils.text.random()
            allctx.set(_ctxid, {
              chain: [{item: item, soul: soul}],
              user: ctx ? ctx.user : null,
            })
            return api(_ctxid)
          }
          nested.set(callback, attachNested(factory, callback, _get, opts))
          return
        }

        allctx.set(ctxid, {
          chain: [{item: item, soul: soul}],
          on: true,
          user: ctx ? ctx.user : null,
        })

        // Shared retry state for this on() subscription.
        const maxRetries = 5
        const retryDelay = 1000
        let retryTimer: ReturnType<typeof setTimeout> | null = null
        // Which soul the persistent wire listener is currently attached to
        // - starts on the parent (soul/item), and moves to a rel's target
        // soul once item turns out to be one, since further updates land
        // on the target's own soul, not the parent's. Tracked (rather than
        // switching unconditionally) so the two places that can discover a
        // rel - the initial check below and a later resolveValue retry -
        // don't both re-register the same listener. Scoped to this one
        // on() call's closure, so concurrent subscriptions (even on the
        // same key) each track their own independently.
        let listenedSoul = soul
        // Each update starts its own async read, and an earlier one can finish
        // last - only the newest is delivered, so stale data can't follow it.
        let latestRun = 0

        map.set(callback, () => {
          // Bail out if off() has already cleaned up this context — the mapped
          // callback can fire twice (once from wire.on and once from the _get
          // immediate-read path) and the second call after async context cleanup
          // would crash in resolve(). Matches the guard in watchForRel.
          if (!allctx.has(ctxid!)) return
          // Cancel any pending retry — the persistent listener firing means we
          // have an update and should not call callback twice.
          clearTimeout(retryTimer!)
          retryTimer = null
          const run = ++latestRun
          const deliver = (data: unknown) => {
            if (run !== latestRun) return
            retryTimer = null
            callback(data)
          }

          // Resolves {soul, item} to a genuine value, following a rel to its
          // target if the property turns out to be one - checked fresh on
          // every attempt, not just the first, since a property can still
          // be a plain undefined/null on an early check and only become a
          // rel once a later retry catches up (e.g. a nested rel-creating
          // put both adds "item" as a rel on this node AND populates its
          // target, and either half can still be mid-flight when the
          // listener first fires). wire.get() can't reliably tell
          // "genuinely null" apart from "hasn't landed yet" either - its
          // own internal timeout fallback explicitly answers null when
          // nothing comes back in time - so a null/missing value is
          // retried a few times before being trusted as final, the same
          // way the rel branch below already retries on a null target
          // read.
          const resolveValue = (
            retries: number,
            node: Record<string, GraphValue> | null | undefined,
            value: unknown,
          ): void => {
            if (run !== latestRun) return
            const id = utils.rel.is(value as GraphValue)
            if (id) {
              if (listenedSoul !== id) {
                wire.off({"#": listenedSoul} as never, map.get(callback)!)
                wire.on(
                  {"#": id, ".": null} as never,
                  map.get(callback)!,
                  false,
                  opts,
                )
                listenedSoul = id
              }
              readRelTarget(id, ctx ? ctx.user : null, opts).then(deliver)
              return
            }

            if (value !== undefined && value !== null) {
              deliver(value)
              return
            }
            if (retries >= maxRetries) {
              deliver(value !== undefined ? value : null)
              return
            }
            // Fast once the parent node already exists (a value is likely
            // imminent); slow/exponential when it doesn't, since there's
            // no signal anything is coming soon and fast polling would
            // just waste requests.
            const delay = node
              ? 50
              : Math.min(retryDelay * Math.pow(2, retries), 30000)
            retryTimer = setTimeout(() => {
              wire.get(
                {"#": soul, ".": item!},
                retryMsg => {
                  const retryNode = retryMsg.put && retryMsg.put[soul]
                  resolveValue(
                    retries + 1,
                    retryNode,
                    retryNode && retryNode[item!],
                  )
                },
                {
                  ...opts,
                  secure: ctx
                    ? (typeof ctx.user === "boolean" ? ctx.user : !!ctx.user) ||
                      options.secure
                    : options.secure,
                },
              )
            }, delay)
          }

          wire.get(
            {"#": soul, ".": item!},
            msg => {
              const node = msg.put && msg.put[soul]
              resolveValue(0, node, node && node[item!])
            },
            {
              ...opts,
              secure: ctx
                ? (typeof ctx.user === "boolean" ? ctx.user : !!ctx.user) ||
                  options.secure
                : options.secure,
            },
          )
        })

        let initialLex: {"#": string; "."?: string | number} = lexFilter
          ? (utils.obj.put(lexFilter as never, "#", soul) as {
              "#": string
              "."?: string | number
            })
          : {"#": soul, ".": item!}
        if (initialLex["."] != null && typeof initialLex["."] === "number") {
          initialLex = {...initialLex, ".": String(initialLex["."])}
        }
        wire.on(initialLex as never, map.get(callback)!, false, opts)

        wire.get(
          {"#": soul, ".": item!},
          msg => {
            if (msg.err) {
              console.log(`error getting ${soul}.${item}: ${msg.err}`)
              return
            }
            // off() was called before this check finished.
            if (!map.has(callback)) return

            const current = msg.put && msg.put[soul] && msg.put[soul]![item!]
            const id = utils.rel.is(current as GraphValue)
            if (id) {
              // It's a rel, need to switch listener to the related node -
              // unless resolveValue (triggered by the initial listener
              // firing) already beat this check to it.
              if (listenedSoul !== id) {
                wire.off({"#": listenedSoul} as never, map.get(callback)!)
                wire.on(
                  {"#": id, ".": null} as never,
                  map.get(callback)!,
                  false,
                  opts,
                )
                listenedSoul = id
              }
              if (_get) map.get(callback)!()
            } else if (_get) {
              // Not a rel, but _get was requested, so trigger callback.
              map.get(callback)!()
            }
          },
          {
            ...opts,
            secure: ctx
              ? (typeof ctx.user === "boolean" ? ctx.user : !!ctx.user) ||
                options.secure
              : options.secure,
          },
        )
      } as HolsterAPI["on"],

      // Reads bytes from start to end of the blob the chain ends at, all of
      // it by default, as a Uint8Array, or null if it can't be fetched.
      read: function (
        start?: number | ((bytes: Uint8Array | null) => void),
        end?: number | ((bytes: Uint8Array | null) => void),
        cb?: (bytes: Uint8Array | null) => void,
      ): Promise<Uint8Array | null> | void {
        // The range and callback, which come first when there's no range.
        let first: number | undefined
        let last: number | undefined
        let done: ((bytes: Uint8Array | null) => void) | undefined
        if (typeof start === "function") {
          done = start
        } else if (typeof end === "function") {
          first = start
          done = end
        } else {
          first = start
          last = end
          done = cb
        }

        const read = (respond: (bytes: Uint8Array | null) => void): void => {
          if (!ctxid) {
            console.log("error please provide a key using get(key)")
            respond(null)
            return
          }

          blobSoul(soul => {
            allctx.delete(ctxid!)
            if (!soul) {
              respond(null)
              return
            }

            wire.get({"#": soul}, async msg => {
              // Wire only gives a blob's node with a size a blob can have.
              const size = msg.put?.[soul]?.size
              if (typeof size !== "number") {
                respond(null)
                return
              }

              const from = Math.min(Math.max(first ?? 0, 0), size)
              const to = Math.min(Math.max(last ?? size, from), size)
              respond(await wire.read(soul.slice(1), from, to))
            })
          })
        }
        if (!done) return new Promise(read)

        read(done)
      } as HolsterAPI["read"],

      // Resolves with how much of the blob the chain ends at is stored here,
      // from 0 to 100, or null if it doesn't end at a blob. With a callback,
      // calls it now and each time a piece is stored, until off stops it.
      progress: function (
        cb?: (percent: number | null) => void,
      ): Promise<number | null> | void {
        if (!ctxid) {
          console.log("error please provide a key using get(key)")
          if (cb) cb(null)
          return
        }

        // Set now, so off works before the blob is found.
        if (cb) progressing.set(cb, null)
        const result = new Promise<number | null>(resolve => {
          blobSoul(soul => {
            allctx.delete(ctxid!)
            if (!soul) {
              if (cb) {
                progressing.delete(cb)
                cb(null)
              }
              resolve(null)
              return
            }

            const root = soul.slice(1)
            if (!cb) {
              wire.progress(root).then(resolve)
            } else if (progressing.has(cb)) {
              progressing.set(cb, wire.progress(root, cb))
            }
          })
        })
        if (!cb) return result
      } as HolsterAPI["progress"],

      off: function (cb?: (data: unknown) => void): HolsterAPI | void {
        if (!ctxid) {
          console.log("error please provide a key using get(key)")
          if (cb) cb(null)
          return
        }

        if (cb && nested.has(cb)) {
          nested.get(cb)!()
          nested.delete(cb)
          return
        }

        if (cb && progressing.has(cb)) {
          const stop = progressing.get(cb)
          progressing.delete(cb)
          if (stop) stop()
          return
        }

        const resolved = resolve({off: true}, cb)
        if (!resolved) return

        const {item, soul} = resolved
        if (!soul) return

        wire.off({"#": soul} as never, map.get(cb!)!)

        wire.get({"#": soul, ".": item!}, msg => {
          if (msg.err) {
            map.delete(cb!)
            allctx.delete(ctxid!)
            return
          }

          const current = msg.put && msg.put[soul] && msg.put[soul]![item!]
          const id = utils.rel.is(current as GraphValue)
          if (id) wire.off({"#": id} as never, map.get(cb!)!)
          map.delete(cb!)
          allctx.delete(ctxid!)
        })
      } as HolsterAPI["off"],

      user: () => {
        if (!(user as {get?: unknown}).get) {
          Object.assign(user, api())
          ;(user as UserInterface & HolsterAPI).get = function (
            this: HolsterAPI,
            keys: string | string[],
            lex?: LexFilter | ((data: unknown) => void) | WireOptions,
            cb?: ((data: unknown) => void) | WireOptions | null,
            _opt?: WireOptions,
          ): HolsterAPI {
            const {lexFilter, callback, opts} = readArgs(lex, cb, _opt)

            let pub: string | null = null
            let key: string | null = null
            if (user.is) pub = user.is.pub
            if (typeof keys === "string") {
              key = keys
            } else if (keys instanceof Array) {
              if (keys.length === 2 && keys[0] && keys[1]) {
                pub = keys[0]
                key = keys[1]
              } else if (keys.length === 1 && keys[0]) {
                key = keys[0]
              }
            }
            if (!pub) {
              console.log("error please log in or provide a public key")
              if (callback) callback(null)
              return this
            }

            if (
              key === null ||
              key === "" ||
              key === "_" ||
              key === "__proto__"
            ) {
              console.log("error please provide a key")
              if (callback) callback(null)
              return this
            }

            // lex isn't part of the chain below, so without a callback the
            // result is returned as a promise instead.
            if (lexFilter && !callback) {
              return new Promise(resolve =>
                user.get!(keys, lexFilter, resolve, opts),
              ) as never
            }

            ctxid = utils.text.random()
            const chain: ChainItem[] = [{item: String(key), soul: "~" + pub}]
            allctx.set(ctxid, {
              chain: chain,
              user: user.is,
              cb: callback as never,
            })
            if (!callback) return awaitable(api(ctxid), opts)

            const _done = done(ctxid)
            const resolved = resolve({get: lexFilter, _opt: opts}, _done)
            if (resolved) get(lexFilter as never, resolved.soul!, _done, opts)
            return this
          } as never
        }
        return user as UserInterface & HolsterAPI
      },

      wire: wire,
      SEA: SEA,
    }
  }
  return api()
}

export default Holster
