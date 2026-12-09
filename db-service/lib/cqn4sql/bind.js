'use strict'

// Bind reference paths and calculated expressions to sources and model elements.
// Record association traversals and derive physical column locations from completed bindings.

const { id, joinName } = require('./syntax')
const { calculated, typeFor } = require('./model')
const { pseudos } = require('../infer/pseudos')

/**
 * Options for binding one syntax node, passed through `reference`, `expression`, `stream`,
 * `columns` and `project`. A context is never mutated: callers derive a child context with
 * `{ ...context, flag }`, so flags reach nested expressions and calculations unless a caller
 * starts a fresh one. Infix filters, association ON conditions and grouped expand columns
 * start fresh contexts; calculated elements inherit the context of their reference.
 *
 * @typedef {object} BindContext
 *
 * Where the node occurs:
 * @property {'where'|'having'|'groupBy'|'orderBy'|'expression'|'list'|'on'} [clause]
 *   Set by `Compiler.bindClauses` for the clause's top-level tokens, by `expression` for
 *   operands inside `xpr` and function arguments ('expression') or a `list` ('list'), and by
 *   association conditions ('on'). ORDER BY can name projected columns. GROUP BY and ORDER BY
 *   drop skipped (virtual or non-persisted) columns and unmanaged associations, need no
 *   joins for skipped columns and keep structured references for `groupingLeaves`. WHERE and HAVING reject association and
 *   structure operands. A 'list' operand can expand to several leaves.
 * @property {boolean} [projection]
 *   The reference is a SELECT column (`bindColumn`). Skipped columns need no joins, and a
 *   terminal association without foreign keys is allowed.
 * @property {boolean} [on]
 *   Binding an association ON condition. The first path step never names a source alias.
 *
 * What the path is relative to:
 * @property {{ source: object, path: Array }} [base]
 *   Resolve unqualified references from this source or join plus path prefix instead of
 *   looking them up in the scope's sources. Set for infix filters (the filtered row), ON
 *   conditions (source or target side), calculated elements (the row holding the element),
 *   nested projections and grouped expand columns (the projected path). In `columns`, a
 *   wildcard expands the elements at `base`, including LargeBinary and Vector elements,
 *   and the columns are not registered as root columns of the scope.
 *
 * Nested projections (`assoc.{ … }`, `struct { … }`), set by `nestedColumns`:
 * @property {string} [prefix]
 *   Output name prefix of the nested columns, e.g. `author` for `author.{ name }` emitting
 *   `author_name`. Prefixed columns are not registered as root columns.
 * @property {string} [physicalPrefix]
 *   Physical column name prefix for an anonymous wildcard expand `{ * } as FOO`, which reads
 *   `FOO_id`, `FOO_name`, … from the source. Copied onto bindings, used by `location`.
 * @property {string[]} [excluding]
 *   The nested projection's `excluding` list; defaults to the query's own.
 * @property {boolean} [deferJoins]
 *   The reference is an expand column: the outer query requires none of its path joins.
 *   `Compiler.expand` requires only the join the expand subquery correlates with.
 *
 * Logical mode only (`semanticOnly`, see logical.js):
 * @property {boolean} [nested]
 *   Columns of a nested projection: like `base`, not registered as root columns, and
 *   wildcards keep LargeBinary and Vector elements.
 * @property {boolean} [rawExpressions]
 *   Expression columns describe themselves with a copy of their syntax, not an inferred type.
 * @property {string} [label]
 *   Names the projection in the duplicate wildcard error, e.g. `expand of "author"`.
 * @property {string} [filter]
 *   Name of the association whose infix filter is being validated. As with `on`, the first
 *   path step never names a source alias, and not-found errors name the association.
 * @property {boolean} [restrict]
 *   The infix filter is outside `exists` and expand: it may only access foreign keys of
 *   associations.
 * @property {boolean} [exists]
 *   The reference follows `exists`: a filter on its last step is allowed.
 */

const filterOnNonAssociation = 'A filter can only be provided when navigating along associations'

const selfPathError = ref =>
  new Error(
    'Paths starting with “$self” must not contain steps of type “cds.Association”: ' +
      `ref: [ ${ref.map(id).join(', ')} ]`,
  )

/**
 * Bind a reference to its source, model elements and association traversals.
 * @param {BindContext} [context]
 */
