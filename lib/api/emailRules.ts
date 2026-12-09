// lib/api/emailRules.ts — client-side RPC wrappers (server: emailRules.server.ts).
import type * as Server from "./emailRules.server";
import { callRpc } from "./rpc-client";

export type {
  EmailRuleType,
  EmailRecognitionRuleDto,
  CreateEmailRuleInput,
} from "./emailRules.server";

export function listEmailRecognitionRules(
  ...args: Parameters<typeof Server.listEmailRecognitionRules>
) {
  return callRpc<typeof Server.listEmailRecognitionRules>(
    "emailRules",
    "listEmailRecognitionRules",
    ...args,
  );
}

export function createEmailRecognitionRule(
  ...args: Parameters<typeof Server.createEmailRecognitionRule>
) {
  return callRpc<typeof Server.createEmailRecognitionRule>(
    "emailRules",
    "createEmailRecognitionRule",
    ...args,
  );
}

export function deleteEmailRecognitionRule(
  ...args: Parameters<typeof Server.deleteEmailRecognitionRule>
) {
  return callRpc<typeof Server.deleteEmailRecognitionRule>(
    "emailRules",
    "deleteEmailRecognitionRule",
    ...args,
  );
}
