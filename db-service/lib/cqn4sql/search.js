'use strict'

// Translate search terms into WHERE or HAVING predicates over searchable columns.
// Plan association searches and optional HANA ranking without changing caller syntax.

const { computeColumnsToBeSearched } = require('../search')
const { shell, and } = require('./syntax')

function search(scope) {
  if (!scope.clause.search || scope.sources.size !== 1) return
  const source = scope.sources.values().next().value
  const entity = source.query
    ? { ...shell(source.syntax), SELECT: source.query.clause, elements: source.query.elements }
    : source.definition
  const query = { SELECT: scope.clause, elements: scope.elements, _target: entity }
  const columns = computeColumnsToBeSearched(query, entity)
  if (!columns.length) return

  const term = scope.clause.search
  const searched = columns.length === 1 ? columns[0] : { list: columns }
  const phrase = term.length === 1 && 'val' in term[0] ? term[0] : { xpr: term }
  const predicate = { func: 'search', args: [searched, phrase] }
  const keys = scope.model.primaryKeys(source.definition)
  // Searching columns of associated entities selects matching keys in a subquery instead of joining.
  const deep = keys.length && !scope.clause.groupBy && !source.query && columns.some(column => column.ref?.length > 1)
  const clause = (scope.clause = shell(scope.clause))
  const aggregated = clause.groupBy && columns.some(column => column.func || column.xpr)
  const prop = aggregated ? 'having' : 'where'
  const refs = keys.map(key => ({ ref: key.ref }))
  const matching = deep
    ? [refs.length === 1 ? refs[0] : { list: refs }, 'in', keySelection(source, refs, [predicate])]
    : [predicate]
  clause[prop] = and(clause[prop], matching)

  // HANA ranks results by search score unless the query is ordered or only counts.
  const [first] = clause.columns || []
  const countOnly = clause.columns?.length === 1 && (first.func === 'count' || Object.hasOwn(first, 'val'))
  const ordered = clause.orderBy?.length > 0 && clause.orderBy.some(column => !column.implicit)
  if (!scope.compiler.options.rankedSearch || countOnly || ordered) return
  const score = { func: 'search', args: [...predicate.args, { val: true }] }
  let rank = { ...score, sort: 'desc' }
  if (deep) {
    const where = keys.flatMap((key, i) => [
      ...(i ? ['and'] : []),
      { ref: key.ref },
      '=',
      { ref: [source.alias, ...key.ref] },
    ])
    rank = { ...keySelection(source, [{ func: 'max', args: [score] }], where), sort: 'desc' }
  }
  clause.orderBy = [rank, ...(clause.orderBy || []).map(column => shell(column, ['implicit']))]
}

const keySelection = (source, columns, where) => ({
  SELECT: { from: { ref: [source.definition.name] }, columns, where },
})

module.exports = search
