const cds = require ('@sap/cds')

class TravelService extends cds.ApplicationService {

  async init() {
    await this.service_integration()
    this.generate_primary_keys()
    this.deduct_discounts()
    this.update_totals()
    this.status_flows()
    this.data_export()
    return super.init()
  }


  /**
   * Integrates with the XFlights service to keep Flights data in sync on both sides.
   */
  async service_integration() {

    const s4 = await cds.connect.to ('sap.capire.s4.business-partner')
    const xflights = await cds.connect.to ('sap.capire.flights.FlightsService')
    const yfligths = cds.outboxed (xflights)
    const { Flights, Travels, Customers } = this.entities
    const { Bookings } = cds.entities ('sap.capire.travels')

    // Delegate value help requests on Customers to S4 Business Partner service
    this.on ('READ', Customers, req =>  s4.run (req.query))

    // Inform XFlights about new bookings, so it can update occupied seats
    this.after ('SAVE', Travels, (_, req) => {
      const { Bookings=[] } = req.data
      return Promise.all (Bookings.map (booking => {
        let { Flight_ID: flight, Flight_date: date, Travel_ID, Pos } = booking
        // Transport Travel_ID, Pos to callback via headers
        return yfligths.send ('reserveSeats', { flight, date, seats:[1] }, { Travel_ID, Pos })
      }))
    })

    // Set booking status in callback of outboxed reserveSeats event
    xflights.after('reserveSeats/#succeeded', async function(_, req) {
      const { Travel_ID, Pos } = req.headers
      await UPDATE(Bookings, { Travel_ID, Pos }).set({ Status_code: 'C' })
    })
    xflights.after('reserveSeats/#failed', async function(err, req) {
      const { Travel_ID, Pos } = req.headers
      await UPDATE(Bookings, { Travel_ID, Pos }).set({ Status_code: 'F' })
    })

    // Update local Flights data whenever occupied seats change in XFlights
    if (Flights['@cds.persistence.table']) xflights.on ('FlightsUpdated', async function(msg) {
      const { flight:ID, date } = msg.data
      const { free_seats } = await xflights.read `free_seats` .from (Flights, { ID, date })
      await UPDATE(Flights, { ID, date }).with({ free_seats })
    })
  }


  /**
   * Generate primary keys for new Travels and Bookings.
   */
  generate_primary_keys() {

    const { Travels, Bookings } = this.entities

    const generateTravelId = async () => {
      let [active, draft] = await Promise.all([
        SELECT.one `max(ID) as maxID` .from (Travels),
        SELECT.one `max(ID) as maxID` .from (Travels.drafts)
      ])
      return Math.max (draft?.maxID, active?.maxID) + 1
    }

    this.before ('CREATE', Travels,    async req => req.data.ID ??= await generateTravelId())
    this.before ('NEW', Travels.drafts, async req => req.data.ID ??= await generateTravelId())
    this.before ('NEW', Bookings.drafts, async req => { // NEW Bookings are per draft, so no concurrency issues
      let { maxPos } = await SELECT.one `max(Pos) as maxPos` .from (Bookings.drafts) .where (req.data)
      req.data.Pos = maxPos+1
    })
  }


  /**
   * Deduct discounts from Travels' BookingFee and TotalPrice.
   */
  deduct_discounts() {

    const { Open } = this.StatusCodes
    const { Travels } = this.entities
    const { deductDiscount } = Travels.actions

    this.on (deductDiscount, async req => {
      let discount = req.data.percent / 100
      let succeeded = await UPDATE (req.subject)
        .set `BookingFee = round (BookingFee - BookingFee * ${discount}, 3)`
        .set `TotalPrice = round (TotalPrice - BookingFee * ${discount}, 3)`
        .where `BookingFee is not null` // only travels with specified booking fee
        .where `Status.code = ${Open}` // only open travels => implicit constraints check
      if (!succeeded) return failed (req)
    })

    async function failed (req) { // find out what caused the failure...
      let { ID, status, fee } = await cds.ql`SELECT one ${req.subject} {
        ID, Status.code as status,
        BookingFee as fee
      }` || {}
      if (!ID) throw req.reject (404, `Travel "${ID}" does not exist; may have been deleted meanwhile.`)
      if (!fee) throw req.reject (404, `No discount possible, "${ID}" does not yet have a booking fee added.`)
      if (status !== Open) throw req.reject (409, `Cannot deduct discount from travel "${ID}" as it is not open.`)
    }
  }


