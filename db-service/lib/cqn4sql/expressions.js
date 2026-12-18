'use strict'

// Bind expression trees, function arguments, lists and nested queries.
// Lower structured comparisons and EXISTS while checking scalar operand requirements.

const { reference } = require('./bind')
const { typeFor, fullName } = require('./model')
const { id } = require('./syntax')

const eqOps = [['is'], ['=']]
const notEqOps = [['is', 'not'], ['<>'], ['!=']]
const notSupportedOps = [['>'], ['<'], ['>='], ['<='], ['*'], ['+'], ['-'], ['/']]

const comparisonOps = new Set([...eqOps, ...notEqOps, ...notSupportedOps].map(op => op.join(' ')))
const negatedOps = new Set(notEqOps.map(op => op.join(' ')))
const scalarOps = new Set(notSupportedOps.map(op => op[0]))

const isGrouping = context => context.clause === 'groupBy' || context.clause === 'orderBy'
const isPredicate = context => context.clause === 'where' || context.clause === 'having'

function expression(scope, syntax, context = {}) {
  if (!syntax || typeof syntax !== 'object') return syntax
  if (syntax.cast || '#' in syntax) scope.needsMetadata = true
  if (syntax.ref) return reference(scope, syntax, context)
  if (syntax.SELECT) {
    const query = scope.compiler.plan(syntax, scope)
    scope.subqueries.set(syntax, query)
    return { kind: 'query', syntax, query, element: typeFor(syntax) }
  }
  const result = { kind: 'expression', syntax, element: typeFor(syntax) }
  if (syntax.xpr) result.xpr = stream(scope, syntax.xpr, { ...context, clause: 'expression' })
  if (syntax.list) result.list = stream(scope, syntax.list, { ...context, clause: 'list' })
  if (syntax.args) result.args = bindArgs(scope, syntax.args, context)
  return result
}

// Positional arguments are single operands; named arguments are operands or token lists.
function bindArgs(scope, args, context) {
  const operand = arg => stream(scope, [arg], { ...context, clause: 'expression' })
  if (Array.isArray(args)) return args.flatMap(arg => operand(arg))
  const entries = Object.entries(args).map(([name, arg]) => [
    name,
    Array.isArray(arg) ? stream(scope, arg, context) : operand(arg)[0],
  ])
  return Object.fromEntries(entries)
}

function stream(scope, tokens, context = {}) {
  if (!tokens) return undefined
  const result = []
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (token !== 'exists' || !tokens[i + 1]?.ref) {
      result.push(expression(scope, token, context))
      continue
    }
    const path = tokens[++i]
    // Logical mode keeps `exists path` as a reference; SQL mode plans a correlated subquery.
    if (scope.semanticOnly) result.push('exists', expression(scope, path, { ...context, exists: true }))
    else result.push('exists', { kind: 'query', syntax: {}, query: scope.compiler.exists(scope, path, context) })
  }
  return lower(scope, result, context)
}

// Rewrite bound tokens into what SQL can express: empty lists, comparisons of structures
// and managed associations, and structured operands.
function lower(scope, result, context = {}) {
  if (scope.semanticOnly) return result
  for (let i = 0; i < result.length; i++) {
    lowerEmptyList(result, i)
    i = lowerComparison(scope, result, i, context)
  }
  return result.flatMap(bound => lowerOperand(scope, bound, context))
}

// SQL has no empty lists: `x in ()` becomes `x = null`, `x not in ()` becomes `x is not null`.
function lowerEmptyList(result, i) {
  if (result[i + 1] === 'in' && result[i + 2]?.list?.length === 0) {
    result.splice(i + 1, 2, '=', { kind: 'expression', syntax: { val: null } })
  } else if (result[i + 1] === 'not' && result[i + 2] === 'in' && result[i + 3]?.list?.length === 0) {
    result.splice(i + 1, 3, 'is', 'not', 'null')
  }
}

const isStructured = node => node?.kind === 'ref' && (node.leaf.elements || node.leaf.target)
const refName = node => node.syntax.ref.map(id).join('.')

