import {
  sendApnsNotification,
  type ApnsConfig,
  type ApnsResponse,
  type SendPushOptions,
} from "./apns-client";

export type ApnsDeviceTarget =
  | string
  | {
      token: string;
      apns_environment?: "development" | "production" | null;
    };

export interface ApnsBroadcastResult {
  total: number;
  sent: number;
  failed: number;
  failedResults: ApnsResponse[];
  outcomes: Array<ApnsResponse & { token: string }>;
}

const apnsEnvColumnCache = new WeakMap<object, Promise<boolean>>();

export async function hasDeviceApnsEnvColumn(db: D1Database): Promise<boolean> {
  const key = db as unknown as object;
  const cached = apnsEnvColumnCache.get(key);
  if (cached) return cached;
  const pending = (async () => {
    try {
      const { results } = await db
        .prepare("SELECT name FROM pragma_table_info('device_tokens')")
        .all<{ name: string }>();
      return (results ?? []).some((row) => row.name === "apns_environment");
    } catch {
      return false;
    }
  })();
  apnsEnvColumnCache.set(key, pending);
  return pending;
}

/** Parameterized for both Workers; never reads a global database binding. */
export async function broadcastApnsToUser(
  db: D1Database,
  userId: string,
  options: SendPushOptions,
  config: ApnsConfig,
  prefetchedTokens?: ApnsDeviceTarget[],
): Promise<ApnsBroadcastResult> {
  let targets: Array<{ token: string; apns_environment?: "development" | "production" | null }>;
  if (prefetchedTokens) {
    targets = prefetchedTokens.map((item) =>
      typeof item === "string" ? { token: item } : item,
    );
  } else {
    const hasEnvCol = await hasDeviceApnsEnvColumn(db);
    if (hasEnvCol) {
      const res = await db
        .prepare(
          "SELECT token, apns_environment FROM device_tokens WHERE user_id = ? AND platform = 'ios'",
        )
        .bind(userId)
        .all<{ token: string; apns_environment?: "development" | "production" | null }>();
      targets = res.results ?? [];
    } else {
      const res = await db
        .prepare("SELECT token FROM device_tokens WHERE user_id = ? AND platform = 'ios'")
        .bind(userId)
        .all<{ token: string }>();
      targets = (res.results ?? []).map((row) => ({ token: row.token }));
    }
  }

  const outcomes = await Promise.all(
    targets.map(async (target) => {
      // T5-3: 优先按设备注册时上报的 apns_environment 精准路由 sandbox / production 通道
      const deviceConfig: ApnsConfig =
        target.apns_environment === "development" || target.apns_environment === "production"
          ? { ...config, isProduction: target.apns_environment === "production" }
          : config;
      const result = await sendApnsNotification(target.token, options, deviceConfig);
      if (result.invalidToken) {
        try {
          // A device may have changed accounts while the APNs request was in flight.
          await db
            .prepare("DELETE FROM device_tokens WHERE token = ? AND user_id = ?")
            .bind(target.token, userId)
            .run();
        } catch (err) {
          console.warn("[apns] Failed to prune invalid device token:", err);
        }
      }
      return { token: target.token, result };
    }),
  );
  const failedResults = outcomes.map(({ result }) => result).filter((result) => !result.success);
  return {
    total: outcomes.length,
    sent: outcomes.length - failedResults.length,
    failed: failedResults.length,
    failedResults,
    outcomes: outcomes.map(({ token, result }) => ({ ...result, token })),
  };
}

export async function broadcastSilentSync(db: D1Database, userId: string, config: ApnsConfig) {
  const { total, sent, failed, failedResults } = await broadcastApnsToUser(
    db,
    userId,
    {
      isSilent: true,
      customData: { type: "sync", timestamp: Date.now() },
    },
    config,
  );
  return { total, sent, failed, failedResults };
}
