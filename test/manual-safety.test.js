import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'
import { apply, resolveConfig, restoreFromBackup, restoreFullFromArchive, ROUTE_PREFIX } from '../lib/index.js'
import { appendArchive, archivePathOf, readArchive } from '../lib/archive.js'
import { encodeLogAsync } from '../lib/vendor/compact-session.mjs'

const header = { type: 'session', id: 'session-manual', version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 }

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-manual-'))
  t.mock.method(os, 'homedir', () => home)
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = path.join(home, '.dsh')
  t.after(() => {
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
    fs.rmSync(home, { recursive: true, force: true })
  })
  const root = path.join(home, 'isolated')
  const dir = path.join(root, 'ws', header.id)
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const original = await encodeLogAsync(header, [])
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(file, original)
  const config = resolveConfig({ sessionsRoot: root, isolateRoots: true, scanOnBoot: false, watchCompaction: false, recordLedger: false })
  return { home, dir, file, config, original }
}

// Exercise the actual handlers, not a running server or a real session manager.
function routes(t, config) {
  const handlers = new Map()
  const detach = t.mock.fn()
  const services = {
    webServer: { register: ({ path, handler }) => handlers.set(path, handler) },
    sessions: { get: () => ({}), store: { get: () => ({ detach }) } },
  }
  apply({ get: (name) => services[name], effect: (start) => start() }, config)
  const request = async (route, body) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
    req.method = body === undefined ? 'GET' : 'POST'
    req.socket = { remoteAddress: '127.0.0.1' }
    req.url = ROUTE_PREFIX + route
    const res = { setHeader() {}, end(text) { this.json = JSON.parse(text) } }
    await handlers.get(req.url.split('?')[0])(req, res)
    return { status: res.statusCode, ...res.json }
  }
  return { detach, request }
}

test('manual dryRun refuses before detaching or deleting even with explicit confirmation', async (t) => {
  const { dir, file, config, original } = await fixture(t)
  const { detach, request } = routes(t, { ...config, dryRun: true })
  const legacy = path.join(dir, 'session.v3.jsonl.zstd')
  fs.writeFileSync(legacy, 'old')
  const fd = fs.openSync(path.join(dir, 'session.lock'), 'w')
  try {
    for (const route of ['/trim', '/restore', '/restore-full', '/legacy']) {
      const result = await request(route, { sessionId: header.id, backup: file + '.precompact-test', confirm: true })
      assert.equal(result.status, 409, route)
      assert.match(result.error, /dryRun/)
    }
  } finally {
    fs.closeSync(fd)
  }
  assert.equal(detach.mock.callCount(), 0)
  assert.deepEqual(fs.readFileSync(file), original)
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'old')
})

test('manual routes never discover or remove another root in isolated mode', async (t) => {
  const { home, file, config } = await fixture(t)
  assert.throws(() => resolveConfig({ isolateRoots: true }), /sessionsRoot/)
  const outside = path.join(home, '.dsh', 'sessions', 'ws', 'session-outside')
  fs.mkdirSync(outside, { recursive: true })
  fs.symlinkSync(outside, path.join(config.sessionsRoot, 'ws', 'session-outside'), 'dir')
  const other = path.join(outside, path.basename(file))
  const legacy = path.join(outside, 'session.v3.jsonl.zstd')
  for (const name of [other, other + '.precompact-1', legacy, file + '.precompact-1']) fs.writeFileSync(name, 'sentinel')
  const pluginDir = path.join(home, '.dsh', 'dsh-log-trim')
  fs.mkdirSync(pluginDir)
  fs.writeFileSync(path.join(pluginDir, 'ledger.json'), JSON.stringify({ sessions: { outside: {} } }))
  fs.writeFileSync(path.join(pluginDir, 'scan-memory.json'), JSON.stringify({ [file]: { title: 'outside' } }))
  const { request } = routes(t, config)
  const update = await request('/config', { isolateRoots: false, sessionsRoot: outside })
  assert.equal(update.saved, false)
  assert.equal(update.config.sessionsRoot, config.sessionsRoot)
  assert.equal(update.config.isolateRoots, true)
  assert.equal(fs.existsSync(path.join(pluginDir, 'config.json')), false)
  for (const route of ['/trim', '/restore', '/restore-full']) {
    const result = await request(route, { sessionId: 'session-outside', backup: other + '.precompact-1' })
    assert.equal(result.status, 404, route)
  }
  assert.equal((await request('/archive?sessionId=session-outside')).status, 404)
  const listed = await request('/backups')
  assert.equal(listed.total, 1)
  assert.equal(listed.backups[0].title, '')
  assert.deepEqual((await request('/ledger')).sessions, {})
  assert.equal((await request('/legacy')).files, 0)
  assert.equal((await request('/legacy', { confirm: true })).removed, 0)
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'sentinel')
})

test('restore rejects a foreign session id even under a local backup filename', async (t) => {
  const { dir, file, config, original } = await fixture(t)
  const backup = file + '.precompact-1'
  fs.writeFileSync(backup, await encodeLogAsync({ ...header, id: 'session-other' }, []))
  const before = fs.readdirSync(dir)
  const result = await restoreFromBackup(file, backup, config)
  assert.equal(result.ok, false)
  assert.match(result.error, /会话 id/)
  assert.deepEqual(fs.readFileSync(file), original)
  assert.deepEqual(fs.readdirSync(dir), before)
})

test('a good archive prefix cannot hide damaged frames, trailing bytes or malformed rows', async (t) => {
  const { dir, file, config, original } = await fixture(t)
  const event = { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }
  const next = { type: 'turn/end', seq: 1, time: 2, data: { turn: 1 } }
  appendArchive(file, [event])
  const archive = archivePathOf(file)
  const prefix = fs.readFileSync(archive)
  appendArchive(file, [event, next])
  assert.deepEqual(readArchive(file), [event, next])
  const complete = fs.readFileSync(archive)
  const before = fs.readdirSync(dir)
  for (const damaged of [
    complete.subarray(0, -1),
    Buffer.concat([prefix, Buffer.from('!')]),
    Buffer.concat([prefix, zlib.zstdCompressSync('not JSON\n')]),
    Buffer.concat([prefix, zlib.zstdCompressSync('{"type":"turn/end","seq":1}\n')]),
    Buffer.concat([Buffer.from('!'), complete]),
  ]) {
    fs.writeFileSync(archive, damaged)
    const result = await restoreFullFromArchive(file, config)
    assert.equal(result.ok, false)
    assert.match(result.error, /拒绝部分还原/)
    assert.throws(() => appendArchive(file, [event, next]))
    assert.deepEqual(fs.readFileSync(file), original)
    assert.deepEqual(fs.readFileSync(archive), damaged)
    assert.deepEqual(fs.readdirSync(dir), before)
  }
})
