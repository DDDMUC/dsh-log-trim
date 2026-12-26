import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as trim from '../lib/index.js'
import { commitTrim, encodeLogAsync, readLogAsync } from '../lib/vendor/compact-session.mjs'
import { applyLossless, applyStreamOnly, planLossless } from '../lib/lossless.js'
import { appendArchive, archivePathOf } from '../lib/archive.js'
import { watchSessions } from '../lib/watcher.js'

async function fixture(t, count, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-automatic-'))
  t.mock.method(os, 'homedir', () => home)
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const root = path.join(home, 'isolated')
  const dir = path.join(root, 'ws', 'session-safety')
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.mkdirSync(dir, { recursive: true })
  const config = trim.resolveConfig({
    sessionsRoot: root, isolateRoots: true, recordLedger: false, scanOnBoot: false,
    repairOnBoot: false, streamOnBoot: false, ...overrides,
  })
  const events = []
  const add = (type, data, surfaceOp) => events.push({ seq: events.length, time: events.length, type, data, surfaceOp })
  const user = (text, source = { kind: 'user' }) => ({ id: `m${events.length}`, role: 'user', content: [{ type: 'text', text }], source })
  add('user/message', user('initial'), 'append')
  for (let i = 0; i < count; i++) {
    const seq = events.length
    add('user/message', user(`turn ${i}`), 'append')
    add('user/message', user(`summary ${i}`, { kind: 'compact-checkpoint', compactionId: `c${i}` }),
      { op: 'replace', startSeq: seq, endSeq: seq })
  }
  // Deliberately invalid settlement: staging must be rejected, never copied back.
  add('assistant/message', { turn: 1, step: 1, usage: { totalTokens: 1 }, stream: [{ type: 'text', text: 'old' }], message: { role: 'assistant', content: [] } }, 'append')
  const bytes = await encodeLogAsync({ type: 'session', id: 'session-safety', version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 }, events)
  fs.writeFileSync(file, bytes)
  const writes = t.mock.method(fs.promises, 'writeFile')
  const unchanged = () => {
    assert.deepEqual(fs.readFileSync(file), bytes)
    assert.deepEqual(fs.readdirSync(dir), [path.basename(file)])
  }
  return { file, config, writes, unchanged, home }
}

test('boot: a setup window and two checkpoints cannot enable rebuild, even when opted in', async (t) => {
  const { file, config, writes, unchanged } = await fixture(t, 2, { rebuildFallback: true })
  assert.equal((await trim.estimate(file, 2)).realWindows, 2)
  const summary = await trim.runScan(config)
  assert.equal(summary.scanned, 1)
  assert.equal(writes.mock.callCount(), 0)
  assert.match(summary.skipped[0].reason, /未到 4/)
  unchanged()
})

test('boot: dryRun covers stream cleanup, lossless cleanup, archives and disabled window mode', async (t) => {
  const { config, writes, unchanged } = await fixture(t, 4, { dryRun: true, streamOnBoot: true, losslessOnBoot: true, perfectBackup: true })
  for (const trimOnBoot of [true, false]) {
    const result = await trim.runScan({ ...config, trimOnBoot })
    assert.equal(writes.mock.callCount(), 0)
    assert.deepEqual(result.failed, [])
    assert.equal(result.trimmed.length, trimOnBoot ? 1 : 0)
    if (trimOnBoot) assert.equal(result.trimmed[0].dryRun, true)
  }
  unchanged()
})

test('boot: disabling both trim and stream cleanup does not trigger a second stream pass', async (t) => {
  const { config, writes, unchanged } = await fixture(t, 1, { trimOnBoot: false })
  await trim.runScan(config)
  assert.equal(writes.mock.callCount(), 0)
  unchanged()
})

test('boot: disabled maintenance does not enumerate, restore or clean sessions', async (t) => {
  const { config, writes, unchanged } = await fixture(t, 4, { enabled: false, repairOnBoot: true, streamOnBoot: true })
  const summary = await trim.runScan(config)
  assert.equal(summary.scanned, 0)
  assert.deepEqual(summary.failed, [])
  assert.equal(writes.mock.callCount(), 0)
  unchanged()
})

test('disposal: three checkpoints never enter a write path; dryRun and held locks are respected', async (t) => {
  const { file, config, writes, unchanged } = await fixture(t, 3)
  for (const rebuildFallback of [false, true]) {
    const outcome = await trim.trimIdleSession(file, { ...config, rebuildFallback })
    assert.match(outcome.reason, /未到 4/)
  }
  await trim.trimIdleSession(file, { ...config, dryRun: true, mode: 'rebuild' })
  const lock = path.join(path.dirname(file), 'session.lock')
  const fd = fs.openSync(lock, 'w')
  try {
    const outcome = await trim.trimIdleSession(file, { ...config, mode: 'rebuild' })
    assert.match(outcome.reason, /session.lock/)
  } finally {
    fs.closeSync(fd)
    fs.unlinkSync(lock)
  }
  assert.equal(writes.mock.callCount(), 0)
  unchanged()
})

