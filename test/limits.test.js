'use strict'

// The relay's limits on a hyperdht testnet. Every client here comes from
// 127.0.0.1, so each per-address limit sees one address.

const test = require('node:test')
const assert = require('node:assert')
const HyperDHT = require('hyperdht')
const { relayOnTestnet, natNode, NO_DIRECT, relayClient, until, readBytes, BlindRelay } = require('../test-helpers/relay')
const { Limits, allowList, normalizeHost, anyLimit } = require('../src/limits')
const { PAIRING_ID_HEX } = require('../src/pairing-log')

/** @param {any[]} records @param {string} type */
const ofType = (records, type) => records.filter((r) => r.type === type)

/** @param {Buffer} token */
const idOf = (token) => token.toString('hex').slice(0, PAIRING_ID_HEX)

/**
 * Resolves once a hyperdht connection opens, or with its error code.
 * @param {any} socket
 * @returns {Promise<string>} 'open', or the error's code
 */
function outcome (socket) {
  return new Promise((resolve) => {
    socket.once('open', () => resolve('open'))
    socket.once('error', (/** @type {any} */ err) => resolve(err.code))
  })
}

/**
 * A session to the relay, open at both ends: the client's 'open' can come
 * before the relay has accepted the connection.
 * @param {any} t
 * @param {any} testnet
 * @param {any} relay
 */
async function openClient (t, testnet, relay) {
  const accepted = relay.stats.sessions.accepted
  const client = relayClient(natNode(t, testnet.bootstrap), relay.publicKey)
  assert.strictEqual(await outcome(client.relaySocket), 'open')
  await until(() => relay.stats.sessions.accepted > accepted)
  return client
}

/**
 * Resolves when a stream has closed, whatever closed it.
 *
 * A cut sends a client nothing: destroying a relay-side leg, ending it, or
 * closing the client's session leaves the client's stream as it was
 * (measured with blind-relay 1.6.1, hyperdht 6.36.0). A client learns of a
 * cut when its own timeouts fire, as with Adhal's test relay: UDX's, about
 * 13 s on a stream with data in flight, or the one above it.
 * @param {any} stream
 */
function closed (stream) {
  return new Promise((resolve) => {
    if (stream.destroyed) resolve(undefined)
    else stream.once('close', resolve)
  })
}

// --- per pairing ----------------------------------------------------------

test('a byte cap ends a hyperdht connection through the relay at both ends, as Adhal\'s test relay does', async (t) => {
  const cap = 300_000
  const { testnet, relay, records } = await relayOnTestnet(t, { limits: { maxPairingBytes: cap } })
  const serverNode = natNode(t, testnet.bootstrap)
  const clientNode = natNode(t, testnet.bootstrap)

  const serverKeys = HyperDHT.keyPair()
  /** @type {any[]} */
  const serverSockets = []
  const server = serverNode.createServer({ holepunch: () => false, shareLocalAddress: false }, (/** @type {any} */ socket) => {
    socket.on('error', () => {})
    serverSockets.push(socket)
    socket.pipe(socket)
  })
  await server.listen(serverKeys)
  t.after(() => server.close())

  const socket = clientNode.connect(serverKeys.publicKey, { ...NO_DIRECT, relayThrough: relay.publicKey })
  socket.on('error', () => {})
  assert.strictEqual(await outcome(socket), 'open')

  // Under the cap, it relays as if there were none.
  const small = 20_000
  const echoed = readBytes(socket, small)
  socket.write(Buffer.alloc(small, 1))
  assert.strictEqual(await echoed, small)
  assert.strictEqual(relay.limits?.cut.bytes, 0)

  // Over it: the relay destroys both legs, and each end's connection ends
  // before the echo is back, on its own timeout (see closed()).
  let got = 0
  socket.on('data', (/** @type {Buffer} */ chunk) => { got += chunk.length })
  const big = 2_000_000
  socket.write(Buffer.alloc(big, 2))
  await until(() => relay.limits?.cut.bytes === 1)
  await Promise.all([closed(socket), closed(serverSockets[0])])
  assert.ok(got < big, `the echo was cut short (${got} of ${big} bytes)`)

  await until(() => ofType(records, 'pairing').length === 1)
  const [pairing] = ofType(records, 'pairing')
  assert.strictEqual(pairing.cut, 'bytes')
  const total = pairing.legs.initiator.bytesIn + pairing.legs.responder.bytesIn
  assert.ok(total > cap, `cut once both legs together passed the cap (${total} bytes)`)
})

