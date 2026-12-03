'use strict'

// Adhal's own CLIs through sluice with a byte cap: what Adhal's gate 5
// cut-off test (cli/test/relay.test.js in Adhal, against its test relay's
// `cutAfterBytes`) checks, against this relay instead. A cut drop has both
// CLIs say a relay can end a connection on a limit of its own, and the
// same file sent again with a new code resumes through a relay that does
// not cut. Adhal's RELAY-HOSTS.md §6.
//
// Opt-in, because it needs a clone of Adhal with its dependencies
// installed (`pnpm install --frozen-lockfile` there):
//
//   ADHAL_DIR=/path/to/adhal node --test test/adhal.test.js
//
// Both CLIs load Adhal's preload that makes every hole punch fail, so the
// drop can only connect through the relay.

const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawn } = require('node:child_process')
const HyperDHT = require('hyperdht')
const createTestnet = require('hyperdht/testnet')
const { startRelay } = require('../src/relay')
const { until } = require('../test-helpers/relay')

const ADHAL_DIR = process.env.ADHAL_DIR

test('Adhal\'s CLIs, cut off by sluice\'s byte cap, say a relay may have ended it, and resume through sluice', { skip: ADHAL_DIR ? false : 'set ADHAL_DIR to a clone of Adhal to run it', timeout: 180_000 }, async (t) => {
  const adhal = /** @type {string} */ (ADHAL_DIR)
  const SEND = path.join(adhal, 'cli', 'src', 'swarm-send.js')
  const RECEIVE = path.join(adhal, 'cli', 'src', 'swarm-receive.js')
  const FAIL_PUNCH = path.join(adhal, 'cli', 'test-helpers', 'fail-punch-preload.js')
  const { generateCode, PREFIX_BOUNDARY } = require(require.resolve('@ad-hal/engine', { paths: [path.join(adhal, 'cli')] }))

  const testnet = await createTestnet(5)
  t.after(() => testnet.destroy())
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sluice-adhal-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const bytes = crypto.randomBytes(8 * 1024 * 1024)
  const source = path.join(dir, 'payload.bin')
  fs.writeFileSync(source, bytes)
  const out = path.join(dir, 'out')
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
  const env = { ...process.env, ADHAL_BOOTSTRAP: JSON.stringify(testnet.bootstrap), ADHAL_JOIN_TIMEOUT: '30000' }

  /**
   * @param {string} script
   * @param {string[]} args
   * @param {string} code
   */
  const run = (script, args, code) => {
    const child = spawn(process.execPath, ['--require', FAIL_PUNCH, script, ...args], { env })
    t.after(() => { if (child.exitCode === null) child.kill() })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.stdin.end(`${code}\n`)
    /** @type {Promise<number | null>} */
    const exited = new Promise((resolve) => child.on('exit', (status) => resolve(status)))
    const events = () => stdout.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
    return { child, exited, events, output: () => `${stdout}\n${stderr}` }
  }
  /** @param {any[]} events @param {string} name */
  const one = (events, name) => {
    const found = events.filter((e) => e.event === name)
    assert.strictEqual(found.length, 1, `one ${name} event`)
    return found[0]
  }
  /** @param {any} relay @param {string} label */
  const relayedDrop = async (relay, label) => {
    const code = generateCode()
    const rx = run(RECEIVE, ['-', out, '--json', '--yes'], code)
    await until(() => {
      if (rx.child.exitCode !== null) throw new Error(`${label}: the receiver exited:\n${rx.output()}`)
      return rx.events().some((e) => e.event === 'announced')
    }, 20_000)
    const tx = run(SEND, ['-', source, '--json', `--relay=${relay.publicKey.toString('hex')}`], code)
    const [rxCode, txCode] = await Promise.all([rx.exited, tx.exited])
    return { rxCode, txCode, rx: rx.events(), tx: tx.events(), output: `--- ${label} receiver\n${rx.output()}\n--- ${label} sender\n${tx.output()}` }
  }

  // 3 MiB across both legs, against an 8 MiB file: the cut lands past a
  // resume boundary, so there is something to resume.
  /** @type {any[]} */
  const records = []
  const capped = await startRelay({
    keyPair: HyperDHT.keyPair(),
    bootstrap: testnet.bootstrap,
    limits: { maxPairingBytes: 3 * 1024 * 1024 },
    log: { write: (record) => records.push(record) }
  })
  t.after(() => capped.close())
  const first = await relayedDrop(capped, 'cut')
  assert.ok((capped.limits?.cut.bytes ?? 0) >= 1, `sluice cut the pairing\n${first.output}`)
  assert.strictEqual(first.txCode, 1, first.output)
  assert.strictEqual(first.rxCode, 1, first.output)
  assert.strictEqual(one(first.tx, 'paired').relayed, true)
  const txFailed = one(first.tx, 'failed')
  const rxFailed = one(first.rx, 'failed')
  for (const [failed, side] of [[txFailed, 'sender'], [rxFailed, 'receiver']]) {
    assert.strictEqual(failed.connection.relayed, true, `${side} ended through the relay`)
    assert.match(failed.message, /This connection went through a relay, which can end a connection on a limit of its own/, `${side}\n${first.output}`)
  }
  assert.ok(rxFailed.partial, `the receiver kept a partial to resume from\n${first.output}`)
  assert.match(rxFailed.message, /send it again, with a new code, and the transfer resumes/)

  // What the note says: a new code, the same file and folder, through a
  // sluice with no cap.
  const open = await startRelay({ keyPair: HyperDHT.keyPair(), bootstrap: testnet.bootstrap })
  t.after(() => open.close())
  const second = await relayedDrop(open, 'resume')
  assert.strictEqual(second.txCode, 0, second.output)
  assert.strictEqual(second.rxCode, 0, second.output)
  assert.strictEqual(one(second.rx, 'paired').relayed, true, 'the resume went through the relay too')
  const done = one(second.rx, 'done')
  assert.strictEqual(done.sha256, sha256)
  assert.strictEqual(done.resumedFrom, Math.floor(rxFailed.partial.bytes / PREFIX_BOUNDARY) * PREFIX_BOUNDARY)
  assert.ok(done.resumedFrom > 0, 'it resumed rather than starting over')

  await capped.close()
  assert.ok(records.some((r) => r.type === 'pairing' && r.cut === 'bytes'), 'the pairing log says the cap cut it')
})
