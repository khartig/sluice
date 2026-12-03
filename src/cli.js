'use strict'

const os = require('node:os')
const path = require('node:path')
const { parseArgs } = require('node:util')
const { loadOrCreateKeyPair, loadKeyPair, encodeZ32 } = require('./key-pair')
const { startRelay } = require('./relay')
const { DailyFileSink, StreamSink } = require('./log-sink')
const { anyLimit, allowList } = require('./limits')

const DEFAULT_RETENTION_DAYS = 3

const USAGE = `Usage: sluice [options]

Runs a blind relay over hyperdht, wire-compatible with Pear's
\`pear blind-relay start\`. Clients name it by the public key it prints.

Options:
  --storage <dir>             where the relay's key pair is kept
                              (default: ~/.sluice)
  --print-key                 print the relay's public key and exit; fails
                              if --storage holds no key pair yet
  --port <n>                  UDP port for the DHT node (default: any)
  --host <address>            address to bind the DHT node to
  --bootstrap <host:port,...> DHT bootstrap nodes (default: the public DHT)

Pairing log (off by default; it holds IP addresses and timing):
  --pairing-log <dir | ->     write a record per pairing, request, and
                              session: to a file per UTC day in <dir>, or
                              to stdout with -
  --pairing-log-days <n>      delete a day's file once the day ended more
                              than <n> days ago (default: ${DEFAULT_RETENTION_DAYS})
  --pairing-log-no-addresses  leave IP addresses out of the records

Limits (each off unless set; sizing in docs/LIMITS.md):
  --max-pairing-bytes <size>  end a pairing once both legs together have
                              carried more than <size>: bytes, or with
                              kB, MB, GB, KiB, MiB, GiB
  --max-pairing-time <time>   end a pairing this long after it matched:
                              seconds, or with s, m, h
  --max-sessions-per-ip <n>   refuse a session from an address that has
                              <n> open
  --max-pairings-per-ip <n>   end a pairing at once if an address of its
                              already has <n> going; one whose two legs
                              share an address counts once there
  --ip-rate <n>/<time>        a burst of <n> sessions per address, which
                              refills over <time> (e.g. 128/10m); a
                              session's pairings past its first count too
  --allow-ip <cidr,...>       refuse every address outside these

  -h, --help                  show this help
`

/**
 * @param {string[]} argv
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream }} [io]
 * @returns {Promise<number>} the exit status
 */
async function main (argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  /** @type {ReturnType<typeof parse>} */
  let options
  try {
    options = parse(argv)
  } catch (err) {
    stderr.write(`sluice: ${/** @type {Error} */ (err).message}\n\n${USAGE}`)
    return 2
  }
  if (options.help) {
    stdout.write(USAGE)
    return 0
  }

  // --print-key only reads: a key it made up would be one no relay announces.
  if (options.printKey) {
    stdout.write(loadKeyPair(options.storage).keyPair.publicKey.toString('hex') + '\n')
    return 0
  }
  const { keyPair, created, file } = loadOrCreateKeyPair(options.storage)
  const hex = keyPair.publicKey.toString('hex')
  if (created) stderr.write(`sluice: created a new key pair in ${file}\n`)

  /** @type {{ write: (record: Record<string, unknown>) => void, close: () => Promise<void> } | null} */
  let sink = null
  if (options.pairingLog === '-') sink = new StreamSink(stdout)
  else if (options.pairingLog) sink = new DailyFileSink({ dir: options.pairingLog, retentionDays: options.retentionDays })

  const relay = await startRelay({
    keyPair,
    bootstrap: options.bootstrap,
    port: options.port,
    host: options.host,
    log: sink,
    includeAddresses: options.includeAddresses,
    limits: options.limits,
    onWarning: (message) => stderr.write(`sluice: warning: ${message}\n`)
  })

  const { version } = require('../package.json')
  if (sink) {
    sink.write({
      type: 'relay-start',
      at: new Date().toISOString(),
      version,
      publicKey: hex,
      includeAddresses: options.includeAddresses,
      limits: options.limits
    })
  }

  // With the log on stdout, everything for people goes to stderr.
  const say = sink instanceof StreamSink ? stderr : stdout
  say.write([
    'sluice: relay running',
    `  key (hex): ${hex}`,
    `  key (z32): ${encodeZ32(keyPair.publicKey)}`,
    `  pairing log: ${describeLog(options)}`,
    `  limits: ${describeLimits(options.limits)}`,
    ''
  ].join('\n'))

  await new Promise((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop)
      process.off('SIGTERM', stop)
      // A second signal while closing ends the process at once.
      process.once('SIGINT', () => process.exit(130))
      process.once('SIGTERM', () => process.exit(143))
      resolve(undefined)
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  })

  say.write('sluice: stopping\n')
  await relay.close()
  const { sessions, pairings } = relay.stats
  if (sink) {
    sink.write({
      type: 'relay-stop',
      at: new Date().toISOString(),
      sessions: { accepted: sessions.accepted, closed: sessions.closed },
      pairings: { requested: pairings.requested, matched: pairings.matched, cancelled: pairings.cancelled },
      ...(relay.limits ? { refused: relay.limits.refused, cut: relay.limits.cut } : {})
    })
    await sink.close()
  }
  let limited = ''
  if (relay.limits) {
    const total = (/** @type {Record<string, number>} */ counts) => Object.values(counts).reduce((a, b) => a + b, 0)
    limited = `; refused ${total(relay.limits.refused)} sessions, cut ${total(relay.limits.cut)} pairings`
  }
  say.write(`sluice: stopped after ${sessions.accepted} sessions, ${pairings.matched} pairings matched of ${pairings.requested} requests${limited}\n`)
  return 0
}