test('a time cap ends a pairing at its limit, idle or not', async (t) => {
  const { testnet, relay, records } = await relayOnTestnet(t, { limits: { maxPairingMs: 400 } })
  const a = relayClient(natNode(t, testnet.bootstrap), relay.publicKey)
  const b = relayClient(natNode(t, testnet.bootstrap), relay.publicKey)
  const token = BlindRelay.token()
  const started = Date.now()
  const [initiator, responder] = await Promise.all([a.pair(true, token), b.pair(false, token)])
  const got = readBytes(responder, 1000)
  initiator.write(Buffer.alloc(1000))
  assert.strictEqual(await got, 1000, 'it relays until then')

  await until(() => ofType(records, 'pairing').length === 1)
  const [pairing] = ofType(records, 'pairing')
  assert.strictEqual(pairing.cut, 'time')
  assert.ok(pairing.durationMs >= 400, `lasted ${pairing.durationMs} ms`)
  assert.ok(Date.now() - started < 5000)
  assert.strictEqual(relay.limits?.cut.time, 1)
})

test('a pairing that ends on its own is not cut, and its timer goes with it', async (t) => {
  const { testnet, relay, records } = await relayOnTestnet(t, { limits: { maxPairingMs: 60_000, maxPairingBytes: 10_000_000 } })
  const a = relayClient(natNode(t, testnet.bootstrap), relay.publicKey)
  const b = relayClient(natNode(t, testnet.bootstrap), relay.publicKey)
  const token = BlindRelay.token()
  await Promise.all([a.pair(true, token), b.pair(false, token)])
  a.close()
  b.close()
  await until(() => ofType(records, 'pairing').length === 1)
  assert.strictEqual(ofType(records, 'pairing')[0].cut, null)
  assert.deepStrictEqual(relay.limits?.cut, { bytes: 0, time: 0, 'ip-pairings': 0, rate: 0 })
})

// --- per address ----------------------------------------------------------

test('concurrent sessions per address: one past the limit is refused at the firewall, and a closed one makes room', async (t) => {
  const { testnet, relay, records } = await relayOnTestnet(t, { limits: { maxSessionsPerIp: 2 } })
  const a = await openClient(t, testnet, relay)
  await openClient(t, testnet, relay)

  const refused = natNode(t, testnet.bootstrap).connect(relay.publicKey)
  assert.strictEqual(await outcome(refused), 'PEER_CONNECTION_FAILED')
  assert.strictEqual(relay.limits?.refused.sessions, 1)
  assert.strictEqual(relay.stats.sessions.accepted, 2, 'no session for it')

  a.close()
  await until(() => relay.stats.sessions.closed === 1)
  await openClient(t, testnet, relay)

  await until(() => ofType(records, 'refusals').length === 1)
  const [summary] = ofType(records, 'refusals')
  assert.deepStrictEqual(summary.counts, { sessions: 1 })
  assert.deepStrictEqual(summary.addresses, { '127.0.0.1': 1 })
  assert.strictEqual(summary.otherAddresses, 0)
})

test('the rate per address: a burst of sessions, then refusal', async (t) => {
  const { testnet, relay } = await relayOnTestnet(t, { limits: { ipRate: { count: 3, periodMs: 3_600_000 } } })
  for (let i = 0; i < 3; i++) await openClient(t, testnet, relay)
  const refused = natNode(t, testnet.bootstrap).connect(relay.publicKey)
  assert.strictEqual(await outcome(refused), 'PEER_CONNECTION_FAILED')
  assert.strictEqual(relay.limits?.refused.rate, 1)
})

