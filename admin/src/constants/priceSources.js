// The venues UpDown prices from (src/updown/price-source.js), as the dashboard names them.
export const PRICE_SOURCE_LABELS = {
  coinbase: 'Coinbase',
  cryptocom: 'Crypto.com index',
}

/** The same names, short enough for a chart header at phone width. */
export const PRICE_SOURCE_SHORT_LABELS = {
  coinbase: 'CB',
  cryptocom: 'CDC idx',
}

/** Each venue's overlay partner: the other one. */
export const OTHER_PRICE_SOURCE = {
  coinbase: 'cryptocom',
  cryptocom: 'coinbase',
}
