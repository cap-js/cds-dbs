'use strict'

// Emit fresh SQL-shaped CQN from completed plans, including joins, expands and writes.
// Use finalized aliases and bindings without resolving model names or discovering joins.

const { shell, copy, hidden, and, prototype, expandModifiers } = require('./syntax')
const logical = require('./logical')

// Clause properties emitted from the plan rather than copied from the input clause.
const planned = ['from', 'into', 'entity', 'columns', 'where', 'having', 'groupBy', 'orderBy', 'with']
// Syntax properties of a node that emission rebuilds from its binding.
const rebuilt = ['ref', 'xpr', 'args', 'list', 'SELECT', 'expand', 'inline', 'excluding']

function emit(plan) {
  if (plan.phase !== 'planned') throw new Error('Cannot emit an unfinished query plan')
  if (plan.semanticOnly) return logical.emit(plan)
  const properties = shell(plan.syntax, [plan.kind])
  Object.setPrototypeOf(properties, prototype(plan.syntax))
  const result = Object.create(properties)
  const passthrough = shell(plan.clause, planned)
  const clause = (result[plan.kind] = Object.create(copy(passthrough, new WeakMap(), true)))
  const sourceProperty = plan.clause.into ? 'into' : plan.clause.from ? 'from' : 'entity'
  clause[sourceProperty] = emitJoins(plan)
  if (plan.kind === 'INSERT' || plan.kind === 'UPSERT') emitInsertTarget(plan, clause)
  if (plan.kind === 'SELECT') {
    clause.columns = plan.projections.map(column => node(column, column.outputColumn !== false))
  }
  for (const prop of ['where', 'having', 'groupBy', 'orderBy']) {
    const value = prop === 'where' ? emitWhere(plan) : tokens(plan[prop])
    if (value?.length) clause[prop] = value
  }
  if (plan.with) {
    clause.with = Object.fromEntries(Object.entries(plan.with).map(([key, value]) => [key, node(value)]))
  }
  if (plan.clause.limit) clause.limit = copy(plan.clause.limit)
  if (plan.writeSelection) {
    clause[sourceProperty] = emitSource(plan.writeSource)
    clause.where = [{ list: plan.writeKeys.map(key => node(key)) }, 'in', emit(plan.writeSelection)]
  }
  hidden(result, '_target', plan.target || result)
  hidden(result, 'elements', plan.elements)
  if (plan.localizedCountRelevant) hidden(clause, 'localizedCountRelevant', true)
  if (plan.expand) {
    hidden(clause, 'expand', true)
    hidden(clause, 'one', plan.one)
  }
  return result
}

function emitJoins(plan) {
  let from = emitSource(plan.from)
  for (const join of plan.joins) {
    if (!join.required) continue
    from = { join: 'left', args: [from, emitSource(join)], on: and(tokens(join.on), tokens(join.filter)) }
  }
  return from
}

// INSERT and UPSERT keep their payload; only the target, column list and subquery are emitted.
function emitInsertTarget(plan, clause) {
  clause.into = { ref: [plan.target.name] }
  if (plan.clause.into.as) clause.into.as = plan.clause.into.as
  if (plan.clause.columns) clause.columns = copy(plan.clause.columns)
  if (plan.clause.from) clause.from = copy(plan.clause.from)
}

// WHERE combines the correlation of a generated subquery, the source's infix filter,
// the navigation EXISTS and the query's own condition.
function emitWhere(plan) {
  const where = tokens(plan.where)
  const filter = tokens(plan.from.filter)
  const navigation = tokens(plan.navigation)
  if (plan.correlation) return and(tokens(plan.correlation), filter, navigation, where)
  const own = and(filter, where)
  // After a navigation EXISTS, the query's own conditions stay one group.
  const compound = own.some(token => token === 'and' || token === 'or')
  return and(navigation, plan.navigation && compound ? [{ xpr: own }] : own)
}

