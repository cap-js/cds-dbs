'use strict'

// Plan ordered SELECT columns, wildcard replacements, exclusions and result elements.
// Resolve projection dependencies and flatten inline columns or plan nested expands.

const cds = require('@sap/cds')
const { reference } = require('./bind')
const { id, nameOf, joinName } = require('./syntax')
const { typeFor, calculated } = require('./model')
const logical = require('./logical')

// Define an own property even when the model's inherited elements are frozen.
const withElements = (element, elements) =>
  Object.create(element, {
    elements: { value: elements, enumerable: true, configurable: true, writable: true },
  })

// Wildcards leave out large binary and vector columns unless selected explicitly.
const wildcardExcluded = element => element.type === 'cds.LargeBinary' || element.type === 'cds.Vector'

function columns(scope, syntax = scope.clause.columns || ['*'], context = {}) {
  const excluding = new Set(context.excluding || scope.clause.excluding || [])
  const nameOfColumn = columnNamer(scope, syntax)
  const explicit = new Map()
  for (const column of syntax) {
    if (column === '*' || column.inline) continue
    const key = nameOfColumn(column)
    if (explicit.has(key)) throw new Error(`Duplicate definition of element “${key}”`)
    explicit.set(key, column)
  }

  const ordered = []
  const placedNames = new Set(), placedSyntax = new Set()
  const add = record => {
    ordered.push(record)
    placedNames.add(record.name)
    placedSyntax.add(record.syntax)
  }
  let wildcard = false
  for (const column of syntax) {
    if (column !== '*') {
      // An explicit column the wildcard already placed as a replacement keeps that position.
      if (wildcard && placedSyntax.has(column)) continue
      const name = nameOfColumn(column)
      add({ syntax: column, name, key: column.inline ? Symbol(name) : name })
      continue
    }
    if (wildcard) throw new Error('Duplicate wildcard "*" in ' + (context.label || 'column list'))
    wildcard = true
    const definitions = wildcardSources(scope, context)
    if (scope.semanticOnly && definitions.length > 1) assertUnambiguous(definitions, excluding, explicit)
    for (const { source, definition } of definitions) {
      const elements = scope.model.target(definition).elements || {}
      for (const name in elements) {
        if (excluding.has(name) || placedNames.has(name)) continue
        const record = wildcardRecord(scope, context, source, name, elements[name], explicit.get(name))
        if (record) add(record)
      }
    }
  }

  if (!context.base && !context.prefix && !context.nested) return projectRoot(scope, ordered)
  return ordered.flatMap(record => project(scope, record, context))
}

// Output name of an explicit column: its alias, its path without a source qualifier,
// or `exprN` for an anonymous expression at position N.
function columnNamer(scope, syntax) {
  const anonymous = new Map(syntax.map((column, index) => [column, 'expr' + index]))
  return column => {
    if (!column.ref) return column.xpr && !column.as ? anonymous.get(column) : nameOf(column)
    const head = id(column.ref[0])
    const qualified = column.ref.length > 1 && (scope.source(head) || head === '$main')
    return column.as || (qualified ? column.ref.slice(1) : column.ref).map(id).join('_')
  }
}

function wildcardSources(scope, context) {
  if (!context.base) return [...scope.sources.values()].map(source => ({ source, definition: source.definition }))
  const { source, path } = context.base
  return [{ source, definition: scope.model.at(source.definition, path) }]
}

function assertUnambiguous(definitions, excluding, explicit) {
  const names = new Map()
  for (const { source, definition } of definitions) {
    for (const name in definition.elements) {
      if (excluding.has(name) || explicit.has(name)) continue
      if (!names.has(name)) names.set(name, [])
      names.get(name).push(`"${source.alias}.${name}"`)
    }
  }
  const ambiguous = [...names].filter(([, aliases]) => aliases.length > 1)
  if (!ambiguous.length) return
  const hints = ambiguous.map(([name, aliases]) => `\n       select "${name}" explicitly with ${aliases.join(', ')}`)
  throw new Error('Ambiguous wildcard elements:' + hints.join(''))
}

// The record for an element found by `*`; an explicit column of the same name replaces it in place.
function wildcardRecord(scope, context, source, name, element, replacement) {
  if (!context.base && !context.nested && wildcardExcluded(element)) return
  // Unfolded models list foreign keys as separate elements, so the association itself is not projected.
  const meta = scope.model.csn.meta
  const unfolded = meta?.transformation === 'odata' || meta?.unfolded?.includes('structs')
  const omitProjection = !scope.semanticOnly && !!element.target && unfolded
  if (omitProjection && replacement) return
  // Plain scalars are bound directly to their source, see `projectKnown`.
  const known = !context.base && !replacement && !element.target && !element.elements && !calculated(element)
  return {
    syntax: replacement || { ref: context.base ? [name] : [source.alias, name] },
    name,
    key: name,
    wildcard: true,
    generated: !replacement,
    known: known ? { source, element } : undefined,
    omitProjection: omitProjection && !replacement,
  }
}