test('watcher: dryRun and disabled monitoring never write; manual dryRun cannot create an archive', async (t) => {
  const { file, config, writes, unchanged } = await fixture(t, 4, { perfectBackup: true })
  for (const patch of [{ dryRun: true }, { enabled: false }, { watchCompaction: false }, { mode: 'lossless' }]) {
    await trim.onSessionTouch(file, { ...config, ...patch }, {})
  }
  await assert.rejects(trim.trimOne(file, { ...config, dryRun: true }), /dryRun/)
  assert.equal(writes.mock.callCount(), 0)
  unchanged()
})

test('watcher: only a live log under the configured root can schedule maintenance', async (t) => {
  const { file, config } = await fixture(t, 4, { perfectBackup: true })
  const archive = archivePathOf(file)
  appendArchive(file, (await readLogAsync(file)).events)
  for (const retry of [false, true]) await trim.onSessionTouch(archive, config, {}, retry)
  assert.equal(fs.existsSync(archivePathOf(archive)), false)
  let fire
  t.mock.method(fs, 'watch', (_root, _opts, callback) => { fire = callback; return { close() {} } })
  const seen = []
  const stop = watchSessions(config.sessionsRoot, f => seen.push(f), { debounceMs: 0 })
  t.after(stop)
  for (const name of [file, archive, file + '.bak', path.join(config.sessionsRoot, '..', 'session-else', path.basename(file))]) {
    fire('change', path.relative(config.sessionsRoot, name))
  }
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.deepEqual(seen, [file])
})

test('lossless: a plan no longer applies after the host appends a message and closes', async (t) => {
  const { file, config } = await fixture(t, 1, { minDroppableEvents: 1, minRatio: 0 })
  const { header } = await readLogAsync(file)
  const message = (seq) => ({ type: 'user/message', seq, time: seq, surfaceOp: 'append', data: {
    id: `m${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `hello ${seq}` }],
  } })
  const events = Array.from({ length: 40 }, (_, i) => message(i))
  events.push({ ...message(40), surfaceOp: { op: 'replace', startSeq: 1, endSeq: 39 } })
  fs.writeFileSync(file, await encodeLogAsync(header, events))
  const plan = await planLossless(file, config)
  assert.equal(plan.should, true, plan.reason)
  const current = await encodeLogAsync(header, [...events, message(41)])
  fs.writeFileSync(file, current)
  await assert.rejects(applyLossless(file, config, plan, { verify: false }), /日志已变化/)
  assert.deepEqual(fs.readFileSync(file), current)
})

test('a rejected staged log leaves neither partial writes nor a replacement', async (t) => {
  const { file, unchanged, writes } = await fixture(t, 1)
  await assert.rejects(applyStreamOnly(file, 0, { record: false }), /校验/)
  assert.equal(writes.mock.callCount(), 1)
  unchanged()
})

test('a plugin-only validation failure is not proof of corruption and cannot trigger automatic rollback', async (t) => {
  const { file, config } = await fixture(t, 0)
  const header = { type: 'session', id: 'session-safety', version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 }
  // This log passes the host's decoder and restore checks. The plugin separately
  // requires a protected system head for its rewritten logs.
  const original = await encodeLogAsync(header, [{ seq: 0, time: 1, type: 'user/message', surfaceOp: 'append',
    data: { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'keep' }] } }])
  fs.writeFileSync(file, original)
  fs.writeFileSync(file + '.precompact-old', await encodeLogAsync(header, []))
  const verdict = await trim.repairIfCorrupt(file, config)
  assert.equal(verdict?.failed, true)
  assert.deepEqual(fs.readFileSync(file), original)
  assert.deepEqual(trim.backupsOf(file), [file + '.precompact-old'])
})

test('commit refuses a session reopened during validation', async (t) => {
  const { file, unchanged } = await fixture(t, 0)
  const staging = file + '.staging-test'
  const lock = path.join(path.dirname(file), 'session.lock')
  fs.writeFileSync(staging, 'new')
  const fd = fs.openSync(lock, 'w')
  try {
    await assert.rejects(commitTrim({ staging, backup: file + '.precompact-test' }, file), /session.lock/)
  } finally {
    fs.closeSync(fd)
    fs.unlinkSync(lock)
  }
  unchanged()
})
