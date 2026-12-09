'use strict'

// Own the planning state for one query and its relationship to enclosing scopes.
// Resolve source names and track projections, aliases and reusable association paths.

const { getImplicitAlias } = require('../utils')
const { uniqueName } = require('./syntax')

const kinds = ['SELECT', 'INSERT', 'UPSERT', 'UPDATE', 'DELETE', 'CREATE', 'DROP']

class Scope {
  constructor(compiler, syntax, parent) {
    this.compiler = compiler
    this.model = compiler.model
    this.syntax = syntax
    this.parent = parent
    this.kind = kinds.find(k => syntax[k])
    if (!this.kind) throw new Error(syntax.SET ? '”UNION” based queries are not supported' : 'Unknown query kind')
    this.clause = syntax[this.kind]
    this.custom = !!this.clause.from?.args
    this.semanticOnly = !!compiler.options.metadataOnly || !!parent?.semanticOnly || this.custom
    this.columnMetadata = new Map()
    this.subqueries = new Map()
    const localized = this.clause.localized ?? parent?.localized
    this.localized = !!(localized && !this.clause.forUpdate && !this.clause.forShareLock)
    this.sources = new Map()
    this.sourceNames = new Map()
    this.aliases = new Set()
    this.suffixes = new Map()
    this.joins = []
    this.joinOrder = 0
    this.elements = {}
    this.projections = []
    this.byName = new Map()
    this.dependencies = new Map()
    this.phase = 'binding'
  }

  alias(name, outer = true) {
    const taken = candidate => this.aliases.has(candidate) || (outer && this.parent?.hasAlias(candidate))
    const alias = uniqueName(name, taken, this.suffixes)
    this.aliases.add(alias.toUpperCase())
    return alias
  }

  hasAlias(upper) {
    return this.aliases.has(upper) || this.parent?.hasAlias(upper)
  }

  implicit(name) {
    return getImplicitAlias(name, this.compiler.options.technicalAliases && !this.custom)
  }

  definition(name) {
    return this.model.definition(name, this.localized)
  }

  source(alias) {
    return this.sourceNames.get(alias) || this.parent?.source(alias)
  }

  lookup(name) {
    const candidates = []
    for (const source of this.sources.values()) if (name in source.definition.elements) candidates.push(source)
    if (candidates.length > 1) {
      const qualified = candidates.map(s => '"' + s.alias + '.' + name + '"').join(', ')
      throw new Error(`ambiguous reference to "${name}", write ${qualified} instead`)
    }
    if (candidates.length) return candidates[0]
    const sources = [...this.sources.values()].map(s => '"' + (s.definition.name || s.alias) + '"').join(', ')
    throw new Error(`"${name}" not found in the elements of ${sources}`)
  }

  // Return the candidate join for `association` under `parent`, creating it on first use.
  // Paths share a candidate only if they agree on prefix, infix filter and arguments.
  join(parent, association, prefix, step) {
    if (this.phase !== 'binding') throw new Error('Join discovered after planning')
    const key = prefix + this.signature(step?.where) + this.signature(step?.args)
    const children = (parent.children ||= new Map())
    let join = children.get(key)
    if (join) return join
    join = {
      scope: this,
      parent,
      association,
      prefix,
      step,
      preferred: step?.id || step || association.name,
      definition: this.model.target(association, this.localized),
      required: false,
      children: new Map(),
    }
    children.set(key, join)
    this.joins.push(join)
    return join
  }

  signature(value) {
    return value ? this.model.memo(value, 'signature', () => JSON.stringify(value)) : ''
  }

  // Number a join candidate on first use; alias allocation visits candidates in this order.
  order(join) {
    if (join.order === undefined) join.order = ++this.joinOrder
  }

  // Mark a join and all its ancestors as needed in the SQL output.
  require(join) {
    if (!join?.association || join.required) return
    this.require(join.parent)
    join.required = true
    this.order(join)
    join.alias = this.alias(join.preferred)
  }
}

module.exports = Scope
