// lib/email-core/index.ts — shared email→bill pipeline used by BOTH the
// email-worker (Cloudflare Email Routing) and the Gmail pull sync engine.
// Keeping one copy is load-bearing: keepPaidStatus / 0 元账单 / 账单日回写等
// 口径曾因两份实现而漂移过（见 bills.ts 注释）。
export * from "./types";
export * from "./mime";
export * from "./holders";
export * from "./bank-aliases";
export * from "./bills";
export * from "./ai";
export * from "./due-date";
export * from "./cmb";
export * from "./deterministic-parsers";
export * from "./pdf";
export * from "./multimodal";
export * from "./vault-crypto";
export * from "./noise-filter";
export * from "./post-validation";
export * from "./ingest";