// Expand a comparison at `result[i]` with a structured operand into one comparison per leaf,
// joined by `and`, or by `or` for inequality. Returns the index of the last token handled.
function lowerComparison(scope, result, i, context) {
  const lhs = result[i]
  let operator = result[i + 1], right = i + 2
  if (operator === 'is' && result[right] === 'not') {
    operator = 'is not'
    right++
  }
  const rhs = result[right]
  if ((lhs?.leaf?.on || rhs?.leaf?.on) && (operator || !isGrouping(context))) {
    throw new Error("An association can't be used as a value in an expression")
  }
  if ((!isStructured(lhs) && !isStructured(rhs)) || typeof operator !== 'string') return i
  if (!comparisonOps.has(operator)) return i
  if (scalarOps.has(operator)) throw new Error(`The operator "${operator}" can only be used with scalar operands`)

  const leavesOf = node => (isStructured(node) ? leafOperands(scope, node) : [node])
  const lefts = leavesOf(lhs)
  let rights = leavesOf(rhs)
  if (isStructured(lhs) && isStructured(rhs)) rights = matchLeaves(lhs, rhs, lefts, rights)
  else checkScalarOperand(lhs, rhs, lefts, rights)
  if (!lefts.length || !rights.length) throw new Error("Can't compare two empty structures")

  const expanded = []
  for (let j = 0; j < Math.max(lefts.length, rights.length); j++) {
    if (j) expanded.push(negatedOps.has(operator) ? 'or' : 'and')
    expanded.push(lefts[j] || lefts[0], ...operator.split(' '), rights[j] || rights[0])
  }
  // Group the expansion unless it is the whole token list.
  const whole = i === 0 && right + 1 >= result.length
  const replacement = whole ? expanded : [{ kind: 'expression', syntax: {}, xpr: expanded }]
  result.splice(i, right - i + 1, ...replacement)
  return i + replacement.length - 1
}

const leafOperands = (scope, bound) =>
  scope.model.leaves(bound.leaf).map(leaf => ({ ...bound, suffix: leaf, element: leaf.element }))

// Pair the leaves of two structured operands by path; both need the same structure.
function matchLeaves(lhs, rhs, lefts, rights) {
  const key = node => node.suffix.path.join('.')
  const byPath = new Map(rights.map(right => [key(right), right]))
  if (lefts.length !== rights.length || lefts.some(left => !byPath.has(key(left)))) {
    const message = `Can't compare "${refName(lhs)}" with "${refName(rhs)}": the operands must have the same structure`
    throw new Error(message)
  }
  return lefts.map(left => byPath.get(key(left)))
}

// A structure compares with a value only if it has a single leaf or the value is null.
function checkScalarOperand(lhs, rhs, lefts, rights) {
  const [struct, value, leaves] = isStructured(lhs) ? [lhs, rhs, lefts] : [rhs, lhs, rights]
  if (value?.kind === 'ref') {
    throw new Error(`Can't compare structure “${refName(struct)}” with non-structure “${refName(value)}”`)
  }
  if (leaves.length === 1 || value === 'null' || value?.syntax?.val === null) return
  const association = !!struct.leaf.target
  const kind = association ? 'association' : 'structure'
  const only = association ? 'associations with one foreign key' : 'structures with one sub-element'
  throw new Error(
    `Can't compare ${kind} "${refName(struct)}" to value "${value?.syntax?.val}"; only possible for ${only}`,
  )
}

// Check a single operand: skipped columns drop out of GROUP BY and ORDER BY, associations and
// structures are rejected where a scalar is required, and structures elsewhere expand to their leaves.
function lowerOperand(scope, bound, context) {
  if (bound?.skip && isGrouping(context)) return []
  if (bound?.kind !== 'ref' || bound.calculation || bound.suffix) return [bound]
  if (bound.leaf.virtual) throw new Error('Virtual elements are not allowed in expressions')
  const { target, elements, on } = bound.leaf
  if (!target && !elements) return [bound]
  if (on && isGrouping(context)) return []
  if (on || (isPredicate(context) && target)) {
    throw new Error("An association can't be used as a value in an expression")
  }
  if (isPredicate(context) && elements) {
    throw new Error("A structured element can't be used as a value in an expression")
  }
  if (isGrouping(context)) return [bound]
  const leaves = scope.model.leaves(bound.leaf)
  if (!leaves.length || (leaves.length > 1 && context.clause !== 'list')) {
    const result = leaves.length ? 'multiple fields' : 'nothing'
    const name = fullName(bound.leaf)
    throw new Error(`Structured element “${name}” expands to ${result} and can't be used in expressions`)
  }
  return leafOperands(scope, bound)
}

module.exports = { expression, stream, lower, eqOps, notEqOps, notSupportedOps }
