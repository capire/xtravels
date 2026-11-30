const cds = require ('@sap/cds/lib')

cds.test (__dirname+'/..', '--with-mocks')

describe ('TravelAgentService - createTravel', () => {

  let Travels

  before (() => {
    ;({ Travels } = cds.entities ('sap.capire.travels'))
  })

  const createTravel = (data) => {
    const srv = cds.services['sap.capire.travels.TravelAgentService']
    return srv.tx ({ user: new cds.User ('alice') }, tx => tx.send ('createTravel', data))
  }

  it ('should create a travel with correct TotalPrice from flight bookings', async () => {
    const result = await createTravel ({
      Customer_ID: '000001',
      Description: 'Test TotalPrice calculation',
      Bookings: [
        { Flight_ID: 'SW0066', Flight_date: '2027-05-17', FlightPrice: 395, Currency_code: 'USD' },
        { Flight_ID: 'SW0067', Flight_date: '2027-05-27', FlightPrice: 415, Currency_code: 'USD' },
      ]
    })

    expect (result.ID) .to.exist
    expect (result.BeginDate) .to.equal ('2027-05-17')
    expect (result.EndDate) .to.equal ('2027-05-27')

    const travel = await SELECT.one (Travels) .where ({ ID: result.ID })
    expect (travel) .to.exist
    expect (Number(travel.TotalPrice)) .to.equal (395 + 415)
  })

  it ('should sum multiple flight prices into TotalPrice', async () => {
    const result = await createTravel ({
      Customer_ID: '000001',
      Description: 'Test multi-flight TotalPrice',
      Bookings: [
        { Flight_ID: 'SW0066', Flight_date: '2027-05-17', FlightPrice: 100, Currency_code: 'USD' },
        { Flight_ID: 'SW0067', Flight_date: '2027-05-27', FlightPrice: 200, Currency_code: 'USD' },
        { Flight_ID: 'GA0066', Flight_date: '2027-05-20', FlightPrice: 300, Currency_code: 'USD' },
      ]
    })

    const travel = await SELECT.one (Travels) .where ({ ID: result.ID })
    expect (Number(travel.TotalPrice)) .to.equal (100 + 200 + 300)
  })

  it ('should return 0 TotalPrice when flight prices are zero', async () => {
    const result = await createTravel ({
      Customer_ID: '000001',
      Description: 'Test zero TotalPrice',
      Bookings: [
        { Flight_ID: 'SW0066', Flight_date: '2027-05-17', FlightPrice: 0, Currency_code: 'USD' },
      ]
    })

    const travel = await SELECT.one (Travels) .where ({ ID: result.ID })
    expect (Number(travel.TotalPrice)) .to.equal (0)
  })

})
