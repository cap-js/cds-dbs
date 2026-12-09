'use strict'

// Complete enum values and casts on bound expressions when type resolution is needed.
// Track whether filters and grouping require localized data for count queries.

function complete(scope) {
  if (!scope.needsMetadata && !scope.localized) return
  completeTypes(scope)
  scope.localizedCountRelevant =
    scope.localized &&
    (localized(scope.where) ||
      localized(scope.having) ||
      localized(scope.groupBy) ||
      localized(scope.from.filter) ||
      scope.joins.some(join => localized(join.filter)))
}

// Resolve `#symbol` enum values against the type of their context and complete cast types.
function completeTypes(scope) {
  const model = scope.model
  const seen = new WeakSet()

  // The enum-typed definition or cast type a node provides to the tokens around it.
  function definition(node) {
    if (node?.leaf?.enum) return node.leaf
    if (node?.element?.enum) return node.element
    return model.definition(node?.syntax?.cast?.type) || (node?.xpr?.length === 1 && definition(node.xpr[0]))
  }

  function walk(node, inherited) {
    if (!node || typeof node !== 'object' || seen.has(node)) return
    seen.add(node)
    const context = definition(node) || inherited
    const cast = node.syntax?.cast
    if (cast) {
      const type = model.definition(cast.type)
      node.cast = { ...cast, type: type?.enum ? type.type : node.element?.type || cast.type }
    }
    if (node.syntax && '#' in node.syntax) {
      const symbol = node.syntax['#'], enumeration = context?.enum
      if (!enumeration) throw new Error(`Can't resolve enum value "#${symbol}"`)
      if (!(symbol in enumeration)) throw new Error(`Unknown enum symbol "#${symbol}"`)
      node.value = Object.hasOwn(node.syntax, 'val') ? node.syntax.val : (enumeration[symbol].val ?? symbol)
      node.kind = 'enum'
    }
    if (node.calculation) walk(node.calculation, context)
    if (node.kind === 'shape') visit(node.columns)
    if (node.xpr) visit(node.xpr, context)
    if (node.list) visit(node.list, context)
    if (node.args) {
      for (const arg of Object.values(node.args)) {
        if (Array.isArray(arg)) visit(arg, context)
        else walk(arg, context)
      }
    }
  }

  // A token takes its enum context from itself or from the operand two tokens away,
  // as in `status = #open`. Within a CASE, any enum-typed token provides it.
  function visit(tokens, inherited) {
    const candidates = tokens.map(definition)
    for (let i = 0; i < tokens.length; i++) {
      let found = candidates[i] || candidates[i - 2] || candidates[i + 2] || inherited
      if (!found && tokens.includes('case')) found = candidates.find(candidate => candidate?.enum)
      walk(tokens[i], found)
    }
  }

  for (const prop of ['projections', 'where', 'having', 'groupBy', 'orderBy']) visit(scope[prop] || [])
  visit(scope.from.filter || [])
  for (const join of scope.joins) {
    visit(join.on || [])
    visit(join.filter || [])
  }
  if (scope.with) for (const value of Object.values(scope.with)) walk(value)
}

// Does a bound node read a localized element of a localized scope?
function localized(node) {
  if (!node || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some(localized)
  if (node.leaf?.localized && node.source?.scope.localized) return true
  if (node.kind === 'query') return node.query.localizedCountRelevant
  if (localized(node.xpr) || localized(node.list) || localized(node.calculation)) return true
  return localized(node.args && Object.values(node.args))
}

module.exports = complete
