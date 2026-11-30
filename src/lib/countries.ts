export interface StaticCountry {
  readonly alpha2: string;
  readonly alpha3: string;
  readonly name: string;
  readonly fcdoSlug: string | null;
  readonly region: string;
  readonly currencyCode: string;
  readonly callingCode: string;
  readonly drivingSide: "left" | "right";
}

type RawCountryTuple = readonly [
  alpha2: string,
  alpha3: string,
  name: string,
  fcdoSlug: string | null,
  region: string,
  currencyCode: string,
  callingCode: string,
  drivingSide: "left" | "right",
];

// Verified ISO-3166-1 countries + territories mapped 1:1 to GOV.UK FCDO Content API slugs (null for domestic UK GB).
const RAW_COUNTRIES: readonly RawCountryTuple[] = [
  ["AF", "AFG", "Afghanistan", "afghanistan", "Asia", "AFN", "+93", "right"],
  ["AL", "ALB", "Albania", "albania", "Europe", "ALL", "+355", "right"],
  ["DZ", "DZA", "Algeria", "algeria", "Africa", "DZD", "+213", "right"],
  ["AD", "AND", "Andorra", "andorra", "Europe", "EUR", "+376", "right"],
  ["AO", "AGO", "Angola", "angola", "Africa", "AOA", "+244", "right"],
  ["AI", "AIA", "Anguilla", "anguilla", "Americas", "XCD", "+1-264", "left"],
  ["AG", "ATG", "Antigua and Barbuda", "antigua-and-barbuda", "Americas", "XCD", "+1-268", "left"],
  ["AR", "ARG", "Argentina", "argentina", "Americas", "ARS", "+54", "right"],
  ["AM", "ARM", "Armenia", "armenia", "Asia", "AMD", "+374", "right"],
  ["AW", "ABW", "Aruba", "aruba", "Americas", "AWG", "+297", "right"],
  ["AU", "AUS", "Australia", "australia", "Oceania", "AUD", "+61", "left"],
  ["AT", "AUT", "Austria", "austria", "Europe", "EUR", "+43", "right"],
  ["AZ", "AZE", "Azerbaijan", "azerbaijan", "Asia", "AZN", "+994", "right"],
  ["BS", "BHS", "Bahamas", "bahamas", "Americas", "BSD", "+1-242", "left"],
  ["BH", "BHR", "Bahrain", "bahrain", "Middle East", "BHD", "+973", "right"],
  ["BD", "BGD", "Bangladesh", "bangladesh", "Asia", "BDT", "+880", "left"],
  ["BB", "BRB", "Barbados", "barbados", "Americas", "BBD", "+1-246", "left"],
  ["BY", "BLR", "Belarus", "belarus", "Europe", "BYN", "+375", "right"],
  ["BE", "BEL", "Belgium", "belgium", "Europe", "EUR", "+32", "right"],
  ["BZ", "BLZ", "Belize", "belize", "Americas", "BZD", "+501", "right"],
  ["BJ", "BEN", "Benin", "benin", "Africa", "XOF", "+229", "right"],
  ["BM", "BMU", "Bermuda", "bermuda", "Americas", "BMD", "+1-441", "left"],
  ["BT", "BTN", "Bhutan", "bhutan", "Asia", "BTN", "+975", "left"],
  ["BO", "BOL", "Bolivia", "bolivia", "Americas", "BOB", "+591", "right"],
  ["BA", "BIH", "Bosnia and Herzegovina", "bosnia-and-herzegovina", "Europe", "BAM", "+387", "right"],
  ["BW", "BWA", "Botswana", "botswana", "Africa", "BWP", "+267", "left"],
  ["BR", "BRA", "Brazil", "brazil", "Americas", "BRL", "+55", "right"],
  ["VG", "VGB", "British Virgin Islands", "british-virgin-islands", "Americas", "USD", "+1-284", "left"],
  ["BN", "BRN", "Brunei", "brunei", "Asia", "BND", "+673", "left"],
  ["BG", "BGR", "Bulgaria", "bulgaria", "Europe", "EUR", "+359", "right"],
  ["BF", "BFA", "Burkina Faso", "burkina-faso", "Africa", "XOF", "+226", "right"],
  ["BI", "BDI", "Burundi", "burundi", "Africa", "BIF", "+257", "right"],
  ["KH", "KHM", "Cambodia", "cambodia", "Asia", "KHR", "+855", "right"],
  ["CM", "CMR", "Cameroon", "cameroon", "Africa", "XAF", "+237", "right"],
  ["CA", "CAN", "Canada", "canada", "Americas", "CAD", "+1", "right"],
  ["CV", "CPV", "Cape Verde", "cape-verde", "Africa", "CVE", "+238", "right"],
  ["KY", "CYM", "Cayman Islands", "cayman-islands", "Americas", "KYD", "+1-345", "left"],
  ["CF", "CAF", "Central African Republic", "central-african-republic", "Africa", "XAF", "+236", "right"],
  ["TD", "TCD", "Chad", "chad", "Africa", "XAF", "+235", "right"],
  ["CL", "CHL", "Chile", "chile", "Americas", "CLP", "+56", "right"],
  ["CN", "CHN", "China", "china", "Asia", "CNY", "+86", "right"],
  ["CO", "COL", "Colombia", "colombia", "Americas", "COP", "+57", "right"],
  ["KM", "COM", "Comoros", "comoros", "Africa", "KMF", "+269", "right"],
  ["CG", "COG", "Congo", "congo", "Africa", "XAF", "+242", "right"],
  ["CD", "COD", "Democratic Republic of the Congo", "democratic-republic-of-the-congo", "Africa", "CDF", "+243", "right"],
  ["CR", "CRI", "Costa Rica", "costa-rica", "Americas", "CRC", "+506", "right"],
  ["CI", "CIV", "Cote d'Ivoire", "cote-d-ivoire", "Africa", "XOF", "+225", "right"],
  ["HR", "HRV", "Croatia", "croatia", "Europe", "EUR", "+385", "right"],
  ["CU", "CUB", "Cuba", "cuba", "Americas", "CUP", "+53", "right"],
  ["CW", "CUW", "Curacao", "curacao", "Americas", "XCG", "+599", "right"],
  ["CY", "CYP", "Cyprus", "cyprus", "Europe", "EUR", "+357", "left"],
  ["CZ", "CZE", "Czechia", "czechia", "Europe", "CZK", "+420", "right"],
  ["DK", "DNK", "Denmark", "denmark", "Europe", "DKK", "+45", "right"],
  ["DJ", "DJI", "Djibouti", "djibouti", "Africa", "DJF", "+253", "right"],
  ["DM", "DMA", "Dominica", "dominica", "Americas", "XCD", "+1-767", "left"],
  ["DO", "DOM", "Dominican Republic", "dominican-republic", "Americas", "DOP", "+1-809", "right"],
  ["EC", "ECU", "Ecuador", "ecuador", "Americas", "USD", "+593", "right"],
  ["EG", "EGY", "Egypt", "egypt", "Middle East", "EGP", "+20", "right"],
  ["SV", "SLV", "El Salvador", "el-salvador", "Americas", "USD", "+503", "right"],
  ["GQ", "GNQ", "Equatorial Guinea", "equatorial-guinea", "Africa", "XAF", "+240", "right"],
  ["ER", "ERI", "Eritrea", "eritrea", "Africa", "ERN", "+291", "right"],
  ["EE", "EST", "Estonia", "estonia", "Europe", "EUR", "+372", "right"],
  ["SZ", "SWZ", "Eswatini", "eswatini", "Africa", "SZL", "+268", "left"],
  ["ET", "ETH", "Ethiopia", "ethiopia", "Africa", "ETB", "+251", "right"],
  ["FJ", "FJI", "Fiji", "fiji", "Oceania", "FJD", "+679", "left"],
  ["FI", "FIN", "Finland", "finland", "Europe", "EUR", "+358", "right"],
  ["FR", "FRA", "France", "france", "Europe", "EUR", "+33", "right"],
  ["GA", "GAB", "Gabon", "gabon", "Africa", "XAF", "+241", "right"],
  ["GM", "GMB", "The Gambia", "the-gambia", "Africa", "GMD", "+220", "right"],
  ["GE", "GEO", "Georgia", "georgia", "Europe", "GEL", "+995", "right"],
  ["DE", "DEU", "Germany", "germany", "Europe", "EUR", "+49", "right"],
  ["GH", "GHA", "Ghana", "ghana", "Africa", "GHS", "+233", "right"],
  ["GI", "GIB", "Gibraltar", "gibraltar", "Europe", "GIP", "+350", "right"],
  ["GR", "GRC", "Greece", "greece", "Europe", "EUR", "+30", "right"],
  ["GD", "GRD", "Grenada", "grenada", "Americas", "XCD", "+1-473", "left"],
  ["GT", "GTM", "Guatemala", "guatemala", "Americas", "GTQ", "+502", "right"],
  ["GN", "GIN", "Guinea", "guinea", "Africa", "GNF", "+224", "right"],
  ["GW", "GNB", "Guinea-Bissau", "guinea-bissau", "Africa", "XOF", "+245", "right"],
  ["GY", "GUY", "Guyana", "guyana", "Americas", "GYD", "+592", "left"],
  ["HT", "HTI", "Haiti", "haiti", "Americas", "HTG", "+509", "right"],
  ["HN", "HND", "Honduras", "honduras", "Americas", "HNL", "+504", "right"],
  ["HK", "HKG", "Hong Kong", "hong-kong", "Asia", "HKD", "+852", "left"],
  ["HU", "HUN", "Hungary", "hungary", "Europe", "HUF", "+36", "right"],
  ["IS", "ISL", "Iceland", "iceland", "Europe", "ISK", "+354", "right"],
  ["IN", "IND", "India", "india", "Asia", "INR", "+91", "left"],
  ["ID", "IDN", "Indonesia", "indonesia", "Asia", "IDR", "+62", "left"],
  ["IR", "IRN", "Iran", "iran", "Middle East", "IRR", "+98", "right"],
  ["IQ", "IRQ", "Iraq", "iraq", "Middle East", "IQD", "+964", "right"],
  ["IE", "IRL", "Ireland", "ireland", "Europe", "EUR", "+353", "left"],
  ["IL", "ISR", "Israel", "israel", "Middle East", "ILS", "+972", "right"],
  ["IT", "ITA", "Italy", "italy", "Europe", "EUR", "+39", "right"],
  ["JM", "JAM", "Jamaica", "jamaica", "Americas", "JMD", "+1-876", "left"],
  ["JP", "JPN", "Japan", "japan", "Asia", "JPY", "+81", "left"],
  ["JO", "JOR", "Jordan", "jordan", "Middle East", "JOD", "+962", "right"],
  ["KZ", "KAZ", "Kazakhstan", "kazakhstan", "Asia", "KZT", "+7", "right"],
  ["KE", "KEN", "Kenya", "kenya", "Africa", "KES", "+254", "left"],
  ["KI", "KIR", "Kiribati", "kiribati", "Oceania", "AUD", "+686", "left"],
  ["XK", "XKX", "Kosovo", "kosovo", "Europe", "EUR", "+383", "right"],
  ["KW", "KWT", "Kuwait", "kuwait", "Middle East", "KWD", "+965", "right"],
  ["KG", "KGZ", "Kyrgyzstan", "kyrgyzstan", "Asia", "KGS", "+996", "right"],
  ["LA", "LAO", "Laos", "laos", "Asia", "LAK", "+856", "right"],
  ["LV", "LVA", "Latvia", "latvia", "Europe", "EUR", "+371", "right"],
  ["LB", "LBN", "Lebanon", "lebanon", "Middle East", "LBP", "+961", "right"],
  ["LS", "LSO", "Lesotho", "lesotho", "Africa", "LSL", "+266", "left"],
  ["LR", "LBR", "Liberia", "liberia", "Africa", "LRD", "+231", "right"],
  ["LY", "LBY", "Libya", "libya", "Africa", "LYD", "+218", "right"],
  ["LI", "LIE", "Liechtenstein", "liechtenstein", "Europe", "CHF", "+423", "right"],
  ["LT", "LTU", "Lithuania", "lithuania", "Europe", "EUR", "+370", "right"],
  ["LU", "LUX", "Luxembourg", "luxembourg", "Europe", "EUR", "+352", "right"],
  ["MO", "MAC", "Macao", "macao", "Asia", "MOP", "+853", "left"],
  ["MG", "MDG", "Madagascar", "madagascar", "Africa", "MGA", "+261", "right"],
  ["MW", "MWI", "Malawi", "malawi", "Africa", "MWK", "+265", "left"],
  ["MY", "MYS", "Malaysia", "malaysia", "Asia", "MYR", "+60", "left"],
  ["MV", "MDV", "Maldives", "maldives", "Asia", "MVR", "+960", "left"],
  ["ML", "MLI", "Mali", "mali", "Africa", "XOF", "+223", "right"],
  ["MT", "MLT", "Malta", "malta", "Europe", "EUR", "+356", "left"],
  ["MH", "MHL", "Marshall Islands", "marshall-islands", "Oceania", "USD", "+692", "right"],
  ["MR", "MRT", "Mauritania", "mauritania", "Africa", "MRU", "+222", "right"],
  ["MU", "MUS", "Mauritius", "mauritius", "Africa", "MUR", "+230", "left"],
  ["MX", "MEX", "Mexico", "mexico", "Americas", "MXN", "+52", "right"],
  ["FM", "FSM", "Micronesia", "federated-states-of-micronesia", "Oceania", "USD", "+691", "right"],
  ["MD", "MDA", "Moldova", "moldova", "Europe", "MDL", "+373", "right"],
  ["MC", "MCO", "Monaco", "monaco", "Europe", "EUR", "+377", "right"],
  ["MN", "MNG", "Mongolia", "mongolia", "Asia", "MNT", "+976", "right"],
  ["ME", "MNE", "Montenegro", "montenegro", "Europe", "EUR", "+382", "right"],
  ["MA", "MAR", "Morocco", "morocco", "Africa", "MAD", "+212", "right"],
  ["MZ", "MOZ", "Mozambique", "mozambique", "Africa", "MZN", "+258", "left"],
  ["MM", "MMR", "Myanmar", "myanmar", "Asia", "MMK", "+95", "right"],
  ["NA", "NAM", "Namibia", "namibia", "Africa", "NAD", "+264", "left"],
  ["NR", "NRU", "Nauru", "nauru", "Oceania", "AUD", "+674", "left"],
  ["NP", "NPL", "Nepal", "nepal", "Asia", "NPR", "+977", "left"],
  ["NL", "NLD", "Netherlands", "netherlands", "Europe", "EUR", "+31", "right"],
  ["NZ", "NZL", "New Zealand", "new-zealand", "Oceania", "NZD", "+64", "left"],
  ["NI", "NIC", "Nicaragua", "nicaragua", "Americas", "NIO", "+505", "right"],
  ["NE", "NER", "Niger", "niger", "Africa", "XOF", "+227", "right"],
  ["NG", "NGA", "Nigeria", "nigeria", "Africa", "NGN", "+234", "right"],
  ["KP", "PRK", "North Korea", "north-korea", "Asia", "KPW", "+850", "right"],
  ["MK", "MKD", "North Macedonia", "north-macedonia", "Europe", "MKD", "+389", "right"],
  ["NO", "NOR", "Norway", "norway", "Europe", "NOK", "+47", "right"],
  ["OM", "OMN", "Oman", "oman", "Middle East", "OMR", "+968", "right"],
  ["PK", "PAK", "Pakistan", "pakistan", "Asia", "PKR", "+92", "left"],
  ["PW", "PLW", "Palau", "palau", "Oceania", "USD", "+680", "right"],
  ["PS", "PSE", "Palestine", "palestine", "Middle East", "ILS", "+970", "right"],
  ["PA", "PAN", "Panama", "panama", "Americas", "PAB", "+507", "right"],
  ["PG", "PNG", "Papua New Guinea", "papua-new-guinea", "Oceania", "PGK", "+675", "left"],
  ["PY", "PRY", "Paraguay", "paraguay", "Americas", "PYG", "+595", "right"],
  ["PE", "PER", "Peru", "peru", "Americas", "PEN", "+51", "right"],
  ["PH", "PHL", "Philippines", "philippines", "Asia", "PHP", "+63", "right"],
  ["PL", "POL", "Poland", "poland", "Europe", "PLN", "+48", "right"],
  ["PT", "PRT", "Portugal", "portugal", "Europe", "EUR", "+351", "right"],
  ["QA", "QAT", "Qatar", "qatar", "Middle East", "QAR", "+974", "right"],
  ["RO", "ROU", "Romania", "romania", "Europe", "RON", "+40", "right"],
  ["RU", "RUS", "Russia", "russia", "Europe", "RUB", "+7", "right"],
  ["RW", "RWA", "Rwanda", "rwanda", "Africa", "RWF", "+250", "right"],
  ["WS", "WSM", "Samoa", "samoa", "Oceania", "WST", "+685", "left"],
  ["SM", "SMR", "San Marino", "san-marino", "Europe", "EUR", "+378", "right"],
  ["ST", "STP", "Sao Tome and Principe", "sao-tome-and-principe", "Africa", "STN", "+239", "right"],
  ["SA", "SAU", "Saudi Arabia", "saudi-arabia", "Middle East", "SAR", "+966", "right"],
  ["SN", "SEN", "Senegal", "senegal", "Africa", "XOF", "+221", "right"],
  ["RS", "SRB", "Serbia", "serbia", "Europe", "RSD", "+381", "right"],
  ["SC", "SYC", "Seychelles", "seychelles", "Africa", "SCR", "+248", "left"],
  ["SL", "SLE", "Sierra Leone", "sierra-leone", "Africa", "SLE", "+232", "right"],
  ["SG", "SGP", "Singapore", "singapore", "Asia", "SGD", "+65", "left"],
  ["SK", "SVK", "Slovakia", "slovakia", "Europe", "EUR", "+421", "right"],
  ["SI", "SVN", "Slovenia", "slovenia", "Europe", "EUR", "+386", "right"],
  ["SB", "SLB", "Solomon Islands", "solomon-islands", "Oceania", "SBD", "+677", "left"],
  ["SO", "SOM", "Somalia", "somalia", "Africa", "SOS", "+252", "right"],
  ["ZA", "ZAF", "South Africa", "south-africa", "Africa", "ZAR", "+27", "left"],
  ["KR", "KOR", "South Korea", "south-korea", "Asia", "KRW", "+82", "right"],
  ["SS", "SSD", "South Sudan", "south-sudan", "Africa", "SSP", "+211", "right"],
  ["ES", "ESP", "Spain", "spain", "Europe", "EUR", "+34", "right"],
  ["LK", "LKA", "Sri Lanka", "sri-lanka", "Asia", "LKR", "+94", "left"],
  ["KN", "KNA", "Saint Kitts and Nevis", "st-kitts-and-nevis", "Americas", "XCD", "+1-869", "left"],
  ["LC", "LCA", "Saint Lucia", "st-lucia", "Americas", "XCD", "+1-758", "left"],
  ["VC", "VCT", "Saint Vincent and the Grenadines", "st-vincent-and-the-grenadines", "Americas", "XCD", "+1-784", "left"],
  ["SD", "SDN", "Sudan", "sudan", "Africa", "SDG", "+249", "right"],
  ["SR", "SUR", "Suriname", "suriname", "Americas", "SRD", "+597", "left"],
  ["SE", "SWE", "Sweden", "sweden", "Europe", "SEK", "+46", "right"],
  ["CH", "CHE", "Switzerland", "switzerland", "Europe", "CHF", "+41", "right"],
  ["SY", "SYR", "Syria", "syria", "Middle East", "SYP", "+963", "right"],
  ["TW", "TWN", "Taiwan", "taiwan", "Asia", "TWD", "+886", "right"],
  ["TJ", "TJK", "Tajikistan", "tajikistan", "Asia", "TJS", "+992", "right"],
  ["TZ", "TZA", "Tanzania", "tanzania", "Africa", "TZS", "+255", "left"],
  ["TH", "THA", "Thailand", "thailand", "Asia", "THB", "+66", "left"],
  ["TL", "TLS", "Timor-Leste", "timor-leste", "Asia", "USD", "+670", "left"],
  ["TG", "TGO", "Togo", "togo", "Africa", "XOF", "+228", "right"],
  ["TO", "TON", "Tonga", "tonga", "Oceania", "TOP", "+676", "left"],
  ["TT", "TTO", "Trinidad and Tobago", "trinidad-and-tobago", "Americas", "TTD", "+1-868", "left"],
  ["TN", "TUN", "Tunisia", "tunisia", "Africa", "TND", "+216", "right"],
  ["TR", "TUR", "Turkey", "turkey", "Europe", "TRY", "+90", "right"],
  ["TM", "TKM", "Turkmenistan", "turkmenistan", "Asia", "TMT", "+993", "right"],
  ["TC", "TCA", "Turks and Caicos Islands", "turks-and-caicos-islands", "Americas", "USD", "+1-649", "left"],
  ["TV", "TUV", "Tuvalu", "tuvalu", "Oceania", "AUD", "+688", "left"],
  ["UG", "UGA", "Uganda", "uganda", "Africa", "UGX", "+256", "left"],
  ["UA", "UKR", "Ukraine", "ukraine", "Europe", "UAH", "+380", "right"],
  ["AE", "ARE", "United Arab Emirates", "united-arab-emirates", "Middle East", "AED", "+971", "right"],
  ["GB", "GBR", "United Kingdom", null, "Europe", "GBP", "+44", "left"],
  ["US", "USA", "United States", "usa", "Americas", "USD", "+1", "right"],
  ["UY", "URY", "Uruguay", "uruguay", "Americas", "UYU", "+598", "right"],
  ["UZ", "UZB", "Uzbekistan", "uzbekistan", "Asia", "UZS", "+998", "right"],
  ["VU", "VUT", "Vanuatu", "vanuatu", "Oceania", "VUV", "+678", "right"],
  ["VE", "VEN", "Venezuela", "venezuela", "Americas", "VES", "+58", "right"],
  ["VN", "VNM", "Vietnam", "vietnam", "Asia", "VND", "+84", "right"],
  ["YE", "YEM", "Yemen", "yemen", "Middle East", "YER", "+967", "right"],
  ["ZM", "ZMB", "Zambia", "zambia", "Africa", "ZMW", "+260", "left"],
  ["ZW", "ZWE", "Zimbabwe", "zimbabwe", "Africa", "ZWG", "+263", "left"],
  ["FO", "FRO", "Faroe Islands", "denmark", "Europe", "DKK", "+298", "right"],
  ["GG", "GGY", "Guernsey", null, "Europe", "GBP", "+44", "left"],
  ["GL", "GRL", "Greenland", "denmark", "Americas", "DKK", "+299", "right"],
  ["IM", "IMN", "Isle of Man", null, "Europe", "GBP", "+44", "left"],
  ["JE", "JEY", "Jersey", null, "Europe", "GBP", "+44", "left"],
  ["PR", "PRI", "Puerto Rico", "usa", "Americas", "USD", "+1-787", "right"],
  ["VA", "VAT", "Vatican City", "italy", "Europe", "EUR", "+379", "right"],
];

