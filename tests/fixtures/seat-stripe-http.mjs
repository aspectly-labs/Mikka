import assert from 'node:assert/strict'

const fixture = new URL(process.env.MIKKA_SEAT_STRIPE_FIXTURE)
assert.equal(fixture.protocol, 'http:')
assert.equal(fixture.hostname, '127.0.0.1')
const transport = globalThis.fetch
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  return url.origin === 'https://api.stripe.com'
    ? transport(new URL(url.pathname + url.search, fixture), init)
    : transport(input, init)
}