function emitSource(source) {
  if (source.query) {
    const result = emit(source.query)
    result.as = source.alias
    return result
  }
  if (source.args && !source.definition) return { ...shell(source.syntax), args: source.args.map(emitSource) }
  const definition = source.definition
  const parameterized = definition.params || definition['@cds.persistence.udf']
  const args = source.args || source.step?.args || (parameterized ? {} : undefined)
  const name = source.runtimeView?.alias || definition.name
  return { ref: [args ? { id: name, args: copy(args) } : name], as: source.alias }
}

function tokens(input) {
  return input?.map(value => node(value))
}

// Emit one bound node. `projection` is true for SELECT columns, which can carry an alias.
function node(bound, projection = false) {
  if (!bound || typeof bound !== 'object') return bound
  if (bound.kind === 'column') {
    const column = { ref: [bound.source.alias, bound.name] }
    if (bound.element) hidden(column, 'element', bound.element)
    return column
  }
  const syntax = bound.syntax || {}
  // Generated columns have no syntax of their own to carry over.
  const properties = bound.generated ? {} : shell(syntax, rebuilt)
  // CDS query helpers identify plain queries by their first own property.
  const result =
    bound.kind === 'query' || bound.kind === 'shape'
      ? Object.defineProperties({ SELECT: undefined }, Object.getOwnPropertyDescriptors(properties))
      : properties
  if (!projection) delete result.as
  if (result.implicit !== undefined) hidden(result, 'implicit', result.implicit)

  switch (bound.kind) {
    case 'ref':
      if (bound.calculation) Object.assign(result, node(bound.calculation))
      else result.ref = [bound.place.source.alias, bound.place.name]
      break
    case 'self':
      Object.assign(result, node(bound.selected || bound.projection.output[0]))
      break
    case 'alias':
      // Localized strings are ordered by the projected column itself, not by its output alias.
      if (bound.localized && bound.element.type === 'cds.String') {
        Object.assign(result, node(bound.selected || bound.projection.output[0]))
        delete result.cast
      } else result.ref = [bound.name]
      break
    case 'opaque':
      Object.assign(result, copy(syntax))
      break
    case 'enum':
      delete result['#']
      result.val = bound.value
      break
    case 'shape':
      emitShape(bound, result)
      break
    case 'query':
      emitSubquery(bound, syntax, result, projection)
      break
    default:
      if (bound.xpr) result.xpr = tokens(bound.xpr)
      if (bound.list) result.list = tokens(bound.list)
      if (bound.args) result.args = emitArgs(bound.args)
  }

  if (projection && bound.kind !== 'query' && bound.kind !== 'opaque') {
    // Alias a column whose emitted reference does not already end with its output name.
    const renamed = !('val' in syntax) && (!result.ref || result.ref.at(-1) !== bound.name)
    if (bound.forceAlias || syntax.as || syntax.cast || renamed) result.as = bound.name
    else delete result.as
  }
  if (bound.element) hidden(result, 'element', bound.element)
  if (bound.omitAlias) delete result.as
  if (bound.cast) result.cast = bound.cast
  return result
}

function emitArgs(args) {
  if (Array.isArray(args)) return args.map(arg => node(arg))
  const entries = Object.entries(args).map(([key, value]) => [key, Array.isArray(value) ? tokens(value) : node(value)])
  return Object.fromEntries(entries)
}

// An expand under GROUP BY emits a source-less SELECT over the grouped columns.
function emitShape(bound, result) {
  const SELECT = (result.SELECT = { from: null, columns: bound.columns.map(column => node(column, true)) })
  hidden(SELECT, 'expand', true)
  hidden(SELECT, 'one', bound.one)
  hidden(result, 'elements', bound.elements)
  result.as = bound.name
}

function emitSubquery(bound, syntax, result, projection) {
  // The expand's own modifiers are part of the emitted subquery.
  if (bound.expand) for (const prop of expandModifiers) delete result[prop]
  const query = emit(bound.query)
  Object.assign(result, query)
  hidden(result, 'elements', query.elements)
  hidden(result, '_target', query._target)
  if (projection) result.as = bound.name || syntax.as
}

module.exports = emit
