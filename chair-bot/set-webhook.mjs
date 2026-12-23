// Run manually after deploying and setting the Worker secrets.
const { BOT_TOKEN, WEBHOOK_SECRET, WORKER_URL } = process.env;
if (!BOT_TOKEN || !/^[A-Za-z0-9_-]{1,256}$/.test(WEBHOOK_SECRET || "") || !WORKER_URL)
    throw new Error("Задайте BOT_TOKEN, WEBHOOK_SECRET и WORKER_URL в окружении процесса.");
const url = new URL("/telegram", WORKER_URL);
if (url.protocol !== "https:") throw new Error("Нужен HTTPS-адрес Worker.");
let configured = false;
try {
    const response = await fetch("https://api.telegram.org/bot" + BOT_TOKEN + "/setWebhook", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: url.href, secret_token: WEBHOOK_SECRET, max_connections: 1,
            allowed_updates: ["message", "callback_query"] })
    });
    configured = response.ok && (await response.json()).ok;
} catch { /* Avoid logging token-bearing URLs. */ }
if (!configured) throw new Error("Telegram не подтвердил регистрацию webhook.");
console.log("Telegram подтвердил регистрацию адреса.");