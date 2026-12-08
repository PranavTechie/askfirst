import { TelegramNotifier } from "./telegram.js";
export function createNotifier(settings) {
    switch (settings.provider) {
        case "telegram":
            return new TelegramNotifier(settings.telegram);
        default:
            throw new Error(`Unsupported notifier provider: ${String(settings.provider)}`);
    }
}
