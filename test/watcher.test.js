// 尾帧读取与压缩计数：不解压全文也能知道刚刚压过。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { lastFrameEvents, newCompactions, readLastFrame } from '../lib/watcher.js'
import { encodeLogAsync } from '../lib/vendor/compact-session.mjs'

const at = (seq, type, data) => ({ seq, time: 1000 + seq, type, data })
const compactionEnd = (seq, id) => at(seq, 'compaction/end', { compactionId: id })

/** 拼一份多帧日志：每帧独立压缩，和宿主的写法一致。 */
function multiFrame(...frames) {
  return Buffer.concat(frames.map((events) => zlib.zstdCompressSync(
    Buffer.from(events.map((event) => JSON.stringify(event)).join('\n') + '\n', 'utf8'),
  )))
}

test('尾帧：只解最后一帧，前面的帧不参与', () => {
  const buf = multiFrame(
    [at(1, 'turn/start', { turn: 1 }), compactionEnd(2, 'cmp-a')],
    [at(3, 'turn/end', { turn: 1 }), compactionEnd(4, 'cmp-b')],
    [at(5, 'user/message', { content: [{ type: 'text', text: 'latest' }] })],
  )
  const events = lastFrameEvents(buf)
  assert.equal(events.length, 1, '只返回最后一帧')
  assert.equal(events[0].seq, 5)
})

test('尾帧：写了一半的文件返回 null，不抛错', () => {
  const full = multiFrame([compactionEnd(1, 'cmp-a')])
  const truncated = full.subarray(0, full.length - 6)
  assert.equal(lastFrameEvents(truncated), null)
})

test('计数：同一个压缩 id 只算一次，只认 compaction/end', () => {
  const seen = new Set()
  const events = [
    at(1, 'compaction/start', { compactionId: 'cmp-1' }),
    at(2, 'compaction/summary', { compactionId: 'cmp-1' }),
    compactionEnd(3, 'cmp-1'),
  ]
  const first = newCompactions(events, seen)
  assert.deepEqual(first.fresh, ['cmp-1'], '三条记录只产出一次窗口')
  assert.equal(first.hasCompaction, true)
  const again = newCompactions(events, seen)
  assert.deepEqual(again.fresh, [], '重复扫描不再计数')
  const unrelated = newCompactions([at(4, 'user/message', {})], seen)
  assert.deepEqual(unrelated.fresh, [])
  assert.equal(unrelated.hasCompaction, false)
})

test('真实文件的尾帧：读到最新一批事件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-tail-'))
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  const head = Array.from({ length: 300 }, (_, index) => at(index + 1, 'user/message', { i: index }))
  const tail = [compactionEnd(301, 'cmp-z')]
  fs.writeFileSync(file, Buffer.concat([
    await encodeLogAsync({ type: 'session', id: 'session-tail' }, head),
    await encodeLogAsync(null, tail),
  ]))
  const events = await readLastFrame(file)
  assert.equal(events.length, 1)
  assert.equal(events[0].type, 'compaction/end')
  assert.equal(events[0].data.compactionId, 'cmp-z')
  fs.rmSync(dir, { recursive: true, force: true })
})
