/**
 * 长截图检测、重叠纵向切片与多卡账单去重工具。
 *
 * 背景：云闪付、支付宝、微信「信用卡还款」账单列表页通常以手机长截图形式导入
 * （如 1170×8000 px，宽高比 1:5~1:15）。多模态视觉模型（VLM）会把单张超长图等比缩放
 * 到 ~2048px 边长上限，导致横向宽度被压到 ~200px、银行名与金额数字完全糊掉。
 *
 * 本模块在纯 TypeScript 层解析常见图片头尺寸（零原生依赖，兼容 Workers / Node），
 * 对达到长截图阈值的图片计算带重叠区的纵向切片，经 Cloudflare Images Binding 裁剪
 * 后分段送入 VLM，并对切片交界处重复识别到的同一张卡做确定性合并去重。
 */

import { resolveCanonicalBankKey } from './bank-aliases'
import type { ParsedStatementItem } from './types'

export interface ImageDimensions {
  width: number
  height: number
}

export interface VerticalSlice {
  index: number
  top: number
  height: number
  /** 距底边需要裁掉的像素数（供 Cloudflare Images trim.bottom 使用） */
  bottom: number
}

export interface LongScreenshotSliceOptions {
  /** 判定为长截图的最小高宽比（普通全面屏约 2.16，2.4 起稳定区分长截图） */
  minAspectRatio?: number
  /** 判定为长截图的最小像素高度 */
  minHeight?: number
  /** 单片最大高度像素 */
  maxSliceHeight?: number
  /** 相邻切片的重叠比例（默认 18%，确保单张卡行不会被腰斩漏认） */
  overlapRatio?: number
  /** 单张长截图最多切分片数，防止极端长图耗尽子请求或超时 */
  maxSlices?: number
}

export const LONG_SCREENSHOT_MIN_ASPECT_RATIO = 2.4
export const LONG_SCREENSHOT_MIN_HEIGHT = 2000
export const LONG_SCREENSHOT_MAX_SLICE_HEIGHT = 2048
export const LONG_SCREENSHOT_OVERLAP_RATIO = 0.18
export const LONG_SCREENSHOT_MAX_SLICES = 10
/** 单次 VLM 请求最多携带的切片数；超过时分批调用再合并去重，避免超长输出截断或超时。 */
export const MAX_SLICES_PER_VLM_CALL = 4

function readUint16BE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1]
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8)
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) >>> 0) +
    (bytes[offset + 1] << 16) +
    (bytes[offset + 2] << 8) +
    bytes[offset + 3]
  )
}

function readAscii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end))
}

function readPngDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 24) return null
  if (bytes[0] !== 0x89 || readAscii(bytes, 1, 8) !== 'PNG\r\n\x1a\n') return null
  if (readAscii(bytes, 12, 16) !== 'IHDR') return null
  const width = readUint32BE(bytes, 16)
  const height = readUint32BE(bytes, 20)
  return width > 0 && height > 0 ? { width, height } : null
}

function readGifDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 10) return null
  const header = readAscii(bytes, 0, 6)
  if (header !== 'GIF87a' && header !== 'GIF89a') return null
  const width = readUint16LE(bytes, 6)
  const height = readUint16LE(bytes, 8)
  return width > 0 && height > 0 ? { width, height } : null
}

function readWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 30) return null
  if (readAscii(bytes, 0, 4) !== 'RIFF' || readAscii(bytes, 8, 12) !== 'WEBP') return null
  const chunk = readAscii(bytes, 12, 16)
  if (chunk === 'VP8X' && bytes.length >= 30) {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16))
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (chunk === 'VP8 ' && bytes.length >= 30) {
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null
    const width = readUint16LE(bytes, 26) & 0x3fff
    const height = readUint16LE(bytes, 28) & 0x3fff
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (chunk === 'VP8L' && bytes.length >= 25) {
    if (bytes[20] !== 0x2f) return null
    const b0 = bytes[21]
    const b1 = bytes[22]
    const b2 = bytes[23]
    const b3 = bytes[24]
    const width = 1 + (((b1 & 0x3f) << 8) | b0)
    const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6))
    return width > 0 && height > 0 ? { width, height } : null
  }
  return null
}

