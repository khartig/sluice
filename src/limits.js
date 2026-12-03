'use strict'

// The relay's limits: what Adhal's RELAY-HOSTS.md §3 says a host can
// enforce, sized by its §4. Every limit is off unless the operator sets it.
//
// Per pairing, with blind-relay's public API only:
// - A byte cap on what both legs together received, which is how §4
//   measures a pairing (a 10 MB drop's carried up to 21.3 MB). blind-relay
//   forwards inside udx-native, but each relay-side stream still counts
//   what it received (`bytesReceived`), so the legs are polled every
//   `pollMs`, and a cut lands at most one poll's worth of traffic past the
//   cap.
// - A time cap, from the match.
// Both cut a pairing by destroying its two legs, as the byte cap in Adhal's
// own test relay (`cutAfterBytes` in cli/test-helpers/relay.js) does. That
// is the cut Adhal's gate 5 tests: both CLIs say a relay can end a
// connection on a limit of its own, and a file resumes with a new code.
//
// Per IP address, through hyperdht's server `firewall` hook, which refuses
// a connection before any session exists (the client sees its dial fail):
// - An allowlist of addresses and subnets.
// - Concurrent sessions.
// - A rate: a bucket of `count` sessions that refills over `periodMs`. It
//   is a burst allowance, because a host cannot tell which drop a session
//   belongs to (tokens and client keys are fresh per connection and per
//   drop, RELAY-HOSTS §2), so Adhal's own bound, 32 relay dials per drop
//   from each side that names the relay, has to fit per address.
// And, once a pairing matches:
// - Concurrent pairings per address. A pairing whose two legs come from
//   one address (one VPN exit, carrier NAT) counts once there (§4).
// - The rate again, for each pairing past the first on one session.
//   hyperdht opens one session per relay dial and asks for one pairing on
//   it, so an honest client never draws on this; it keeps a client from
//   making many pairings on one session to get around the session limits.
// A pairing refused at match is cut the same way, at once.
//
// Addresses are the client's as hyperdht's `firewall` hook reports it,
// carried over to the session by the client's public key, which the hook
// and the accepted connection both have. Nothing here is written anywhere:
// counts are in memory only, and an address leaves memory once it holds no
// session and no pairing and its bucket has refilled.

const net = require('node:net')

/**
 * @typedef {{ count: number, periodMs: number }} Rate
 * @typedef {{
 *   maxPairingBytes?: number,
 *   maxPairingMs?: number,
 *   maxSessionsPerIp?: number,
 *   maxPairingsPerIp?: number,
 *   ipRate?: Rate,
 *   allowIps?: string[]
 * }} LimitOptions
 * @typedef {'allowlist' | 'sessions' | 'rate'} RefusalReason
 * @typedef {'bytes' | 'time' | 'ip-pairings' | 'rate'} CutReason
 * @typedef {{ host: string | null, pairings: number }} SessionInfo
 * @typedef {{
 *   token: string, legs: any[], hosts: string[], counted: boolean,
 *   open: number, timer: NodeJS.Timeout | null, cut: CutReason | null
 * }} Pairing
 */

/** A key's address from the firewall hook is forgotten after this, if no connection came of it. */
const PENDING_HOST_MS = 60_000

/** @type {Array<keyof LimitOptions>} */
const LIMIT_NAMES = ['maxPairingBytes', 'maxPairingMs', 'maxSessionsPerIp', 'maxPairingsPerIp', 'ipRate', 'allowIps']

/**
 * Whether any limit is set.
 * @param {LimitOptions | null | undefined} options
 */
function anyLimit (options) {
  if (!options) return false
  return LIMIT_NAMES.some((name) => options[name] !== undefined && options[name] !== null)
}

