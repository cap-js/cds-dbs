const cds = require('../cds.js')

describe('UPSERT', () => {
  const { data, expect } = cds.test(__dirname + '/resources')
  data.autoIsolation(true)

  describe('into', () => {
    test('Apply default for keys before join to existing data', async () => {
      const { keys } = cds.entities('basic.common')
      // HXE cannot handle the default key logic when using @sap/hana-client
      await INSERT([{ id: 0, data: 'insert' }, { id: 0, default: 'overwritten', data: 'insert' }]).into(keys)
      const insert = await SELECT.from(keys)

      await UPSERT([{ id: 0, data: 'upsert' }, { id: 0, default: 'overwritten', data: 'upsert' }]).into(keys)
      const upsert = await SELECT.from(keys)

      for (let i = 0; i < insert.length; i++) {
        const ins = insert[i]
        const ups = upsert[i]
        expect(ups.id).to.eq(ins.id)
        expect(ups.default).to.eq(ins.default)
        expect(ins.data).to.eq('insert')
        expect(ups.data).to.eq('upsert')
      }
    })
  })

  describe('entries', () => {
    test('should apply defaults for fields excluded from projection', async () => {
      const { default: _default } = cds.entities('basic.common')
      const { default: projection } = cds.entities('basic.projection')
      const ID = cds.utils.uuid()
      await UPSERT.into(projection).entries({ foo: ID })
      const res = await SELECT.one.from(_default).where({ ID })
      expect(res).to.containSubset({ ID, integer32: 10, string: 'default', bool: false })
    })

    test('should ignore client values for managed fields excluded from projection', async () => {
      const { managed } = cds.entities('basic.common')
      const { managed: projection } = cds.entities('basic.projection')
      const ID = cds.utils.uuid()
      let timestamp
      await cds.tx(async tx => {
        timestamp = tx.context.timestamp.toISOString()
        await tx.run(UPSERT.into(projection).entries({
          foo: ID, createdBy: 'foo', modifiedBy: 'bar', changedBy: 'foo',
          createdAt: '2000-01-01T00:00:00.000Z', modifiedAt: '2000-01-01T00:00:00.000Z',
        }))
      })
      const res = await SELECT.one.from(managed).where({ ID })
      expect(res).to.containSubset({
        ID, createdBy: 'anonymous', modifiedBy: 'anonymous', changedBy: null,
        createdAt: timestamp, modifiedAt: timestamp,
      })
    })

    test.each([true, null])('should ignore hidden Boolean input: %s', async bool => {
      // The hidden Boolean must not emit a JSON_TABLE extraction declaration on HANA.
      const { default: _default } = cds.entities('basic.common')
      const { default: projection } = cds.entities('basic.projection')
      const newID = cds.utils.uuid(), existingID = cds.utils.uuid()
      await INSERT.into(_default).entries({ ID: existingID, string: 'foo', bool: true })

      for (const ID of [newID, existingID]) {
        await UPSERT.into(projection).entries({ foo: ID, string: 'bar', bool })
        const res = await SELECT.one.from(_default).where({ ID })
        expect(res).to.containSubset({ ID, string: 'bar', bool: ID === existingID })
      }
    })

    test('should preserve hidden values when upserting through a renamed key', async () => {
      const { managed } = cds.entities('basic.common')
      const { managed: projection } = cds.entities('basic.projection')
      const ID = cds.utils.uuid()
      const createdAt = '2000-01-01T00:00:00.000Z'
      let timestamp
      await INSERT.into(managed).entries({
        ID, createdBy: 'foo', modifiedBy: 'bar', changedBy: 'foo', createdAt, modifiedAt: createdAt,
      })
      // The existing-row join must reference the physical key (OLD.ID), not the alias.
      await cds.tx(async tx => {
        timestamp = tx.context.timestamp.toISOString()
        await tx.run(UPSERT.into(projection).entries({
          foo: ID, createdBy: 'bar', modifiedBy: 'foo', changedBy: 'bar',
          createdAt: '2010-01-01T00:00:00.000Z', modifiedAt: '2010-01-01T00:00:00.000Z',
        }))
      })
      const res = await SELECT.one.from(managed).where({ ID })
      expect(res).to.containSubset({
        ID, createdBy: 'foo', modifiedBy: 'anonymous', changedBy: 'anonymous',
        createdAt, modifiedAt: timestamp,
      })
    })

    test('smart quoting', async () => {
      const { ASC } = cds.entities('complex.keywords')
      await UPSERT.into(ASC).entries({ ID: 42, select: 4711 })
      await UPSERT.into(ASC).entries({ ID: 42, alias: 9 })
      const select = await SELECT.one.from(ASC).where('ID = 42')
      expect(select).to.eql({ ID: 42, select: 4711, alias: 9 })
    })
  })

  describe('columns', () => {
    describe('values', () => {
      test.skip('missing', () => {
        throw new Error('not supported')
      })
    })

    describe('rows', () => {
      test('smart quoting', async () => {
        const { ASC } = cds.entities('complex.keywords')
        await UPSERT.into(ASC)
          .columns(['ID', 'select'])
          .rows([[42, 4711]])
        let select = await SELECT.one.from(ASC, ['ID', 'select']).where('ID = 42')
        expect(select).to.eql({ ID: 42, select: 4711 })
      })
    })
  })

  describe('from', () => {
    test('should preserve explicit null from SELECT for a defaulted field', async () => {
      const { default: _default } = cds.entities('basic.common')
      const sourceID = cds.utils.uuid(), newID = cds.utils.uuid(), existingID = cds.utils.uuid()
      await INSERT.into(_default).entries([
        { ID: sourceID, bool: null },
        { ID: existingID, bool: true },
      ])

      for (const ID of [newID, existingID]) {
        await UPSERT.into(_default).from(
          SELECT.from(_default).columns({ val: ID, as: 'ID' }, 'bool').where({ ID: sourceID }),
        )

        const res = await SELECT.one.from(_default).where({ ID })
        expect(res).to.containSubset({ ID, bool: null })
      }
    })

    test('should preserve explicit null from SELECT for an insert/update-managed field', async () => {
      const { managed } = cds.entities('basic.common')
      const sourceID = cds.utils.uuid(), newID = cds.utils.uuid(), existingID = cds.utils.uuid()
      await INSERT.into(managed).entries([
        { ID: sourceID, modifiedBy: null },
        { ID: existingID, modifiedBy: 'foo' },
      ])

      for (const ID of [newID, existingID]) {
        await UPSERT.into(managed).from(
          SELECT.from(managed).columns({ val: ID, as: 'ID' }, 'modifiedBy').where({ ID: sourceID }),
        )

        const res = await SELECT.one.from(managed).where({ ID })
        expect(res).to.containSubset({ ID, modifiedBy: null })
      }
    })

    test('should apply defaults for fields excluded from projection when writing from SELECT', async () => {
      const { default: _default } = cds.entities('basic.common')
      const { default: projection } = cds.entities('basic.projection')
      const sourceID = cds.utils.uuid(), newID = cds.utils.uuid(), existingID = cds.utils.uuid()
      await INSERT.into(_default).entries([
        { ID: sourceID, string: 'bar', bool: true, integer32: 42 },
        { ID: existingID, string: 'foo', bool: true, integer32: 11 },
      ])

      for (const ID of [newID, existingID]) {
        await UPSERT.into(projection).from(
          SELECT.from(_default).columns({ val: ID, as: 'foo' }, 'string').where({ ID: sourceID }),
        )

        const res = await SELECT.one.from(_default).where({ ID })
        expect(res).to.containSubset({
          ID, string: 'bar', bool: ID === existingID, integer32: ID === newID ? 10 : 11,
        })
      }
    })

    test('should apply managed values for fields excluded from projection when writing from SELECT', async () => {
      const { managed } = cds.entities('basic.common')
      const { managed: projection } = cds.entities('basic.projection')
      const sourceID = cds.utils.uuid(), newID = cds.utils.uuid(), existingID = cds.utils.uuid()
      const createdAt = '2000-01-01T00:00:00.000Z'
      await INSERT.into(managed).entries([
        { ID: sourceID, createdBy: 'foo', modifiedBy: 'bar', changedBy: 'foo' },
        { ID: existingID, createdBy: 'foo', modifiedBy: 'bar', changedBy: 'foo', createdAt, modifiedAt: createdAt },
      ])

      for (const ID of [newID, existingID]) {
        let timestamp
        await cds.tx(async tx => {
          timestamp = tx.context.timestamp.toISOString()
          await tx.run(UPSERT.into(projection).from(
            SELECT.from(managed).columns({ val: ID, as: 'foo' }).where({ ID: sourceID }),
          ))
        })

        const res = await SELECT.one.from(managed).where({ ID })
        expect(res).to.containSubset({
          ID, createdBy: ID === newID ? 'anonymous' : 'foo', modifiedBy: 'anonymous',
          changedBy: ID === newID ? null : 'anonymous',
          createdAt: ID === newID ? timestamp : createdAt, modifiedAt: timestamp,
        })
      }
    })

    test('transform', async () => {
      const { cuid, keys } = cds.entities('basic.common')
      // fill other table first
      await UPSERT([
        { id: 1 },
        { id: 1, default: 'overwritten' },
      ]).into(keys)
      await UPSERT.into(cuid)
        .columns(['ID'])
        .from(cds.ql`SELECT id || '-' || default as ![something that is not "ID"] FROM ${keys} WHERE id = ${1}`)
      const select = await SELECT.from(cuid).orderBy('ID')
      expect(select).deep.eq([
        { ID: '1-defaulted' },
        { ID: '1-overwritten' },
      ])
    })

    test('projection', async () => {
      const { cuid, keys } = cds.entities('basic.projection')
      // fill other table first
      await UPSERT([
        { id: 1 },
        { id: 1, default: 'overwritten' },
      ]).into(keys)
      await UPSERT.into(cuid)
        .columns(['ID'])
        .from(cds.ql`SELECT id || '-' || default as ![something that is not "ID"] FROM ${keys} WHERE id = ${1}`)
      const select = await SELECT.from(cuid).orderBy('ID')
      expect(select).deep.eq([
        { ID: '1-defaulted' },
        { ID: '1-overwritten' },
      ])
    })

    test('defaults', async () => {
      const { cuid, keys, default: _default } = cds.entities('basic.common')

      const ID = '1234'
      // fill other table first
      await cds.run(UPSERT([{ ID }]).into(cuid))

      // default key column
      await UPSERT.into(keys).from(cds.ql`SELECT cast(ID as Integer) as id FROM ${cuid} WHERE ID = ${ID}`)
      await UPSERT.into(keys).from(cds.ql`SELECT cast(ID as Integer) as id, 'overwritten' as default FROM ${cuid} WHERE ID = ${ID}`)

      const keysAfter = await SELECT.from(keys).where`id = ${ID}`.orderBy('default')
      expect(keysAfter).deep.eq([
        { id: 1234, default: 'defaulted', data: null },
        { id: 1234, default: 'overwritten', data: null },
      ])

      // default column
      const unchangedQuery = UPSERT.into(_default).from(cds.ql`SELECT ID FROM ${cuid} WHERE ID = ${ID}`)
      const changedQuery = UPSERT.into(_default).from(cds.ql`SELECT ID, 'c' as char FROM ${cuid} WHERE ID = ${ID}`)

      await unchangedQuery.clone()
      const defaultInsert = await SELECT.from(_default).where`ID = ${ID}`
      await unchangedQuery.clone()
      const defaultUnchanged = await SELECT.from(_default).where`ID = ${ID}`
      expect(defaultUnchanged).deep.eq(defaultInsert)

      await changedQuery.clone()
      const defaultChanged = await SELECT.from(_default).where`ID = ${ID}`
      expect(defaultChanged).property(0).property('char').eq('c')

      await unchangedQuery.clone()
      const defaultUnchangedChanged = await SELECT.from(_default).where`ID = ${ID}`
      expect(defaultChanged).deep.eq(defaultUnchangedChanged)
    })
  })

  test('affected row', async () => {
    const affectedRows = await UPSERT.into('complex.associations.Books').entries({ ID: 9999999, title: 'Book' })
    expect(affectedRows).to.be.eq(1)
  })
})
