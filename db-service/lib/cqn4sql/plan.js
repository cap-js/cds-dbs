'use strict'

// Coordinate query planning across sources, projections, expressions and associations.
// Build nested scopes, navigation, expands and write selections, then complete their plans.

const Scope = require('./scope')
const { Model, fullName } = require('./model')
const { expression, stream } = require('./expressions')
const { columns, project } = require('./projections')
const { id, and, shell, expandModifiers } = require('./syntax')
const associations = require('./associations')
const search = require('./search')
const complete = require('./metadata')
const runtimeViews = require('./views')

const filterOnNonAssociation = 'A filter can only be provided when navigating along associations'

class Compiler {
  constructor(model, options) {
    this.options = options
    this.model = new Model(model, options)
    this.views = new Map()
    this.viewNames = new Set()
    this.viewOrder = []
  }

  // Delegates that let modules plan nested constructs without requiring each other.
  expression(scope, syntax, context) {
    return expression(scope, syntax, context)
  }

  condition(scope, association, source, target, prefix, reverse) {
    return associations.condition(scope, association, source, target, prefix, reverse)
  }

  exists(scope, syntax, context) {
    return associations.exists(this, scope, syntax, context)
  }

  // Project the column `name` of `scope` on demand, for `$self` references and ORDER BY aliases.
  projection(scope, name) {
    // Inline columns define their flat names only when projected.
    if (!scope.byName.has(name)) {
      for (const inline of scope.inlineRecords || []) if (!inline.active) project(scope, inline)
    }
    const record = scope.byName.get(name)
    if (record) project(scope, record)
    return record
  }

  plan(syntax, parent) {
    const scope = new Scope(this, syntax, parent)
    mergeSourceModifiers(scope)
    const clause = scope.clause
    scope.from = this.source(scope, clause.into || clause.from || clause.entity)
    scope.target = scope.sources.size === 1 ? scope.sources.values().next().value.definition : null
    if (scope.kind !== 'SELECT') scope.elements = scope.target?.elements
    if (scope.target?.['@cds.localized'] === false) scope.localized = false
    if (scope.kind === 'SELECT') columns(scope)
    if (scope.from.filterSyntax) scope.from.filter = this.filter(scope, scope.from, scope.from.filterSyntax)
    // Search adds predicates to an owned copy of the clause.
    if (!scope.semanticOnly) search(scope)
    this.bindClauses(scope)
    this.completeJoins(scope)
    this.finish(scope)
    const write = scope.kind === 'UPDATE' || scope.kind === 'DELETE'
    if (!scope.semanticOnly && write && scope.joins.some(join => join.required)) this.writeSelection(scope)
    return scope
  }

  bindClauses(scope) {
    const clause = scope.clause
    for (const property of ['where', 'having', 'groupBy', 'orderBy']) {
      let bound = stream(scope, clause[property], { clause: property })
      const grouping = property === 'groupBy' || property === 'orderBy'
      if (bound && grouping && !scope.semanticOnly) bound = bound.flatMap(b => this.groupingLeaves(b, property))
      scope[property] = bound
    }
    if (clause.with) {
      const entries = Object.entries(clause.with).map(([key, value]) => [key, expression(scope, value)])
      scope.with = Object.fromEntries(entries)
    }
  }

  // GROUP BY and ORDER BY list physical columns, so structured references expand to their leaves.
  groupingLeaves(bound, property) {
    if (bound?.kind !== 'ref' || bound.calculation) return [bound]
    const leaves = this.model.leaves(bound.leaf)
    if (property === 'orderBy' && leaves.length > 1) {
      const name = fullName(bound.leaf)
      throw new Error(`Structured element “${name}” expands to multiple fields and can't be used in order by`)
    }
    return leaves.map(leaf => ({ ...bound, suffix: leaf, element: leaf.element }))
  }

  // Bind ON conditions and infix filters of required joins. Binding them can require further
  // joins, which this loop picks up as they are appended; finish() repeats the pass.
  completeJoins(scope) {
    for (const join of scope.joins) {
      if (!join.required || join.on) continue
      join.on = this.condition(scope, join.association, join.parent, join, join.prefix, true)
      if (join.step?.where) join.filter = this.filter(scope, join, join.step.where)
    }
  }