function isJpegSofMarker(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  )
}

function readJpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset++
      continue
    }
    while (offset < bytes.length && bytes[offset] === 0xff) offset++
    if (offset >= bytes.length) break
    const marker = bytes[offset++]
    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue
    }
    if (offset + 1 >= bytes.length) break
    const segLen = readUint16BE(bytes, offset)
    if (segLen < 2 || offset + segLen > bytes.length) break
    if (isJpegSofMarker(marker)) {
      if (offset + 6 >= bytes.length) break
      const height = readUint16BE(bytes, offset + 3)
      const width = readUint16BE(bytes, offset + 5)
      return width > 0 && height > 0 ? { width, height } : null
    }
    offset += segLen
  }
  return null
}

/**
 * 纯二进制解析图片宽高（支持 PNG / JPEG / WebP / GIF）。
 * HEIC 或异常字节返回 null，由调用方按需回退到 ImagesBinding.info()。
 */
export function readImageDimensions(bytes: Uint8Array): ImageDimensions | null {
  return (
    readPngDimensions(bytes) ??
    readJpegDimensions(bytes) ??
    readWebpDimensions(bytes) ??
    readGifDimensions(bytes)
  )
}

export function isLongScreenshot(
  width: number,
  height: number,
  options?: Pick<LongScreenshotSliceOptions, 'minAspectRatio' | 'minHeight'>,
): boolean {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return false
  }
  const minAspectRatio = options?.minAspectRatio ?? LONG_SCREENSHOT_MIN_ASPECT_RATIO
  const minHeight = options?.minHeight ?? LONG_SCREENSHOT_MIN_HEIGHT
  return height >= minHeight && height / width >= minAspectRatio
}

/**
 * 为长截图计算带重叠区的纵向切片方案；非长截图返回空数组。
 */
export function computeLongScreenshotSlices(
  width: number,
  height: number,
  options?: LongScreenshotSliceOptions,
): VerticalSlice[] {
  if (!isLongScreenshot(width, height, options)) return []

  const maxSliceHeight = options?.maxSliceHeight ?? LONG_SCREENSHOT_MAX_SLICE_HEIGHT
  const overlapRatio = options?.overlapRatio ?? LONG_SCREENSHOT_OVERLAP_RATIO
  const maxSlices = Math.max(2, options?.maxSlices ?? LONG_SCREENSHOT_MAX_SLICES)

  let sliceHeight = Math.min(Math.max(Math.round(width * 1.8), 1200), maxSliceHeight)
  sliceHeight = Math.min(sliceHeight, height)
  let overlap = Math.round(sliceHeight * overlapRatio)
  let stride = Math.max(1, sliceHeight - overlap)

  // 若按默认单片高度会超过 maxSlices，则均匀放宽单片高度以覆盖整张长图，不裁丢底部卡片。
  const estimatedCount = 1 + Math.ceil(Math.max(0, height - sliceHeight) / stride)
  if (estimatedCount > maxSlices) {
    sliceHeight = Math.ceil(height / (1 + (maxSlices - 1) * (1 - overlapRatio)))
    sliceHeight = Math.min(height, Math.max(sliceHeight, 1200))
    overlap = Math.round(sliceHeight * overlapRatio)
    stride = Math.max(1, sliceHeight - overlap)
  }

  const slices: VerticalSlice[] = []
  let top = 0
  while (top < height && slices.length < maxSlices) {
    const remaining = height - top
    const actualHeight = Math.min(sliceHeight, remaining)
    const bottom = height - (top + actualHeight)
    slices.push({
      index: slices.length,
      top,
      height: actualHeight,
      bottom,
    })
    if (top + actualHeight >= height) break
    const nextTop = top + stride
    // 如果最后一段剩余不足一个完整 sliceHeight，贴齐底边以保留充足上下文。
    if (nextTop + sliceHeight >= height) {
      const lastTop = Math.max(top + 1, height - sliceHeight)
      if (lastTop > top) {
        slices.push({
          index: slices.length,
          top: lastTop,
          height: height - lastTop,
          bottom: 0,
        })
      }
      break
    }
    top = nextTop
  }

  return slices
}

