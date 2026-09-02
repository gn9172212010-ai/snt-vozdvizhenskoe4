// Проверка бизнес-логики (двойное голосование, роли, статусы) на поддельной
// базе в памяти — имитирует интерфейс AWS DynamoDB DocumentClient настолько,
// насколько это нужно для наших запросов (get/put/update/scan/query).
// Реальное подключение к YDB это не проверяет (для этого нет сети в песочнице),
// но вся логика подсчёта голосов и защиты от повторного голосования — та же
// самая, что будет использоваться в облаке.

const assert = require("node:assert");
const { __internal } = require("./index.js");
const { getActivePoll, getHistory, castVote, createPoll, closePoll, hashKey } = __internal;

function createFakeDb() {
    const tables = { plots: new Map(), polls: new Map(), votes: new Map() };

    function keyFor(tableName, key) {
        if (tableName === "votes") return `${key.poll_id || key.pollId}::${key.plot_number}`;
        if (tableName === "plots") return key.plot_number;
        if (tableName === "polls") return key.poll_id;
        throw new Error("unknown table " + tableName);
    }

    return {
        get({ TableName, Key }) {
            const item = tables[TableName].get(keyFor(TableName, Key));
            return { promise: async () => ({ Item: item }) };
        },
        put({ TableName, Item, ConditionExpression }) {
            return {
                promise: async () => {
                    const k = keyFor(TableName, Item);
                    if (ConditionExpression && ConditionExpression.includes("attribute_not_exists")) {
                        if (tables[TableName].has(k)) {
                            const err = new Error("conditional check failed");
                            err.code = "ConditionalCheckFailedException";
                            throw err;
                        }
                    }
                    tables[TableName].set(k, Item);
                    return {};
                }
            };
        },
        update({ TableName, Key, ExpressionAttributeValues }) {
            return {
                promise: async () => {
                    const k = keyFor(TableName, Key);
                    const item = tables[TableName].get(k);
                    if (!item) {
                        const err = new Error("not found");
                        err.code = "ConditionalCheckFailedException";
                        throw err;
                    }
                    item.status = ExpressionAttributeValues[":closed"];
                    item.closed_at = ExpressionAttributeValues[":now"];
                    return {};
                }
            };
        },
        scan({ TableName, ExpressionAttributeValues }) {
            return {
                promise: async () => {
                    const wantStatus = ExpressionAttributeValues[":active"] || ExpressionAttributeValues[":closed"];
                    const items = [...tables[TableName].values()].filter((i) => i.status === wantStatus);
                    return { Items: items };
                }
            };
        },
        query({ TableName, ExpressionAttributeValues }) {
            return {
                promise: async () => {
                    const pollId = ExpressionAttributeValues[":pollId"];
                    const items = [...tables[TableName].values()].filter((i) => i.poll_id === pollId);
                    return { Items: items };
                }
            };
        },
        _tables: tables
    };
}

async function run() {
    const db = createFakeDb();

    // подготовка: участок 42 с ключом "VOZD-TEST1"
    db._tables.plots.set("42", { plot_number: "42", key_hash: hashKey("VOZD-TEST1") });
    db._tables.plots.set("43", { plot_number: "43", key_hash: hashKey("VOZD-TEST2") });

    // 1. Пока нет голосований — активного быть не должно
    let res = await getActivePoll(db);
    assert.strictEqual(JSON.parse(res.body).active, null, "изначально активного опроса быть не должно");

    // 2. Создаём голосование
    res = await createPoll(db, {
        question: "Одобрить новую смету на 2026 год?",
        options: ["За", "Против", "Воздержался"]
    });
    const created = JSON.parse(res.body);
    assert.strictEqual(created.ok, true, "голосование должно успешно создаться");
    const pollId = created.pollId;

    // 3. Повторное создание, пока есть активное — должно быть отклонено
    res = await createPoll(db, { question: "Второй вопрос?", options: ["Да", "Нет"] });
    assert.strictEqual(res.statusCode, 409, "нельзя создать второе активное голосование");

    // 4. Активный опрос теперь виден
    res = await getActivePoll(db);
    const active = JSON.parse(res.body).active;
    assert.strictEqual(active.question, "Одобрить новую смету на 2026 год?");
    assert.strictEqual(active.options.length, 3);
    const optionForYes = active.options.find((o) => o.text === "За").id;

    // 5. Голосование с неверным ключом — отклонить
    res = await castVote(db, { plotNumber: "42", key: "WRONG-KEY", pollId, optionId: optionForYes });
    assert.strictEqual(res.statusCode, 401, "неверный ключ должен быть отклонён");

    // 6. Нормальное голосование — должно пройти
    res = await castVote(db, { plotNumber: "42", key: "VOZD-TEST1", pollId, optionId: optionForYes });
    assert.strictEqual(JSON.parse(res.body).ok, true, "голос должен быть принят");

    // 7. Повторное голосование с тем же участком — должно быть отклонено
    res = await castVote(db, { plotNumber: "42", key: "VOZD-TEST1", pollId, optionId: optionForYes });
    assert.strictEqual(res.statusCode, 409, "повторное голосование с того же участка должно быть отклонено");

    // 8. Другой участок голосует иначе — должно пройти отдельно
    const optionForNo = active.options.find((o) => o.text === "Против").id;
    res = await castVote(db, { plotNumber: "43", key: "VOZD-TEST2", pollId, optionId: optionForNo });
    assert.strictEqual(JSON.parse(res.body).ok, true, "второй участок должен успешно проголосовать");

    // 9. Закрываем голосование
    res = await closePoll(db, pollId);
    assert.strictEqual(JSON.parse(res.body).ok, true, "закрытие голосования должно пройти успешно");

    // 10. После закрытия активных больше нет
    res = await getActivePoll(db);
    assert.strictEqual(JSON.parse(res.body).active, null, "после закрытия активных опросов быть не должно");

    // 11. В истории должен появиться результат с верным подсчётом
    res = await getHistory(db);
    const history = JSON.parse(res.body).history;
    assert.strictEqual(history.length, 1, "в истории должен быть один опрос");
    assert.strictEqual(history[0].totalVotes, 2, "всего должно быть 2 голоса");
    const yesCount = history[0].options.find((o) => o.text === "За").votes;
    const noCount = history[0].options.find((o) => o.text === "Против").votes;
    assert.strictEqual(yesCount, 1, "за 'За' должен быть 1 голос");
    assert.strictEqual(noCount, 1, "за 'Против' должен быть 1 голос");

    // 12. Голосование после закрытия — отклонить
    res = await castVote(db, { plotNumber: "43", key: "VOZD-TEST2", pollId, optionId: optionForNo });
    assert.strictEqual(res.statusCode, 400, "нельзя голосовать в закрытом опросе");

    console.log("Все проверки пройдены успешно ✔");
}

run().catch((err) => {
    console.error("ПРОВЕРКА ПРОВАЛЕНА:", err);
    process.exit(1);
});
