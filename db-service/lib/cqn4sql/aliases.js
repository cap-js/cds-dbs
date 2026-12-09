'use strict'

// Finalize deterministic source and join aliases across nested query scopes.
// Attach physical column locations to bound references before SQL CQN emission.

const { location } = require('./bind')
const { uniqueName } = require('./syntax')

// Bindings retain source identities. Allocate names after the whole scope is
// known, so a later outer join cannot be shadowed by an earlier nested query.
function allocate(root) {
  const completed = new Set()
  scope(root)
  return root

  // `outer` holds names visible from enclosing scopes. A generated subquery gets its source
  // alias `reserved` up front and shares the name `family` of its generated ancestors.
  function scope(plan, outer = new Set(), reserved, generated) {
    if (completed.has(plan)) return
    completed.add(plan)
    if (plan.semanticOnly) return
    const used = new Set(outer), family = generated || new Set(), suffixes = new Map()
    const name = (requested, registry = used) => {
      const result = uniqueName(requested, candidate => registry.has(candidate), suffixes)
      registry.add(result.toUpperCase())
      return result
    }

    for (const source of plan.sources.values()) {
      source.alias = reserved || (source.explicit ? source.requested : name(source.requested))
      used.add(source.alias.toUpperCase())
    }
    // Visit join candidates in the order paths first used them; required ones become SQL joins.
    const joins = []
    const branches = parent => {
      const children = [...parent.children.values()].filter(child => child.order).sort((a, b) => a.order - b.order)
      for (const child of children) {
        child.alias = name(child.preferred)
        if (child.required) joins.push(child)
        branches(child)
      }
    }
    for (const source of plan.sources.values()) branches(source)
    plan.joins = joins
    if (plan.writeSelection) {
      plan.writeSource.alias = name(plan.from.requested)
      plan.writeSelection.joins = joins
    }

    const query = child => {
      if (completed.has(child)) return
      const source = child.sources.size === 1 && child.sources.values().next().value
      if (!source?.syntax?.$generatedAlias) return scope(child, used)
      for (const alias of used) family.add(alias)
      const alias = name(source.requested, family)
      scope(child, new Set([...used, ...family]), alias, family)
      used.add(alias.toUpperCase())
    }
    // Attach physical locations to references and descend into nested queries.
    const visited = new WeakSet()
    const walk = node => {
      if (!node || typeof node !== 'object' || visited.has(node)) return
      visited.add(node)
      if (Array.isArray(node)) return node.forEach(walk)
      if (node.kind === 'query') return query(node.query)
      if (node.kind === 'ref' && !node.calculation) {
        const place = (node.place = location(node, node.suffix))
        // A projected association column describes its FK column.
        if (node.outputColumn && node.leaf.target) {
          node.element = place.source.definition.elements[place.name] || node.element
        }
        return
      }
      if (node.calculation) walk(node.calculation)
      if (node.kind === 'shape') walk(node.columns)
      if (node.kind === 'self') walk(node.selected || node.projection.output)
      walk(node.xpr)
      walk(node.list)
      if (node.args) Object.values(node.args).forEach(walk)
    }

    walk(plan.where)
    walk(plan.from.filter)
    walk(plan.navigation)
    for (const source of plan.sources.values()) if (source.query) query(source.query)
    walk(plan.projections)
    walk(plan.having)
    walk(plan.groupBy)
    walk(plan.orderBy)
    walk(plan.correlation)
    if (plan.with) Object.values(plan.with).forEach(walk)
    for (const join of joins) {
      walk(join.on)
      walk(join.filter)
    }
  }
}

module.exports = allocate
