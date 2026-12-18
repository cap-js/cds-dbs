'use strict'

// Build logical result elements for metadata-only inference and custom joins.
// Copy query syntax and attach source, target and column metadata without SQL lowering.

const cds = require('@sap/cds')
const { copy, hidden } = require('./syntax')

// Copy an element, keeping its prototype, with optional own property overrides.
const derive = (element, overrides) =>
  Object.assign(Object.create(Object.getPrototypeOf(element)), element, overrides)

function project(scope, record, context) {
  const { syntax, bound, name } = record
  if (!syntax.as && (syntax.xpr || syntax.SELECT)) throw new Error('Expecting expression to have an alias name')
  let element = context.rawExpressions && !syntax.ref ? copy(syntax) : bound.element
  let output
  const nested = syntax.expand || syntax.inline
  if (nested) {
    const kind = syntax.expand ? 'expand' : 'inline'
    if (syntax.ref && !bound.leaf?.elements && !bound.leaf?.target) {
      throw new Error(
        `Unexpected “${kind}” on “${name}”; ` +
          'can only be used after a reference to a structure, association or table alias',
      )
    }
    const ofEntity = bound.leaf?.kind === 'entity'
    // `columns` and `project` require each other, so load it on first use.
    const { columns } = require('./projections')
    const children = columns(scope, nested, {
      base: syntax.ref ? { source: bound.source, path: bound.path } : context.base,
      nested: true,
      excluding: syntax.excluding || [],
      label: `${kind} of "${name}"`,
      rawExpressions: !syntax.ref || ofEntity,
    })
    const elements = Object.fromEntries(children.map(column => [column.name, column.element]))
    if (children.length !== Object.keys(elements).length) throw new Error('Duplicate definition of element')
    if (syntax.inline) {
      output = children.map(column => ({ ...column, name: ofEntity ? column.name : name + '_' + column.name }))
    }
    const struct = new cds.struct({ elements })
    const many = bound.leaf?.cardinality?.max === '*' && syntax.expand
    element = many ? new cds.array({ items: struct }) : struct
  }
  // Column annotations and `key` refine the element without changing the model's definition.
  const additions = Object.entries(syntax).filter(([key]) => key === 'key' || key.startsWith('@'))
  if (additions.length) element = derive(element, Object.fromEntries(additions))
  if (syntax.as && bound.leaf && element.name !== syntax.as) {
    element = derive(element)
    hidden(element, 'name', syntax.as)
  }
  if (syntax.as && !bound.leaf && !Object.hasOwn(element, 'as')) hidden(element, 'as', syntax.as)
  record.element = element
  scope.columnMetadata.set(syntax, element)
  output ||= [{ ...bound, element, name }]
  if (!context.base && !context.nested) for (const column of output) scope.elements[column.name] = column.element
  return output
}

function emit(plan) {
  const seen = new WeakMap()
  const result = copy(plan.syntax, seen, true)
  function decorate(scope, output) {
    if (scope.viewDefinition && scope.custom) for (const source of scope.sources.values()) {
      const from = seen.get(source.syntax)
      from.as ||= source.alias
    }
    for (const source of scope.sources.values()) if (source.runtimeView) {
      const from = seen.get(source.syntax)
      from.ref = [source.runtimeView.alias]
      from.as ||= source.alias
    }
    for (const [syntax, child] of scope.subqueries) decorate(child, seen.get(syntax))
    for (const [syntax, element] of scope.columnMetadata) {
      const column = seen.get(syntax)
      if (column) hidden(column, 'element', element)
    }
    const sources = Object.fromEntries([...scope.sources].map(([alias, source]) => [alias, {
      definition: source.query ? seen.get(source.syntax) : source.definition,
      ...(source.args ? { args: source.args } : {}),
    }]))
    hidden(output, 'sources', sources)
    hidden(output, '_target', scope.sources.size === 1 ? Object.values(sources)[0].definition : output)
    hidden(output, 'elements', scope.elements)
  }
  decorate(plan, result)
  return result
}

module.exports = { project, emit }