export function normalizeBankKey(bankName: string | null | undefined): string {
  const canonical = resolveCanonicalBankKey(bankName)
  if (canonical) return canonical
  return (bankName ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s·\-_()（）]/g, '')
    .replace(/信用卡中心|信用卡|银行股份有限公司|股份有限公司/g, '')
}

function statementRichness(item: ParsedStatementItem): number {
  let score = 0
  if (item.bank_name) score += 2
  if (item.card_last4) score += 3
  if (item.bill_amount !== undefined && item.bill_amount !== null) score += 2
  if (item.due_date && item.due_date_status === 'exact') score += 3
  else if (item.due_date) score += 1
  if (item.bill_month) score += 2
  if (item.min_payment != null) score += 1
  if (item.statement_date) score += 1
  if (item.holder_hint) score += 1
  if (typeof item.confidence === 'number') score += item.confidence
  return score
}

/**
 * 缺卡尾号时的重叠切片合并告警。
 * 缺尾号合并属于「证据不足」的同卡推断：一旦合并，envelope.statements 数量减少，
 * 会绕过「一封邮件含多份账单」的自动入账拦截，因此必须保留人工核对。
 */
export const MISSING_TAIL_MERGE_WARNING = '长截图缺卡尾号合并，需人工核对'

function isSameCardBill(a: ParsedStatementItem, b: ParsedStatementItem): boolean {
  const bankA = normalizeBankKey(a.bank_name)
  const bankB = normalizeBankKey(b.bank_name)
  if (!bankA || !bankB || bankA !== bankB) return false

  const currA = (a.currency ?? 'CNY').trim().toUpperCase()
  const currB = (b.currency ?? 'CNY').trim().toUpperCase()
  if (currA !== currB) return false

  const amtA = a.bill_amount
  const amtB = b.bill_amount
  if (typeof amtA !== 'number' || typeof amtB !== 'number') return false
  if (Math.abs(amtA - amtB) > 0.005) return false

  // 两者都有明确还款日或账单月且不相同，视作不同账期而非重叠切片重复。
  if (a.due_date && b.due_date && a.due_date !== b.due_date) return false
  if (a.bill_month && b.bill_month && a.bill_month !== b.bill_month) return false

  const tailA = (a.card_last4 ?? '').trim()
  const tailB = (b.card_last4 ?? '').trim()
  if (tailA && tailB) {
    return tailA === tailB
  }

  // 至少一方缺尾号（常见于长截图分片边缘截断或无尾号列表行），此时属于「证据不足的同卡推断」：
  // 只有在其它字段能互相印证时才允许合并，否则同银行两张同金额的不同卡会被误合并成一条
  // （并且另一方的尾号会被回填，导致张冠李戴、还绕过「多份账单需人工核对」的拦截）。

  // 0 元账单缺尾号时不盲目合并，避免误伤同银行多张 0 元卡。
  if (Math.abs(amtA) <= 0.005) return false

  // 账号尾号（account_tail，resolveBillAttribution 用它做账户匹配）冲突或只有一方可见时，
  // 说明两条候选指向不同账户或证据不一致，绝不合并。
  const accA = (a.account_tail ?? '').trim()
  const accB = (b.account_tail ?? '').trim()
  if (accA !== accB) return false

  // 最低还款额冲突时视为不同账单。
  const minA = a.min_payment ?? null
  const minB = b.min_payment ?? null
  if (minA !== null && minB !== null && Math.abs(minA - minB) > 0.005) return false

  // 缺尾号时要求双方都具备明确且一致的日期佐证（还款日或出账日），否则保持独立候选。
  const dueA = (a.due_date ?? '').trim()
  const dueB = (b.due_date ?? '').trim()
  const stmtA = (a.statement_date ?? '').trim()
  const stmtB = (b.statement_date ?? '').trim()
  const sameDue = Boolean(dueA) && dueA === dueB
  const sameStatementDate = Boolean(stmtA) && stmtA === stmtB
  return sameDue || sameStatementDate
}

