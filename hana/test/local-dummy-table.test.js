const cds = require('../../test/cds')
const bookshop = cds.utils.path.resolve(__dirname, '../../test/bookshop')

describe('when a local DUMMY table exists and the renderer uses SYS.DUMMY', () => {
  const { expect } = cds.test(bookshop)
  let CQN2SQL

  beforeEach(async () => {
    CQN2SQL = cds.db.class.CQN2SQL
    cds.db.class.CQN2SQL = class extends CQN2SQL {
      from_dummy() {
        return ' FROM SYS.DUMMY'
      }
    }

    await cds.run('CREATE TABLE DUMMY (DUMMY NVARCHAR(1))')
  })

  afterEach(async () => {
    cds.db.class.CQN2SQL = CQN2SQL

    await DELETE.from('sap.capire.bookshop.Books').where({ ID: 99999 })
    await cds.run('DROP TABLE DUMMY')
  })

  test('should resolve unqualified DUMMY to the empty local table', async () => {
    const [{ count }] = await cds.run('SELECT COUNT(*) AS "count" FROM DUMMY')
    expect(count).to.eq(0)
  })

  test('should insert a record through the overridden dummy source', async () => {
    await INSERT.into('sap.capire.bookshop.Books').entries([{ ID: 99999, title: 'Inserted with SYS.DUMMY' }])

    const result = await SELECT.from('sap.capire.bookshop.Books').where({ ID: 99999 })
    expect(result).to.have.length(1)
    expect(result[0].title).to.eq('Inserted with SYS.DUMMY')
  })

  test('should upsert and update a record through the overridden dummy source', async () => {
    await UPSERT.into('sap.capire.bookshop.Books').entries([{ ID: 99999, title: 'Upserted with SYS.DUMMY' }])

    const inserted = await SELECT.from('sap.capire.bookshop.Books').where({ ID: 99999 })
    expect(inserted).to.have.length(1)
    expect(inserted[0].title).to.eq('Upserted with SYS.DUMMY')

    await UPSERT.into('sap.capire.bookshop.Books').entries([{ ID: 99999, title: 'Updated with SYS.DUMMY' }])

    const updated = await SELECT.from('sap.capire.bookshop.Books').where({ ID: 99999 })
    expect(updated).to.have.length(1)
    expect(updated[0].title).to.eq('Updated with SYS.DUMMY')
  })
})