class Limits {
  /**
   * @param {LimitOptions & {
   *   pollMs?: number,
   *   now?: () => number,
   *   onRefuse?: (reason: RefusalReason, host: string | null) => void,
   *   onCut?: (token: string, reason: CutReason) => void
   * }} options `onCut` hears a cut before the legs are destroyed, with the token in hex
   */
  constructor ({ maxPairingBytes, maxPairingMs, maxSessionsPerIp, maxPairingsPerIp, ipRate, allowIps, pollMs = 100, now = Date.now, onRefuse = () => {}, onCut = () => {} } = {}) {
    for (const [name, value] of /** @type {Array<[string, unknown]>} */ ([['maxPairingBytes', maxPairingBytes], ['maxPairingMs', maxPairingMs], ['maxSessionsPerIp', maxSessionsPerIp], ['maxPairingsPerIp', maxPairingsPerIp]])) {
      if (value !== undefined && !(Number.isSafeInteger(value) && /** @type {number} */ (value) > 0)) {
        throw new TypeError(`${name} must be a whole number above 0, got ${String(value)}`)
      }
    }
    if (ipRate !== undefined && !(Number.isSafeInteger(ipRate.count) && ipRate.count > 0 && Number.isSafeInteger(ipRate.periodMs) && ipRate.periodMs > 0)) {
      throw new TypeError('ipRate must be { count, periodMs }, whole numbers above 0')
    }
    this.options = { maxPairingBytes, maxPairingMs, maxSessionsPerIp, maxPairingsPerIp, ipRate, allowIps }
    this._allow = allowIps === undefined ? null : allowList(allowIps)
    this._pollMs = pollMs
    this._now = now
    this._onRefuse = onRefuse
    this._onCut = onCut

    /** @type {Map<string, { host: string, at: number }>} the firewall's address for each key, until its connection arrives */
    this._pendingHosts = new Map()
    /** @type {Map<string, number>} open sessions per address */
    this._sessions = new Map()
    /** @type {Map<string, number>} live counted pairings per address */
    this._pairings = new Map()
    /** @type {Map<string, { tokens: number, at: number }>} each address's rate bucket */
    this._buckets = new Map()
    /** @type {Map<string, { info: SessionInfo, stream: any }>} the first of a pairing's two 'pair' events, by token */
    this._halves = new Map()
    /** @type {Set<Pairing>} pairings polled for the byte cap */
    this._polled = new Set()
    /** @type {Set<Pairing>} every pairing with a leg open */
    this._live = new Set()
    /** @type {NodeJS.Timeout | null} */
    this._pollTimer = null
    /** @type {NodeJS.Timeout | null} */
    this._sweepTimer = null
    this._closed = false

    this.stats = {
      refused: { allowlist: 0, sessions: 0, rate: 0 },
      cut: { bytes: 0, time: 0, 'ip-pairings': 0, rate: 0 }
    }

    // hyperdht calls this with no `this`.
    this.firewall = this.firewall.bind(this)

    if (ipRate) {
      // Forget the buckets that have refilled, so memory follows the
      // addresses seen lately, not every address ever seen.
      this._sweepTimer = setInterval(() => this._sweep(), Math.min(ipRate.periodMs, 60_000))
      this._sweepTimer.unref()
    }
  }

  /**
   * hyperdht's server `firewall` hook: true refuses the connection.
   * @param {Buffer} remotePublicKey
   * @param {unknown} _remotePayload
   * @param {{ host: string, port: number } | null} clientAddress
   */
  firewall (remotePublicKey, _remotePayload, clientAddress) {
    const host = normalizeHost(clientAddress ? clientAddress.host : null)
    if (this._allow && !(host && this._allow.check(host, net.isIPv6(host) ? 'ipv6' : 'ipv4'))) {
      return this._refuse('allowlist', host)
    }
    if (host === null) return false
    const max = this.options.maxSessionsPerIp
    if (max !== undefined && (this._sessions.get(host) ?? 0) >= max) return this._refuse('sessions', host)
    if (this.options.ipRate && !this._take([host])) return this._refuse('rate', host)

    const now = this._now()
    const key = remotePublicKey.toString('hex')
    // Re-inserted, so the map stays in arrival order for the pruning below.
    this._pendingHosts.delete(key)
    this._pendingHosts.set(key, { host, at: now })
    for (const [k, pending] of this._pendingHosts) {
      if (now - pending.at < PENDING_HOST_MS) break
      this._pendingHosts.delete(k)
    }
    return false
  }

