'use strict'

// Build managed and unmanaged association conditions, including backlinks and EXISTS.
// Share correlation rules across joins, expands, navigation and write predicates.

const { id } = require('./syntax')
const { expression, lower } = require('./expressions')
const { selfPathError } = require('./bind')
const { pseudos } = require('../infer/pseudos')

// Bound condition relating rows of `source` to rows of `target` along `association`.
// `prefix` names the association's FK columns on `source`; `reverse` swaps the sides of `=`.
function condition(scope, association, source, target, prefix, reverse, active = new Set()) {
  if (!association.on) return managedCondition(scope, association, source, target, prefix, reverse)
  if (active.has(association)) throw new Error('Cyclic association condition: ' + association.name)
  active.add(association)
  try {
    return walk(association.on)
  } finally {
    active.delete(association)
  }

  function walk(tokens) {
    const output = []
    for (let i = 0; i < tokens.length; i++) {
      const backlink = tokens[i + 1] === '=' && backlinkOf(tokens[i], tokens[i + 2])
      if (!backlink) {
        output.push(bind(tokens[i]))
        continue
      }
      const { element, base, other } = backlink
      const nested = condition(scope, element, base, other, backlink.prefix, !reverse, active)
      const alone = i === 0 && i + 3 >= tokens.length
      output.push(...(alone ? nested : [{ kind: 'expression', syntax: {}, xpr: nested }]))
      i += 2
    }
    return lower(scope, output, { clause: 'on' })
  }

  // `assoc.backlink = $self` uses the backlink's condition with source and target swapped.
  function backlinkOf(lhs, rhs) {
    const isSelf = value => value?.ref?.length === 1 && value.ref[0] === '$self'
    if (!isSelf(lhs) && !isSelf(rhs)) return
    const other = isSelf(lhs) ? rhs : lhs
    const ref = other.ref?.[0] === '$self' ? other.ref.slice(1) : other.ref
    const targetSide = ref?.[0] === association.name
    const base = targetSide ? target : source
    const path = targetSide ? ref.slice(1) : ref
    const element = scope.model.at(base.definition, path)
    if (!element?.target) return
    if (scope.model.keys(element)?.length === 0) {
      throw new Error(
        `Path step “${association.name}” is a self comparison with “${element.name}” that has no foreign keys`,
      )
    }
    return { element, base, other: targetSide ? source : target, prefix: path.join('_') }
  }

  // References starting with the association name refer to the target; all others to the source.
  function bind(token) {
    if (!token || typeof token !== 'object') return token
    if (token.ref && !token.param && !(token.ref[0] in pseudos.elements)) {
      const ref = token.ref[0] === '$self' ? token.ref.slice(1) : token.ref
      const targetSide = id(ref[0]) === association.name
      const base = targetSide ? target : source
      const path = targetSide ? ref.slice(1) : ref
      return expression(scope, { ...token, ref: path }, { base: { source: base, path: [] }, on: true })
    }
    if (token.xpr || token.args || token.list) {
      const node = { kind: 'expression', syntax: token }
      if (token.xpr) node.xpr = walk(token.xpr)
      if (token.list) node.list = walk(token.list)
      if (token.args) node.args = bindArgs(token.args)
      return node
    }
    return expression(scope, token)
  }

  function bindArgs(args) {
    if (Array.isArray(args)) return args.map(bind)
    const entries = Object.entries(args).map(([key, value]) => [key, Array.isArray(value) ? walk(value) : bind(value)])
    return Object.fromEntries(entries)
  }
}

// Compare the FK columns `<prefix>_<fk>` of `source` with the key columns of `target`.
function managedCondition(scope, association, source, target, prefix, reverse) {
  const tokens = []
  for (const pair of scope.model.keyPairs(association)) {
    if (tokens.length) tokens.push('and')
    const local = { kind: 'column', source, name: prefix + '_' + pair.source, element: pair.element }
    const remote = { kind: 'column', source: target, name: pair.target, element: pair.element }
    tokens.push(...(reverse ? [remote, '=', local] : [local, '=', remote]))
  }
  return tokens
}

// Plan `exists a.b.c` as a correlated subquery for the first association on the path.
// The rest of the path becomes an `exists` inside that subquery, planned the same way.
function exists(compiler, scope, syntax, context = {}) {
  const pathName = syntax.$existsPath || syntax.ref.map(id).join('.')
  let path = syntax.ref, source = context.base?.source, prefix = context.base?.path || []
  const head = id(path[0])
  if (path.length > 1 && scope.source(head)) {
    source = scope.source(head)
    path = path.slice(1)
    prefix = []
  } else if (head === '$self' || head === '$projection') {
    throw selfPathError(path)
  }
  source ||= scope.lookup(id(path[0]))

  const steps = [...prefix, ...path]
  let definition = source.definition
  const names = []
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i], name = id(step)
    const element = definition.elements?.[name]
    if (!element) throw new Error(`"${name}" not found in "${definition.name}"`)
    names.push(name)
    definition = element
    if (!element.target) continue
    if (!compiler.model.keys(element)?.length && !element.on) {
      throw new Error(`Path step “${name}” of “${syntax.ref.map(id).join('.')}” has no foreign keys`)
    }
    const implicit = scope.implicit(name)
    const alias = scope.alias(implicit)
    const rest = steps.slice(i + 1)
    const where = rest.length ? ['exists', { ref: rest, $existsPath: pathName }] : undefined
    const from = { ref: [{ ...step, id: element.target }], as: alias, $generatedAlias: implicit }
    const query = compiler.plan({ SELECT: { from, columns: [{ val: 1 }], where } }, scope)
    query.projections[0].outputColumn = false
    query.projections[0].name = undefined
    query.phase = 'binding'
    query.correlation = condition(query, element, source, query.from, names.join('_'), true)
    compiler.finish(query)
    return query
  }
  const found = definition.type || 'expression'
  throw new Error(
    `Expecting path “${pathName}” following “EXISTS” predicate to end with association/composition, ` +
      `found “${found}”`,
  )
}

module.exports = { condition, exists }