function reference(scope, syntax, context = {}) {
  if (syntax.cast) scope.needsMetadata = true
  const ref = syntax.ref
  const head = id(ref[0])
  if (syntax.param || head in pseudos.elements) return pseudo(syntax, head)
  if (context.clause === 'orderBy' && scope.byName.has(head)) {
    const alias = orderByAlias(scope, syntax, head)
    if (alias) return alias
  }

  let source, path = ref, prefix = []
  const qualifier = !context.on && !context.filter && scope.source(head)
  if (qualifier && (ref.length > 1 || syntax.inline || syntax.expand)) {
    source = qualifier
    path = ref.slice(1)
  } else if (ref.length > 1 && (head === '$self' || head === '$projection')) {
    return selfReference(scope, syntax)
  } else if (head === '$main' && ref.length > 1) {
    let root = scope
    while (root.parent) root = root.parent
    source = root.sources.values().next().value
    path = ref.slice(1)
  } else if (context.base) {
    source = context.base.source
    prefix = context.base.path || []
  }
  source ||= scope.lookup(id(path[0]))

  const fullPath = [...prefix, ...path]
  const steps = resolveSteps(scope, syntax, context, source, fullPath)
  const element = steps.at(-1)?.element || source.definition
  const binding = {
    kind: 'ref',
    syntax,
    source,
    path: fullPath,
    steps,
    element: typeFor(syntax, element),
    leaf: element,
    physicalPrefix: context.physicalPrefix,
    name: syntax.as || path.map(id).join('_'),
  }
  // Draft elements can remain virtual while carrying a compiler-provided calculation.
  const omitted = element => (element.virtual && !calculated(element)) || !scope.model.persisted(element)
  binding.skip = steps.some(step => omitted(step.element))
  if (needsJoins(binding, context)) requireJoins(scope, steps)
  // A FROM subquery already computes its calculated columns, unless the path leaves it via an association.
  const computedBySubquery = source.query && !steps.some(step => step.element.target)
  if (calculated(element) && !computedBySubquery) binding.calculation = bindCalculation(scope, context, binding)
  return binding
}

// Parameters and pseudo variables such as `$now` or `$user.id` are emitted as written.
function pseudo(syntax, head) {
  let element = pseudos.elements[head]
  for (const step of syntax.ref.slice(1)) element = element?.elements?.[id(step)]
  if (head === '$user' && syntax.ref.length === 1) element = pseudos.elements.$user.elements.id
  return { kind: 'opaque', syntax, element: typeFor(syntax, element) }
}

// ORDER BY may name a projected column, optionally followed by a path into its structure.
// Returns nothing if the name must instead be resolved as an element of a source.
function orderByAlias(scope, syntax, head) {
  const projection = scope.compiler.projection(scope, head)
  if (projection.expand) return
  if (projection.wildcard && syntax.ref.length > 1 && projection.element?.target) return
  const rest = syntax.ref.slice(1).map(id)
  const projected = projection.bound.path?.length || 0
  const matching = projection.output.filter(column => {
    if (!rest.length) return true
    const path = [...(column.path?.slice(projected) || []), ...(column.suffix?.path || [])].map(id)
    return rest.every((name, i) => name === path[i])
  })
  if (!matching.length && rest.length) {
    throw new Error(
      projection.element?.target
        ? `Can follow managed association “${head}” only to the keys of its target, not to “${rest[0]}”`
        : `"${rest[0]}" not found in "${head}"`,
    )
  }
  if (matching.length > 1) {
    throw new Error(`Structured element “${head}” expands to multiple fields and can't be used in order by`)
  }
  const [selected] = matching
  return {
    kind: 'alias',
    syntax,
    projection,
    skip: projection.bound.skip,
    localized: scope.localized,
    selected,
    element: selected?.element || projection.element,
    name: selected?.name || head,
  }
}

// `$self.name` refers to the column `name` of the nearest enclosing query that projects it.
function selfReference(scope, syntax) {
  const ref = syntax.ref
  const name = id(ref[1])
  let owner = scope
  while (owner && !scope.compiler.projection(owner, name)) owner = owner.parent
  const projection = owner && scope.compiler.projection(owner, name)
  if (!projection) {
    const candidates = [...scope.sources.values()]
      .filter(source => source.definition.elements[name])
      .map(source => `"${source.alias}.${name}"`)
    const hint = candidates.length ? ', did you mean ' + candidates.join(', ') + '?' : ''
    throw new Error(`"${name}" not found in the columns list of query${hint}`)
  }
  if (projection.element?.target) throw selfPathError(ref)
  const rest = ref.slice(2).map(id)
  let target = projection.element
  for (const step of rest) {
    target = target?.elements?.[step]
    if (target?.target) throw selfPathError(ref)
  }
  const outputName = syntax.as || ref.slice(1).map(id).join('_')
  if (scope.semanticOnly && rest.length) return { kind: 'self', syntax, projection, element: target, name: outputName }
  const matches = column => rest.every((step, i) => step === column.suffix?.path[i])
  const selected = projection.output.find(column => !rest.length || matches(column))
  if (!selected && rest.length) throw new Error(`"${rest[0]}" not found in "${name}"`)
  const element = rest.length ? selected.element : projection.element
  return { kind: 'self', syntax, projection, selected, element, name: outputName }
}