  source(scope, syntax) {
    if (typeof syntax === 'string') syntax = { ref: [syntax] }
    if (syntax.SELECT) return this.subquerySource(scope, syntax)
    if (syntax.args) return { syntax, args: syntax.args.map(arg => this.source(scope, arg)), on: syntax.on }
    if (!syntax.ref) {
      throw new Error(syntax.SET ? '”UNION” based queries are not supported' : 'Missing query source')
    }
    const { definition, navigation } = this.sourcePath(scope, syntax.ref)
    const last = syntax.ref.at(-1)
    const requested = syntax.as || scope.implicit(id(last))
    if (scope.sources.has(requested)) throw new Error(`Duplicate alias "${requested}"`)
    const alias = scope.alias(requested, !syntax.as)
    const source = {
      scope,
      syntax,
      alias,
      requested: syntax.$generatedAlias || requested,
      explicit: !!syntax.as && !syntax.$generatedAlias,
      definition,
      children: new Map(),
      args: last?.args,
    }
    scope.sources.set(requested, source)
    scope.sourceNames.set(requested, source)
    scope.sourceNames.set(alias, source)
    if (last?.where) source.filterSyntax = last.where
    if (navigation.length && !scope.semanticOnly) scope.navigation = this.navigation(scope, navigation, source)
    return source
  }

  subquerySource(scope, syntax) {
    const query = this.plan(syntax, scope)
    scope.subqueries.set(syntax, query)
    for (const alias of query.aliases) scope.aliases.add(alias)
    const requested = syntax.as || '__select__'
    const alias = scope.alias(requested)
    const source = {
      scope,
      syntax,
      alias,
      requested: syntax.as || alias,
      explicit: !!syntax.as,
      query,
      definition: { elements: query.elements },
      children: new Map(),
    }
    scope.sources.set(alias, source)
    scope.sourceNames.set(alias, source)
    scope.sourceNames.set(requested, source)
    return source
  }

  // Resolve a FROM path such as `Authors:books.genre`. Each association step except the
  // last target contributes a navigation step: the entity it starts from and its FK prefix.
  sourcePath(scope, ref) {
    const root = id(ref[0])
    let definition = scope.definition(root)
    if (!definition) throw new Error(`"${root}" not found in the definitions of your model`)
    const navigation = []
    let entity = definition, previousStep = ref[0], names = []
    for (const step of ref.slice(1)) {
      const name = id(step)
      const element = definition.elements?.[name]
      if (!element) throw new Error(`No association “${name}” in ${definition.kind} “${definition.name}”`)
      if (step.where && !element.target) throw new Error(filterOnNonAssociation)
      names.push(name)
      if (element.target) {
        if (!scope.semanticOnly && !element.on && !this.model.keys(element)?.length) {
          const path = root + ':' + ref.slice(1).map(id).join('.')
          throw new Error(`Path step “${name}” of “${path}” has no foreign keys`)
        }
        navigation.push({ definition: entity, association: element, prefix: names.join('_'), step: previousStep })
        previousStep = step
        entity = this.model.target(element, scope.localized)
        names = []
      }
      definition = this.model.target(element, scope.localized)
    }
    if (definition.kind !== 'entity' && !definition.target) {
      throw new Error('Query source must be a an entity or an association')
    }
    return { definition, navigation }
  }

  filter(scope, source, syntax) {
    if (syntax.length === 1 && Object.hasOwn(syntax[0], 'val')) syntax = this.keyShortcut(source, syntax[0])
    return stream(scope, syntax, { base: { source, path: [] } })
  }

  // `Books[42]` is shorthand for `Books[ID = 42]` if the entity has a single primary key.
  keyShortcut(source, value) {
    const keys = this.model.primaryKeys(source.definition)
    if (keys.length !== 1) {
      const entity = source.definition.name
      throw new Error(
        `Shortcut notation “[${value.val}]” not available for composite primary key of “${entity}”, ` +
          `write “<key> = ${value.val}” explicitly`,
      )
    }
    return [{ ref: keys[0].ref }, '=', value]
  }

