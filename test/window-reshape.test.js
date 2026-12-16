// 结构重建路径的纯函数：视图指纹比较与候选切点。
import test from 'node:test'
import assert from 'node:assert/strict'

import { candidateCuts, sameView, viewSignature } from '../lib/window-reshape.js'

const msg = (seq, text, extra = {}) => ({
  seq,
  type: 'user/message',
  surfaceOp: 'append',
  data: { message: { role: 'user', content: [{ type: 'text', text }] }, ...extra },
})
const sys = (seq, text) => ({
  seq,
  type: 'system/message',
  surfaceOp: 'append',
  data: { message: { role: 'system', content: [{ type: 'text', text }] } },
})

test('viewSignature：对话与系统提示词分开计数，顺序照 visible 原样', () => {
  const events = [sys(0, 'S'), msg(1, 'a'), msg(2, 'b')]
  const sig = viewSignature(events)
  assert.equal(sig.dialog.length, 2)
  assert.equal(sig.system.length, 1)
  assert.equal(sameView(sig, viewSignature(events)), true)
})

test('sameView：对话顺序/内容变了就不算相同', () => {
  const a = viewSignature([sys(0, 'S'), msg(1, 'a'), msg(2, 'b')])
  const swapped = viewSignature([sys(0, 'S'), msg(2, 'b'), msg(1, 'a')])
  assert.equal(sameView(a, swapped), false, '对话顺序变了')
  const changed = viewSignature([sys(0, 'S'), msg(1, 'a'), msg(2, 'b!')])
  assert.equal(sameView(a, changed), false, '对话内容变了')
})

test('sameView：系统提示词允许多一条（renumber 搬家会复制一条）但不能少', () => {
  const left = viewSignature([sys(0, 'S'), msg(1, 'a')])
  const more = viewSignature([sys(0, 'S'), msg(1, 'a'), sys(9, 'S2')])
  assert.equal(sameView(left, more), true)
  const fewer = viewSignature([msg(1, 'a')])
  assert.equal(sameView(left, fewer), false)
})

test('candidateCuts：只挑开头带 system/message 或 compaction/start 的 turn', () => {
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'system/message', data: {} },
    { seq: 2, type: 'user/message', surfaceOp: 'append', data: {} },
    { seq: 3, type: 'turn/end', data: { turn: 1 } },
    { seq: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, type: 'user/message', surfaceOp: 'append', data: {} },
    { seq: 6, type: 'turn/end', data: { turn: 2 } },
    { seq: 7, type: 'turn/start', data: { turn: 3 } },
    { seq: 8, type: 'compaction/start', data: { compactionId: 'c1' } },
    { seq: 9, type: 'turn/end', data: { turn: 3 } },
  ]
  assert.deepEqual(candidateCuts(events), [7, 0], '倒序：最靠后的候选先试')
})