  /**
   * Recalculate Travels' TotalPrice field, whenever...
   *
   * - its BookingFee is modified,
   * - a nested Booking is deleted or its FlightPrice is modified,
   * - a nested Supplement is deleted or its Price is modified.
   *
   * Implemented via direct SQL UPDATE for efficiency.
   */
  update_totals() {

    const { Travels, Bookings, 'Bookings.Supplements': Supplements } = this.entities

    this.on ('PATCH',  Travels.drafts,     (..._) => update_totals (..._, 'BookingFee', 'GoGreen'))
    this.on ('PATCH',  Bookings.drafts,    (..._) => update_totals (..._, 'FlightPrice'))
    this.on ('PATCH',  Supplements.drafts, (..._) => update_totals (..._, 'Price'))
    this.on ('DELETE', Bookings.drafts,    (..._) => update_totals (..._, 'ID'))
    this.on ('DELETE', Supplements.drafts, (..._) => update_totals (..._, 'ID'))

    const db = cds.entities ('sap.capire.travels')
    this.after ('CREATE', Travels, async (_, req) => {
      const { ID } = req.data
      await recalculate_totals (ID, db.Travels, db.Bookings, db.Bookings.elements.Supplements._target)
    })

    async function update_totals (req, next, ...fields) {
      // Exit early if no relevant data changed
      if (!fields.some (field => field in req.data)) return next()
      // First execute the actual update or delete, so we can recalculate totals in the database afterwards
      await next()
      // Run the total price recalculation in the database, using the travel from the request target
      const { ID: TravelID } =
        req.target === Supplements.drafts ? await SELECT.one `up_.Travel.ID as ID` .from (req.subject) :
        req.target === Bookings.drafts ? await SELECT.one `Travel.ID as ID` .from (req.subject) :
        req.target === Travels.drafts ? req.data : cds.error (`No travel found for ${req.subject}`)
      await recalculate_totals (TravelID, Travels.drafts, Bookings.drafts, Supplements.drafts)
    }

    async function recalculate_totals (TravelID, travels, bookings, supplements) {
      await cds.db.run (`UPDATE ${travels} as t SET TotalPrice = coalesce (BookingFee,0)
        + ( SELECT coalesce (sum(FlightPrice),0) from ${bookings} where Travel_ID = t.ID )
        + ( SELECT coalesce (sum(Price),0) from ${supplements} where up__Travel_ID = t.ID )
      WHERE ID = ?`, [TravelID])
    }
  }


  /**
   * Enforce custom constraints on status flows.
   * Should increasingly be automated by generic Status Flows feature.
   */
  status_flows() {

    const { Travels, Bookings } = this.entities
    const { acceptTravel, rejectTravel } = Travels.actions
    const { Open } = this.StatusCodes

    // Prevent adding bookings to non-open travels
    this.before ('NEW', Bookings.drafts, async (req) => {
      let { status } = await SELECT `Status_code as status`.from (Travels.drafts, req.data.Travel_ID)
      if (status !== Open) req.reject (409, `Cannot add new bookings to travels which are not open.`)
    })

    // Prevent accepting or rejecting travels that are locked by existings drafts
    this.before ([ acceptTravel, rejectTravel ], [ Travels, Travels.drafts ], async req => {
      const draft = await SELECT.one (Travels.drafts, req.params[0])
        .columns `DraftAdministrativeData.InProcessByUser as owner`
      if (!draft || draft.owner === req.user.id && req.target.isDraft) return //> ok
      else req.reject (423, `The travel is locked by ${draft.owner}.`)
    })
  }


  /**
   * Export Travels data in CSV and JSON formats.
   */
  data_export() {

    const { Travels, TravelsExport } = this.entities
    const { exportCSV, exportJSON } = this.actions
    const { Readable } = require ('stream')

    this.on (exportCSV, async req => {
      let query = SELECT.localized (TravelsExport.projection) .from (Travels)
      let stream = Readable.from (async function*() {
        yield Object.keys(query.elements).join(';') + '\n'
        for await (const row of query)
          yield Object.values(row).join(';') + '\n'
      }())
      return req.reply (stream, { filename: 'Travels.csv' })
    })

    this.on (exportJSON, async req => {
      let query = SELECT.localized (TravelsExport.projection) .from (Travels)
      let stream = await query.stream()
      return req.reply (stream, { filename: 'Travels.json' })
    })
  }


  /**
   * Derives constants for status codes from enum definitions in CDS.
   */
  get StatusCodes() {
    const { TravelStatus } = this.entities, { code } = TravelStatus.elements
    return super.StatusCodes = Object.fromEntries (Object.entries (code.enum)
      .map (([ k, v ]) => [ k, v.val ])
    )
  }

}

module.exports = { TravelService }