// Resolve each path step against the model. An association step followed by further steps
// gets a candidate join; `useJoin` records whether the target row is needed, or whether
// the rest of the path is available as a local foreign key column.
function resolveSteps(scope, syntax, context, source, path) {
  const steps = []
  let definition = source.definition, owner = source, names = []
  for (let i = 0; i < path.length; i++) {
    const step = path[i], name = id(step)
    const element = definition.elements?.[name]
    if (!element) throw new Error(`"${name}" not found in "${notFoundIn(scope, context, source, definition, path, i)}"`)
    if (step.where && !element.target) throw new Error(filterOnNonAssociation)
    names.push(name)
    const entry = { element, step, name }
    steps.push(entry)
    if (!element.target) {
      definition = element
      continue
    }

    definition = scope.model.target(element, scope.localized)
    const rest = path.slice(i + 1).map(id)
    const fk = readsForeignKey(scope, context, element, path.slice(i), rest)
    if (context.restrict && rest.length && !fk) {
      throw new Error(`Only foreign keys of “${name}” can be accessed in infix filter, but found “${rest[0]}”`)
    }
    if (scope.semanticOnly && step.where) {
      if (!rest.length && !syntax.expand && !context.exists) throw new Error(filterOnNonAssociation)
      // Logical mode only validates the infix filter; its binding is not kept.
      const base = { source: { definition, scope }, path: [] }
      const restrict = !context.exists && !syntax.expand
      scope.compiler.expression(scope, { xpr: step.where }, { base, filter: name, restrict })
    }
    if (rest.length && !scope.semanticOnly) {
      const join = scope.join(owner, element, names.join('_'), step)
      entry.join = join
      entry.useJoin = !fk
      owner = join
      names = []
    }
    const traversed = rest.length || (!context.projection && i > 0)
    if (!scope.semanticOnly && traversed && !scope.model.keys(element)?.length && !element.on) {
      const display = path.map(s => id(s) + (s.where ? '[…]' : '')).join('.')
      throw new Error(`Path step “${name}” of “${display}” has no foreign keys`)
    }
  }
  return steps
}

// The definition named in the error for an unknown path step `path[i]`.
function notFoundIn(scope, context, source, definition, path, i) {
  if (context.filter) return context.filter
  if (id(path[i]) in pseudos.elements && i) return id(path[i - 1])
  if (definition.elements && definition.kind !== 'entity' && scope.semanticOnly && i) {
    return source.definition.name + ':' + path.slice(0, i).map(id).join('.')
  }
  return definition.name || source.alias
}

// Can the remaining path `rest` after an association be read from its local foreign key columns?
function readsForeignKey(scope, context, association, path, rest) {
  if (!rest.length || association.on) return false
  if (scope.semanticOnly && !context.restrict) return false
  if (path.some(step => step.where || step.args)) return false
  return scope.model
    .keyPairs(association)
    .some(pair => rest.length <= pair.path.length && rest.every((name, j) => name === pair.path[j]))
}

// Skipped (virtual or non-persisted) columns are dropped from projections, GROUP BY and ORDER BY,
// so their paths need no joins there. Expands defer theirs to the correlated subquery.
function needsJoins(binding, context) {
  if (context.deferJoins) return false
  if (!binding.skip) return true
  return !context.projection && context.clause !== 'groupBy' && context.clause !== 'orderBy'
}

function requireJoins(scope, steps) {
  if (!steps.some(step => step.useJoin)) return
  for (const step of steps) if (step.join) scope.order(step.join)
  for (const step of steps) if (step.useJoin) scope.require(step.join)
}

// Bind the element's `value` expression relative to the row holding the element:
// the last joined row on the path, or the binding's source.
function bindCalculation(scope, context, binding) {
  const { leaf: element, source, steps, path } = binding
  const active = (scope.activeCalculations ||= new Set())
  if (active.has(element)) throw new Error('Cyclic calculated element: ' + element.name)
  active.add(element)
  try {
    const lastJoin = steps.findLastIndex(step => step.useJoin)
    const base = { source: lastJoin < 0 ? source : steps[lastJoin].join, path: path.slice(lastJoin + 1, -1) }
    return scope.compiler.expression(scope, element.value, { ...context, base })
  } finally {
    active.delete(element)
  }
}

// Resolve physical names only after every path has contributed its join needs.
// This reads completed binding records; it never looks up a model reference.
function location(binding, leaf) {
  let source = binding.source, names = []
  const steps = binding.steps
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    if (step.useJoin || (source !== binding.source && step.join?.required)) {
      source = step.join
      names = []
      continue
    }
    names.push(step.name)
    if (!step.element.target || (i === steps.length - 1 && leaf)) continue
    // If the rest of the path names a foreign key, read the local FK column instead.
    const remaining = [...steps.slice(i + 1).map(s => s.name), ...(leaf?.path || [])]
    const pairs = binding.source.scope.model.keyPairs(step.element)
    const pair = pairs.find(pair => samePath(pair.path, remaining))
    if (pair) return { source, name: joinName(binding.physicalPrefix, ...names, pair.source) }
  }
  if (leaf?.name) names.push(leaf.name)
  return { source, name: joinName(binding.physicalPrefix, ...names) }
}

const samePath = (a, b) => a.length === b.length && a.every((step, i) => step === b[i])

module.exports = { reference, location, selfPathError }
