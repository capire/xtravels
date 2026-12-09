const cds = require('@sap/cds')

module.exports = class TravelAgentService extends cds.ApplicationService {
  async init() {

    const travelService = await cds.connect.to('TravelService')

    /**
     * Handle the "createTravel" action. It calculates the trip's start and end dates
     * based on the flight dates, and then creates the travel via the TravelService.
     */
    this.on('createTravel', async (req) => {
      let { Bookings = [] } = req.data
      let BeginDate = Bookings.at(0)?.Flight_date || today()
      let EndDate   = Bookings.at(-1)?.Flight_date || today()
      const currencies = [...new Set(Bookings.map(b => b.Currency_code).filter(Boolean))]
      if (currencies.length > 1) return req.reject(400, `All bookings must share the same currency, got: ${currencies.join(', ')}`)
      const Currency_code = currencies[0]
      const result = await travelService.create('Travels').entries( {
        Agency_ID: '070666', BeginDate, EndDate,
        ...(Currency_code && { Currency_code }),
        ...req.data,
        Bookings: Bookings.map((b, i) => ({ ...b, Pos: i + 1 }))
      })
      const [{ ID } = {}] = [...result]
      return { ID, BeginDate, EndDate }
    })

    // Call the base class's init() method to complete the service initialization.
    return super.init()
  }
}


/** Helper function to get today's date in YYYY-MM-DD format. */
const today = () => new Date().toISOString().slice(0,10)
