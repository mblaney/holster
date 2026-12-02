import * as utils from "./utils.js"
import SEA from "./sea.js"

// state and value are the incoming changes.
// currentState and currentValue are the current graph data.
const Ham = (state, currentState, value, currentValue, signed = false) => {
  if (state < currentState) return {historical: true}

  if (state > currentState) return {incoming: true}

  // state is equal to currentState. Old data is expected to propagate through
  // the network, but conflicting values with same signed timestamp are ignored
  // since the owner can only create one value per timestamp.
  if (signed && value !== currentValue) {
    return {historical: true}
  }

  // Lexically compare to resolve conflict (for unsigned or matching values)
  if (typeof value !== "string") {
    value = JSON.stringify(value) || ""
  }
  if (typeof currentValue !== "string") {
    currentValue = JSON.stringify(currentValue) || ""
  }
  // No update required.
  if (value === currentValue) return {state: true}

  // Keep the current value.
  if (value < currentValue) return {current: true}

  // Otherwise update using the incoming value.
  return {incoming: true}
}

Ham.mix = async (change, graph, secure, listen, legacy = true) => {
  if (!utils.obj.is(change)) {
    throw new TypeError("change must be an object")
  }
  if (!utils.obj.is(graph)) {
    throw new TypeError("graph must be an object")
  }
  if (!utils.obj.is(listen)) {
    throw new TypeError("listen must be an object")
  }

  const machine = Date.now()
  // Keyed by soul, so these have no prototype (see utils.obj.own).
  const now = Object.create(null)
  const defer = Object.create(null)
  const listeners = [] // Collect listeners to fire after store.put
  const validProperties = new Map() // Track valid properties per soul
  // Properties in the graph that are only signed the way they were before
  // property signatures, by soul, so their owner can sign them again.
  const legacyKeys = Object.create(null)
  let wait = 0

  for (const soul of Object.keys(change)) {
    const node = change[soul]
    let updated = false
    let alias = false
    let verify = secure

    // __proto__ can't be stored as a soul or key in a plain object.
    if (soul === "__proto__" || !node || !node._) continue

    const pub = node[utils.userPublicKey]
    // An update that claims a public key is always verified, so one without
    // signatures has nothing verified and is dropped.
    if (pub) verify = true

    // Special case if soul starts with "~". Node must be system data ie,
    // ~@alias or ~publickey. For aliases, key and value must be a self
    // identifying rel. For public keys, data needs to be signed and verified.
    // (This is also true for any data when the secure flag is used.)
    if (soul.length > 1 && soul[0] === "~") {
      if (soul[1] === "@") {
        alias = true
        verify = false
      } else {
        if (pub && soul != "~" + pub) {
          console.log(`error public key does not match for soul: ${soul}`)
          continue
        }

        verify = true
      }
    }
    if (verify) {
      if (!pub) continue

      // Each property needs its own signature in _.s (see SEA.signProperties).
      // One with a state older than the graph's would be ignored anyway, so it
      // isn't checked.
      const current = utils.obj.own(graph, soul)
      const keys = Object.keys(node).filter(key => {
        if (key === "_") return false

        const sig = utils.obj.own(node._.s, key)
        const state = utils.obj.own(node._[">"], key)
        if (!sig || typeof state !== "number") return false

        const currentState = utils.obj.own(current && current._[">"], key)
        return !(currentState > state)
      })
      const signed = await SEA.verifyProperties(soul, node, keys, pub, legacy)
      if (signed.size === 0) continue

      validProperties.set(soul, signed)
    }

    for (const key of Object.keys(node)) {
      if (key === "_" || key === "__proto__") continue

      // Properties without signatures in this update are left unchanged
      if (validProperties.has(soul) && !validProperties.get(soul).has(key)) {
        continue
      }

      const value = node[key]
      const state = node._ && node._[">"] ? utils.obj.own(node._[">"], key) : 0
      const current = utils.obj.own(graph, soul)
      const currentValue = utils.obj.own(current, key)
      const currentState = utils.obj.own(current && current._[">"], key) || 0

      if (alias && key !== utils.rel.is(value)) {
        console.log(`error alias ${alias}: ${key} !== ${utils.rel.is(value)}`)
        continue
      }

      // Defer the update if ahead of machine time.
      const skew = state - machine
      if (skew > 0) {
        // Ignore update if ahead by more than 24 hours.
        if (skew > 86400000) continue

        // Wait the shortest difference before trying the updates again.
        if (wait === 0 || skew < wait) wait = skew
        const sig = utils.obj.own(node._.s, key)
        if (!defer[soul]) {
          defer[soul] = {_: {"#": soul, ">": {}, s: {}}}
        }
        defer[soul][key] = value
        defer[soul]._[">"][key] = state
        if (sig) defer[soul]._.s[key] = sig
      } else {
        const isSigned =
          validProperties.has(soul) && validProperties.get(soul).has(key)
        const result = Ham(state, currentState, value, currentValue, isSigned)
        if (
          (result.incoming || result.state) &&
          isSigned &&
          validProperties.get(soul).get(key)
        ) {
          if (!legacyKeys[soul]) legacyKeys[soul] = []
          legacyKeys[soul].push(key)
        }
        if (result.incoming) {
          if (!now[soul]) {
            now[soul] = {_: {"#": soul, ">": {}, s: {}}}
          }
          if (!current) graph[soul] = {_: {"#": soul, ">": {}, s: {}}}
          graph[soul][key] = now[soul][key] = value
          graph[soul]._[">"][key] = now[soul]._[">"][key] = state
          const sig = utils.obj.own(node._.s, key)
          if (sig) {
            if (!graph[soul]._.s) graph[soul]._.s = {}
            graph[soul]._.s[key] = now[soul]._.s[key] = sig
          }
          // Collect event listeners to fire after store.put completes.
          // This ensures listeners always fire with data that's been stored.
          if (utils.obj.own(listen, soul)) {
            listen[soul]
              .filter(l => utils.match(l["."], key))
              .forEach(l => listeners.push(l.cb))
          }
          updated = true
        }
      }
    }

    // Collect event listeners for update on soul.
    if (updated && utils.obj.own(listen, soul)) {
      listen[soul]
        .filter(l => utils.match(l["."]))
        .forEach(l => listeners.push(l.cb))
    }
  }

  return {now, defer, wait, listeners, legacy: legacyKeys}
}

// Removes souls from the graph for wire.js to free memory, given when each
// was last used. With before, souls not used since then are removed,
// otherwise the half used longest ago. Removed souls are read from the store
// again when they're next needed. Returns how many were removed.
export function trimGraph(graph, hasNode, used, before) {
  const lastUsed = soul => used.get(soul) ?? 0
  let remove = Object.keys(graph)
  if (before === undefined) {
    remove.sort((a, b) => lastUsed(a) - lastUsed(b))
    remove = remove.slice(0, Math.floor(remove.length / 2))
  } else {
    remove = remove.filter(soul => lastUsed(soul) < before)
  }
  for (const soul of remove) {
    delete graph[soul]
    hasNode.delete(soul)
    used.delete(soul)
  }
  return remove.length
}

export default Ham
