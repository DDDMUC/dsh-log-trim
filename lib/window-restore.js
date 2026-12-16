/**
 * 还原：把「当前日志 + 历史切片」拼回一份 1…2n 窗的完整日志。
 *
 * 这是 `window-split.js` 的反向操作，但**不做入口**：插件只自动拆分，还原能力
 * 留在库里给调用方（未来的人工入口 / 脚本）用。
 *
 * 为什么不能直接拼文件：
 *   - 切片保留的是**原始 seq**；
 *   - 当前日志在拆分时被 `stageTrim` **重编号**过（从 0 起）。
 * 两边的 seq 会撞车，所有 `surfaceOp` / `*Seqs` / `headerSeq` 都指着旧号。所以
 * 还原要先把当前日志整体平移到切片之后（连同它内部的引用一起平移），再交给
 * `renumber` 统一重排、重编号、修引用。
 */

import fs from 'node:fs'
import path from 'node:path'

import {
  encodeLogAsync,
  readLogAsync,
  renumber,
  seededHeaderFor,
} from './vendor/compact-session.mjs'
import { SLICE_META_TYPE, listHistorySlices } from './window-split.js'

/** 改写记录的类型：它的 `targets` 里也是 seq。 */
const PATCH_EVENT_TYPE = 'plugin:dsh-edit-turn/patch'
/** 这些字段指向的是**本会话**的 seq。 */
const SEQ_FIELD_NAMES = new Set(['logFrom', 'logTo', 'rerunTurnEnd'])

/**
 * 把一条事件里的所有本会话 seq 引用平移 `offset`。
 *
 * 与 `renumber` 内部的重映射同一套字段规则：`*Seq`、`*Seqs`、`*Range{start,end}`、
 * 改写记录的 `targets`、以及 `surfaceOp`。`throughSeq` 指另一个会话，不动。
 *
 * @param {object} event - 原始事件。
 * @param {number} offset - 平移量。
 * @returns {object} 平移后的事件（新对象）。
 */
export function shiftEvent(event, offset) {
  const remap = (seq) => (Number.isSafeInteger(Number(seq)) ? Number(seq) + offset : null)
  const walk = (value) => {
    if (Array.isArray(value)) return value.map((item) => walk(item))
    if (value === null || typeof value !== 'object') return value
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (key === 'throughSeq') {
        out[key] = item
        continue
      }
      if (/Seqs$/.test(key) && Array.isArray(item)) {
        out[key] = item
          .map((seq) => (Number.isSafeInteger(seq) ? seq + offset : null))
          .filter((seq) => seq !== null)
        continue
      }
      if ((event.type === PATCH_EVENT_TYPE || event.type === 'image/offload') && key === 'targets' && Array.isArray(item)) {
        out[key] = item
          .filter((target) => target !== null && typeof target === 'object' && Number.isSafeInteger(target.seq))
          .map((target) => ({ ...target, seq: target.seq + offset }))
        continue
      }
      if (SEQ_FIELD_NAMES.has(key) && Number.isSafeInteger(item)) {
        out[key] = item + offset
        continue
      }
      if (/Seq$/.test(key) && Number.isSafeInteger(item)) {
        out[key] = item + offset
        continue
      }
      if (/Range$/.test(key) && item !== null && typeof item === 'object' && !Array.isArray(item)) {
        const start = Number.isSafeInteger(item.start) ? item.start + offset : null
        const end = Number.isSafeInteger(item.end) ? item.end + offset : null
        out[key] = start !== null && end !== null ? { ...item, start, end } : item
        continue
      }
      out[key] = walk(item)
    }
    return out
  }
  const next = { ...event, seq: Number(event.seq) + offset }
  if (event.data !== undefined && event.data !== null) next.data = walk(event.data)
  if (event.surfaceOp !== null && typeof event.surfaceOp === 'object') {
    const startSeq = remap(event.surfaceOp.startSeq)
    const endSeq = remap(event.surfaceOp.endSeq)
    if (startSeq !== null && endSeq !== null) next.surfaceOp = { ...event.surfaceOp, startSeq, endSeq }
  }
  return next
}

