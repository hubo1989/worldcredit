// lib/no-store-headers.ts — 认证与账号类响应的统一缓存头。
//
// 各认证端点过去各自内联一份 `NO_STORE_HEADERS`，容易在改动中漏掉某一处，
// 导致含敏感状态的响应被中间层缓存；这里收敛为单一来源。

export const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' }
