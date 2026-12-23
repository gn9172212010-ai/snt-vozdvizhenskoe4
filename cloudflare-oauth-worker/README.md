# Свой OAuth-прокси для панели /admin (без Netlify)

GitHub требует выполнять обмен кода авторизации на токен на сервере, где
можно хранить Client Secret. Для хранения одноразового OAuth state этот
Worker использует SQLite Durable Object Cloudflare.

## Шаг 1 — создать OAuth-приложение в GitHub

1. github.com → аватарка → **Settings** → **Developer settings**.
2. **OAuth Apps** → **New OAuth App**.
3. Заполнить:
   - Application name: например, `SNT Vozdvizhenskoe CMS`
   - Homepage URL: `https://gn9172212010-ai.github.io/snt-vozdvizhenskoe4/`
   - Authorization callback URL: после создания Worker указать адрес из шага 2 с `/callback`.
4. **Register application**.
5. Скопировать **Client ID** и сгенерировать **Client Secret**. Секрет показывается один раз.

## Шаг 2 — настроить и развернуть Worker

Для этой конфигурации нужен Wrangler CLI; Quick Edit не настраивает Durable Object.

1. Установить Wrangler по [инструкции Cloudflare](https://developers.cloudflare.com/workers/wrangler/install-and-update/).
2. В `wrangler.toml` изменить `name` на уникальное имя Worker. `EDITOR_ORIGIN` уже задан как точный origin панели: `https://gn9172212010-ai.github.io` (без пути и завершающего слэша).
3. Войти в Cloudflare: `npx wrangler login`.
4. Из папки `cloudflare-oauth-worker` выполнить `npx wrangler deploy`. Конфигурация создаст SQLite Durable Object namespace и binding `AUTH_STATES`.
5. Скопировать адрес Worker вида `https://snt-cms-oauth.ТВОЙ-НИК.workers.dev`.

## Шаг 3 — добавить секреты

В Cloudflare Dashboard открой Worker → **Settings** → **Variables and Secrets** и добавь как **Secret**:

- `GITHUB_CLIENT_ID` — Client ID из шага 1;
- `GITHUB_CLIENT_SECRET` — Client Secret из шага 1.

Затем повторно выполни `npx wrangler deploy`, чтобы Worker получил secrets.
`EDITOR_ORIGIN` — несекретная настройка, она уже задана в `[vars]` файла `wrangler.toml`.

## Шаг 4 — задать callback URL в GitHub

В настройках OAuth App установи **Authorization callback URL** в точный адрес:
`https://ТВОЙ-АДРЕС.workers.dev/callback`.

## Шаг 5 — указать Worker в admin/config.yml

В `public/admin/config.yml` у GitHub backend укажи `base_url` без `/callback`:

```yaml
backend:
  name: github
  repo: gn9172212010-ai/snt-vozdvizhenskoe4
  branch: main
  base_url: https://ТВОЙ-АДРЕС.workers.dev
```

## Проверка настройки

Открывай `/admin` и запускай вход кнопкой **Login with GitHub**. Worker использует одноразовый state на 5 минут, привязанный к браузерной cookie, PKCE и scope `public_repo`; токен отправляется через `postMessage` только окну с настроенным `EDITOR_ORIGIN`. Не включай заголовок `Cross-Origin-Opener-Policy: same-origin`: он может разорвать связь popup с редактором.

Для диагностики проверяй точное совпадение callback URL, `EDITOR_ORIGIN`, `base_url` и настроенных secrets. Авторизацию нужно запускать из `/admin`, а не прямым переходом на `/auth`.