function isMissingTailPair(a: ParsedStatementItem, b: ParsedStatementItem): boolean {
  const tailA = (a.card_last4 ?? '').trim()
  const tailB = (b.card_last4 ?? '').trim()
  return !(tailA && tailB)
}

function mergeDuplicateStatement(
  existing: ParsedStatementItem,
  incoming: ParsedStatementItem,
): ParsedStatementItem {
  const primary = statementRichness(incoming) > statementRichness(existing) ? incoming : existing
  const secondary = primary === incoming ? existing : incoming
  const warnings = [...new Set([...(primary.warnings ?? []), ...(secondary.warnings ?? [])])]
  return {
    ...secondary,
    ...primary,
    bank_name: primary.bank_name ?? secondary.bank_name,
    card_last4: primary.card_last4 ?? secondary.card_last4 ?? null,
    account_tail: primary.account_tail ?? secondary.account_tail ?? null,
    due_date: primary.due_date ?? secondary.due_date ?? null,
    due_date_status: primary.due_date
      ? primary.due_date_status
      : (secondary.due_date_status ?? primary.due_date_status),
    bill_month: primary.bill_month ?? secondary.bill_month,
    min_payment: primary.min_payment ?? secondary.min_payment ?? null,
    credit_limit: primary.credit_limit ?? secondary.credit_limit ?? null,
    statement_date: primary.statement_date ?? secondary.statement_date ?? null,
    statement_day: primary.statement_day ?? secondary.statement_day ?? null,
    holder_hint: primary.holder_hint ?? secondary.holder_hint ?? null,
    warnings,
  }
}

/**
 * 合并长截图重叠切片中重复识别到的同一张卡账单，保留信息更完整的一条并保持原顺序。
 */
export function deduplicateStatements(statements: ParsedStatementItem[]): ParsedStatementItem[] {
  const merged: ParsedStatementItem[] = []
  for (const item of statements) {
    const idx = merged.findIndex(existing => isSameCardBill(existing, item))
    if (idx === -1) {
      merged.push(item)
    } else {
      const existing = merged[idx]
      const mergedItem = mergeDuplicateStatement(existing, item)
      // 缺尾号合并必须留下人工核对标记，供 mayAutoCommit 拦截自动入账。
      if (isMissingTailPair(existing, item)) {
        const warnings = [...(mergedItem.warnings ?? [])]
        if (!warnings.includes(MISSING_TAIL_MERGE_WARNING)) warnings.push(MISSING_TAIL_MERGE_WARNING)
        merged[idx] = { ...mergedItem, warnings }
      } else {
        merged[idx] = mergedItem
      }
    }
  }
  return merged
}

/**
 * 判断一组解析结果是否属于「多卡列表」（例如云闪付/支付宝/微信还款列表页）
 * 而非「单卡多币种月结单」。
 */
export function isMultiCardStatementBatch(
  statements: Array<{ bank_name?: string | null; card_last4?: string | null; currency?: string | null }>,
): boolean {
  if (statements.length <= 1) return false
  const cardKeys = new Set<string>()
  for (const s of statements) {
    const bank = normalizeBankKey(s.bank_name)
    const tail = (s.card_last4 ?? '').trim()
    if (bank || tail) {
      cardKeys.add(`${bank}|${tail}`)
    }
  }
  return cardKeys.size > 1
}