/** @param {string[]} argv */
function parse (argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      storage: { type: 'string' },
      'print-key': { type: 'boolean' },
      port: { type: 'string' },
      host: { type: 'string' },
      bootstrap: { type: 'string' },
      'pairing-log': { type: 'string' },
      'pairing-log-days': { type: 'string' },
      'pairing-log-no-addresses': { type: 'boolean' },
      'max-pairing-bytes': { type: 'string' },
      'max-pairing-time': { type: 'string' },
      'max-sessions-per-ip': { type: 'string' },
      'max-pairings-per-ip': { type: 'string' },
      'ip-rate': { type: 'string' },
      'allow-ip': { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    }
  })
  const retentionDays = values['pairing-log-days'] === undefined
    ? DEFAULT_RETENTION_DAYS
    : wholeNumber(values['pairing-log-days'], '--pairing-log-days', 1)
  /** @type {import('./limits').LimitOptions} */
  const limits = {}
  const v = values
  if (v['max-pairing-bytes'] !== undefined) limits.maxPairingBytes = parseSize(v['max-pairing-bytes'], '--max-pairing-bytes')
  if (v['max-pairing-time'] !== undefined) limits.maxPairingMs = parseDuration(v['max-pairing-time'], '--max-pairing-time')
  if (v['max-sessions-per-ip'] !== undefined) limits.maxSessionsPerIp = wholeNumber(v['max-sessions-per-ip'], '--max-sessions-per-ip', 1)
  if (v['max-pairings-per-ip'] !== undefined) limits.maxPairingsPerIp = wholeNumber(v['max-pairings-per-ip'], '--max-pairings-per-ip', 1)
  if (v['ip-rate'] !== undefined) limits.ipRate = parseRate(v['ip-rate'], '--ip-rate')
  if (v['allow-ip'] !== undefined) {
    limits.allowIps = v['allow-ip'].split(',').map((entry) => entry.trim())
    try {
      allowList(limits.allowIps)
    } catch (err) {
      throw new Error(`--allow-ip: ${/** @type {Error} */ (err).message}`)
    }
  }
  return {
    help: values.help === true,
    storage: values.storage ?? path.join(os.homedir(), '.sluice'),
    printKey: values['print-key'] === true,
    port: values.port === undefined ? undefined : wholeNumber(values.port, '--port', 0, 65535),
    host: values.host,
    bootstrap: values.bootstrap === undefined ? undefined : parseBootstrap(values.bootstrap),
    pairingLog: values['pairing-log'],
    retentionDays,
    includeAddresses: values['pairing-log-no-addresses'] !== true,
    limits: anyLimit(limits) ? limits : null
  }
}

const SIZE_UNITS = /** @type {Record<string, number>} */ ({
  '': 1, b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 2 ** 10, mib: 2 ** 20, gib: 2 ** 30, tib: 2 ** 40
})