test('the rate also counts pairings past a session\'s first, so one session cannot stand in for many', async (t) => {
  const { testnet, relay, records } = await relayOnTestnet(t, { limits: { ipRate: { count: 3, periodMs: 3_600_000 } } })
  // Two sessions: two of the three.
  const a = await openClient(t, testnet, relay)
  const b = await openClient(t, testnet, relay)
  const tokens = [BlindRelay.token(), BlindRelay.token(), BlindRelay.token()]
  // Each session's first pairing is what its session already paid for.
  await Promise.all([a.pair(true, tokens[0]), b.pair(false, tokens[0])])
  // The second is extra on both sessions, which share an address: one.
  await Promise.all([a.pair(true, tokens[1]), b.pair(false, tokens[1])])
  // The third finds the bucket empty.
  await Promise.all([a.pair(true, tokens[2]), b.pair(false, tokens[2])])
  await until(() => records.some((r) => r.type === 'pairing' && r.pairing === idOf(tokens[2])))

  const byId = Object.fromEntries(ofType(records, 'pairing').map((r) => [r.pairing, r]))
  assert.strictEqual(byId[idOf(tokens[2])].cut, 'rate')
  assert.strictEqual(relay.limits?.cut.rate, 1)
  assert.strictEqual(byId[idOf(tokens[0])], undefined, 'the first is still open')
  assert.strictEqual(byId[idOf(tokens[1])], undefined, 'the second is still open')
})

test('concurrent pairings per address: a pairing whose legs share the address counts once', async (t) => {
  const { testnet, relay, records } = await relayOnTestnet(t, { limits: { maxPairingsPerIp: 2 } })
  const a = await openClient(t, testnet, relay)
  const b = await openClient(t, testnet, relay)
  const tokens = [BlindRelay.token(), BlindRelay.token(), BlindRelay.token(), BlindRelay.token()]

  await Promise.all([a.pair(true, tokens[0]), b.pair(false, tokens[0])])
  // Both legs of the first came from 127.0.0.1. Counted twice, this one
  // would be cut.
  await Promise.all([a.pair(true, tokens[1]), b.pair(false, tokens[1])])
  await Promise.all([a.pair(true, tokens[2]), b.pair(false, tokens[2])])
  await until(() => records.some((r) => r.type === 'pairing' && r.pairing === idOf(tokens[2])))
  assert.strictEqual(relay.limits?.cut['ip-pairings'], 1)
  assert.ok(!records.some((r) => r.type === 'pairing' && r.pairing === idOf(tokens[1])), 'the second is still relayed')

  // The first ends, and its place is free again.
  a.client.unpair(tokens[0])
  await until(() => records.some((r) => r.type === 'pairing' && r.pairing === idOf(tokens[0])))
  const fourth = await Promise.all([a.pair(true, tokens[3]), b.pair(false, tokens[3])])
  const got = readBytes(fourth[1], 1000)
  fourth[0].write(Buffer.alloc(1000))
  assert.strictEqual(await got, 1000)
  assert.strictEqual(relay.limits?.cut['ip-pairings'], 1)

  const cut = ofType(records, 'pairing').find((r) => r.pairing === idOf(tokens[2]))
  assert.strictEqual(cut.cut, 'ip-pairings')
})

test('an allowlist refuses every address outside it', async (t) => {
  const { testnet, relay, records } = await relayOnTestnet(t, { limits: { allowIps: ['10.0.0.0/8', '192.0.2.7'] } })
  const refused = natNode(t, testnet.bootstrap).connect(relay.publicKey)
  assert.strictEqual(await outcome(refused), 'PEER_CONNECTION_FAILED')
  assert.strictEqual(relay.limits?.refused.allowlist, 1)
  await until(() => ofType(records, 'refusals').length === 1)
  assert.deepStrictEqual(ofType(records, 'refusals')[0].counts, { allowlist: 1 })
})

