// Бэкенд системы голосований СНТ. Один обработчик на все маршруты —
// какой именно вызван, определяется по event.path и event.httpMethod
// (так проще разворачивать: одна функция, один шлюз).
//
// Маршруты:
//   GET  /polls/active            — текущий активный вопрос (без итогов)
//   GET  /polls/history           — прошлые завершённые голосования с итогами
//   POST /vote                    — отдать голос
//   POST /admin/polls             — создать голосование (нужен X-Admin-Key)
//   POST /admin/polls/{id}/close  — закрыть голосование (нужен X-Admin-Key)

const crypto = require("node:crypto");
const { createDocumentClient } = require("./db.js");

const PLOTS_TABLE = "plots";
const POLLS_TABLE = "polls";
const VOTES_TABLE = "votes";

function jsonResponse(statusCode, body) {
    return {
        statusCode,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
            // Разрешаем запросы с сайта (замени на точный домен сайта в проде,
            // если хочешь сузить — см. README.md)
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
        },
        body: JSON.stringify(body)
    };
}

function hashKey(rawKey) {
    return crypto.createHash("sha256").update(rawKey.trim().toUpperCase()).digest("hex");
}

function isAdmin(event) {
    const headerKey =
        (event.headers && (event.headers["X-Admin-Key"] || event.headers["x-admin-key"])) || "";
    return Boolean(process.env.ADMIN_KEY) && headerKey === process.env.ADMIN_KEY;
}

function parseBody(event) {
    if (!event.body) return {};
    const raw = event.isBase64Encoded
        ? Buffer.from(event.body, "base64").toString("utf-8")
        : event.body;
    try {
        return JSON.parse(raw);
    } catch {
        return {};
    }
}

module.exports.handler = async function (event) {
    if (event.httpMethod === "OPTIONS") {
        return jsonResponse(200, {});
    }

    const db = createDocumentClient();
    const path = (event.path || "/").replace(/\/+$/, "") || "/";
    const method = event.httpMethod;

    try {
        if (method === "GET" && path === "/polls/active") {
            return await getActivePoll(db);
        }

        if (method === "GET" && path === "/polls/history") {
            return await getHistory(db);
        }

        if (method === "POST" && path === "/vote") {
            return await castVote(db, parseBody(event));
        }

        if (method === "POST" && path === "/admin/polls") {
            if (!isAdmin(event)) return jsonResponse(401, { error: "Неверный ключ администратора" });
            return await createPoll(db, parseBody(event));
        }

        const closeMatch = path.match(/^\/admin\/polls\/([^/]+)\/close$/);
        if (method === "POST" && closeMatch) {
            if (!isAdmin(event)) return jsonResponse(401, { error: "Неверный ключ администратора" });
            return await closePoll(db, closeMatch[1]);
        }

        return jsonResponse(404, { error: "Неизвестный маршрут" });
    } catch (err) {
        console.error(err);
        return jsonResponse(500, { error: "Внутренняя ошибка сервера" });
    }
};

async function getActivePoll(db) {
    const result = await db
        .scan({
            TableName: POLLS_TABLE,
            FilterExpression: "#status = :active",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: { ":active": "active" }
        })
        .promise();

    const poll = result.Items && result.Items[0];

    if (!poll) {
        return jsonResponse(200, { active: null });
    }

    return jsonResponse(200, {
        active: {
            pollId: poll.poll_id,
            question: poll.question,
            options: poll.options.map((o) => ({ id: o.id, text: o.text })),
            createdAt: poll.created_at
        }
    });
}

async function getHistory(db) {
    const result = await db
        .scan({
            TableName: POLLS_TABLE,
            FilterExpression: "#status = :closed",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: { ":closed": "closed" }
        })
        .promise();

    const polls = (result.Items || []).sort((a, b) =>
        (b.closed_at || "").localeCompare(a.closed_at || "")
    );

    const withResults = await Promise.all(
        polls.map(async (poll) => {
            const votesResult = await db
                .query({
                    TableName: VOTES_TABLE,
                    KeyConditionExpression: "poll_id = :pollId",
                    ExpressionAttributeValues: { ":pollId": poll.poll_id }
                })
                .promise();

            const votes = votesResult.Items || [];
            const counts = {};
            for (const v of votes) {
                counts[v.option_id] = (counts[v.option_id] || 0) + 1;
            }

            return {
                pollId: poll.poll_id,
                question: poll.question,
                createdAt: poll.created_at,
                closedAt: poll.closed_at,
                totalVotes: votes.length,
                options: poll.options.map((o) => ({
                    id: o.id,
                    text: o.text,
                    votes: counts[o.id] || 0
                }))
            };
        })
    );

    return jsonResponse(200, { history: withResults });
}

