// 还原：切片 + 当前日志拼回完整日志（不接入口，只验能力）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { collectWhole, dedupeSystem, restoreWindowLog, shiftEvent } from '../lib/window-restore.js'
import { encodeLogAsync, readLogAsync } from '../lib/vendor/compact-session.mjs'
import { writeHistorySlice } from '../lib/window-split.js'

const at = (seq, type, data) => ({ seq, time: 1000 + seq, type, data })
const human = (seq, text) => at(seq, 'user/message', { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (seq, text) => at(seq, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] }, usage: { totalTokens: 10 } })
const system = (seq, text) => at(seq, 'system/message', { role: 'system', content: [{ type: 'text', text }] })

function checkpoint(seq, id, startSeq, endSeq) {
  const event = at(seq, 'user/message', {
    role: 'user',
    content: [{ type: 'text', text: 'checkpoint' }],
    source: { kind: 'compact-checkpoint', compactionId: id },
  })
  event.surfaceOp = { op: 'replace', startSeq, endSeq }
  return event
}

test('平移：seq 与内部引用一起搬，throughSeq 不动', () => {
  const event = {
    seq: 5,
    type: 'user/message',
    data: { headerSeq: 3, messageSeqs: [4, 5], shadowedRange: { start: 1, end: 2 }, throughSeq: 99, nested: { promptSeq: 7 } },
    surfaceOp: { op: 'replace', startSeq: 1, endSeq: 4 },
  }
  const moved = shiftEvent(event, 100)
  assert.equal(moved.seq, 105)
  assert.equal(moved.data.headerSeq, 103)
  assert.deepEqual(moved.data.messageSeqs, [104, 105])
  assert.deepEqual(moved.data.shadowedRange, { start: 101, end: 102 })
  assert.equal(moved.data.nested.promptSeq, 107, '嵌套字段也要搬')
  assert.equal(moved.data.throughSeq, 99, 'throughSeq 指另一个会话，不能动')
  assert.deepEqual(moved.surfaceOp, { op: 'replace', startSeq: 101, endSeq: 104 })
})

test('去重：只留第一条有内容的系统提示词', () => {
  const events = [system(1, '原始'), system(2, ''), system(3, '搬上来的副本'), human(4, 'hi')]
  const result = dedupeSystem(events)
  assert.equal(result.dropped, 1, '第二条非空系统提示词被丢')
  assert.deepEqual(result.events.map((event) => event.seq), [1, 2, 4])
  assert.equal(result.events[0].type, 'system/message')
})

test('拼接：切片在前、当前日志平移在后', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-restore-'))
  const logFile = path.join(dir, 'session.v4.jsonl.zstd')
  await writeHistorySlice(logFile, 1, [system(0, 'sys'), human(1, 'old')], { windows: [1, 2], fromSeq: 0, toSeq: 1 })
  await writeHistorySlice(logFile, 2, [human(3, 'older')], { windows: [3, 4], fromSeq: 3, toSeq: 3 })
  const current = [human(0, 'now'), assistant(1, 'reply')]
  fs.writeFileSync(logFile, await encodeLogAsync({ type: 'session', id: 'session-t' }, current))

  const whole = await collectWhole(logFile)
  assert.equal(whole.slices, 2)
  assert.equal(whole.events.length, 2 + 1 + 2, '切片 3 条 + 当前 2 条')
  assert.ok(whole.events[0].type === 'system/message', '最老的内容排最前')
  assert.ok(whole.events[3].seq > whole.events[2].seq, '当前日志被平移到了切片之后')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('还原：写出 .restored，seq 连续，不动原文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-restore2-'))
  const logFile = path.join(dir, 'session.v4.jsonl.zstd')
  await writeHistorySlice(logFile, 1, [system(0, 'sys'), human(1, 'old')], { windows: [1, 2], fromSeq: 0, toSeq: 1 })
  const current = [human(0, 'now'), assistant(1, 'reply')]
  const original = await encodeLogAsync({ type: 'session', id: 'session-r' }, current)
  fs.writeFileSync(logFile, original)

  const result = await restoreWindowLog(logFile, { verify: false })
  assert.equal(result.path, logFile + '.restored')
  assert.ok(fs.existsSync(result.path))
  assert.equal(fs.statSync(logFile).size, original.length, '原日志一个字节都不动')

  const read = await readLogAsync(result.path)
  const seqs = read.events.map((event) => event.seq)
  assert.deepEqual(seqs, seqs.map((_, index) => index), 'seq 从 0 连续')

  fs.rmSync(dir, { recursive: true, force: true })
})

test('还原：没有切片时拒绝，不产出空文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-restore3-'))
  const logFile = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(logFile, await encodeLogAsync({ type: 'session', id: 'session-n' }, [human(0, 'a')]))
  await assert.rejects(() => restoreWindowLog(logFile, { verify: false }), /没有历史切片/)
  fs.rmSync(dir, { recursive: true, force: true })
})
