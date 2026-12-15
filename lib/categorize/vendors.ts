// Who a SaaS startup pays, and where it goes on a P&L an investor reads.
//
// Every customer is a Delaware C-corp selling software, so their spend is
// unusually alike: the same clouds, the same dev tools, the same payroll
// providers, the same Delaware fees. That is what makes a table like this
// cover most of a month with no model involved — a general-SMB product could
// never enumerate its customers' vendors.
//
// Phrases are matched as whole words against the normalised description
// (lib/categorize/normalize.ts); the longest match wins, so "amazon web
// services" beats "amazon" and "uber eats" beats "uber" wherever they sit. A
// phrase must be distinctive enough to be safe on any bank feed — a plain word
// that could be part of an unrelated name does not belong here.
//
// Where a vendor is genuinely ambiguous (Anthropic: the API or a Claude seat?)
// pick the reading a SaaS startup is likelier to mean; a workspace's learned
// rules override this table, so one correction settles it for that company.

/**
 * `unless`: words that, anywhere in the description, keep this rule from
 * matching — "invoice" is a customer paying, "refund … invoice" is not.
 * `alone`: a vendor whose name is a plain word ("Linear", "Apollo") matches
 * only when the name is the whole description — the way a card feed that
 * cleans the merchant writes it. Anywhere else it is Apollo Pharmacy, a
 * granola bar, a sushi bar's wasabi: the phrases then need the vendor's own
 * qualifier ("apollo io", "linear app").
 */
export type VendorRule = { phrases: string[]; code: string; unless?: string[]; alone?: string[] };

