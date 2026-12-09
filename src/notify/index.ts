import type { NotifierSettings } from "../config.js";
import { DesktopNotifier } from "./desktop.js";
import { TelegramNotifier } from "./telegram.js";
import type { Notifier } from "./types.js";

export type { Notifier, ApprovalRequest, Decision, DecisionResult } from "./types.js";

export function createNotifier(settings: NotifierSettings): Notifier {
  switch (settings.provider) {
    case "telegram":
      return new TelegramNotifier(settings.telegram);
    case "desktop":
      return new DesktopNotifier();
    default:
      throw new Error(`Unsupported notifier provider: ${String((settings as { provider?: unknown }).provider)}`);
  }
}
