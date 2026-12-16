// 窗口对切的规则：什么时候切、切在哪、历史怎么追加与去重。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { KEEP_WINDOWS_EVEN, KEEP_WINDOWS_ODD, SPLIT_MIN, SPLIT_STEP, historySlicePath, keepWindowsFor, listHistorySlices, planHistorySlices, readSliceMeta, shouldSplit, splitPoint, writeHistorySlice } from '../lib/window-split.js'
import { encodeLogAsync, readLogAsync, windowsOf } from '../lib/vendor/compact-session.mjs'

const at = (seq, type, data) => ({ seq, time: 1000 + seq, type, data })
const human = (seq, text) => at(seq, 'user/message', { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (seq, text) => at(seq, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] }, usage: { totalTokens: 10 } })

function checkpoint(seq, id, startSeq, endSeq) {
  const event = at(seq, 'user/message', {
    role: 'user',
    content: [{ type: 'text', text: 'checkpoint\n\n<compacted-summary>' + id + '</compacted-summary>' }],
    source: { kind: 'compact-checkpoint', compactionId: id },
  })
  event.surfaceOp = { op: 'replace', startSeq, endSeq }
  return event
}

/** 一份有 n 个检查点窗口的最小事件流。 */
function sessionWith(windows) {
  const events = [human(1, 'start')]
  let seq = 2
  for (let index = 0; index < windows; index += 1) {
    const turnStart = seq
    events.push(human(seq, 'turn ' + index))
    events.push(assistant(seq + 1, 'reply ' + index))
    seq += 2
    events.push(checkpoint(seq, 'cmp-' + index, turnStart, seq - 1))
    seq += 1
    events.push(human(seq, 'after ' + index))
    events.push(assistant(seq + 1, 'tail ' + index))
    seq += 2
  }
  return events
}

test('判定：不少于 4 个窗口就切，奇偶都切', () => {
  assert.equal(SPLIT_STEP, 2)
  assert.equal(SPLIT_MIN, 4)
  const cases = [[0, false], [1, false], [2, false], [3, false], [4, true], [5, true], [6, true], [7, true], [8, true]]
  for (const [total, expected] of cases) {
    const windows = Array.from({ length: total }, (_, index) => ({ checkpointSeq: index === 0 ? null : 10 + index }))
    const decision = shouldSplit(windows)
    assert.equal(decision.split, expected, `${total} 个窗口应对应 ${expected}`)
    assert.equal(decision.windows, total)
    if (expected === false) assert.ok(decision.reason.length > 0, '不切要给理由')
  }
})

test('保留数：偶数留 2、奇数留 3，切掉的永远是偶数', () => {
  assert.equal(KEEP_WINDOWS_EVEN, 2)
  assert.equal(KEEP_WINDOWS_ODD, 3)
  for (const total of [4, 5, 6, 7, 8, 9, 10]) {
    const keep = keepWindowsFor(total)
    assert.equal(keep, total % 2 === 0 ? 2 : 3, `${total} 窗应留 ${total % 2 === 0 ? 2 : 3}`)
    assert.equal((total - keep) % 2, 0, `${total} 窗被切掉的数量必须是偶数`)
  }
})

test('切片命名：同目录、固定宽度、字典序即时间序', () => {
  const logFile = path.join('/tmp', 'session-abc', 'session.v4.jsonl.zstd')
  const first = historySlicePath(logFile, 1)
  const second = historySlicePath(logFile, 2)
  const tenth = historySlicePath(logFile, 10)
  assert.equal(first, logFile + '.h-001')
  assert.equal(second, logFile + '.h-002')
  assert.equal(tenth, logFile + '.h-010')
  assert.ok(first < second && second < tenth, '字典序必须等于编号序')
  assert.ok(first.startsWith(logFile), '切片紧挨着原日志')
})

test('切点：保留最后 2 个窗口，切在尾巴起点而不是检查点自己', () => {
  const events = sessionWith(4)
  const { cutSeq, realWindows } = splitPoint(events, 2)
  assert.equal(realWindows, 4)
  assert.ok(cutSeq !== null, '4 个窗口应当切得动')
  // 切点必须落在第三个检查点之前：留 2 窗意味着第 1、2 窗都被裁掉
  const third = events.filter((event) => event.surfaceOp !== undefined)[2]
  assert.ok(cutSeq <= third.seq, `切点 ${cutSeq} 应在第三个检查点 ${third.seq} 之前`)
  const windows = windowsOf(events)
  assert.equal(windows.length >= 4, true, '窗口数应不少于 4')
})

