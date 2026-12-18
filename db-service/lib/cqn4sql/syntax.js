'use strict'

// Copy syntax while preserving descriptors and query prototypes and leaving payloads opaque.
// Provide shared helpers for path names, hidden metadata and predicate composition.

const transient = new Set([
  'sources',
  'joinTree',
  '$combinedElements',
  '$refLinks',
  'isJoinRelevant',
  'flatName',
  'elements',
  '_target',
  'element',
])
const payloads = ['entries', 'rows', 'values', 'data']
const writes = ['INSERT', 'UPSERT', 'UPDATE']

// Clauses an expand column or its last path step can carry into the expand subquery.
const expandModifiers = ['where', 'having', 'groupBy', 'orderBy', 'limit', 'excluding', 'count']

const id = step => step?.id || step
const hidden = (object, name, value) =>
  Object.defineProperty(object, name, { value, configurable: true, writable: true })

// Flat element name from path segments, skipping empty ones: `joinName('author', 'ID')` is `author_ID`.
const joinName = (...parts) => parts.filter(Boolean).join('_')

function prototype(input) {
  let layer = input
  while (layer && !Object.hasOwn(layer, 'constructor')) layer = Object.getPrototypeOf(layer)
  return layer || Object.prototype
}

// Materialize overlays without retaining caller syntax as an output prototype
// or evaluating extension getters. Semantic children are emitted separately.
function shell(input, omit = []) {
  const result = {}
  const seen = new Set(omit)
  for (let layer = input; layer && !Object.hasOwn(layer, 'constructor'); layer = Object.getPrototypeOf(layer)) {
    for (const key of Reflect.ownKeys(layer)) {
      if (seen.has(key) || transient.has(key)) continue
      seen.add(key)
      const descriptor = { ...Object.getOwnPropertyDescriptor(layer, key), configurable: true }
      if ('value' in descriptor) descriptor.writable = true
      Object.defineProperty(result, key, descriptor)
    }
  }
  return result
}

// Values that are copied by reference: binary data, dates, streams and iterators.
function opaque(input) {
  return (
    input instanceof Date ||
    input instanceof RegExp ||
    ArrayBuffer.isView(input) ||
    input instanceof ArrayBuffer ||
    typeof input.pipe === 'function' ||
    typeof input.next === 'function'
  )
}

function copy(input, seen = new WeakMap(), payload = false) {
  if (!input || typeof input !== 'object' || opaque(input)) return input
  if (seen.has(input)) return seen.get(input)
  const result = Array.isArray(input) ? [] : shell(input)
  if (input.SELECT || input.INSERT || input.UPSERT || input.UPDATE || input.DELETE) {
    Object.setPrototypeOf(result, prototype(input))
  }
  seen.set(input, result)
  if (Array.isArray(input)) {
    for (const item of input) result.push(copy(item, seen))
    return result
  }
  for (const key of Reflect.ownKeys(result)) {
    const descriptor = Object.getOwnPropertyDescriptor(result, key)
    if (!('value' in descriptor) || !descriptor.enumerable || key === 'val') continue
    // Write payloads stay shared: they can be large, lazily produced or consumed only once.
    if (payload && payloads.includes(key)) continue
    result[key] = copy(descriptor.value, seen, writes.includes(key))
  }
  return result
}

// Return `name`, or `name2`, `name3`… for the first candidate that is not taken (compared in upper case).
// `suffixes` remembers the next suffix to try per name, so repeated requests don't rescan from 2.
function uniqueName(name, taken, suffixes) {
  const upper = name.toUpperCase()
  if (!taken(upper)) return name
  let suffix = suffixes.get(upper) || 2
  while (taken(upper + suffix)) suffix++
  suffixes.set(upper, suffix + 1)
  return name + suffix
}

const nameOf = column => column.as ?? column.ref?.map(id).join('_') ?? column.func ?? String(column.val)

const isOr = token => typeof token === 'string' && token.toLowerCase() === 'or'
const grouped = tokens => (tokens?.some(isOr) ? [{ xpr: tokens }] : tokens)

function and(...parts) {
  const present = parts.filter(p => p?.length)
  if (present.length < 2) return present[0] || []
  return present.flatMap((p, i) => (i ? ['and', ...grouped(p)] : grouped(p)))
}

module.exports = { id, hidden, joinName, shell, copy, uniqueName, nameOf, and, grouped, prototype, expandModifiers }