export const COUNTRIES_BY_ALPHA2: ReadonlyMap<string, StaticCountry> = new Map(
  RAW_COUNTRIES.map(
    ([alpha2, alpha3, name, fcdoSlug, region, currencyCode, callingCode, drivingSide]) => [
      alpha2,
      { alpha2, alpha3, name, fcdoSlug, region, currencyCode, callingCode, drivingSide },
    ]
  )
);

export const COUNTRIES_BY_ALPHA3: ReadonlyMap<string, StaticCountry> = new Map(
  RAW_COUNTRIES.map(([, alpha3], idx) => [alpha3, COUNTRIES_BY_ALPHA2.get(RAW_COUNTRIES[idx]![0])!])
);

const COUNTRY_NAME_LOOKUP: ReadonlyMap<string, StaticCountry> = (() => {
  const m = new Map<string, StaticCountry>();
  for (const c of COUNTRIES_BY_ALPHA2.values()) {
    m.set(c.name.toLowerCase(), c);
  }
  for (const c of COUNTRIES_BY_ALPHA2.values()) {
    if (c.fcdoSlug) {
      const slug = c.fcdoSlug.toLowerCase();
      if (!m.has(slug)) {
        m.set(slug, c);
      }
    }
  }
  const aliases: ReadonlyArray<readonly [string, string]> = [
    ["uk", "GB"],
    ["great britain", "GB"],
    ["england", "GB"],
    ["usa", "US"],
    ["united states of america", "US"],
    ["america", "US"],
    ["uae", "AE"],
    ["dubai", "AE"],
    ["holland", "NL"],
    ["the netherlands", "NL"],
    ["czech republic", "CZ"],
    ["turkiye", "TR"],
    ["burma", "MM"],
    ["ivory coast", "CI"],
    ["gambia", "GM"],
    ["the bahamas", "BS"],
    ["drc", "CD"],
    ["east timor", "TL"],
    ["swaziland", "SZ"],
    ["cabo verde", "CV"],
    ["macau", "MO"],
    ["republic of korea", "KR"],
  ];
  for (const [alias, alpha2] of aliases) {
    const target = COUNTRIES_BY_ALPHA2.get(alpha2);
    if (target) m.set(alias, target);
  }
  return m;
})();