async function castVote(db, body) {
    const plotNumber = String(body.plotNumber || "").trim();
    const key = String(body.key || "").trim();
    const pollId = String(body.pollId || "").trim();
    const optionId = String(body.optionId || "").trim();

    if (!plotNumber || !key || !pollId || !optionId) {
        return jsonResponse(400, { error: "Заполните все поля" });
    }

    const plotResult = await db
        .get({ TableName: PLOTS_TABLE, Key: { plot_number: plotNumber } })
        .promise();

    if (!plotResult.Item || plotResult.Item.key_hash !== hashKey(key)) {
        return jsonResponse(401, { error: "Неверный номер участка или ключ" });
    }

    const pollResult = await db
        .get({ TableName: POLLS_TABLE, Key: { poll_id: pollId } })
        .promise();

    if (!pollResult.Item || pollResult.Item.status !== "active") {
        return jsonResponse(400, { error: "Это голосование сейчас недоступно" });
    }

    const validOption = pollResult.Item.options.some((o) => o.id === optionId);
    if (!validOption) {
        return jsonResponse(400, { error: "Неверный вариант ответа" });
    }

    try {
        await db
            .put({
                TableName: VOTES_TABLE,
                Item: {
                    poll_id: pollId,
                    plot_number: plotNumber,
                    option_id: optionId,
                    voted_at: new Date().toISOString()
                },
                // Атомарная защита от повторного голосования: запись пройдёт,
                // только если для этой пары (poll_id, plot_number) её ещё нет.
                ConditionExpression: "attribute_not_exists(plot_number)"
            })
            .promise();
    } catch (err) {
        if (err.code === "ConditionalCheckFailedException") {
            return jsonResponse(409, { error: "С этого участка уже голосовали в этом опросе" });
        }
        throw err;
    }

    return jsonResponse(200, { ok: true });
}

async function createPoll(db, body) {
    const question = String(body.question || "").trim();
    const rawOptions = Array.isArray(body.options) ? body.options : [];
    const options = rawOptions.map((text, i) => ({ id: `opt${i + 1}`, text: String(text).trim() })).filter((o) => o.text);

    if (!question || options.length < 2) {
        return jsonResponse(400, { error: "Нужен вопрос и минимум 2 варианта ответа" });
    }

    const activeCheck = await db
        .scan({
            TableName: POLLS_TABLE,
            FilterExpression: "#status = :active",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: { ":active": "active" }
        })
        .promise();

    if (activeCheck.Items && activeCheck.Items.length > 0) {
        return jsonResponse(409, {
            error: "Уже есть активное голосование — сначала закройте его, потом создавайте новое"
        });
    }

    const pollId = `poll-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;

    await db
        .put({
            TableName: POLLS_TABLE,
            Item: {
                poll_id: pollId,
                question,
                options,
                status: "active",
                created_at: new Date().toISOString()
            }
        })
        .promise();

    return jsonResponse(200, { ok: true, pollId });
}

async function closePoll(db, pollId) {
    await db
        .update({
            TableName: POLLS_TABLE,
            Key: { poll_id: pollId },
            UpdateExpression: "SET #status = :closed, closed_at = :now",
            ConditionExpression: "attribute_exists(poll_id)",
            ExpressionAttributeNames: { "#status": "status" },
            ExpressionAttributeValues: {
                ":closed": "closed",
                ":now": new Date().toISOString()
            }
        })
        .promise();

    return jsonResponse(200, { ok: true });
}

// Экспорт внутренних функций — используется только тестовым скриптом
// (test.js в этой же папке), на работу в облаке не влияет.
module.exports.__internal = {
    getActivePoll,
    getHistory,
    castVote,
    createPoll,
    closePoll,
    hashKey
};