  /**
   * An accepted connection: counts it against its address, or refuses it
   * if handshakes that passed the firewall together went over the limit.
   * @param {any} socket hyperdht's server-side connection
   * @returns {SessionInfo | null} null: refused, and the caller destroys it
   */
  admit (socket) {
    const key = socket.remotePublicKey ? socket.remotePublicKey.toString('hex') : null
    const pending = key === null ? undefined : this._pendingHosts.get(key)
    if (key !== null) this._pendingHosts.delete(key)
    const host = pending ? pending.host : normalizeHost(socket.rawStream ? socket.rawStream.remoteHost : null)
    const max = this.options.maxSessionsPerIp
    if (host !== null && max !== undefined && (this._sessions.get(host) ?? 0) >= max) {
      this._refuse('sessions', host)
      return null
    }
    if (host !== null) this._sessions.set(host, (this._sessions.get(host) ?? 0) + 1)
    return { host, pairings: 0 }
  }

  /**
   * Watch an admitted session's pairings, and release its count on close.
   * @param {any} session what `BlindRelay.Server#accept` returned
   * @param {SessionInfo} info what `admit` returned for its connection
   */
  watch (session, info) {
    session.on('pair', (/** @type {boolean} */ _isInitiator, /** @type {Buffer} */ token, /** @type {any} */ stream) => {
      this._onpair(info, token, stream)
    })
    session.once('close', () => {
      if (info.host !== null) decrement(this._sessions, info.host)
    })
  }

  /** Stop the timers. Pairings still open are left to the relay's own close. */
  close () {
    this._closed = true
    this._stopPolling()
    if (this._sweepTimer) clearInterval(this._sweepTimer)
    this._sweepTimer = null
    for (const pairing of this._live) {
      if (pairing.timer) clearTimeout(pairing.timer)
      pairing.timer = null
    }
  }

  /**
   * @param {RefusalReason} reason
   * @param {string | null} host
   * @returns {true}
   */
  _refuse (reason, host) {
    this.stats.refused[reason]++
    this._onRefuse(reason, host)
    return true
  }

  /**
   * Takes one from each address's bucket, or none if any is empty.
   * @param {string[]} hosts distinct
   */
  _take (hosts) {
    const rate = /** @type {Rate} */ (this.options.ipRate)
    const now = this._now()
    const buckets = hosts.map((host) => {
      const bucket = this._buckets.get(host) ?? { tokens: rate.count, at: now }
      bucket.tokens = Math.min(rate.count, bucket.tokens + (now - bucket.at) * rate.count / rate.periodMs)
      bucket.at = now
      this._buckets.set(host, bucket)
      return bucket
    })
    if (buckets.some((bucket) => bucket.tokens < 1)) return false
    for (const bucket of buckets) bucket.tokens -= 1
    return true
  }

  _sweep () {
    const rate = /** @type {Rate} */ (this.options.ipRate)
    const now = this._now()
    for (const [host, bucket] of this._buckets) {
      if (bucket.tokens + (now - bucket.at) * rate.count / rate.periodMs >= rate.count) this._buckets.delete(host)
    }
  }

  /**
   * One of the two 'pair' events of a pairing. blind-relay emits both, on
   * the two sessions, in one tick.
   * @param {SessionInfo} info
   * @param {Buffer} tokenBuffer
   * @param {any} stream this session's leg
   */
  _onpair (info, tokenBuffer, stream) {
    const token = tokenBuffer.toString('hex')
    const half = this._halves.get(token)
    if (!half) {
      const mine = { info, stream }
      this._halves.set(token, mine)
      process.nextTick(() => { if (this._halves.get(token) === mine) this._halves.delete(token) })
      return
    }
    this._halves.delete(token)
    this._onmatched(token, [half.info, info], [half.stream, stream])
  }

  /**
   * @param {string} token
   * @param {SessionInfo[]} infos the two legs' sessions, which may be one
   * @param {any[]} legs
   */
  _onmatched (token, infos, legs) {
    const sessions = [...new Set(infos)]
    const hosts = [...new Set(infos.map((info) => info.host).filter((host) => host !== null))]
    /** @type {Pairing} */
    const pairing = { token, legs, hosts: /** @type {string[]} */ (hosts), counted: false, open: legs.length, timer: null, cut: null }
    for (const leg of legs) leg.once('close', () => this._onlegclose(pairing))
    this._live.add(pairing)

    // A session's pairings past its first draw on its address's rate.
    // Once per address, as the pairing counts once there.
    const extra = [...new Set(sessions.filter((info) => info.pairings > 0 && info.host !== null).map((info) => /** @type {string} */ (info.host)))]
    for (const info of sessions) info.pairings++

    const maxPairings = this.options.maxPairingsPerIp
    if (maxPairings !== undefined && pairing.hosts.some((host) => (this._pairings.get(host) ?? 0) >= maxPairings)) {
      this._cut(pairing, 'ip-pairings')
      return
    }
    if (this.options.ipRate && extra.length > 0 && !this._take(extra)) {
      this._cut(pairing, 'rate')
      return
    }

    pairing.counted = true
    for (const host of pairing.hosts) this._pairings.set(host, (this._pairings.get(host) ?? 0) + 1)
    if (this.options.maxPairingMs !== undefined) {
      pairing.timer = setTimeout(() => this._cut(pairing, 'time'), this.options.maxPairingMs)
      pairing.timer.unref()
    }
    if (this.options.maxPairingBytes !== undefined) {
      this._polled.add(pairing)
      this._startPolling()
    }
  }

