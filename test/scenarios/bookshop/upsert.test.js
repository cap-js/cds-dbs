const cds = require('../../cds.js')
const bookshop = cds.utils.path.resolve(__dirname, '../../bookshop')

describe('Bookshop - Upsert', () => {
  const { expect } = cds.test(bookshop)

  test('upsert data with "value" as column name', async () => {
    // in our UPSERT logic we used "value" as internal column
    // which led to an ambiguous column error if the entity has an element with the same name
    const { Values } = cds.entities
    const upsert = UPSERT({ ID: 201, value: 42 }).into(Values)
    const res = await upsert;
    expect(res).to.eql(1)
  })

  test('upsert into @readonly service projection via cds.run', async () => {
    await cds.run(UPSERT.into('CatalogService.Books').entries([{ ID: 9991, title: 'Upserted Book' }]))
    const result = await cds.run(SELECT.from('CatalogService.Books').where({ ID: 9991 }))
    expect(result).to.have.length(1)
    expect(result[0].title).to.equal('Upserted Book')
  })

  test('should preserve explicit null from SELECT for new and existing rows', async () => {
    const { Values } = cds.entities('sap.capire.bookshop')
    await INSERT.into(Values).entries([
      { ID: 355, active: null, changedBy: null },
      { ID: 357, active: false, changedBy: 'previous editor' },
    ])

    for (const ID of [356, 357]) {
      await UPSERT.into(Values).from(
        SELECT.from(Values).columns(`${ID} as ID`, 'active', 'changedBy').where({ ID: 355 }),
      )

      const res = await SELECT.one.from(Values).where({ ID })
      expect(res).to.containSubset({ ID, active: null, changedBy: null })
    }
  })

  test('should apply defaults and preserve hidden values when upserting from SELECT', async () => {
    const { Values } = cds.entities('sap.capire.bookshop')
    const { HideFlag } = cds.entities('AdminService')
    await INSERT.into(Values).entries([
      { ID: 358, value: 'source value' },
      { ID: 360, active: false, changedBy: 'previous editor' },
    ])

    for (const ID of [359, 360]) {
      await UPSERT.into(HideFlag).from(
        SELECT.from(Values).columns(`${ID} as foo`, 'value').where({ ID: 358 }),
      )

      const res = await SELECT.one.from(Values).where({ ID })
      expect(res).to.containSubset({
        ID, value: 'source value', active: ID === 359, changedBy: ID === 359 ? null : 'anonymous',
      })
    }
  })

  test('should preserve hidden values when upserting through a renamed key', async () => {
    const { RenameKeys, Books } = cds.entities('AdminService')
    await INSERT.into(Books).entries({ ID: 347, genre_ID: 11, createdBy: 'creator', modifiedBy: 'previous editor' })
    // Regression: the existing-row join must reference the physical key (OLD.ID), not the alias.
    await cds.run(UPSERT({ foo: 347 }).into(RenameKeys))
    const res = await SELECT.from(Books, { ID: 347 })
    expect(res).to.exist
    expect(res.genre_ID).to.equal(11)
    expect(res.createdBy).to.equal('creator')
    expect(res.modifiedBy).to.equal('anonymous')
  })

})
