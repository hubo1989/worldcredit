// lib/system-settings.server.ts — 运营开关（注册开关/维护模式/最低客户端版本）读取与短缓存。

import { getDb } from './db/client'

export interface MaintenanceModeConfig {
  enabled: boolean
  message: string
}

export interface MinClientVersionConfig {
  ios: string
  web?: string
}

export interface OperationalSettings {
  allow_registration: boolean
  maintenance_mode: MaintenanceModeConfig
  min_client_version: MinClientVersionConfig
}

const DEFAULT_SETTINGS: OperationalSettings = {
  allow_registration: true,
  maintenance_mode: { enabled: false, message: '' },
  min_client_version: { ios: '1.0.0' },
}

const CACHE_TTL_MS = 5_000

interface SettingsCacheEntry {
  db: object
  expiresAt: number
  value: OperationalSettings
}

const cacheRef = globalThis as unknown as { __worldcreditOpSettingsCache?: SettingsCacheEntry }

export function invalidateSystemSettingsCache(): void {
  delete cacheRef.__worldcreditOpSettingsCache
}

function parseJsonSafe(raw: string | null): unknown {
  if (raw === null || raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function normalizeBoolean(val: unknown, fallback: boolean): boolean {
  if (typeof val === 'boolean') return val
  if (val === 'true' || val === 1 || val === '1') return true
  if (val === 'false' || val === 0 || val === '0') return false
  return fallback
}

function normalizeMaintenanceMode(rawObj: unknown, legacyFlag: unknown): MaintenanceModeConfig {
  if (rawObj && typeof rawObj === 'object' && !Array.isArray(rawObj)) {
    const rec = rawObj as { enabled?: unknown; message?: unknown }
    return {
      enabled: normalizeBoolean(rec.enabled, false),
      message: typeof rec.message === 'string' ? rec.message : '',
    }
  }
  if (rawObj !== undefined) {
    return { enabled: normalizeBoolean(rawObj, false), message: '' }
  }
  if (legacyFlag !== undefined) {
    return { enabled: normalizeBoolean(legacyFlag, false), message: '' }
  }
  return { ...DEFAULT_SETTINGS.maintenance_mode }
}

function normalizeMinClientVersion(rawObj: unknown, legacyObj: unknown): MinClientVersionConfig {
  const source = rawObj ?? legacyObj
  if (typeof source === 'string' && source.trim()) {
    return { ios: source.trim() }
  }
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const rec = source as { ios?: unknown; web?: unknown }
    return {
      ios: typeof rec.ios === 'string' && rec.ios.trim() ? rec.ios.trim() : DEFAULT_SETTINGS.min_client_version.ios,
      ...(typeof rec.web === 'string' && rec.web.trim() ? { web: rec.web.trim() } : {}),
    }
  }
  return { ...DEFAULT_SETTINGS.min_client_version }
}

/**
 * 读取系统运营开关（兼容 snake_case 与管理后台既有 camelCase 键名）。
 * 内存缓存 5 秒且按 D1Database 实例隔离（测试换内存库自动失效）。
 */
export async function getOperationalSettings(opts?: { bypassCache?: boolean }): Promise<OperationalSettings> {
  const db = getDb()
  const dbRef = db as unknown as object
  const nowMs = Date.now()
  const cached = cacheRef.__worldcreditOpSettingsCache
  if (!opts?.bypassCache && cached && cached.db === dbRef && cached.expiresAt > nowMs) {
    return cached.value
  }

  let rows: Array<{ key: string; value: string }>
  try {
    const res = await db
      .prepare(
        `SELECT key, value FROM system_settings
         WHERE key IN ('allow_registration', 'enableRegistration', 'maintenance_mode', 'maintenanceMode', 'min_client_version', 'minClientVersion')`,
      )
      .all<{ key: string; value: string }>()
    rows = res.results ?? []
  } catch {
    return {
      allow_registration: DEFAULT_SETTINGS.allow_registration,
      maintenance_mode: { ...DEFAULT_SETTINGS.maintenance_mode },
      min_client_version: { ...DEFAULT_SETTINGS.min_client_version },
    }
  }

  const map = new Map<string, unknown>()
  for (const row of rows) {
    map.set(row.key, parseJsonSafe(row.value))
  }

  const allowRegRaw = map.has('allow_registration')
    ? map.get('allow_registration')
    : map.get('enableRegistration')

  const value: OperationalSettings = {
    allow_registration: normalizeBoolean(allowRegRaw, DEFAULT_SETTINGS.allow_registration),
    maintenance_mode: normalizeMaintenanceMode(
      map.get('maintenance_mode'),
      map.get('maintenanceMode'),
    ),
    min_client_version: normalizeMinClientVersion(
      map.get('min_client_version'),
      map.get('minClientVersion'),
    ),
  }

  cacheRef.__worldcreditOpSettingsCache = {
    db: dbRef,
    expiresAt: nowMs + CACHE_TTL_MS,
    value,
  }
  return value
}

/** 比较点分版本号：current < minRequired 返回 true。非法版本号视为不低于（避免误伤）。 */
export function isVersionBelow(current: string, minRequired: string): boolean {
  const parse = (v: string): number[] | null => {
    const cleaned = v.trim().replace(/^v/i, '').split(/[-+]/)[0]
    if (!cleaned || !/^\d+(?:\.\d+)*$/.test(cleaned)) return null
    return cleaned.split('.').map((part) => Number(part))
  }
  const curParts = parse(current)
  const minParts = parse(minRequired)
  if (!curParts || !minParts) return false
  const len = Math.max(curParts.length, minParts.length)
  for (let i = 0; i < len; i++) {
    const a = curParts[i] ?? 0
    const b = minParts[i] ?? 0
    if (a < b) return true
    if (a > b) return false
  }
  return false
}