  // For `Authors:books`, select from Books where EXISTS the author it belongs to.
  // Longer paths nest one EXISTS per preceding association.
  navigation(scope, steps, target) {
    const step = steps.at(-1)
    const implicit = scope.implicit(id(step.step))
    const alias = scope.alias(implicit)
    const from = { ref: [{ ...step.step, id: step.definition.name }], as: alias, $generatedAlias: implicit }
    const query = this.plan({ SELECT: { from, columns: [{ val: 1 }] } }, scope)
    query.projections[0].outputColumn = false
    query.phase = 'binding'
    query.correlation = this.condition(query, step.association, query.from, target, step.prefix, false)
    if (steps.length > 1) query.navigation = this.navigation(query, steps.slice(0, -1), query.from)
    this.finish(query)
    return ['exists', { kind: 'query', syntax: {}, query }]
  }

  // UPDATE and DELETE cannot join: restrict them to the primary keys of a SELECT with the joins.
  writeSelection(scope) {
    const original = scope.from
    const keys = this.model.primaryKeys(original.definition).map(key => ({
      kind: 'column',
      source: original,
      name: key.name,
      element: key.element,
    }))
    const query = Object.assign(Object.create(Scope.prototype), scope, {
      kind: 'SELECT',
      syntax: { SELECT: {} },
      clause: { from: original.syntax },
      projections: keys,
      with: undefined,
    })
    scope.writeSelection = query
    scope.writeSource = { ...original, alias: scope.alias(original.alias) }
    scope.writeKeys = keys.map(key => ({ ...key, source: scope.writeSource }))
  }

  expand(scope, binding, syntax) {
    const association = binding.leaf
    if (!association.on && !this.model.keys(association)?.length) {
      throw new Error(`Can't expand “${association.name}” as it has no foreign keys`)
    }
    // Correlate with the last joined row on the path, or with the binding's source.
    const parent = binding.steps.slice(0, -1).findLast(step => step.join)?.join || binding.source
    if (parent.association) scope.require(parent)
    const expandName = syntax.as || binding.path.map(id).join('_')
    const implicit = scope.implicit(expandName)
    const alias = scope.alias(implicit)
    const last = binding.path.at(-1)
    const from = { ref: [{ id: association.target, args: last.args }], as: alias, $generatedAlias: implicit }
    const query = this.plan({ SELECT: expandClause(from, syntax, last) }, scope)
    const target = query.from
    // The parent allocated this name for sibling uniqueness; retain it here.
    target.alias = alias
    const parentIndex = binding.steps.findLastIndex(step => step.join === parent)
    const prefix = binding.steps
      .slice(parentIndex + 1)
      .map(step => step.name)
      .join('_')
    query.phase = 'binding'
    query.correlation = this.condition(query, association, parent, target, prefix, false)
    this.finish(query)
    query.expand = true
    query.one = association.cardinality?.max !== '*'
    return query
  }

  finish(scope) {
    if (scope.semanticOnly) {
      if (!this.options.metadataOnly && this.viewDepth) runtimeViews(scope)
      scope.phase = 'planned'
      return
    }
    this.completeJoins(scope)
    complete(scope)
    runtimeViews(scope)
    scope.phase = 'planned'
  }
}

// Modifiers on the last FROM path step, as in `Books[…; group by …]`, apply to the whole query.
function mergeSourceModifiers(scope) {
  const modifiers = (scope.clause.from || scope.clause.entity)?.ref?.at(-1)
  if (!modifiers || typeof modifiers !== 'object') return
  const clause = (scope.clause = shell(scope.clause))
  for (const prop of ['groupBy', 'orderBy']) {
    if (modifiers[prop]) clause[prop] = [...(clause[prop] || []), ...modifiers[prop]]
  }
  if (modifiers.having) clause.having = and(clause.having, modifiers.having)
  if (modifiers.limit && !clause.limit) clause.limit = modifiers.limit
}

// Combine the expand column's own clauses with the infix modifiers of its last path step.
function expandClause(from, syntax, last) {
  const clause = { from, columns: syntax.expand }
  for (const prop of expandModifiers) {
    if (syntax[prop] !== undefined) clause[prop] = syntax[prop]
    if (last[prop] === undefined) continue
    if (prop === 'where' || prop === 'having') clause[prop] = and(clause[prop], last[prop])
    else if (prop === 'groupBy' || prop === 'orderBy') clause[prop] = [...(clause[prop] || []), ...last[prop]]
    else clause[prop] ??= last[prop]
  }
  return clause
}

module.exports = Compiler
