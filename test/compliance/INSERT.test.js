const cds = require('../cds')
const { text } = require('stream/consumers')
const { PassThrough, Readable } = require('stream')

describe('INSERT', () => {
  const { data, expect } = cds.test(__dirname + '/resources')
  data.autoIsolation(true)

  describe('into', () => {
    test.skip('missing', () => {
      throw new Error('not supported')
    })
  })

  describe('entries', () => {
    test('should apply defaults for fields excluded from projection', async () => {
      const { default: _default } = cds.entities('basic.common')
      const { default: projection } = cds.entities('basic.projection')
      const ID = cds.utils.uuid()
      await INSERT.into(projection).entries({ foo: ID })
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
        await tx.run(INSERT.into(projection).entries({
          foo: ID, createdBy: 'foo', modifiedBy: 'bar', onUpdate: 'foo',
          createdAt: '2000-01-01T00:00:00.000Z', modifiedAt: '2000-01-01T00:00:00.000Z',
        }))
      })
      const res = await SELECT.one.from(managed).where({ ID })
      expect(res).to.containSubset({
        ID, createdBy: 'anonymous', modifiedBy: 'anonymous', onUpdate: null,
        createdAt: timestamp, modifiedAt: timestamp,
      })
    })

    test.each([true, null])('should ignore hidden Boolean input: %s', async bool => {
      // The hidden Boolean must not emit a JSON_TABLE extraction declaration on HANA.
      const { default: _default } = cds.entities('basic.common')
      const { default: projection } = cds.entities('basic.projection')
      const ID = cds.utils.uuid()
      await INSERT.into(projection).entries({ foo: ID, string: 'bar', bool })
      const res = await SELECT.one.from(_default).where({ ID })
      expect(res).to.containSubset({ ID, string: 'bar', bool: false })
    })

    let genCount = 0
    const gen = function* () {
      for (var i = 0; i < 100; i++)
        yield { uuid: cds.utils.uuid() }
      genCount += i
    }

    test('array', async () => {
      const { uuid } = cds.entities('basic.literals')

      await INSERT([...gen()]).into(uuid)

      const result = await SELECT.from(uuid)
      expect(result.length).to.eq(genCount)
    })

    test('iterator', async () => {
      const { uuid } = cds.entities('basic.literals')

      await INSERT(gen()).into(uuid)

      const result = await SELECT.from(uuid)
      expect(result.length).to.eq(genCount)
    })

    test('Readable (Object Mode)', async () => {
      const { uuid } = cds.entities('basic.literals')

      await INSERT(Readable.from(gen())).into(uuid)

      const result = await SELECT.from(uuid)
      expect(result.length).to.eq(genCount)
    })

    test('Readable (Raw Mode)', async () => {
      const { uuid } = cds.entities('basic.literals')

      const raw = function* (src) {
        yield '['
        let sep = ''
        for (const obj of src) {
          yield sep
          yield JSON.stringify(obj)
          sep = ','
        }
        yield ']'
      }

      await INSERT(Readable.from(raw(gen()), { objectMode: false })).into(uuid)

      const result = await SELECT.from(uuid)
      expect(result.length).to.eq(genCount)
    })

    // Example on how to implement a tar upload to database upload endpoint
    test.skip('file stream', async () => {
      const tar = cds.utils.tar
      const { binaries } = cds.entities('basic.literals')

      const pass = new PassThrough()              // Required as tar.c().to() is not allowed
      tar.c(__dirname).to(pass)                   // Create tar stream from file system
      const [a, b] = Readable.toWeb(pass).tee()   // Split tar stream into two parrallel streams
      const t = tar.t(Readable.from(a), '-v')     // Extract tar file paths and sizes
      const x = tar.x(Readable.from(b), '-O').to() // Extract tar file contents to stdout

      // Combine both meta and data streams back into an object entries stream
      const gen = async function* () {
        const data = x.stdout[Symbol.asyncIterator]()
        for await (const chunk of t.stdout) {
          const lines = `${chunk}`.split('\n')
          for (const line of lines) {
            if (!line) continue // Skip empty lines
            const split = / (\d*) \d{4}-\d{2}-\d{2} \d{2}:\d{2} (.*)/.exec(line)
            // TODO: merge left over lines into next chunk
            const [, bytes, path] = split

            if (bytes === '0') continue           // folders don't have bytes sizes
            yield {
              binary: Buffer.from(path),          // Store file path into binary column
              largebinary:                        // Store file contents inside largebinary column
                Readable.from(
                  (async function* (bytes) {
                    bytes = Number.parseInt(bytes)
                    while (bytes) {               // Chunk file content stream into individual file streams
                      const { done, value } = await data.next()
                      if (done) break
                      if (value.length < bytes) {
                        bytes -= value.bytes
                        yield value
                      } else {
                        const ret = value.subarray(0, bytes)
                        bytes -= ret.length
                        x.stdout.unshift(value.subarray(bytes))
                        yield ret
                      }
                    }
                  })(bytes),
                  { objectMode: false }
                )
            }
          }
        }
      }

      await INSERT(Readable.from(gen())).into(binaries)
      const files = await SELECT`binary as path, largebinary as content`.from(binaries)
      for (const file of files) {
        file.path = file.path + ''
        file.content = await text(file.content)
      }
    })

    test('smart quoting', async () => {
      const { Order } = cds.entities('complex.keywords')
      const data = {
        ID: 1,
        alter: [
          {
            ID: 42,
            number: null,
            order_ID: 1,
          },
          {
            ID: 43,
            number: null,
            order_ID: 1,
          },
        ],
      }
      await INSERT(data).into(Order)
      const select = await cds.run(cds.ql`SELECT from ${Order} { ID, alter { * } } where exists alter`)
      expect(select[0]).to.deep.eql(data)
    })
  })

  describe('columns', () => {
    describe('values', () => {
      test.skip('missing', () => {
        throw new Error('not supported')
      })
    })

    describe('rows', () => {
      test.skip('missing', () => {
        throw new Error('not supported')
      })
    })
  })

  describe('from', () => {
    test('should apply managed values for fields excluded from projection when writing from SELECT', async () => {
      const { managed } = cds.entities('basic.common')
      const { managed: projection } = cds.entities('basic.projection')
      const sourceID = cds.utils.uuid(), ID = cds.utils.uuid()
      let timestamp
      await INSERT.into(managed).entries({ ID: sourceID, createdBy: 'foo', modifiedBy: 'bar', onUpdate: 'foo' })

      await cds.tx(async tx => {
        timestamp = tx.context.timestamp.toISOString()
        await tx.run(INSERT.into(projection).columns('foo').from(
          SELECT.from(managed).columns({ val: ID, as: 'foo' }).where({ ID: sourceID }),
        ))
      })

      const res = await SELECT.one.from(managed).where({ ID })
      expect(res).to.containSubset({
        ID, createdBy: 'anonymous', modifiedBy: 'anonymous', onUpdate: null,
        createdAt: timestamp, modifiedAt: timestamp,
      })
    })

    test('should preserve explicit null from SELECT for a defaulted field', async () => {
      const { default: _default } = cds.entities('basic.common')
      const sourceID = cds.utils.uuid(), ID = cds.utils.uuid()
      await INSERT.into(_default).entries({ ID: sourceID, bool: null })

      await INSERT.into(_default).columns('ID', 'bool').from(
        SELECT.from(_default).columns({ val: ID, as: 'ID' }, 'bool').where({ ID: sourceID }),
      )

      const res = await SELECT.one.from(_default).where({ ID })
      expect(res).to.containSubset({ ID, bool: null })
    })

    test('should preserve explicit null from SELECT for an insert/update-managed field', async () => {
      const { managed } = cds.entities('basic.common')
      const sourceID = cds.utils.uuid(), ID = cds.utils.uuid()
      await INSERT.into(managed).entries({ ID: sourceID, modifiedBy: null })

      await INSERT.into(managed).from(
        SELECT.from(managed).columns({ val: ID, as: 'ID' }, 'modifiedBy').where({ ID: sourceID }),
      )

      const res = await SELECT.one.from(managed).where({ ID })
      expect(res).to.containSubset({ ID, modifiedBy: null })
    })

    test('should apply defaults for fields excluded from projection when writing from SELECT', async () => {
      const { default: _default } = cds.entities('basic.common')
      const { default: projection } = cds.entities('basic.projection')
      const sourceID = cds.utils.uuid(), ID = cds.utils.uuid()
      await INSERT.into(_default).entries({ ID: sourceID, string: 'bar', bool: true, integer32: 42 })

      await INSERT.into(projection).from(
        SELECT.from(_default).columns({ val: ID, as: 'foo' }, 'string').where({ ID: sourceID }),
      )

      const res = await SELECT.one.from(_default).where({ ID })
      expect(res).to.containSubset({ ID, string: 'bar', bool: false, integer32: 10 })
    })

    test('transform', async () => {
      const { cuid, keys } = cds.entities('basic.common')
      // fill other table first
      await cds.run(INSERT([
        { id: 1 },
        { id: 1, default: 'overwritten' },
      ]).into(keys))
      await INSERT.into(cuid)
        .columns(['ID'])
        .from(cds.ql`SELECT id || '-' || default as ID FROM ${keys} WHERE id = ${1}`)
      const select = await SELECT.from(cuid).orderBy('ID')
      expect(select).deep.eq([
        { ID: '1-defaulted' },
        { ID: '1-overwritten' },
      ])
    })

    test('smart quoting', async () => {
      const { Alter, ASC } = cds.entities('complex.keywords')
      // fill other table first
      await cds.run(INSERT({ ID: 1, alias: 42 }).into(ASC))
      await INSERT.into(Alter)
        .columns(['ID', 'number'])
        .from(
          SELECT.from(ASC)
            .columns(['ID', 'alias'])
            .where({ ref: ['alias'] }, '=', { val: 42 }),
        )
      const select = await SELECT.from(Alter).where('number = 42')
      expect(select[0]).to.eql({ ID: 1, number: 42, order_ID: null })
    })

    test('defaults', async () => {
      const { cuid, keys, default: _default } = cds.entities('basic.common')

      // fill other table first
      const ID = '1234'
      await cds.run(INSERT([{ ID }]).into(cuid))
      await INSERT.into(keys).from(cds.ql`SELECT cast(ID as Integer) as id FROM ${cuid} WHERE ID = ${ID}`)
      await INSERT.into(keys).from(cds.ql`SELECT cast(ID as Integer) as id, 'overwritten' as default FROM ${cuid} WHERE ID = ${ID}`)

      // default key column
      const select = await SELECT.from(keys).where`id = ${ID}`.orderBy('default')
      expect(select).deep.eq([
        { id: 1234, default: 'defaulted', data: null },
        { id: 1234, default: 'overwritten', data: null },
      ])

      // default column
      await INSERT.into(_default).from(cds.ql`SELECT ID FROM ${cuid} WHERE ID = ${ID}`)
      const defaultInsert = await SELECT.from(_default).where`ID = ${ID}`
      expect(defaultInsert).deep.eq([{
        ID,
        uuidDflt: '00000000-0000-0000-4000-000000000000',
        bool: false,
        integer8: 8,
        integer16: 9,
        integer32: 10,
        integer64: '11',
        double: 1.1,
        float: '1.1',
        decimal: '1.1111',
        string: 'default',
        char: 'd',
        short: 'default',
        medium: 'default',
        large: 'default',
        date: '1970-01-01',
        date_lit: '2021-05-05',
        time: '01:02:03',
        dateTime: '1970-01-01T01:02:03Z',
        timestamp: '1970-01-01T01:02:03.123Z',
      }])
    })
  })

  test('InsertResult for INSERT.entries', async () => {
    const insertResult = await cds.db.run(INSERT.into('complex.associations.Books').entries({ ID: 5 }))
    expect(insertResult == 1).to.be.eq(true) // lose comparison as otherwise .valueOf is not invoked
    expect(insertResult.affected).to.be.eq(1)
    expect([...insertResult]).to.be.deep.eq([{ID: 5}]) // spread operator can determine the keys from payload
  })

  test('InsertResult supports index access, length, and array methods before iteration', async () => {
    const insertResult = await cds.db.run(
      INSERT.into('complex.associations.Books').entries({ ID: 101 }, { ID: 102 }),
    )
    expect(insertResult.affected).to.be.eq(2)
    expect(insertResult.length).to.be.eq(2)
    expect(insertResult[0]).to.be.deep.eq({ ID: 101 })
    expect(insertResult[1]).to.be.deep.eq({ ID: 102 })
    expect([...insertResult.map(r => r.ID)]).to.be.deep.eq([101, 102])
    expect(insertResult.find(r => r.ID === 102)).to.be.deep.eq({ ID: 102 })
    expect(JSON.parse(JSON.stringify(insertResult))).to.be.deep.eq([{ ID: 101 }, { ID: 102 }])
  })

  test('InsertResult for INSERT.values', async () => {
    const insertResult = await cds.db.run(INSERT.into('complex.associations.Books').columns('ID').values([6]))
    expect(insertResult == 1).to.be.eq(true) // lose comparison as otherwise .valueOf is not invoked
    expect(insertResult.affected).to.be.eq(1)
    expect([...insertResult]).to.be.deep.eq([{ID: 6}]) // spread operator can determine the keys from payload
  })


  test('InsertResult for INSERT.rows', async () => {
    const insertResult = await cds.db.run(INSERT.into('complex.associations.Books').columns('ID').rows([[7],[8]]))
    expect(insertResult == 2).to.be.eq(true) // lose comparison as otherwise .valueOf is not invoked
    expect(insertResult.affected).to.be.eq(2)
    expect([...insertResult]).to.be.deep.eq([{ID: 7},{ID: 8}]) // spread operator can determine the keys from payload
  })

  test('InsertResult for INSERT.from', async () => {
    const insertResult = await cds.db.run(
      INSERT.into('complex.associations.Books').columns('ID').from(
        SELECT.from('complex.associations.Authors').columns`ID + 4711 as ID`))
    expect(insertResult == 3).to.be.eq(true) // lose comparison as otherwise .valueOf is not invoked
    expect(insertResult.affected).to.be.eq(3)
    expect(() => [...insertResult]).to.not.throw // spreadable, but content not yet defined
  })

  test.each(['Keyless', 'VirtualKey'])('InsertResult edge case: %s entity', async (entity) => {
    let insertResult = await cds.run(INSERT({ name: 'Foo' }).into(`edge.${entity}`))
    expect(insertResult == 1).to.be.eq(true) // lose comparison as otherwise .valueOf is not invoked
    expect(insertResult.affected).to.be.eq(1)
    expect(() => [...insertResult]).to.not.throw // spreadable, but content not yet defined

    const entries = Array(10).fill().map((_, idx) => ({ name: `Foo${idx+1}` }))
    insertResult = await cds.run(INSERT(entries).into(`edge.${entity}`))
    expect(insertResult == 10).to.be.eq(true) // lose comparison as otherwise .valueOf is not invoked
    expect(insertResult.affected).to.be.eq(10)
    expect(() => [...insertResult]).to.not.throw // spreadable, but content not yet defined
  })

  test('default $now adds current tx timestamp in correct format', async () => {
    await cds.tx(async tx => {
      // the statements are run explicitly in sequential order to ensure current_timestamp would create different timestamps
      await tx.run(INSERT.into('basic.common.dollar_now_default').entries({ id: 5 }))
      await tx.run(INSERT.into('basic.common.dollar_now_default').entries({ id: 6 }))
    })

    const result = await SELECT.from('basic.common.dollar_now_default')

    expect(result.length).to.eq(2)
    expect(result[0].date).to.match(/^\d{4}-\d{2}-\d{2}$/)
    expect(result[0].date).to.eq(result[1].date)
    expect(result[0].time).to.match(/^\d{2}:\d{2}:\d{2}$/)
    expect(result[0].time).to.eq(result[1].time)
    expect(result[0].dateTime).to.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
    expect(result[0].dateTime).to.eq(result[1].dateTime)
    expect(result[0].timestamp).to.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
    expect(result[0].timestamp).to.eq(result[1].timestamp)
  })
})