test('切点：窗口不够时返回 null，不假裁', () => {
  const events = sessionWith(2)
  const { cutSeq } = splitPoint(events, 2)
  assert.equal(cutSeq, null)
})

test('计划：6 窗切成 2 片（1–2、3–4），最后 2 窗留给宿主', () => {
  // 第 1 项是设置窗（无检查点），后面 6 个才是界面窗。
  const windows = [0, 100, 200, 300, 400, 500, 600].map((startSeq, index) => ({ index: index + 1, startSeq, checkpointSeq: index === 0 ? null : startSeq }))
  const plan = planHistorySlices(windows, { keep: 2, baseWindow: 1, startIndex: 1 })
  assert.equal(plan.length, 2, '6 个界面窗去掉最后 2 窗，剩 4 窗 = 2 片')
  assert.deepEqual(plan.map((s) => [s.firstWindow, s.lastWindow]), [[1, 2], [3, 4]])
  assert.equal(plan[0].fromSeq, 0, '第一片从日志开头起（含设置窗）')
  assert.equal(plan[0].toSeq, 300, '第一片到界面窗 3 的起点为止')
  assert.equal(plan[1].toSeq, 500, '第二片到界面窗 5 的起点为止（窗 5、6 留给宿主）')
  assert.deepEqual(plan.map((s) => s.index), [1, 2])
})

test('计划：续写时编号与窗口号接着上一片走', () => {
  const windows = [0, 100, 200, 300].map((startSeq, index) => ({ index: index + 1, startSeq, checkpointSeq: index === 0 ? null : startSeq }))
  const plan = planHistorySlices(windows, { keep: 2, baseWindow: 5, startIndex: 3 })
  assert.equal(plan.length, 1)
  assert.equal(plan[0].index, 3, '切片编号接着 2 往下')
  assert.deepEqual([plan[0].firstWindow, plan[0].lastWindow], [5, 6], '绝对窗口号接着 4 往下')
  assert.equal(plan[0].fromSeq, 0, '取 seq 用的是当前数组里的第 1 窗，不是绝对第 5 窗')
})

test('切片：第一行是元信息，事件紧跟其后，列表按编号升序', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-slices-'))
  const logFile = path.join(dir, 'session.v4.jsonl.zstd')
  const events = [human(1, 'a'), assistant(2, 'b')]
  const one = await writeHistorySlice(logFile, 1, events, { windows: [1, 2], fromSeq: 1, toSeq: 2, sessionId: 'session-test' })
  const two = await writeHistorySlice(logFile, 2, [human(3, 'c')], { windows: [3, 4], fromSeq: 3, toSeq: 3, sessionId: 'session-test' })
  assert.equal(one.path, historySlicePath(logFile, 1))
  assert.ok(fs.existsSync(one.path) && fs.existsSync(two.path))

  const list = listHistorySlices(logFile)
  assert.deepEqual(list.map((entry) => entry.index), [1, 2], '按编号升序')

  const meta = await readSliceMeta(one.path)
  assert.equal(meta.type, 'trim-history')
  assert.deepEqual(meta.windows, [1, 2], '最老的切片对应第 1、2 窗')
  assert.equal(meta.session, 'session-test')

  const readBack = await readLogAsync(one.path)
  assert.equal(readBack.events[0].type, 'trim-history', '元信息排在最前')
  assert.deepEqual(readBack.events.slice(1).map((event) => event.seq), [1, 2], '元信息之后的才是事件')

  fs.rmSync(dir, { recursive: true, force: true })
})

test('历史：encodeLogAsync 的多帧可被 readLogAsync 读回（追加不破坏结构）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trim-frames-'))
  const file = path.join(dir, 'x.history')
  const batch = Array.from({ length: 600 }, (_, index) => human(index + 1, 'line ' + index))
  const bytes = await encodeLogAsync({ type: 'session', id: 'session-x' }, batch)
  fs.writeFileSync(file, bytes)
  const read = await readLogAsync(file)
  assert.equal(read.events.length, 600, '每 256 条一帧，拼起来仍是 600 条')
  fs.rmSync(dir, { recursive: true, force: true })
})
