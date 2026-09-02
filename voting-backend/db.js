// Подключение к базе данных YDB (Yandex Database) через Document API —
// это DynamoDB-совместимый режим, поэтому используется стандартный,
// хорошо документированный AWS SDK, а не специфичный YDB SDK.
//
// Нужные переменные окружения (задаются в настройках Cloud Function):
//   YDB_ENDPOINT           — Document API эндпоинт базы (см. README.md)
//   YDB_ACCESS_KEY_ID      — статический ключ доступа сервисного аккаунта
//   YDB_SECRET_ACCESS_KEY  — секретная часть статического ключа

const AWS = require("aws-sdk");

function createDocumentClient() {
    const endpoint = process.env.YDB_ENDPOINT;
    const accessKeyId = process.env.YDB_ACCESS_KEY_ID;
    const secretAccessKey = process.env.YDB_SECRET_ACCESS_KEY;

    if (!endpoint || !accessKeyId || !secretAccessKey) {
        throw new Error(
            "Не заданы переменные окружения YDB_ENDPOINT / YDB_ACCESS_KEY_ID / YDB_SECRET_ACCESS_KEY"
        );
    }

    AWS.config.update({
        region: "ru-central1",
        endpoint,
        accessKeyId,
        secretAccessKey
    });

    return new AWS.DynamoDB.DocumentClient();
}

module.exports = { createDocumentClient };
