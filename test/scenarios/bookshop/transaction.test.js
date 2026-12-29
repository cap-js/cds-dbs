const { mock } = require('node:test')
const cds = require('../../cds.js')
const bookshop = cds.utils.path.resolve(__dirname, '../../bookshop')

describe('when a parallel draft query fails during database connection acquisition', () => {
  const { GET, expect } = cds.test(bookshop)

  test('should reject the waiting database query and release its connection without starting a transaction', async () => {
    const db = await cds.connect.to('db')
    const acquisitionStarted = Promise.withResolvers()
    const allowAcquisition = Promise.withResolvers()
    const acquire = db.acquire
    let tx

    const acquisition = mock.method(db, 'acquire', async function () {
      tx = this
      acquisitionStarted.resolve()
      await allowAcquisition.promise
      return acquire.call(this)
    })

    const run = mock.method(db, 'run')
    const send = mock.method(db, 'send')
    const release = mock.method(db, 'release')
    const request = GET(
      '/odata/v4/draft/DraftEnabledBooks?$apply=concat(filter(IsActiveEntity eq false)/groupby((ID)),filter(IsActiveEntity eq false and ID gt 0))',
      { validateStatus: status => status === 400 }
    ).then(
      response => ({ response }),
      error => ({ error })
    )
    let databaseQueries = []

    try {
      await acquisitionStarted.promise
      databaseQueries = run.mock.calls
        .filter(call => call.arguments[0]?.SELECT)
        .map(call => call.result)

      expect(databaseQueries).not.to.be.empty

      const { response, error } = await request
      if (error) throw error

      expect(response.status).to.equal(400)
      expect(response.data.error.message).to.equal('$groupby is not supported for drafts')
      expect(tx.context.tx._done).to.equal('rolled back')

      allowAcquisition.resolve()
      const outcomes = await Promise.allSettled(databaseQueries)
      const commands = send.mock.calls.map(call => call.arguments[0])

      expect(commands).not.to.include('BEGIN')
      expect(outcomes.every(outcome => outcome.status === 'rejected')).to.equal(true)
      expect(outcomes.every(outcome => outcome.reason.code === 'TRANSACTION_CLOSED')).to.equal(true)
      expect(release.mock.callCount()).to.equal(1)
      expect(tx.dbc).to.equal(undefined)

      const nextResponse = await GET('/odata/v4/draft/DraftEnabledBooks')

      expect(nextResponse.status).to.equal(200)
    } finally {
      allowAcquisition.resolve()
      await request
      await Promise.allSettled(databaseQueries)
      if (tx?.dbc) await tx.destroy()

      acquisition.mock.restore()
      run.mock.restore()
      send.mock.restore()
      release.mock.restore()
    }
  })
})