/**
 * Bytes: `25000000`, `25MB`, `24MiB`, `2.5GB`. Units are SI (kB, MB, GB,
 * TB) or binary (KiB, MiB, GiB, TiB), in any case.
 * @param {string} text
 * @param {string} flag
 */
function parseSize (text, flag) {
  const match = /^(\d+(?:\.\d+)?)\s*([a-z]*)$/i.exec(text.trim())
  const unit = match ? SIZE_UNITS[match[2].toLowerCase()] : undefined
  const bytes = match && unit ? Math.floor(Number(match[1]) * unit) : NaN
  if (!Number.isSafeInteger(bytes) || bytes < 1) {
    throw new Error(`${flag} takes a size, such as 25MB or 24MiB, got ${JSON.stringify(text)}`)
  }
  return bytes
}

const DURATION_UNITS = /** @type {Record<string, number>} */ ({ '': 1000, s: 1000, m: 60_000, h: 3_600_000 })

/**
 * Milliseconds, from `90`, `90s`, `15m`, `1.5h`: seconds without a unit.
 * @param {string} text
 * @param {string} flag
 */
function parseDuration (text, flag) {
  const match = /^(\d+(?:\.\d+)?)\s*([smh]?)$/i.exec(text.trim())
  const ms = match ? Math.round(Number(match[1]) * DURATION_UNITS[match[2].toLowerCase()]) : NaN
  if (!Number.isSafeInteger(ms) || ms < 1) {
    throw new Error(`${flag} takes a time, such as 90, 90s, 15m, or 2h, got ${JSON.stringify(text)}`)
  }
  return ms
}

/**
 * `<n>/<time>`: a bucket of n, refilled over the time.
 * @param {string} text
 * @param {string} flag
 */
function parseRate (text, flag) {
  const at = text.indexOf('/')
  if (at <= 0) throw new Error(`${flag} takes <n>/<time>, such as 128/10m, got ${JSON.stringify(text)}`)
  return { count: wholeNumber(text.slice(0, at).trim(), flag, 1), periodMs: parseDuration(text.slice(at + 1), flag) }
}

/**
 * @param {string} text
 * @param {string} flag
 * @param {number} min
 * @param {number} [max]
 */
function wholeNumber (text, flag, min, max = Number.MAX_SAFE_INTEGER) {
  if (!/^\d+$/.test(text) || Number(text) < min || Number(text) > max) {
    throw new Error(`${flag} must be a whole number from ${min}${max === Number.MAX_SAFE_INTEGER ? '' : ` to ${max}`}, got ${JSON.stringify(text)}`)
  }
  return Number(text)
}

/** @param {string} text */
function parseBootstrap (text) {
  return text.split(',').map((entry) => {
    const at = entry.lastIndexOf(':')
    const host = entry.slice(0, at)
    if (at <= 0 || !host) throw new Error(`--bootstrap takes host:port pairs, got ${JSON.stringify(entry)}`)
    return { host, port: wholeNumber(entry.slice(at + 1), '--bootstrap port', 1, 65535) }
  })
}

/** @param {ReturnType<typeof parse>} options */
function describeLog (options) {
  if (!options.pairingLog) return 'off'
  const what = options.includeAddresses ? 'with addresses' : 'without addresses'
  if (options.pairingLog === '-') return `stdout, ${what}`
  return `${options.pairingLog}, ${what}, kept ${options.retentionDays} days`
}

/** @param {import('./limits').LimitOptions | null} limits */
function describeLimits (limits) {
  if (!limits) return 'none'
  /** @type {string[]} */
  const parts = []
  if (limits.maxPairingBytes !== undefined) parts.push(`${limits.maxPairingBytes} bytes per pairing`)
  if (limits.maxPairingMs !== undefined) parts.push(`${limits.maxPairingMs / 1000} s per pairing`)
  if (limits.maxSessionsPerIp !== undefined) parts.push(`${limits.maxSessionsPerIp} sessions per address`)
  if (limits.maxPairingsPerIp !== undefined) parts.push(`${limits.maxPairingsPerIp} pairings per address`)
  if (limits.ipRate !== undefined) parts.push(`${limits.ipRate.count} sessions per address per ${limits.ipRate.periodMs / 1000} s`)
  if (limits.allowIps !== undefined) parts.push(`only from ${limits.allowIps.join(', ')}`)
  return parts.join('; ')
}

module.exports = { main, parse }
