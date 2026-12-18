import * as utils from "./utils.js"
import Wire from "./wire.js"
import User from "./user.js"
import SEA from "./sea.js"
import {attachNested} from "./nested.js"

const Holster = opt => {
  if (typeof opt === "string") opt = {peers: [opt]}
  else if (opt instanceof Array) opt = {peers: opt}
  else if (!utils.obj.is(opt)) opt = {}

  const wire = Wire(opt)
  const user = User(opt, wire)
  // Map callbacks since the user's callback is not passed to wire.on.
  const map = new Map()
  // Allow concurrent calls to the api by storing each context.
  const allctx = new Map()
  // Tracks on(..., {nested: true}) subscriptions, keyed by the caller's
  // own callback (the same reference off() will be called with) - see
  // attachNested in nested.js. The actual top-level/child listeners it
  // creates use their own, separate contexts, so off() just needs to
  // call the detach function this stores to tear the whole thing down.
  const nested = new Map()
  // Blob progress listeners, keyed by the caller's callback, with the
  // function that stops each one, or null until it's started.
  const progressing = new Map()
  // Serializes concurrent creation of a missing rel for the same
  // soul+item, so only the first caller creates it and the rest reuse
  // its result rather than each minting a competing soul. Map<soul,
  // Map<item, promise resolving to the soul id>>.
  const pendingRel = new Map()

  const ok = data => {
    return (
      data === null ||
      data === true ||
      data === false ||
      typeof data === "string" ||
      utils.rel.is(data) ||
      utils.num.is(data)
    )
  }

  // check returns true if data is ok to add to a graph, an error string if
  // the data can't be converted, and the keys on the data object otherwise.
  const check = data => {
    if (ok(data)) return true

    if (utils.obj.is(data)) {
      const keys = []
      for (const [key, value] of Object.entries(data)) {
        if (key === "_") {
          return "error underscore cannot be used as a property name"
        }
        // A plain object can't hold __proto__ as its own property.
        if (key === "__proto__") {
          return "error __proto__ cannot be used as a property name"
        }
        if (utils.obj.is(value) || ok(value)) {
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

  const isBytes = data =>
    data instanceof Uint8Array ||
    (typeof Blob !== "undefined" && data instanceof Blob)

  const hasBytes = data =>
    isBytes(data) || (utils.obj.is(data) && Object.values(data).some(hasBytes))

  // Returns data with any bytes in it stored as blobs, and replaced by rels
  // to them.
  const withBlobs = async data => {
    if (isBytes(data)) return utils.rel.ify("&" + (await wire.blob(data)))
    if (!utils.obj.is(data)) return data

    const converted = {}
    for (const [key, value] of Object.entries(data)) {
      converted[key] = await withBlobs(value)
    }
    return converted
  }

  // Reads the current data at a rel's target soul, retrying briefly since a
  // freshly created rel's target can still be mid-flight when first read.
  // Shared by a one-off get() resolving rels found on the returned node,
  // and by on()'s live retry when a watched property turns out to be a rel.
  // get, next and on take lex, a callback and options, each of them optional
  // but in that order, and on also takes a boolean get after the callback.
  // Lex is a string, an array or an object with lex keys, so it can be told
  // apart from options.
  const lexKeys = [".", "*", ">", "<"]
  const isLex = value =>
    typeof value === "string" ||
    Array.isArray(value) ||
    (utils.obj.is(value) && lexKeys.some(key => key in value))
  const readArgs = (...args) => {
    args = args.filter(arg => arg !== null && typeof arg !== "undefined")
    return {
      lex: isLex(args[0]) ? args.shift() : null,
      cb: typeof args[0] === "function" ? args.shift() : undefined,
      _get: typeof args[0] === "boolean" ? args.shift() : undefined,
      _opt: args[0],
    }
  }

  const readRelTarget = async (id, ctxUser, _opt, retries = 0) => {
    const data = await new Promise(res => {
      const _ctxid = utils.text.random()
      allctx.set(_ctxid, {chain: [{item: null, soul: id}], user: ctxUser})
      api(_ctxid).next(null, res, _opt)
    })
    if (data === null && retries >= 5 && _opt?.progress) {
      const {progress} = _opt
      progress.update(++progress.read, progress.found)
    }
    if (data !== null || retries >= 5) return data
    await new Promise(resolve => setTimeout(resolve, 50))
    return readRelTarget(id, ctxUser, _opt, retries + 1)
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
  const awaitable = (chainApi, _opt) => ({
    ...chainApi,
    then: resolve => chainApi.next(null, resolve, _opt),
  })

  const api = ctxid => {
    const get = (lex, soul, ack, _opt) => {
      // The progress option is given a count of the nodes read and found so
      // far, shared by the reads of the rels below.
      if (typeof _opt?.progress === "function") {
        _opt = {..._opt, progress: {update: _opt.progress, read: 0, found: 1}}
      }
      wire.get(
        utils.obj.put(lex, "#", soul),
        async msg => {
          if (msg.err) console.log(msg.err)
          if (msg.put && msg.put[soul]) {
            delete msg.put[soul]._
            delete msg.put[soul][utils.userPublicKey]
            delete msg.put[soul][utils.userSignature]
            if (_opt?.progress) {
              const {progress} = _opt
              for (const value of Object.values(msg.put[soul])) {
                const id = utils.rel.is(value)
                if (id && id[0] !== "&") progress.found++
              }
              progress.update(++progress.read, progress.found)
            }
            // Resolve any rels on the node before returning to the user. Rels
            // to blobs are left as they are, so data that's copied somewhere
            // else still refers to the blob.
            await Promise.all(
              Object.keys(msg.put[soul]).map(async key => {
                const id = utils.rel.is(msg.put[soul][key])
                if (!id || id[0] === "&") return

                const ctx = allctx.get(ctxid)
                msg.put[soul][key] = await readRelTarget(
                  id,
                  ctx ? ctx.user : null,
                  _opt,
                )
              }),
            )
            ack(msg.put[soul])
          } else {
            // No data callback.
            ack(null)
          }
        },
        _opt,
      )
    }

    const graph = async (soul, data, userctx, cb) => {
      if (userctx) return SEA.signProperties(soul, data, userctx)

      if (opt.secure) {
        if (!cb) cb = console.log
        cb(`error putting data on ${soul}: user required in secure mode`)
        return null
      }

      return utils.graph(soul, data)
    }

    // done takes a context id and returns a new callback function so that the
    // callback is not overwritten by simultaneous requests.
    const done = ctxid => {
      return data => {
        const ctx = allctx.get(ctxid)
        if (ctx && typeof ctx.cb !== "undefined") {
          // Queued so that the context can be removed before data is returned
          // to the callback (allows nested get calls). A timeout used to add
          // a millisecond to every call.
          queueMicrotask(() => ctx.cb(data))
        } else if (data) {
          console.log("error no callback for data", data, "ctx", ctx)
        }
        // A context updated by "on" should only be removed by "off".
        if (ctx && !ctx.on) allctx.delete(ctxid)
      }
    }

    const watchForRel = (soul, item, ctx, i, request, cb, on = true) => {
      let timer = null
      const handler = () => {
        // Bail out if the context was removed by off().
        if (!allctx.has(ctxid)) {
          wire.off({"#": soul, ".": item}, handler)
          if (timer) clearTimeout(timer)
          return
        }
        wire.get(
          {"#": soul, ".": item},
          msg => {
            const node = msg.put && msg.put[soul]
            const id = utils.rel.is(node && node[item])
            if (!id) {
              // If it's a plain value (not a rel) and using get, deliver it.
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
            ctx.chain[i].soul = id
            allctx.set(ctxid, {...ctx})
            if (on) {
              // The node is read straight away, since what's being waited for
              // can arrive in the same put as the rel, and a blob's node is
              // never put at all.
              api(ctxid).on(request.on, cb, true, request._opt)
            } else {
              api(ctxid).next(null, request.get, cb, request._opt)
            }
          },
          {...request._opt, secure: !!(ctx.user || opt.secure)},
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
    const createRel = (soul, item, node, user, cb, values) => {
      let bySoul = pendingRel.get(soul)
      const pending = bySoul && bySoul.get(item)
      if (pending) {
        pending.then(
          id => cb(null, id, false),
          err => cb(err),
        )
        return
      }

      const id = utils.text.random()
      node[item] = utils.rel.ify(id)
      let settle, fail
      const promise = new Promise((res, rej) => {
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
        bySoul.delete(item)
        if (bySoul.size === 0) pendingRel.delete(soul)
      }

      ;(async () => {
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
            cb(null, id, !!values)
          },
          created,
        )
      })()
    }

    const resolve = (request, cb) => {
      if (!request) {
        console.log("error resolve request parameter required")
        return
      }

      const get = typeof request.get !== "undefined"
      const put = typeof request.put !== "undefined"
      const on = typeof request.on !== "undefined"
      const off = typeof request.off !== "undefined"
      const blob = typeof request.blob !== "undefined"

      let found = false
      const ctx = allctx.get(ctxid)
      if (!ctx) return {item: null, soul: null}
      for (var i = 1; i < ctx.chain.length; i++) {
        if (ctx.chain[i].soul !== null) continue

        found = true
        break
      }

      if (found) {
        // Found a soul that needs resolving, need the previous context
        // (ie the parent node) to find a soul relation for it.
        const {item, soul} = ctx.chain[i - 1]
        wire.get(
          {"#": soul, ".": item},
          async msg => {
            if (msg.err) {
              console.log(`error getting ${item} on ${soul}: ${msg.err}`)
              if (cb) cb(null)
              return
            }

            let node = msg.put && msg.put[soul]
            if (node && typeof node[item] !== "undefined") {
              let id = utils.rel.is(node[item])
              if (id) {
                ctx.chain[i].soul = id
                allctx.set(ctxid, {...ctx})
                // Call api again using the updated context.
                if (get) {
                  api(ctxid).next(null, request.get, cb, request._opt)
                } else if (put) {
                  api(ctxid).put(request.put, cb)
                } else if (on) {
                  api(ctxid).on(request.on, cb, request._get, request._opt)
                } else if (off) {
                  api(ctxid).off(cb)
                } else if (blob) {
                  blobSoul(cb)
                }
              } else if (get) {
                // Request was not for a node, return property on current soul.
                cb(node[item])
              } else if (blob) {
                // A plain value on the way to the blob.
                cb(null)
              } else if (put) {
                // Request was chained before put, so rel doesn't exist yet.
                createRel(soul, item, node, ctx.user, (err, relId) => {
                  if (err) {
                    cb(err)
                    return
                  }

                  ctx.chain[i].soul = relId
                  api(ctxid).put(request.put, cb)
                })
              } else if (on) {
                // Item is not a rel yet - watch the parent soul for when it
                // becomes one, then retry chain resolution.
                watchForRel(soul, item, ctx, i, request, cb)
                if (request._get) cb(null)
              } else if (off) {
                // Allow stop listening to a node that doesn't exist.
                if (cb) cb(null)
              }
            } else if (put) {
              // Request was chained before put, so rel doesn't exist yet.
              createRel(soul, item, node || {}, ctx.user, (err, relId) => {
                if (err) {
                  cb(err)
                  return
                }

                ctx.chain[i].soul = relId
                api(ctxid).put(request.put, cb)
              })
            } else {
              if (on) {
                // Node doesn't exist yet - watch for it to appear.
                watchForRel(soul, item, ctx, i, request, cb)
                if (request._get) cb(null)
              } else if (get && node) {
                const sv = node._ && node._[">"]
                if (
                  sv &&
                  Object.keys(sv).length > 0 &&
                  typeof sv[item] === "undefined"
                ) {
                  // State vector has other properties but not this one.
                  if (cb) cb(null)
                } else {
                  // Empty state vector or item is tracked, may arrive via push.
                  watchForRel(soul, item, ctx, i, request, cb, false)
                }
              } else {
                // Soul doesn't exist or no get - return null.
                if (cb) cb(null)
              }
            }
          },
          {...request._opt, secure: !!(ctx.user || opt.secure)},
        )
        // Callback has been passed to next soul lookup or called above, so
        // return false as the calling code should not continue.
        return false
      }

      if (get && ctx.chain[ctx.chain.length - 1].item !== null) {
        // The context has been resolved but it does not include the requested
        // node, which requires one more lookup.
        ctx.chain.push({item: null, soul: null})
        api(ctxid).next(null, request.get, cb, request._opt)
        return false
      }

      // Return the last context, ie the soul required by the calling code.
      return ctx.chain[ctx.chain.length - 1]
    }

    // Resolves the chain, calling cb with the soul of the blob it ends at, or
    // null when it doesn't end at one. Reads leave rels to blobs as they are,
    // so the rel is read from the parent node.
    const blobSoul = cb => {
      const resolved = resolve({blob: true}, cb)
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

      const ctx = allctx.get(ctxid)
      wire.get(
        {"#": soul, ".": item},
        msg => {
          const node = msg.put && msg.put[soul]
          const id = utils.rel.is(node && node[item])
          cb(id && id[0] === "&" ? id : null)
        },
        {secure: !!(ctx.user || opt.secure)},
      )
    }

    return {
      get: (key, lex, cb, _opt) => {
        ;({lex, cb, _opt} = readArgs(lex, cb, _opt))
        if (key === null || key === "" || key === "_" || key === "__proto__") {
          console.log("error please provide a key")
          if (cb) cb(null)
          return
        }

        // lex isn't part of the chain below, so without a callback the
        // result is returned as a promise instead.
        if (lex && typeof cb !== "function") {
          return new Promise(resolve => api(ctxid).get(key, lex, resolve, _opt))
        }

        // Top level keys are added to a root node so their values don't need
        // to be objects. A blob's soul, "&<root>", starts the chain at the
        // blob itself.
        ctxid = utils.text.random()
        allctx.set(ctxid, {
          chain: [
            String(key)[0] === "&"
              ? {item: null, soul: String(key)}
              : {item: String(key), soul: "root"},
          ],
          cb: cb,
        })
        if (!cb) return awaitable(api(ctxid), _opt)

        const _done = done(ctxid)
        // When there's a callback need to resolve the context first.
        const {soul} = resolve({get: lex, _opt: _opt}, _done)
        if (soul) get(lex, soul, _done, _opt)
      },
      next: (key, lex, cb, _opt) => {
        // ack needs to work the same as done, pass it the context id and then
        // return a new function for the actual callback.
        const ack = ctxid => {
          return data => {
            if (cb) {
              cb(data)
            } else {
              done(ctxid)(data)
            }
          }
        }
        ;({lex, cb, _opt} = readArgs(lex, cb, _opt))
        if (!ctxid) {
          console.log("error please provide a key using get(key)")
          if (cb) cb(null)
          return
        }

        const _ack = ack(ctxid)
        if (key === "" || key === "_" || key === "__proto__") {
          _ack(null)
          return
        }

        // lex isn't part of the chain below, so without a callback the
        // result is returned as a promise instead.
        if (lex && typeof cb !== "function") {
          return new Promise(resolve =>
            api(ctxid).next(key, lex, resolve, _opt),
          )
        }

        const ctx = allctx.get(ctxid)
        // ctx already removed by another chained callback is ok?
        if (!ctx) return

        if (cb && typeof ctx.cb === "undefined") {
          // This (and ack) allows nested objects to set their own callbacks.
          ctx.cb = cb
          cb = null
        }

        // Push the key to the context as it needs a soul lookup.
        // (null is used to call the api with updated context)
        if (key !== null) ctx.chain.push({item: String(key), soul: null})
        if (!ctx.cb) return awaitable(api(ctxid), _opt)

        // When there's a callback need to resolve the context first.
        const {soul} = resolve({get: lex, _opt: _opt}, _ack)
        if (soul) get(lex, soul, _ack, _opt)
      },
      put: (data, set, cb) => {
        if (typeof set === "function") {
          cb = set
          set = false
        }
        // Unlike get/next (see awaitable above), put's own callback always
        // receives an error channel - an error string, or undefined on
        // success - so a promise here can reject, not just resolve.
        if (!cb) {
          const promise = new Promise((resolve, reject) => {
            api(ctxid).put(data, set, err =>
              err ? reject(new Error(err)) : resolve(),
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
        const ack = ctxid => {
          return data => {
            if (cb) {
              cb(data)
            } else {
              done(ctxid)(data)
            }
          }
        }
        if (!ctxid) {
          if (cb) cb("error please provide a key using get(key)")
          return
        }

        // Bytes are stored as blobs, and put as rels to them.
        if (hasBytes(data)) {
          withBlobs(data).then(
            converted => api(ctxid).put(converted, set, cb),
            err => cb(`error storing blob: ${err.message}`),
          )
          return
        }

        const ctx = allctx.get(ctxid)
        // ctx already removed by another chained callback is ok?
        if (!ctx) return

        if (!ctx.cb && cb) {
          // This (and ack) allows nested objects to set their own callbacks.
          ctx.cb = cb
          cb = null
        }
        if (set) data = {[utils.text.random()]: data}

        const _ack = ack(ctxid)
        const result = check(data)
        if (typeof result === "string") {
          // All strings returned from check are errors, cannot continue.
          _ack(result)
          return
        }

        // Resolve the current context before putting data. (Note that set is
        // not passed to resolve because it's already been applied above.)
        const {item, soul} = resolve({put: data, _opt: {put: true}}, _ack)
        if (!soul) return

        if (result === true) {
          // When result is true data is a property to put on the current soul.
          // Need to check if item is a rel and also set the node to null. (This
          // applies for any update from a rel to a property, not just null.)
          wire.get(
            {"#": soul, ".": item},
            async msg => {
              if (msg.err) {
                _ack(`error getting ${soul}: ${msg.err}`)
                return
              }

              let node = msg.put && msg.put[soul]
              const current = node && node[item]
              const id = utils.rel.is(current)
              // A blob's node isn't graph data, so a rel to one is replaced
              // like any other value.
              if (!id || id[0] === "&") {
                // Not a rel, can just put the data.
                if (!node) node = {}
                node[item] = data
                const g = await graph(soul, node, ctx.user, _ack)
                if (g === null) return

                wire.put(g, _ack)
                return
              }

              wire.get({"#": id}, async msg => {
                if (msg.err) {
                  _ack(`error getting ${id}: ${msg.err}`)
                  return
                }

                // null each of the properties on the node before putting data.
                // A rel can point to a node that was never stored, which has
                // nothing to null.
                const target = (msg.put && msg.put[id]) || {}
                for (const key of Object.keys(target)) {
                  if (
                    key === "_" ||
                    key === utils.userPublicKey ||
                    key === utils.userSignature
                  ) {
                    continue
                  }

                  const err = await new Promise(res => {
                    const _ctxid = utils.text.random()
                    const chain = [{item: key, soul: id}]
                    allctx.set(_ctxid, {chain: chain, user: ctx.user})
                    api(_ctxid).put(null, res)
                  })
                  if (err) {
                    _ack(err)
                    return
                  }
                }
                if (!node) node = {}
                node[item] = data
                const g = await graph(soul, node, ctx.user, _ack)
                if (g === null) return

                wire.put(g, _ack)
              })
            },
            {secure: !!(ctx.user || opt.secure), put: true},
          )
          return
        }

        // Otherwise put the data using the keys returned in result.
        // Need to check if a rel has already been added on the current node.
        // Concurrent puts creating the same rel share it (see createRel).
        wire.get(
          {"#": soul, ".": item},
          async msg => {
            if (msg.err) {
              _ack(`error getting ${soul}.${item}: ${msg.err}`)
              return
            }

            let node = msg.put && msg.put[soul]
            const current = node && node[item]

            const id = utils.rel.is(current)
            // A rel to a blob is replaced by a rel to a new node.
            if (!id || id[0] === "&") {
              // The current rel doesn't exist, so add it first, along with
              // the data's values. Nested objects need rels of their own, so
              // they're put afterwards.
              const values = {}
              const nested = {}
              for (const key of result) {
                if (utils.obj.is(data[key]) && !utils.rel.is(data[key])) {
                  nested[key] = data[key]
                } else {
                  values[key] = data[key]
                }
              }
              const hasValues = Object.keys(values).length !== 0
              createRel(
                soul,
                item,
                node || {},
                ctx.user,
                (err, _relId, stored) => {
                  if (err) {
                    _ack(err)
                    return
                  }

                  const rest = stored ? nested : data
                  if (Object.keys(rest).length === 0) {
                    _ack(null)
                    return
                  }

                  const _ctxid = utils.text.random()
                  const chain = [{item: item, soul: soul}]
                  allctx.set(_ctxid, {chain: chain, user: ctx.user})
                  // Pass on the previous ctx's own callback (if any)
                  // positionally rather than pre-registering it via
                  // allctx - otherwise it's invisible to put's own "no cb
                  // given" check above, which would then wrap this retry
                  // in a brand new promise competing with (and never
                  // actually calling) the real one.
                  api(_ctxid).put(rest, ctx.cb)
                },
                hasValues ? values : undefined,
              )
              return
            }

            const update = []
            for (const key of result) {
              const err = await new Promise(res => {
                if (utils.obj.is(data[key]) && !utils.rel.is(data[key])) {
                  // Use the current rel as the context for nested objects.
                  const _ctxid = utils.text.random()
                  const chain = [{item: key, soul: id}]
                  allctx.set(_ctxid, {chain: chain, user: ctx.user})
                  api(_ctxid).put(data[key], res)
                } else {
                  // Group the rest of the updates for put below.
                  update.push(key)
                  res(null)
                }
              })
              if (err) {
                _ack(err, ctxid)
                return
              }
            }

            if (update.length === 0) {
              _ack(null)
              return
            }

            // Only write the primitive update keys. Rels created by the
            // recursive puts above are already in the in-memory graph.
            const updateNode = {}
            update.forEach(key => {
              updateNode[key] = data[key]
            })
            const g = await graph(id, updateNode, ctx.user, _ack)
            if (g === null) return

            wire.put(g, _ack)
          },
          {secure: !!(ctx.user || opt.secure), put: true},
        )
      },
      on: (lex, cb, _get, _opt) => {
        ;({lex, cb, _get, _opt} = readArgs(lex, cb, _get, _opt))
        if (typeof cb !== "function") {
          console.log("error on() requires a callback function")
          return
        }

        if (!ctxid) {
          console.log("error please provide a key using get(key)")
          cb(null)
          return
        }

        // Resolve the current context before adding event listener.
        const {item, soul} = resolve({on: lex, _get: _get, _opt: _opt}, cb)
        if (!soul) return

        // Get the context to check if it has user info
        const ctx = allctx.get(ctxid)

        if (_opt && _opt.nested) {
          // attachNested calls this once for the top level and again for
          // every discovered child, each needing its own independent
          // context. A single shared _ctxid would accumulate .next()
          // calls onto the same path instead of giving sibling paths.
          const factory = () => {
            const _ctxid = utils.text.random()
            allctx.set(_ctxid, {
              chain: [{item: item, soul: soul}],
              user: ctx ? ctx.user : null,
            })
            return api(_ctxid)
          }
          nested.set(cb, attachNested(factory, cb, _get, _opt))
          return
        }

        // Flag that this context is set from on and shouldn't be removed.
        allctx.set(ctxid, {
          chain: [{item: item, soul: soul}],
          on: true,
          user: ctx ? ctx.user : null,
        })
        // Map the user's callback because it can also be passed to off,
        // so need a reference to it to compare them.
        // Shared retry state for this on() subscription.
        const maxRetries = 5
        const retryDelay = 1000 // Start with 1 second
        let retryTimer = null
        // Which soul the persistent wire listener is currently attached to.
        // Starts on the parent (soul/item), and moves to a rel's target soul
        // once item is created, since further updates land on the target's own
        // soul, not the parent's. Tracked rather than switching unconditionally
        // so that the two places that can discover a rel - the initial check
        // below and a later resolveValue retry - don't both re-register the
        // same listener. Scoped to this one on() call's closure, so concurrent
        // subscriptions (even on the same key) can each track their own.
        let listenedSoul = soul
        // Each update starts its own async read, and an earlier one can finish
        // last - only the newest is delivered, so stale data can't follow it.
        let latestRun = 0

        map.set(cb, () => {
          // Bail out if off() has already cleaned up this context. The mapped
          // callback can fire twice (once from wire.on and once from the _get
          // immediate-read path) and the second call after async context
          // cleanup would crash in resolve(). Matches the guard in watchForRel.
          if (!allctx.has(ctxid)) return

          // Cancel any pending retry. The persistent listener firing means we
          // have an update and should not call cb twice.
          clearTimeout(retryTimer)
          retryTimer = null
          const run = ++latestRun
          const deliver = data => {
            if (run !== latestRun) return
            retryTimer = null
            cb(data)
          }

          // Resolves {soul, item} to a genuine value, following a rel to its
          // target if the property turns out to be one. This is checked on
          // every attempt, since a property can still be a plain undefined/null
          // on an early check and only become a rel once a later retry catches
          // up (e.g. a nested rel-creating put both adds "item" as a rel on
          // this node AND populates its target, and either half can still be
          // mid-flight when the listener first fires). Also wire.get() can't
          // reliably tell "genuinely null" apart from "hasn't landed yet", its
          // own internal timeout fallback explicitly answers null when
          // nothing comes back in time - so a null/missing value is
          // retried a few times before being trusted as final, the same
          // way the rel branch below already retries on a null target
          // read.
          const resolveValue = (retries, node, value) => {
            if (run !== latestRun) return
            const id = utils.rel.is(value)
            if (id) {
              if (listenedSoul !== id) {
                wire.off({"#": listenedSoul}, map.get(cb))
                wire.on({"#": id, ".": null}, map.get(cb), false, _opt)
                listenedSoul = id
              }
              readRelTarget(id, ctx ? ctx.user : null, _opt).then(deliver)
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
                {"#": soul, ".": item},
                msg => {
                  const retryNode = msg.put && msg.put[soul]
                  resolveValue(
                    retries + 1,
                    retryNode,
                    retryNode && retryNode[item],
                  )
                },
                {..._opt, secure: !!(ctx.user || opt.secure)},
              )
            }, delay)
          }

          // When listener fires, re-check the item's current state.
          wire.get(
            {"#": soul, ".": item},
            msg => {
              const node = msg.put && msg.put[soul]
              resolveValue(0, node, node && node[item])
            },
            {..._opt, secure: !!(ctx.user || opt.secure)},
          )
        })

        // Register listener immediately to avoid missing updates due to
        // queueing. Initially register the soul without _get, then update if
        // it's a rel.
        let initialLex
        if (lex) {
          initialLex = utils.obj.put(lex, "#", soul)
          // Normalize numeric property filters to strings for wire operations
          // Only convert if it's a number, not if it's a complex filter object
          if (initialLex["."] != null && typeof initialLex["."] === "number") {
            initialLex = {...initialLex, ".": String(initialLex["."])}
          }
        } else {
          initialLex = {"#": soul, ".": item}
        }
        wire.on(initialLex, map.get(cb), false, _opt)

        // Check if item is a rel and update listener if needed.
        // This happens async but the listener is already registered above.
        wire.get(
          {"#": soul, ".": item},
          msg => {
            if (msg.err) {
              console.log(`error getting ${soul}.${item}: ${msg.err}`)
              return
            }
            // off() was called before this check finished.
            if (!map.has(cb)) return

            const current = msg.put && msg.put[soul] && msg.put[soul][item]
            const id = utils.rel.is(current)
            if (id) {
              // It's a rel, need to switch listener to the related node,
              // unless resolveValue (triggered by the initial listener
              // firing) already beat this check to it.
              if (listenedSoul !== id) {
                wire.off({"#": listenedSoul}, map.get(cb))
                wire.on({"#": id, ".": null}, map.get(cb), false, _opt)
                listenedSoul = id
              }
              if (_get) map.get(cb)()
            } else if (_get) {
              // Not a rel, but _get was requested, so trigger callback.
              map.get(cb)()
            }
          },
          {..._opt, secure: !!(ctx.user || opt.secure)},
        )
      },
      // Reads bytes from start to end of the blob the chain ends at, all of
      // it by default, as a Uint8Array, or null if it can't be fetched.
      read: (start, end, cb) => {
        // The range and callback, which come first when there's no range.
        let first
        let last
        let done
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

        const read = respond => {
          if (!ctxid) {
            console.log("error please provide a key using get(key)")
            respond(null)
            return
          }

          blobSoul(soul => {
            allctx.delete(ctxid)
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
        if (typeof done !== "function") return new Promise(read)

        read(done)
      },
      // Resolves with how much of the blob the chain ends at is stored here,
      // from 0 to 100, or null if it doesn't end at a blob. With a callback,
      // calls it now and each time a piece is stored, until off stops it.
      progress: cb => {
        if (!ctxid) {
          console.log("error please provide a key using get(key)")
          if (cb) cb(null)
          return
        }

        // Set now, so off works before the blob is found.
        if (cb) progressing.set(cb, null)
        const result = new Promise(resolve => {
          blobSoul(soul => {
            allctx.delete(ctxid)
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
      },
      off: cb => {
        if (!ctxid) {
          console.log("error please provide a key using get(key)")
          if (cb) cb(null)
          return
        }

        if (nested.has(cb)) {
          nested.get(cb)()
          nested.delete(cb)
          return
        }

        if (progressing.has(cb)) {
          const stop = progressing.get(cb)
          progressing.delete(cb)
          if (stop) stop()
          return
        }

        // Resolve the current context before removing the event listener.
        const {item, soul} = resolve({off: true}, cb)
        if (!soul) return

        // Remove listener immediately from the original soul to avoid a race
        // condition. The listener may be on a related soul if item is a rel,
        // but we remove from the original soul first since that's where it's
        //initially registered.
        wire.off({"#": soul}, map.get(cb))

        // Check if item is a rel and remove from the related node as well.
        wire.get({"#": soul, ".": item}, msg => {
          if (msg.err) {
            // Even if get fails, we've already removed from original soul
            map.delete(cb)
            allctx.delete(ctxid)
            return
          }

          const current = msg.put && msg.put[soul] && msg.put[soul][item]
          const id = utils.rel.is(current)
          if (id) wire.off({"#": id}, map.get(cb))
          map.delete(cb)
          allctx.delete(ctxid)
        })
      },
      user: () => {
        if (!user.get) {
          // Return the combined Holster and User APIs.
          Object.assign(user, api())
          // Need to provide a user specific get() function to know if user
          // context should be checked.
          user.get = (keys, lex, cb, _opt) => {
            ;({lex, cb, _opt} = readArgs(lex, cb, _opt))

            let pub = null
            let key = null
            if (user.is) pub = user.is.pub
            if (typeof keys === "string") {
              key = keys
            } else if (keys instanceof Array) {
              if (keys.length === 2) {
                pub = keys[0]
                key = keys[1]
              } else if (keys.length === 1) {
                key = keys[0]
              }
            }
            if (!pub) {
              console.log("error please log in or provide a public key")
              if (cb) cb(null)
              return
            }

            if (
              key === null ||
              key === "" ||
              key === "_" ||
              key === "__proto__"
            ) {
              console.log("error please provide a key")
              if (cb) cb(null)
              return
            }

            // lex isn't part of the chain below, so without a callback the
            // result is returned as a promise instead.
            if (lex && !cb) {
              return new Promise(resolve => user.get(keys, lex, resolve, _opt))
            }

            ctxid = utils.text.random()
            const chain = [{item: String(key), soul: "~" + pub}]
            allctx.set(ctxid, {chain: chain, user: user.is, cb: cb})
            if (!cb) return awaitable(api(ctxid), _opt)

            // When there's a callback need to resolve the context first.
            const _done = done(ctxid)
            const {soul} = resolve({get: lex, _opt: _opt}, _done)
            if (soul) get(lex, soul, _done, _opt)
          }
        }
        return user
      },
      // Allow the wire spec to be used via holster.
      wire: wire,
      // Allow SEA functions to be used via holster.
      SEA: SEA,
    }
  }
  return api()
}

export default Holster