export function lookupStaticCountry(query: string): StaticCountry | undefined {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  const upper = trimmed.toUpperCase();
  if (upper.length === 2) {
    return COUNTRIES_BY_ALPHA2.get(upper);
  }
  if (upper.length === 3) {
    const by3 = COUNTRIES_BY_ALPHA3.get(upper);
    if (by3) return by3;
  }
  return COUNTRY_NAME_LOOKUP.get(trimmed.toLowerCase());
}

// Jurisdictions where central banks and commercial clearing operate Sunday-Thursday (Friday-Saturday weekend).
// Note: UAE (AE) transitioned to a Saturday-Sunday banking weekend in January 2022.
export const FRI_SAT_WEEKEND_COUNTRIES: ReadonlySet<string> = new Set([
  "AF", // Thu-Fri / Fri-Sat regional; Friday banking closure
  "BD",
  "BH",
  "DZ",
  "EG",
  "IL",
  "IQ",
  "IR",
  "JO",
  "KW",
  "LY",
  "MV",
  "OM",
  "PS",
  "QA",
  "SA",
  "SD",
  "SY",
  "YE",
]);

const ZERO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BIF",
  "CLP",
  "DJF",
  "GNF",
  "ISK",
  "JPY",
  "KMF",
  "KRW",
  "PYG",
  "RWF",
  "UGX",
  "VND",
  "VUV",
  "XAF",
  "XOF",
  "XPF",
]);

