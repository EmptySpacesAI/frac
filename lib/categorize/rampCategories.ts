// Ramp's spend category (`sk_category_id`, from the merchant's card-network
// code) → our chart. A hint below the vendor table (makeCategorizer →
// hintCode): it fills in what the table doesn't know rather than overruling
// it. Names as the Ramp sandbox reports them (2026-10-14); the categories
// with no clear home here (Other, General Merchandise, Electronics,
// Groceries, Clubs and memberships…) are left for the categoriser and a person.
export const RAMP_CATEGORY_CODE: Readonly<Record<number, string>> = {
  4: "5500", // Airlines
  5: "5500", // Car Rental
  6: "5500", // Lodging
  7: "5500", // Travel Misc
  8: "5500", // Taxi and Rideshare
  18: "5500", // Fuel and Gas
  28: "5500", // Parking
  19: "5600", // Restaurants
  20: "5600", // Alcohol and Bars
  24: "5600", // Entertainment
  40: "5000", // SaaS / Software
  41: "5100", // Cloud Computing
  3: "5400", // Office
  10: "5400", // Shipping
  12: "5400", // Office supplies and cleaning
  16: "5400", // Books and Newspapers
  44: "5250", // Insurance
  25: "5800", // Professional Services
  27: "5700", // Advertising
  23: "5900", // Fees and Financial institutions
  38: "5850", // Government Services
};

/** Every account the map can file to — how lib/categorize/why.ts recognises its work without the payload. */
export const RAMP_HINT_CODES: ReadonlySet<string> = new Set(Object.values(RAMP_CATEGORY_CODE));