test('an allowlist that holds the address lets it in', async (t) => {
  const { testnet, relay } = await relayOnTestnet(t, { limits: { allowIps: ['127.0.0.0/8'] } })
  await openClient(t, testnet, relay)
  assert.strictEqual(relay.limits?.refused.allowlist, 0)
})

test('without addresses, a refusals record has counts only', async (t) => {
  const { testnet, relay, records } = await relayOnTestnet(t, { includeAddresses: false, limits: { allowIps: ['10.0.0.0/8'] } })
  const refused = natNode(t, testnet.bootstrap).connect(relay.publicKey)
  assert.strictEqual(await outcome(refused), 'PEER_CONNECTION_FAILED')
  await until(() => ofType(records, 'refusals').length === 1)
  const [summary] = ofType(records, 'refusals')
  assert.deepStrictEqual(Object.keys(summary).sort(), ['counts', 'from', 'to', 'type'])
})

// --- the parts, without a network -------------------------------------------

test('the rate bucket refills over its period, and a refilled address is forgotten', (t) => {
  let now = 0
  const limits = new Limits({ ipRate: { count: 4, periodMs: 1000 }, now: () => now })
  t.after(() => limits.close())
  const key = Buffer.alloc(32)
  const from = { host: '198.51.100.1', port: 1 }
  for (let i = 0; i < 4; i++) assert.strictEqual(limits.firewall(key, null, from), false)
  assert.strictEqual(limits.firewall(key, null, from), true, 'the fifth at once is refused')
  assert.strictEqual(limits.firewall(key, null, { host: '198.51.100.2', port: 1 }), false, 'another address has its own')
  now += 250
  assert.strictEqual(limits.firewall(key, null, from), false, 'a quarter of the period refills one')
  assert.strictEqual(limits.firewall(key, null, from), true)
  now += 10_000
  limits._sweep()
  assert.strictEqual(limits._buckets.size, 0)
})

test('an IPv4 address mapped into IPv6 is the IPv4 address, to the allowlist and the counts', () => {
  assert.strictEqual(normalizeHost('::ffff:192.0.2.7'), '192.0.2.7')
  assert.strictEqual(normalizeHost('2001:db8::1'), '2001:db8::1')
  assert.strictEqual(normalizeHost(''), null)
  const limits = new Limits({ allowIps: ['192.0.2.0/24', '2001:db8::/32'] })
  const key = Buffer.alloc(32)
  assert.strictEqual(limits.firewall(key, null, { host: '::ffff:192.0.2.7', port: 1 }), false)
  assert.strictEqual(limits.firewall(key, null, { host: '2001:db8::1', port: 1 }), false)
  assert.strictEqual(limits.firewall(key, null, { host: '198.51.100.1', port: 1 }), true)
  assert.strictEqual(limits.firewall(key, null, null), true, 'no address, not on the list')
})

test('an allowlist entry that is not an address or subnet is refused when the relay starts', () => {
  for (const bad of ['', 'example.com', '10.0.0.0/33', '10.0.0.0/8/1', '10.0.0.0/x', '2001:db8::/129']) {
    assert.throws(() => allowList([bad]), TypeError, bad)
  }
  allowList(['10.0.0.0/8', '192.0.2.7', '2001:db8::/32', '::1'])
})

test('a limit must be a whole number above 0, and no limits is no Limits', () => {
  for (const bad of [0, -1, 1.5, NaN]) {
    assert.throws(() => new Limits({ maxPairingBytes: bad }), TypeError, String(bad))
  }
  assert.throws(() => new Limits({ ipRate: { count: 0, periodMs: 1000 } }), TypeError)
  assert.strictEqual(anyLimit({}), false)
  assert.strictEqual(anyLimit(null), false)
  assert.strictEqual(anyLimit({ maxPairingMs: 1000 }), true)
})
