// Mercury's merchant category (`mercuryCategory`, "Merchant Type" in its
// dashboard, from the card network) → our chart. A hint below the vendor
// table, as Ramp's spend category is (lib/categorize/rampCategories.ts): it
// fills in what the table doesn't know rather than overruling it. Names as
// Mercury's OpenAPI enum spells them (docs, 2026-10-18); the categories with
// no clear home here (Other, Electronics, Grocery, Memberships, Utilities…)
// are left for the categoriser and a person.
export const MERCURY_CATEGORY_CODE: Readonly<Record<string, string>> = {
  Advertising: "5700",
  Conferences: "5700",
  Airlines: "5500",
  CarRental: "5500",
  FuelAndGas: "5500",
  GroundTransportation: "5500",
  Lodging: "5500",
  OtherTravel: "5500",
  Parking: "5500",
  RideshareAndTaxis: "5500",
  AlcoholAndBars: "5600",
  Entertainment: "5600",
  FoodDelivery: "5600",
  Restaurants: "5600",
  BooksAndNewspaper: "5400",
  OfficeSupplies: "5400",
  Shipping: "5400",
  Software: "5000",
  Insurance: "5250",
  Legal: "5800",
  ProfessionalServices: "5800",
  Fees: "5900",
  GovernmentServices: "5850",
  Taxes: "5850",
};