export const VENDORS: VendorRule[] = [
  // ── 5100 Cloud Infrastructure: what it costs to run the product ──────────
  {
    code: "5100",
    phrases: [
      "amazon web services", "aws emea", "aws", "amzn web", "vercel", "cloudflare",
      "fly io", "heroku", "render com", "digitalocean", "digital ocean", "hetzner",
      "google cloud", "gcp", "microsoft azure", "azure", "supabase", "neon tech", "neon inc",
      "planetscale", "railway app", "railway corp", "railway corporation", "netlify", "upstash",
      "mongodb", "redis labs", "redis inc", "cockroach", "linode", "akamai", "fastly", "bunny net",
      "backblaze", "wasabi tech", "wasabi technologies",
      "cloudinary", "imgix", "mux", "scaleway", "ovh", "modal labs", "modal com", "runpod",
      "lambda labs", "coreweave", "replicate", "together ai", "groq", "fireworks ai",
      "openai", "anthropic", "openrouter", "deepinfra", "alibaba cloud", "elevenlabs", "deepgram",
      "assemblyai", "mistral", "cohere", "voyage ai", "pinecone", "weaviate", "qdrant",
      "twilio", "sendgrid", "resend", "postmark", "mailgun", "algolia", "typesense",
      "ngrok", "langsmith", "langchain", "browserbase", "apify", "firecrawl", "temporal io",
      "temporal tech", "temporal technologies",
      "inngest", "trigger dev", "pusher", "ably", "segment io", "datadog", "sentry",
      "grafana", "new relic", "newrelic", "better stack", "betterstack", "honeycomb",
      "axiom", "logtail", "pagerduty", "uptimerobot", "checkly", "netcup", "clerk dev",
      "clerk com", "auth0", "workos", "stytch", "plaid", "merge dev", "nango", "unstructured",
    ],
    alone: ["railway", "wasabi", "temporal"],
  },

  // ── 5000 Software & SaaS: the tools the team works in ────────────────────
  {
    code: "5000",
    phrases: [
      "github", "gitlab", "bitbucket", "notion", "linear app", "linear orbit", "atlassian", "jira",
      "figma", "slack", "zoom", "google workspace", "google gsuite", "gsuite", "googleplex",
      "microsoft 365", "office 365", "1password", "lastpass", "bitwarden", "loom",
      "dropbox", "box com", "docsend", "cursor", "jetbrains", "chatgpt", "claude", "claude ai",
      "perplexity", "grammarly", "calendly", "cal com", "typeform", "tally so", "airtable",
      "coda io", "miro", "whimsical", "lucidchart", "retool", "zapier", "make com",
      "n8n", "postman", "docker", "expo dev", "expo io", "apple developer", "google play", "namecheap",
      "godaddy", "porkbun", "proton", "fastmail", "superhuman", "front app", "intercom",
      "zendesk", "crisp chat", "crisp im", "attio", "folk app", "granola ai", "granola so", "granola inc",
      "otter ai", "fireflies", "fathom",
      "posthog", "mixpanel", "amplitude", "hotjar", "fullstory", "logrocket",
      "framer", "webflow", "wix", "squarespace", "dribbble", "adobe", "sketch",
      "spline", "lottie", "iconscout", "flaticon", "envato", "canva", "descript",
      "riverside", "screen studio", "cleanshot", "raycast", "setapp", "warp dev",
      "tailscale", "expensify", "google one", "icloud", "apple com bill", "bolt new",
      "chronicle hq", "rizon", "gojiberry", "polar sh", "a saily", "saily", "openphone",
      "dialpad", "ringcentral", "aircall",
    ],
    alone: ["linear", "granola"],
  },

  // ── 5750 Sales & Outbound ─────────────────────────────────────────────────
  {
    code: "5750",
    phrases: [
      "apollo io", "clay com", "clay labs", "clay run", "smartlead", "instantly", "lemlist", "dripify", "zapmail",
      "contactout", "lusha", "zoominfo", "phantombuster", "la growth machine",
      "dealforce", "gong", "outreach io", "salesloft", "hubspot", "pipedrive", "close com",
      "salesforce", "lavender", "warmly", "common room", "seamless ai", "rocketreach",
      "hunter io", "snov io", "mailreach", "warmup inbox", "waalaxy", "expandi",
    ],
    alone: ["apollo"],
  },

  // ── 5700 Marketing & Advertising ──────────────────────────────────────────
  {
    code: "5700",
    phrases: [
      "google ads", "googleads", "meta ads", "facebook ads", "facebk", "fb ads",
      "linkedin ads", "linkedin premium", "linkedin sales", "twitter ads", "x ads",
      "x corp", "tiktok ads", "reddit ads", "product hunt", "producthunt", "mailchimp",
      "beehiiv", "substack", "convertkit", "kit com", "buffer", "hootsuite", "semrush",
      "ahrefs", "moz com", "eventbrite", "lu ma", "luma events", "money20 20", "money 2020",
      "techcrunch", "web summit", "saastr", "sponsorship", "g2 com", "capterra",
      "clutch co", "appsumo", "taplio", "hypefury", "tweet hunter",
    ],
  },

  // ── 5200 Payroll ──────────────────────────────────────────────────────────
  {
    code: "5200",
    phrases: [
      "gusto", "rippling", "justworks", "trinet", "adp", "paychex", "deel payroll", "deel eor",
      "remote com", "oyster hr", "papaya global", "zenefits", "warp", "pave com", "payroll",
    ],
  },

  // ── 5300 Contractors ──────────────────────────────────────────────────────
  // Deel, for a YC-stage company, is mostly contractors abroad; its payroll
  // and EOR products say so in the description (above).
  { code: "5300", phrases: ["upwork", "fiverr", "toptal", "contra com", "braintrust", "deel"] },

  // ── 5250 Insurance ────────────────────────────────────────────────────────
  { code: "5250", phrases: ["insurance", "embroker", "vouch", "hiscox", "coalition inc", "corvus"] },

  // ── 5800 Professional Fees ────────────────────────────────────────────────
  {
    code: "5800",
    phrases: [
      "clerky", "stripe atlas", "firstbase", "doola", "legalzoom", "cooley", "gunderson",
      "wilson sonsini", "orrick", "fenwick", "goodwin", "latham", "law office", "law offices",
      "law firm", "law group", "law", "legal",
      "attorney", "cpa", "accountant", "accounting", "bookkeeping", "pilot com", "bench accounting", "bench co",
      "fondo", "kruze", "carta", "pulley", "ledgy", "angellist", "sprinto", "vanta",
      "drata", "secureframe", "tri atom",
      "assurance", "consulting", "advisory", "expressextension", "taxfyle", "1800accountant",
    ],
  },

  // ── 5850 Taxes & Government Fees ──────────────────────────────────────────
  {
    code: "5850",
    phrases: [
      "state of delaware", "delaware secretary", "delaware franchise", "division of corporations",
      "franchise tax", "irs", "usatax",
      "us treasury", "internal revenue", "secretary of state", "dept of revenue",
      "department of revenue", "franchise tax board", "registered agent",
      "harvard business services", "incorp services", "northwest registered",
      "corporation service company", "uspto", "fincen", "tax payment", "state tax",
    ],
    // A T-bill bought from the Treasury is cash moved into a security, not
    // a tax (R-L53): left for a person, who points it at the right asset.
    unless: ["treasury direct", "treasurydirect", "t bill", "tbill", "treasury bill", "treasury bills"],
  },

  // ── 5500 Travel ───────────────────────────────────────────────────────────
  {
    code: "5500",
    phrases: [
      "uber", "lyft", "bolt", "bolteu", "careem", "grab", "delta air", "delta airlines",
      "delta air lines", "united airlines",
      "united air", "american airlines", "american air", "southwest", "jetblue",
      "alaska air", "british airways", "lufthansa", "emirates", "qatar airways", "saudia",
      "turkish airlines", "air france", "klm", "ryanair", "easyjet", "wizz air", "etihad",
      "flydubai", "airbnb", "vrbo", "booking com", "agoda", "expedia", "hotels com",
      "marriott", "hilton", "hyatt", "ihg", "hotel", "amtrak", "trainline", "eurostar",
      "hertz", "avis", "enterprise rent", "sixt", "turo", "parking", "airport", "airlines",
      "airways",
    ],
  },

  // ── 5600 Meals & Entertainment ────────────────────────────────────────────
  {
    code: "5600",
    phrases: [
      "doordash", "uber eats", "ubereats", "grubhub", "postmates", "deliveroo", "caviar",
      "sweetgreen", "chipotle", "starbucks", "blue bottle", "restaurant", "cafe", "coffee",
      "pizza", "sushi", "deli", "bakery", "bistro", "grill", "kitchen", "eatery",
    ],
  },

  // ── 5400 Office & Supplies ────────────────────────────────────────────────
  {
    code: "5400",
    phrases: [
      "wework", "regus", "industrious", "staples", "office depot", "amazon", "amzn",
      "best buy", "apple store", "b h photo", "tello", "mint mobile", "verizon", "at t", "t mobile",
      "google fi", "xfinity", "comcast", "usestable", "earth class mail", "ipostal",
      "anytime mailbox", "usps", "fedex", "ups", "dhl", "office", "supplies", "ikea",
    ],
    alone: ["stable"],
  },

  // ── 5900 Bank & Card Fees ─────────────────────────────────────────────────
  {
    code: "5900",
    phrases: [
      // Not "transferwise": a bank row naming it is money sent to the
      // company's own Wise, or a contractor paid by Wise debit — never the
      // fee alone (R-M21). Wise's own fee says "wise fee" or "fee".
      "wire fee", "wise fee", "brex fee", "mercury fee", "paypal fee",
      "foreign transaction fee", "monthly fee", "service charge", "chargeback",
      // Not "atm": a cash withdrawal is spent on something, which a person says (6900).
      "mastercard easy savings", "fee", "interest charge", "bank details acquisition",
    ],
  },
];