// Root columns are registered by name before projecting them, so `$self` references
// and ORDER BY aliases can project another column on demand.
function projectRoot(scope, ordered) {
  scope.inlineRecords = ordered.filter(record => record.syntax.inline)
  for (const record of ordered) scope.byName.set(record.key, record)
  for (const record of ordered) scope.compiler.projection(scope, record.key)
  const names = new Set()
  scope.projections = []
  for (const record of ordered) {
    for (const column of record.output) {
      if (names.has(column.name)) {
        if (scope.semanticOnly) throw new Error(`Duplicate definition of element “${column.name}”`)
        continue
      }
      names.add(column.name)
      scope.projections.push(column)
    }
  }
  if (!scope.semanticOnly && !scope.projections.length) {
    const dropped = ordered.some(record => record.bound.skip || record.bound.leaf?.virtual)
    if (dropped) throw new Error('Queries must have at least one non-virtual column')
  }
  return scope.projections
}

// Compute a record's output columns once. `record.active` detects `$self` cycles.
function project(scope, record, context = {}) {
  if (record.output) return record.output
  if (record.known && !scope.semanticOnly && !context.base && !context.prefix) return projectKnown(scope, record)
  if (record.active) {
    throw new Error('Cyclic $self reference: ' + [...scope.dependencies.keys(), record.name].join(' -> '))
  }
  record.active = true
  scope.dependencies.set(record.name, record)
  try {
    return (record.output = projectRecord(scope, record, context))
  } finally {
    record.active = false
    scope.dependencies.delete(record.name)
  }
}

// A scalar found by a root wildcard is already bound to its source.
// It needs neither dependency resolution nor a reference-path allocation.
function projectKnown(scope, record) {
  const { element, source } = record.known
  record.element = element
  record.bound = { kind: 'column', source, name: record.name, element, leaf: element, skip: !!element.virtual }
  if (element.virtual) return (record.output = [])
  scope.elements[record.name] = element
  return (record.output = [record.bound])
}

function projectRecord(scope, record, context) {
  const syntax = record.syntax
  const bound = bindColumn(scope, record, context)
  record.element = bound.element
  record.bound = bound
  bound.generated = record.generated
  if (scope.semanticOnly) return logical.project(scope, record, context)
  if (record.omitProjection) {
    if (!context.base) scope.elements[record.name] = bound.element
    return []
  }
  if (bound.skip) return []

  // `alias.{ … }` on a table alias selects the entity's own columns, without a name prefix.
  const tableInline = (syntax.inline || syntax.expand) && bound.leaf?.kind === 'entity'
  let prefix
  if (tableInline) prefix = context.prefix || ''
  else prefix = context.prefix ? context.prefix + '_' + record.name : record.name

  const output = []
  if (syntax.expand && bound.leaf?.target) {
    if (scope.clause.groupBy) {
      const shape = grouped(scope, bound, syntax, prefix)
      record.expand = true
      if (shape) {
        record.element = shape.element
        output.push(shape)
      }
    } else {
      const query = scope.compiler.expand(scope, bound, syntax)
      record.expand = true
      record.element = withElements(bound.element, query.elements)
      output.push({ kind: 'query', syntax, query, element: record.element, name: prefix, expand: true })
    }
  } else if (syntax.inline || syntax.expand) {
    output.push(...nestedColumns(scope, record, bound, context, prefix))
  } else if (bound.kind === 'ref' && !bound.calculation) {
    output.push(...referenceColumns(scope, record, bound, context, prefix))
  } else {
    output.push({ ...bound, name: prefix, outputColumn: true })
  }
  if (!context.base && !context.prefix) registerOutput(scope, record, output)
  return output
}

function bindColumn(scope, record, context) {
  const syntax = record.syntax
  if (record.known) {
    const { source, element } = record.known
    return {
      kind: 'ref',
      syntax,
      source,
      path: [record.name],
      physicalPrefix: context.physicalPrefix,
      steps: [{ name: record.name, element }],
      element,
      leaf: element,
      skip: !!element.virtual,
      name: record.name,
    }
  }
  if (!syntax.ref) return scope.compiler.expression(scope, syntax, context)
  return reference(scope, syntax, { ...context, projection: true, deferJoins: !!syntax.expand })
}

