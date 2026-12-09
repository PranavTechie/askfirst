import { DesktopNotifier } from "./desktop.js";
import { TelegramNotifier } from "./telegram.js";
export function createNotifier(settings) {
    switch (settings.provider) {
        case "telegram":
            return new TelegramNotifier(settings.telegram);
        case "desktop":
            return new DesktopNotifier();
        default:
            throw new Error(`Unsupported notifier provider: ${String(settings.provider)}`);
    }
}
