import type { BillParseResult, MultimodalParseEnvelope } from '../types'

export interface DeterministicParserContext {
  fromEmail?: string | null
  subject?: string | null
  date?: string | null
  text: string
}

export interface DeterministicBankParser {
  readonly id: string
  readonly bankName: string
  /** 判断邮件是否匹配该银行正式账单模板 */
  match(ctx: DeterministicParserContext): boolean
  /** 执行确定性解析；若字段缺失或模板不匹配返回 null 以触发 LLM 回退 */
  parse(ctx: DeterministicParserContext): BillParseResult | BillParseResult[] | null
}

export interface DeterministicParseOutcome {
  matched: boolean
  parserId?: string
  envelope?: MultimodalParseEnvelope
  fallbackReason?: string
}