  /**
   * @param {Pairing} pairing
   * @param {CutReason} reason
   */
  _cut (pairing, reason) {
    if (pairing.cut !== null || pairing.open === 0) return
    pairing.cut = reason
    this.stats.cut[reason]++
    this._onCut(pairing.token, reason)
    this._release(pairing)
    for (const leg of pairing.legs) leg.destroy()
  }

  /** @param {Pairing} pairing */
  _onlegclose (pairing) {
    pairing.open--
    if (pairing.open > 0) return
    this._release(pairing)
    this._live.delete(pairing)
  }

  /**
   * Stops counting a pairing: once it is cut, or both legs have closed.
   * @param {Pairing} pairing
   */
  _release (pairing) {
    if (pairing.timer) clearTimeout(pairing.timer)
    pairing.timer = null
    this._polled.delete(pairing)
    if (this._polled.size === 0) this._stopPolling()
    if (!pairing.counted) return
    pairing.counted = false
    for (const host of pairing.hosts) decrement(this._pairings, host)
  }

  _startPolling () {
    if (this._pollTimer || this._closed) return
    this._pollTimer = setInterval(() => this._poll(), this._pollMs)
    this._pollTimer.unref()
  }

  _stopPolling () {
    if (!this._pollTimer) return
    clearInterval(this._pollTimer)
    this._pollTimer = null
  }

  _poll () {
    const max = /** @type {number} */ (this.options.maxPairingBytes)
    for (const pairing of this._polled) {
      let bytes = 0
      for (const leg of pairing.legs) bytes += received(leg)
      if (bytes > max) this._cut(pairing, 'bytes')
    }
  }
}

/**
 * What a relay-side stream has received, natively relayed or not. udx-native
 * keeps its counters readable after the stream closes.
 * @param {any} stream
 */
function received (stream) {
  try {
    const value = stream.bytesReceived
    return typeof value === 'number' ? value : 0
  } catch {
    return 0
  }
}

/**
 * @param {Map<string, number>} map
 * @param {string} key
 */
function decrement (map, key) {
  const value = (map.get(key) ?? 0) - 1
  if (value > 0) map.set(key, value)
  else map.delete(key)
}

/**
 * An IPv4 address mapped into IPv6 is the IPv4 address.
 * @param {string | null | undefined} host
 * @returns {string | null}
 */
function normalizeHost (host) {
  if (typeof host !== 'string' || host === '') return null
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host)
  return mapped ? mapped[1] : host
}

/**
 * A BlockList of addresses and subnets, `192.0.2.7`, `198.51.100.0/24`,
 * `2001:db8::/32`. Throws on anything else.
 * @param {string[]} entries
 */
function allowList (entries) {
  const list = new net.BlockList()
  for (const entry of entries) {
    const [address, prefix, ...rest] = entry.split('/')
    const family = net.isIP(address)
    const type = family === 6 ? 'ipv6' : 'ipv4'
    if (family === 0 || rest.length > 0) throw new TypeError(`not an IP address or subnet: ${JSON.stringify(entry)}`)
    if (prefix === undefined) {
      list.addAddress(address, type)
      continue
    }
    const bits = Number(prefix)
    if (!/^\d+$/.test(prefix) || bits > (family === 6 ? 128 : 32)) throw new TypeError(`not an IP address or subnet: ${JSON.stringify(entry)}`)
    list.addSubnet(address, bits, type)
  }
  return list
}

module.exports = { Limits, anyLimit, allowList, normalizeHost }
