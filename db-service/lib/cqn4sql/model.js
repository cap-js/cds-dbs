'use strict'

// Derive model facts: targets, flattened leaves, association key pairs and result types.
// Cache facts per compilation outside the CSN so caller-owned models remain unchanged.

const cds = require('@sap/cds')
const { id, joinName } = require('./syntax')

const fullName = element =>
  element.parent?.kind === 'element' ? fullName(element.parent) + '_' + element.name : element.name
const calculated = element => element?.value && !element.value.stored && !element.on
const persistenceSkipped = definition =>
  Object.hasOwn(definition, '@cds.persistence.skip') && definition['@cds.persistence.skip'] === true

function entries(elements) {
  const result = []
  for (const name in elements) result.push([name, elements[name]])
  return result
}

class Model {
  constructor(model, options) {
    if (!model) throw new Error('Please specify a model')
    this.csn = model
    this.options = options
    this.cache = new WeakMap()
  }

  definition(name, localized = false) {
    const def = this.csn.definitions[name]
    if (!localized || def?.['@cds.localized'] === false) return def
    return this.csn.definitions['localized.' + name] || def
  }

  target(element, localized = false) {
    return element.target ? this.definition(element.target, localized) : element
  }

  memo(element, key, derive) {
    let facts = this.cache.get(element)
    if (!facts) this.cache.set(element, (facts = {}))
    if (!(key in facts)) facts[key] = derive()
    return facts[key]
  }

  keys(element) {
    if (!element) return undefined
    return this.memo(element, 'keys', () => {
      // Linked CSN getters memoize on the model. Read explicit keys or derive
      // them here, including when definitions have been frozen by the caller.
      for (let d = element; d; d = Object.getPrototypeOf(d)) {
        const descriptor = Object.getOwnPropertyDescriptor(d, 'keys')
        if (descriptor) {
          if ('value' in descriptor) return descriptor.value
          break
        }
      }
      if (element.target) {
        if (element.on || element.cardinality?.max === '*') return undefined
        const targetElements = this.target(element)?.elements || {}
        return entries(targetElements)
          .filter(([, e]) => e.key)
          .map(([name]) => ({ ref: [name] }))
      }
      return Object.fromEntries(entries(element.elements || {}).filter(([, e]) => e.key))
    })
  }

  at(definition, path) {
    let current = definition
    for (const step of path) current = this.target(current)?.elements?.[id(step)]
    return current
  }

  // Flatten an element to its physical columns: structures to their sub-elements and
  // managed associations to their foreign keys. Each leaf has the flat `name` relative to
  // the element, an `alias` used for aliased paths, its model `path` and leaf `element`.
  leaves(element) {
    return this.memo(element, 'leaves', () => {
      if (element.virtual) return []
      if (element.type === 'cds.Map') return [{ name: '', path: [], element }]
      if (element.target) return this.foreignKeyLeaves(element)
      if (element.elements) return this.structureLeaves(element)
      return [{ name: '', path: [], element }]
    })
  }

  foreignKeyLeaves(association) {
    return (this.keys(association) || []).flatMap(key => {
      const target = this.at(this.target(association), key.ref)
      const keyName = key.as || key.ref.at(-1)
      const keyAlias = target.target ? '' : key.as || key.ref.join('_')
      return this.leaves(target).map(leaf => ({
        name: joinName(keyName, leaf.name),
        alias: joinName(keyAlias, leaf.alias ?? leaf.name),
        path: [...key.ref, ...leaf.path],
        element: leaf.element,
      }))
    })
  }

  structureLeaves(structure) {
    return entries(structure.elements).flatMap(([name, child]) =>
      this.leaves(child).map(leaf => ({
        name: joinName(name, leaf.name),
        alias: joinName(name, leaf.alias ?? leaf.name),
        path: [name, ...leaf.path],
        element: leaf.element,
      })),
    )
  }

  // Foreign key columns of a managed association: `source` is the FK suffix on the
  // association's side (prefixed with the association name later), `target` the key column.
  keyPairs(association) {
    return this.memo(association, 'pairs', () =>
      (this.keys(association) || []).flatMap(key => {
        const target = this.at(this.target(association), key.ref)
        return this.leaves(target).map(leaf => ({
          source: joinName(key.as || key.ref.at(-1), leaf.name),
          target: [...key.ref, ...leaf.path].join('_'),
          path: [...key.ref, ...leaf.path],
          element: leaf.element,
        }))
      }),
    )
  }

  primaryKeys(entity) {
    return this.memo(entity, 'primaryKeys', () =>
      entries(entity.elements).flatMap(([name, element]) => {
        if (!element.key || element.virtual || element.target) return []
        return this.leaves(element).map(leaf => ({
          name: joinName(name, leaf.name),
          ref: [name, ...leaf.path],
          element: leaf.element,
        }))
      }),
    )
  }

  persisted(element) {
    const target = this.target(element)
    if (!persistenceSkipped(target)) return true
    // Skipped entities with a query are still readable as runtime views.
    return this.options.runtimeViews && !!target.query
  }
}

const literalTypes = { string: 'String', boolean: 'Boolean' }

function typeFor(syntax, base) {
  if (!syntax.cast && syntax.xpr?.[0]?.cast) return typeFor(syntax.xpr[0], base)
  if (syntax.cast) {
    if (base?.elements) throw new Error("Structured elements can't be cast to a different type")
    const type = cds.builtin.types[syntax.cast.type] || cds.builtin.types['cds.' + syntax.cast.type]
    return type ? new type.constructor({ ...syntax.cast, type: type._type }) : { ...syntax.cast }
  }
  if (base) return base
  if ('val' in syntax) {
    const value = syntax.val
    let name = literalTypes[typeof value]
    if (typeof value === 'number') name = Number.isSafeInteger(value) ? 'Integer' : 'Decimal'
    if (name) return new cds.builtin.types[name].constructor()
  }
  return {}
}

module.exports = { Model, fullName, calculated, persistenceSkipped, typeFor, entries }
