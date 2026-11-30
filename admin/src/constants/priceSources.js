// The venues UpDown prices from (src/updown/price-source.js), as the dashboard names them.
export const PRICE_SOURCE_LABELS = {
  coinbase: 'Coinbase',
  cryptocom: 'Crypto.com index',
}

/** Each venue's overlay partner: the other one. */
export const OTHER_PRICE_SOURCE = {
  coinbase: 'cryptocom',
  cryptocom: 'coinbase',
}

/**
 * The venue the charts draw: the selected one, else (setting unreadable) the paper
 * history's, else Coinbase. Mirrors the server's /api/updown/candles choice.
 */
export const chartPriceSource = (status) => {
  for (const name of [status?.priceSource, status?.stateSource]) {
    if (Object.hasOwn(PRICE_SOURCE_LABELS, name ?? '')) return name
  }
  return 'coinbase'
}