// Money in. Anything not listed is "we don't know yet", never "revenue".
export const INFLOW_VENDORS: VendorRule[] = [
  // 4000 Subscription Revenue: payment processors paying out what customers
  // paid, and customers paying an invoice. Never when the text says it is
  // something else: a refund, a loan (Stripe Capital), money raised — revenue
  // inflated by a SAFE wire ("SAFE INV ACME VENTURES") is the worst place for
  // an error in a startup's books (sweep S13). Not bare "inv", which is as
  // often "investment".
  {
    code: "4000",
    phrases: [
      "stripe", "paddle", "lemon squeezy", "lemonsqueezy", "gumroad", "chargebee",
      "recurly", "polar sh", "paypal", "braintree", "adyen", "checkout com", "invoice",
    ],
    unless: [
      "refund", "refunded", "reversal", "reversed", "return", "returned", "chargeback", "capital", "loan",
      "advance", "financing", "safe", "investment", "investor", "invest", "redemption", "principal", "grant",
    ],
  },
  // 4100 Card Rewards & Cashback
  {
    code: "4100",
    phrases: ["cashback", "cash back", "rewards", "reward", "rebate", "points redemption"],
  },
  // 4900 Other Income. Not "refund": a vendor refund arriving on a bank feed
  // reverses an expense, and 4990 leaves it for a person to point back there
  // rather than quietly counting it as income (M24).
  // Not "treasury": money coming back from a treasury account or T-bills is the
  // company's own principal, not income (S12); a person points it at the right
  // account and it is learned.
  { code: "4900", phrases: ["interest", "yield", "dividend"] },
];
