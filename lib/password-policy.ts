// lib/password-policy.ts — 密码策略与认证请求通用解析。
//
// 注册 / 改密 / 重置密码三个端点共用同一份长度下限、上限与文案，
// 避免出现「注册允许 6 位、改密要求 8 位」这类口径漂移。
// 只约束「设置新密码」，登录校验不套用下限（历史 6 位密码必须仍可登录）。

export const MIN_PASSWORD_LENGTH = 8
export const MAX_PASSWORD_LENGTH = 128

export { NO_STORE_HEADERS } from './no-store-headers'

export type PasswordValidation =
  | { ok: true; password: string }
  | { ok: false; error: string }

export function newPasswordLengthError(): string {
  return `密码长度须在 ${MIN_PASSWORD_LENGTH}–${MAX_PASSWORD_LENGTH} 个字符之间`
}

/** 校验并归一化新密码（注册 / 改密 / 重置共用）。 */
export function validateNewPassword(value: unknown): PasswordValidation {
  if (typeof value !== 'string' || value.length === 0) {
    return { ok: false, error: newPasswordLengthError() }
  }
  if (value.length < MIN_PASSWORD_LENGTH || value.length > MAX_PASSWORD_LENGTH) {
    return { ok: false, error: newPasswordLengthError() }
  }
  return { ok: true, password: value }
}

/**
 * 严格解析布尔开关：只有真正的 boolean 才生效，
 * 字符串 "false" / 数字 0 之类一律回落默认值，避免客户端误传导致意外签发令牌。
 */
export function parseBooleanFlag(value: unknown, defaultValue: boolean): boolean {
  if (typeof value === 'boolean') return value
  return defaultValue
}
