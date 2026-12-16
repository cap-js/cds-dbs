const cds = require('../../cds.js')
const bookshop = cds.utils.path.resolve(__dirname, '../../bookshop')

describe('Bookshop - Insert', () => {
  const { expect } = cds.test(bookshop)

  test('unique constraing violation throws error', async () => {
    const { Books } = cds.entities('AdminService')
    const insert = INSERT({ ID: 201, title: 'Harry Potter' }).into(Books)
    const err = await expect(insert).rejected
    // Works fine locally, but refuses to function in pipeline
    // expect(err).to.be.instanceOf(Error)
    // expect(err instanceof Error).to.be.true
    expect(err.message).to.match(/ENTITY_ALREADY_EXISTS|UNIQUE constraint/i)
  })

  test('insert with undefined value works', async () => {
    const { Books } = cds.entities('sap.capire.bookshop')
    const resp = await cds.run(INSERT({ stock: undefined, ID: 223, title: 'Harry Potter' }).into(Books))
    expect(resp | 0).to.be.eq(1)
  })

  test('mass insert on unknown entities', async () => {
    if(cds.env.sql.names === 'quoted') return 'skipped'
    const books = 'sap_capire_bookshop_Books'
    let affectedRows = await INSERT.into(books)
      .entries([{
        ID: 4711,
        createdAt: (new Date()).toISOString(),
      }, {
        ID: 4712,
        createdAt: (new Date()).toISOString(),
      }])
    expect(affectedRows | 0).to.be.eq(2)

    const res = await SELECT.from('sap.capire.bookshop.Books').where('ID in', [4711, 4712])
    expect(res).to.have.length(2)
  })

  test('insert with arrayed elements', async () => {
    const { Books } = cds.entities('sap.capire.bookshop')
    const resp = await cds.run(INSERT({ footnotes: ['first', 'second'], ID: 121, title: 'Guiness Book of World Records' }).into(Books))
    expect(resp | 0).to.be.eq(1)
  })

  test('insert with assoc default', async () => {
    const { Books } = cds.entities('sap.capire.bookshop')
    await cds.run(INSERT({ ID: 344, title: 'Faust. Eine Tragödie' }).into(Books))
    const res = await SELECT.from(Books, {ID: 344})
    expect(res.genre_ID).to.be.eq(10)
  })

  test('insert with default fields excluded from projection', async () => {
    const { RenameKeys, Books } = cds.entities('AdminService')
    await cds.run(INSERT({ foo: 345 }).into(RenameKeys))
    const res = await SELECT.from(Books, { ID: 345 })
    expect(res).to.containSubset({ genre_ID: 10, createdBy: 'anonymous', modifiedBy: 'anonymous' })
    expect(res.createdAt).to.not.be.null
    expect(res.modifiedAt).to.not.be.null
  })

  test('should ignore client values for managed fields excluded from projection', async () => {
    const { RenameKeys, Books } = cds.entities('AdminService')
    await cds.run(INSERT({ foo: 346, createdBy: 'Alice' }).into(RenameKeys))
    const res = await SELECT.from(Books, { ID: 346 })
    expect(res).to.containSubset({ genre_ID: 10, createdBy: 'anonymous', modifiedBy: 'anonymous' })
  })

  test('insert via a projection that hides a defaulted boolean field', async () => {
    // Regression: the hidden Boolean must not emit a JSON_TABLE extraction declaration on HANA.
    const { HideFlag } = cds.entities('AdminService')
    const { Values } = cds.entities('sap.capire.bookshop')
    await cds.run(INSERT({ foo: 350, value: 'hidden-bool' }).into(HideFlag))
    const res = await SELECT.from(Values, { ID: 350 })
    expect(res).to.containSubset({ ID: 350, value: 'hidden-bool', active: true })
  })

  test('should insert from SELECT with a hidden update-only field left null', async () => {
    const { Values } = cds.entities('sap.capire.bookshop')
    const { HideFlag } = cds.entities('AdminService')
    await INSERT.into(Values).entries({ ID: 351, value: 'source value', changedBy: 'source user' })

    await INSERT.into(HideFlag).columns('foo', 'value').from(
      SELECT.from(Values).columns('352 as foo', 'value').where({ ID: 351 }),
    )

    const res = await SELECT.one.from(Values).where({ ID: 352 })
    expect(res).to.exist
    expect(res.ID).to.equal(352)
    expect(res.value).to.equal('source value')
    expect(res.changedBy).to.be.null
  })

  test('should preserve explicit null from SELECT for a defaulted field', async () => {
    const { Values } = cds.entities('sap.capire.bookshop')
    await INSERT.into(Values).entries({ ID: 353, active: null })

    await INSERT.into(Values).columns('ID', 'active').from(
      SELECT.from(Values).columns('354 as ID', 'active').where({ ID: 353 }),
    )

    const res = await SELECT.one.from(Values).where({ ID: 354 })
    expect(res).to.containSubset({ ID: 354, active: null, changedBy: null })
  })

  test('insert into @readonly service projection via cds.run', async () => {
    await cds.run(INSERT.into('CatalogService.Books').entries([{ ID: 9991, title: 'Readonly Insert Test' }]))
    const result = await cds.run(SELECT.from('CatalogService.Books').where({ ID: 9991 }))
    expect(result).to.have.length(1)
    expect(result[0].title).to.equal('Readonly Insert Test')
  })
})