/**
 * 拼接：切片（按编号升序）在前，当前日志平移到其后。
 *
 * @param {string} logFile - 会话日志路径。
 * @returns {Promise<{ events: object[], header: object|null, slices: number, shifted: number }>}
 */
export async function collectWhole(logFile) {
  const slices = listHistorySlices(logFile)
  const current = await readLogAsync(logFile)
  const prefix = []
  let maxSeq = -1
  for (const slice of slices) {
    const { events } = await readLogAsync(slice.path)
    for (const event of events) {
      if (event.type === SLICE_META_TYPE) continue
      const seq = Number(event.seq)
      if (Number.isSafeInteger(seq) && seq > maxSeq) maxSeq = seq
      prefix.push(event)
    }
  }
  const offset = maxSeq + 1
  const shifted = current.events.map((event) => shiftEvent(event, offset))
  return { events: [...prefix, ...shifted], header: current.header, slices: slices.length, shifted: shifted.length }
}

/**
 * 只留一条系统提示词。
 *
 * 拆分时 `stageTrim` 会把系统提示词搬进保留区，切片里又有一份原始副本；拼回来
 * 就是两条。宿主认的是「第一个表面节点」，第二条留着只会让消息序列多一段。
 *
 * @param {object[]} events - 合并后的事件。
 * @returns {{ events: object[], dropped: number }}
 */
export function dedupeSystem(events) {
  const hasContent = (event) => {
    const blocks = Array.isArray(event?.data?.content)
      ? event.data.content
      : Array.isArray(event?.data?.message?.content) ? event.data.message.content : []
    return blocks.some((block) => block !== null && typeof block === 'object' && typeof block.text === 'string' && block.text.trim().length > 0)
  }
  const first = events.find((event) => (event.type === 'system/message' || event.type === 'developer/message') && hasContent(event))
  if (first === undefined) return { events, dropped: 0 }
  const seen = { system: false }
  const kept = events.filter((event) => {
    if ((event.type === 'system/message' || event.type === 'developer/message') && hasContent(event)) {
      if (seen.system === false && event.seq === first.seq) {
        seen.system = true
        return true
      }
      return false
    }
    return true
  })
  return { events: kept, dropped: events.length - kept.length }
}

/**
 * 还原一份完整日志。
 *
 * 产物写到 `<日志>.restored`，**绝不覆盖** `session.v4.jsonl.zstd`；
 * 想过宿主校验器就走 `verify: true`（默认），验不过不写。
 *
 * 没有历史切片时抛出——那说明这个会话从来没被拆过，本来就完整。
 *
 * @param {string} logFile - 会话日志路径。
 * @param {{ verify?: boolean }} [options] - 校验开关。
 * @returns {Promise<{ path: string, events: number, slices: number, dropped: number, bytes: number }>}
 */
export async function restoreWindowLog(logFile, options = {}) {
  const whole = await collectWhole(logFile)
  if (whole.slices === 0) throw new Error('没有历史切片，这份日志本来就是完整的')
  const deduped = dedupeSystem(whole.events)
  const renamed = renumber(deduped.events)
  const header = seededHeaderFor(whole.header, renamed.events)
  const target = `${logFile}.restored`
  const staging = `${target}.staging`
  const bytes = await encodeLogAsync(header, renamed.events)
  await fs.promises.writeFile(staging, bytes)

  if (options.verify !== false) {
    const { verifyLog } = await import('./vendor/verify-session-log.mjs')
    const check = await verifyLog(staging)
    if (check.ok !== true) {
      fs.rmSync(staging, { force: true })
      const bad = (check.checks ?? []).filter((item) => !item.ok).map((item) => `${item.name} ${item.detail}`).join('；')
      throw new Error(`还原结果没通过宿主校验，未写出：${bad}`)
    }
  }
  await fs.promises.rename(staging, target)
  return {
    path: target,
    events: renamed.events.length,
    slices: whole.slices,
    dropped: deduped.dropped,
    bytes: fs.statSync(target).size,
  }
}