const THREE_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  "BHD",
  "IQD",
  "JOD",
  "KWD",
  "LYD",
  "OMR",
  "TND",
]);

export function getCurrencyMinorUnits(currencyCode: string): 0 | 2 | 3 {
  const upper = currencyCode.toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.has(upper)) return 0;
  if (THREE_DECIMAL_CURRENCIES.has(upper)) return 3;
  return 2;
}

// 18 CLS Bank PvP FX settlement currencies
export const CLS_CURRENCIES: ReadonlySet<string> = new Set([
  "AUD",
  "CAD",
  "CHF",
  "DKK",
  "EUR",
  "GBP",
  "HKD",
  "HUF",
  "ILS",
  "JPY",
  "KRW",
  "MXN",
  "NOK",
  "NZD",
  "SEK",
  "SGD",
  "USD",
  "ZAR",
]);

// SEPA (Single Euro Payments Area) participating ISO-3166 alpha-2 countries/territories
export const SEPA_COUNTRIES: ReadonlySet<string> = new Set([
  "AD",
  "AL",
  "AT",
  "BE",
  "BG",
  "CH",
  "CY",
  "CZ",
  "DE",
  "DK",
  "EE",
  "ES",
  "FI",
  "FR",
  "GB",
  "GG",
  "GI",
  "GR",
  "HR",
  "HU",
  "IE",
  "IM",
  "IS",
  "IT",
  "JE",
  "LI",
  "LT",
  "LU",
  "LV",
  "MC",
  "MD",
  "ME",
  "MK",
  "MT",
  "NL",
  "NO",
  "PL",
  "PT",
  "RO",
  "RS",
  "SE",
  "SI",
  "SK",
  "SM",
  "VA",
]);

// Active 2026 ECB reference currencies supported by Frankfurter (/v1/).
// Note: BGN was retired upon Bulgaria's Euro adoption on 2026-01-01.
export const FRANKFURTER_ECB_CURRENCIES: ReadonlySet<string> = new Set([
  "AUD",
  "BRL",
  "CAD",
  "CHF",
  "CNY",
  "CZK",
  "DKK",
  "EUR",
  "GBP",
  "HKD",
  "HUF",
  "IDR",
  "ILS",
  "INR",
  "ISK",
  "JPY",
  "KRW",
  "MXN",
  "MYR",
  "NOK",
  "NZD",
  "PHP",
  "PLN",
  "RON",
  "SEK",
  "SGD",
  "THB",
  "TRY",
  "USD",
  "ZAR",
]);
