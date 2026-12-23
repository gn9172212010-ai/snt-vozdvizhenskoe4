import { pathToFileURL } from "node:url";

export async function configure(mode, env, http = fetch) {
    if (!["--status", "--apply"].includes(mode)) throw Error("Используйте --status или --apply.");
    const { BOT_TOKEN, BOT_USERNAME, WORKER_URL, WEBHOOK_SECRET } = env;
    if (!BOT_TOKEN || !BOT_USERNAME || !WORKER_URL) throw Error("Задайте BOT_TOKEN, BOT_USERNAME и WORKER_URL.");
    let origin;
    try { origin = new URL(WORKER_URL); } catch { throw Error("Проверьте WORKER_URL."); }
    if (origin.protocol !== "https:" || origin.port || origin.href !== origin.origin + "/")
        throw Error("WORKER_URL должен содержать только HTTPS-адрес Worker на порту 443.");
    const target = new URL("/telegram", origin).href;
    const call = async (method, body = {}) => {
        try {
            const res = await http("https://api.telegram.org/bot" + BOT_TOKEN + "/" + method, {
                method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body)
            });
            if (res.ok) {
                const data = await res.json();
                if (data.ok) return data.result;
            }
        } catch { /* Network errors may contain a token-bearing URL. */ }
        throw Error("Telegram не подтвердил " + method + ".");
    };
    const bot = await call("getMe");
    if (!bot.is_bot || bot.username?.toLowerCase() !== BOT_USERNAME.replace(/^@/, "").toLowerCase())
        throw Error("Имя бота не совпадает с BOT_USERNAME. Проверьте токен тестового бота.");
    const info = await call("getWebhookInfo");
    if (info.url && info.url !== target) throw Error("У этого бота уже настроен другой webhook. Используйте отдельного тестового бота.");
    if (mode === "--status") {
        return (info.url ? "Тестовый адрес зарегистрирован." : "Webhook ещё не зарегистрирован.") +
            " Обновлений в очереди: " + info.pending_update_count +
            (info.last_error_date ? ". Последняя ошибка доставки: " + new Date(info.last_error_date * 1000).toISOString() : ".");
    }
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(WEBHOOK_SECRET || "")) throw Error("Проверьте WEBHOOK_SECRET (32–256 знаков).");
    let ready = false;
    try {
        const res = await http(target, { method: "POST", redirect: "error",
            headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET },
            body: "{}" });
        ready = res.ok && await res.text() === "ok";
    } catch { /* Only report whether the endpoint accepted the probe. */ }
    if (!ready) throw Error("Worker не принял проверочный запрос. Проверьте его адрес и WEBHOOK_SECRET.");
    await call("setWebhook", { url: target, secret_token: WEBHOOK_SECRET, max_connections: 1,
        allowed_updates: ["message", "callback_query"] });
    return "Telegram подтвердил регистрацию адреса.";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    try { console.log(await configure(process.argv[2] || "--status", process.env)); }
    catch (error) { console.error(error.message); process.exitCode = 1; }
}
