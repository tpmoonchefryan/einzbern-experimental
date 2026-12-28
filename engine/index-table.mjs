// SPDX-License-Identifier: Apache-2.0
// Shared buckets keep old readers immutable. A writer owns only the buckets
// it edits. No parent generation or unbounded chain of overlays is retained.
function bucket(key) {
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash, 31) + key.charCodeAt(i) | 0
  return (hash ^ hash >>> 16) & 1023
}

export class IndexTable {
  constructor(previous) {
    this.parts = previous ? previous.parts.slice() : []
    this.size = previous?.size ?? 0
    this.ownedParts = previous && new Set()
  }

  get(key) {
    if (key !== undefined) return this.parts[bucket(key)]?.get(key)
  }

  has(key) {
    return this.get(key) !== undefined
  }

  set(key, value) {
    const i = bucket(key)
    let part = this.parts[i]
    if (!part || this.ownedParts && !this.ownedParts.has(i)) {
      part = this.parts[i] = new Map(part)
      this.ownedParts?.add(i)
    }
    if (value === undefined) {
      if (part.delete(key)) this.size--
      if (!part.size) this.parts[i] = undefined
    } else {
      if (!part.has(key)) this.size++
      part.set(key, value)
    }
  }
}

// Most terms have one or two owners. Split a common term into buckets too,
// so deleting a single row never copies every owner of that term.
class CommonRefs extends IndexTable {
  get length() {
    return this.size
  }

  *[Symbol.iterator]() {
    for (const part of this.parts) if (part) yield* part.keys()
  }
}

export class Postings extends IndexTable {
  #owned = new WeakSet()

  update(key, ref, include) {
    if (!key) return
    let refs = this.get(key)
    if (!refs) {
      if (include) this.set(key, [ref])
      return
    }
    if (Array.isArray(refs)) {
      if (refs.includes(ref) === include) return
      if (!include) {
        this.set(key, refs.length === 1 ? undefined : refs.filter(id => id !== ref))
        return
      }
      if (refs.length < 64) {
        this.set(key, [...refs, ref])
        return
      }
      const common = new CommonRefs()
      for (const id of refs) common.set(id, true)
      refs = common
    } else if (!this.#owned.has(refs)) {
      refs = new CommonRefs(refs)
    }
    this.#owned.add(refs)
    refs.set(ref, include ? true : undefined)
    if (!refs.size) this.set(key, undefined)
    else this.set(key, refs.size < 32 ? [...refs] : refs)
  }
}