// Inline columns (`assoc.{ a, b }`) and expands of structures become prefixed columns of this query.
function nestedColumns(scope, record, bound, context, prefix) {
  const syntax = record.syntax
  const nested = syntax.inline || syntax.expand
  const base = syntax.ref ? { source: bound.source, path: bound.path } : context.base
  const physicalPrefix = context.physicalPrefix || (!syntax.ref && nested.includes('*') && syntax.as)
  const excluding = syntax.excluding || []
  const output = columns(scope, nested, { ...context, base, prefix, physicalPrefix, excluding })
  record.element = withElements(bound.element || cds.builtin.types.struct, {})
  for (const column of output) record.element.elements[column.name.slice(prefix.length + 1)] = column.element
  return output
}

// Scalars project as they are; structures and managed associations expand to their leaves.
function referenceColumns(scope, record, bound, context, prefix) {
  const syntax = record.syntax
  const leaf = bound.leaf
  const omitAlias = !!(record.wildcard && context.base?.path.at(-1)?.where && leaf.key)
  if (!leaf.target && (!leaf.elements || leaf.type === 'cds.Map')) {
    return [{ ...bound, name: prefix, outputColumn: true, omitAlias }]
  }
  const excluding = context.excluding || scope.clause.excluding || []
  const output = []
  for (const suffix of scope.model.leaves(leaf)) {
    if (record.wildcard) {
      if (excluding.includes(joinName(record.name, suffix.name))) continue
      if (!context.base && wildcardExcluded(suffix.element)) continue
    }
    const leafName = syntax.as || bound.path.length > 1 ? (suffix.alias ?? suffix.name) : suffix.name
    const element = typeFor(syntax, suffix.element)
    output.push({ ...bound, suffix, element, name: joinName(prefix, leafName), outputColumn: true, omitAlias })
  }
  return output
}

// Root columns contribute result elements. Inline columns are also addressable by their flat name.
function registerOutput(scope, record, output) {
  if (!record.syntax.inline) {
    scope.elements[record.name] = record.element
    return
  }
  for (const column of output) {
    scope.elements[column.name] = column.element
    scope.byName.set(column.name, { name: column.name, bound: column, output: [column], element: column.element })
  }
}

// An expand under GROUP BY becomes a `shape` of grouped columns instead of a correlated subquery.
function grouped(scope, binding, syntax, name) {
  if (syntax.expand.includes('*')) return null
  const index = groupingIndex(scope)
  const columns = [], elements = {}
  for (const column of syntax.expand) {
    if (column.expand?.includes('*')) continue
    if (!column.ref) {
      columns.push({ ...scope.compiler.expression(scope, column), name: nameOf(column), forceAlias: true })
      continue
    }
    const path = [...binding.path, ...column.ref]
    if (!column.expand && !index.has(groupingKey(path))) {
      throw new Error(`The expanded column "${displayPath(path)}" must be part of the group by clause`)
    }
    const bound = reference(scope, column, { base: { source: binding.source, path: binding.path } })
    const outputName = column.as || column.ref.map(id).join('_')
    if (column.expand) {
      const child = grouped(scope, bound, column, outputName)
      if (child) {
        columns.push(child)
        elements[outputName] = child.element
      }
      continue
    }
    for (const leaf of scope.model.leaves(bound.leaf)) {
      const leafName = joinName(outputName, leaf.name)
      columns.push({ ...bound, suffix: leaf, name: leafName, element: leaf.element, forceAlias: true })
      elements[leafName] = leaf.element
    }
  }
  if (!columns.length) return null
  const element = withElements(binding.element, elements)
  const one = binding.leaf.cardinality?.max !== '*'
  return { kind: 'shape', syntax, columns, name, elements, element, one }
}

// GROUP BY references by path, without a leading source alias.
function groupingIndex(scope) {
  if (scope.groupingSyntax) return scope.groupingSyntax
  const unqualified = ref => (ref.length > 1 && scope.source(id(ref[0])) ? ref.slice(1) : ref)
  const refs = scope.clause.groupBy.filter(column => column.ref)
  return (scope.groupingSyntax = new Map(refs.map(column => [groupingKey(unqualified(column.ref)), column])))
}

const groupingKey = ref =>
  JSON.stringify(ref.map(step => (typeof step === 'object' ? [step.id, step.where, step.args] : step)))

function displayPath(path) {
  return path
    .map(step => {
      if (typeof step !== 'object') return step
      return step.id + (step.where ? '[' + JSON.stringify(step.where).slice(1, -1) + ']' : '')
    })
    .join('.')
}

module.exports = { columns, project }
