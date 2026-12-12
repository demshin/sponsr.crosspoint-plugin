# Плагин Sponsr для CrossPoint: исследование

Дата: 2026-12-12. Источники: репозиторий прошивки `crosspoint-reader/crosspoint-reader`
(`docs/sd-plugins.md`, `docs/plugin-events.md`, `docs/webserver-endpoints.md`),
Plugin Hub (`crosspoint-reader/crosspoint-plugin-hub`) и готовые плагины и
скачиватели Sponsr, перечисленные ниже.

## 1. Как устроены плагины CrossPoint

Плагин — это папка на SD-карте: `/.crosspoint/plugins/<name>/` (а также `/plugins/`
или `/.plugins/`). Прошивку пересобирать не нужно. Плагины включаются в
**Settings → Connectivity → Plugins** (нужна прошивка 2.0.0+, на момент
исследования это RC/nightly). Для X4 Pro есть отдельная сборка (`env:x4pro`,
ESP32-S3, 8 МБ PSRAM).

```
sponsr.crosspoint-plugin/
  manifest.json   карточка в веб-интерфейсе: name, title, version, files, compatibility
  device.json     экран на самой читалке (декларативный, без кода)
  plugin.js       JS, который работает в браузере телефона/ПК на веб-странице читалки
  README.md       показывается на читалке
  config.json     создаётся плагином: настройки и токен
```

Две «плоскости», и это главное архитектурное ограничение:

| | `device.json` (на читалке) | `plugin.js` (в браузере) |
|---|---|---|
| Где работает | автономно на читалке | только пока открыта веб-страница читалки (File Transfer) |
| Что умеет | только декларативно: JSON/XML-каталог, списки, постраничность, скачивание файла, sidecar, вход (device code / password), события | что угодно: любые запросы через `api.relay`, сборка EPUB через JSZip, запись на SD |
| HTML → EPUB | **нет** | да |

Значит, у Sponsr (отдаёт HTML/JSON, EPUB не отдаёт) **сама читалка не сможет
превратить пост в EPUB**. Нужен либо `plugin.js` в браузере, либо внешний
конвертер (мост), который отдаёт готовый EPUB и JSON-каталог.

Полезные возможности `device.json`:

- `browse.lists` + `browse.lists_url` — экран выбора списков; список может
  приходить с сервера (`lists_url`). **Так делается навигация по авторам**:
  сервер отдаёт список подписок, каждая подписка — отдельный список
  (`{list_id}` подставляется в URL каталога).
- `download.url` + `sidecar` — скачать EPUB в `dest_dir` и положить рядом
  `<файл>.meta.json` с `post_id`.
- `events` — `reader.open`, `reader.exit` (`percent`, `end_percent`;
  `end_percent == 100` — дочитано), `reader.session`, `book.downloaded`,
  `sleep.enter`. Событие ставится в очередь и отправляется HTTP-запросом при
  следующем подключении к Wi-Fi. Поля из sidecar доступны как `{meta.*}`.
  **Так делается отметка «прочитано»**.
- Ограничения: manifest ≤ 8 КБ, токен ≤ 2 КБ, `page_size` 1..16, список до
  64 динамических lists, ответ `lists_url` ≤ 16 КБ.

Полезное в `plugin.js`:

- `api.relay(method, url, headers, body)` — запрос через читалку без CORS;
  можно передать заголовок `Cookie`, видны `Set-Cookie`. **Тело ответа ≤ 64 КБ**
  (длинный пост может не влезть — тогда `api.fetchToSd` и чтение с SD).
- `api.fetchToSd`, `api.writeFile`, `api.dir`, JSZip на странице File Manager.
- `api.registerAction` + `/api/plugin-jobs` — внешний скрипт может запустить
  синхронизацию.

## 2. Что уже есть (аналоги)

Готового плагина для Sponsr нет (поиск по GitHub, Plugin Hub `community-catalog.json`).

Плагины CrossPoint с той же задачей «статьи → EPUB»:

- **osteotek/instapaper.crosspoint-plugin** — самый близкий образец. `plugin.js`
  делает текстовые EPUB в браузере; необязательный Cloudflare Worker делает EPUB
  с картинками (серые JPEG ≤ 800 px, обложка), даёт скачивание прямо с читалки,
  папки как `lists_url`, событием `reader.exit` отправляет прогресс и архивирует
  дочитанное. Есть тесты, сборка, релиз по тегу. Стоит взять за основу структуры.
- **warreth/miniflux.crosspoint-plugin** — RSS через «мост»: списки
  `unread`, EPUB-дайджесты, `reader.exit` → `/api/mark-read`. Прямой образец
  для «прочитано/не прочитано».
- **itsthisjustin/wallabag.crosspoint-plugin**, **TranquilMarmot/crosspoint-readeck**,
  **pschneider86/heise.crosspoint-plugin**, **PrithirajN/crosspoint-webnovel-plugin**
  (скачивает только новые главы) — ещё варианты того же паттерна.
- **jhdvp/ybx-crosspoint-plugin** — русскоязычный (Яндекс Книги, ЛитРес),
  со своим сервером, QR-входом и KOSync.
- **FrediBach/crosspoint-plugin-docs** — неофициальная подробная документация.

Скачиватели Sponsr (источник знаний об API):

- **idlesign/sponsrdump** (Python, самый живой) — авторизация cookie `SESS`,
  посты проекта: `GET /project/{project_id}/more-posts/?offset=N` →
  `response.rows`, `response.rows_count`; поля `post_id`, `post_title`,
  `post_text`, `post_date`, `post_url`, `level_id`, `files`, `tags`.
  `project_id` достаётся со страницы проекта.
- **strannick-ru/article-backup** — то же, `project_id` из `__NEXT_DATA__`
  (`props.pageProps.project.id`), заголовок `X-Requested-With: XMLHttpRequest`.
- **evtatarintsev/SponsrDownloader** (Kotlin) — список подписок:
  `GET /memberships/subscribe/` (HTML, `table.subs a.project_title`, id в
  `tr[data-id]`); посты: `GET /api/v2/content/posts/?project_id=…&withText=true&limit=50&page=1&orderBy=date&orderByType=desc`
  → `{total, list:[{id, project_id, date, title, content_type, text:{text}}]}`.
- **pods13/sponsr-feed** — общая лента `https://sponsr.ru/feed` (HTML, кнопка
  «показать ещё»), в PDF через браузер.

Официального публичного API у Sponsr нет; все используют внутренние эндпоинты
сайта, они могут измениться без предупреждения.

## 3. Авторизация

Все известные клиенты используют cookie **`SESS`** из браузера: пользователь
входит на sponsr.ru, в DevTools копирует значение `SESS`. Вход по логину/паролю
никто из найденных не реализовал (вероятны капча / код по SMS — проверить).

Варианты для плагина:

1. **Вставить `SESS` в карточку плагина** на веб-странице читалки
   (`plugin.js` сохраняет в `config.json`). Просто, работает сразу. Минус —
   неудобно копировать, cookie протухает, и это полный доступ к аккаунту.
2. **Вход логином/паролем через `api.relay`** — `plugin.js` повторяет форму
   входа сайта и забирает `Set-Cookie: SESS`. Нужно исследовать форму входа
   (требует доступа к sponsr.ru; из этой облачной сессии сайт закрыт).
3. **QR/device code через свой сервер** (как в YBX): читалка показывает QR,
   пользователь на телефоне вставляет `SESS` или логинится на странице моста,
   мост отдаёт свой токен читалке (`auth.type: device_code`). Самый удобный
   вариант, но только при наличии моста.

Рекомендация: начать с (1), позже добавить (3) при мосте.

## 4. «Прочитано / не прочитано»

У Sponsr, похоже, нет API статуса прочтения, поэтому статус храним сами:

- **С мостом**: sidecar `{"sponsr_post_id": "…"}` при скачивании; событие
  `reader.exit` с `end_percent` → мост помечает пост прочитанным при 100 (или
  ≥ 95). Каталог отдаёт списки «Непрочитанное» и «Всё», а в заголовке строки
  можно ставить маркер (`• ` / `✓ `), раз у прошивки нет своего значка.
- **Без моста** (только `plugin.js`): статус хранится в `config.json`/`state.json`
  в папке плагина; прогресс можно брать из истории прошивки
  `/.crosspoint/reading_sessions.jsonl` (там путь книги и прогресс) при
  следующем открытии веб-страницы. Плюс простая эвристика: скачан = «новый»,
  открыт и дочитан = «прочитан».
- Дополнительно: автоудаление прочитанных EPUB старше N дней, чтобы не
  забивать карту.

## 5. Навигация по авторам

- На читалке: экран списков — «Новое (все подписки)», «Непрочитанное»,
  затем по одному списку на каждую подписку (через `lists_url`, до 64 штук).
- На SD: раскладывать файлы по папкам `/Sponsr/<Автор>/<дата> <заголовок>.epub` —
  тогда и обычный браузер файлов/библиотека даёт навигацию по авторам.
  (`dest_dir` в `device.json` статичен, поэтому раскладку по папкам делает
  `plugin.js`; для скачивания с читалки — один `dest_dir`, автор в названии
  файла и в метаданных EPUB `dc:creator`.)
- В метаданных EPUB: `dc:creator` = автор/проект, `dc:date`, серия
  (`calibre:series`) = проект — пригодится библиотеке.

## 6. Публикация

Через Plugin Hub без пул-реквестов:

1. Публичный репозиторий на GitHub, по одному плагину.
2. Устанавливаемая часть — ровно одна папка `<id>.crosspoint-plugin/`
   (у нас `sponsr.crosspoint-plugin/`), её имя = `manifest.json → name`.
3. `manifest.json` + хотя бы один из `device.json` / `plugin.js`; список
   `files`; `compatibility` (`firmware_family`, `plugin_api_min`, `requires`).
4. GitHub topic **`crosspoint-plugin`**.
5. Обычный (не draft, не prerelease) GitHub Release, тег = версия из
   манифеста (`v1.0.0` ↔ `"version": "1.0.0"`).
6. Каталог обновляется автоматически каждые 3 часа (раздел Community Plugins).

Хороший образец CI — `release.yml` у Instapaper: тесты, проверка что тег
совпадает с версией, создание релиза. Полный контракт —
`PLUGIN_HUB_CONTRACT.md` в репозитории Plugin Hub. Ручная установка —
скопировать папку на SD.

## 7. Что ещё стоит учесть

- **Платные уровни.** Посты выше уровня подписки приходят без текста —
  показывать заглушку или прятать.
- **Не текстовые посты.** Видео (Kinescope), подкасты, файлы — в EPUB только
  ссылка/описание; аудио на читалке не нужно.
- **Картинки.** Перекодировать в серый JPEG ≤ 800 px (иначе медленно и много
  памяти), обложка 528×800. В браузере — через `canvas`.
- **Размеры.** `api.relay` ≤ 64 КБ на ответ; длинные посты — через SD.
- **Имена файлов.** Санитизация до 100 байт, кириллица — 2 байта на букву;
  нужен транслит или обрезка.
- **Дубли и правки.** Хранить `post_id` скачанных; решить, перекачивать ли
  отредактированные посты.
- **Срок жизни `SESS`.** Отлавливать 401/редирект на вход и просить
  переавторизоваться.
- **Безопасность.** `SESS` — полный доступ к аккаунту и платежам; лежит в
  открытом виде на SD. Если есть мост — закрыть его своим токеном
  (как `ALLOWED_TOKEN` у Instapaper), никому не давать адрес.
- **Где запускать мост.** Cloudflare Worker бесплатен, но sponsr.ru может
  ограничивать зарубежные/облачные IP — проверить. Запасной вариант —
  Docker на домашнем сервере/VPS.
- **Условия использования Sponsr.** Только для личного чтения своих подписок,
  без раздачи контента; аккуратная частота запросов.
- **Дайджест vs пост.** Возможно удобнее один EPUB «за неделю» с оглавлением
  по авторам, чем десятки мелких файлов. Можно поддержать оба.
- **Шрифты.** Кириллица в прошивке поддерживается.
- **Прошивка.** Плагины требуют 2.0.0 (RC/nightly) — проверить версию на X4 Pro.

## 8. Предлагаемая архитектура

**Этап 1 — только `plugin.js` (без сервера).** Карточка на веб-странице
читалки: поле `SESS`, кнопка «Синхронизировать». Получает подписки
(`/memberships/subscribe/`), новые посты по каждому проекту
(`/api/v2/content/posts/`), собирает EPUB (JSZip, картинки через canvas),
пишет в `/Sponsr/<Автор>/`, ведёт `state.json` со скачанными/прочитанными.
`README.md` объясняет, как пользоваться. Работает, пока открыт браузер.

**Этап 2 — мост (Worker или Docker) + `device.json`.** Скачивание прямо с
читалки, списки «Непрочитанное / Все / по авторам», QR-вход, отметка
прочитанного через `reader.exit`.

**Этап 3 — публикация в Plugin Hub.**

## 9. Проверено вживую (2026-12-12, без входа в аккаунт)

- Сайт за QRATOR (защита от DDoS), но запросы с зарубежного облачного IP
  проходят (сайт определил страну как US). Хороший знак для Cloudflare Worker.
- `GET /api/v2/content/posts/?project_id=…&limit=…&page=…&orderBy=date&orderByType=desc&withText=true`
  отвечает JSON `{total, list:[{id, project_id, date, title, level_id,
  available, image, duration_text, duration_video, duration_podcast, …}], page, limit}`.
  Без входа `available: false` и текста нет.
- `GET /project/{id}/more-posts/?offset=N` отвечает JSON `response.rows[]`,
  `rows_count`. В строке есть `post_id`, `post_title`, `post_date`,
  `post_url`, `project_title`, `project_url`, `level_name`, `files`
  (аудио — ссылки на `media.sponsr.ru`), `_available`, `post_small_text`.
- `project_id` есть в `__NEXT_DATA__` страницы проекта (`props.pageProps.project.id`).
- `/memberships/subscribe/` без входа делает 301 на главную (нужна авторизация).
- `/feed/` — страница Next.js, данные в `__NEXT_DATA__`.
- **Вход:** `POST /auth/signin` с заголовком `Token-Captcha` (Яндекс
  SmartCaptcha, `captchaEnabled: true`), есть 2FA (`/auth/2fa`). **Логин по
  паролю из плагина невозможен**, остаётся cookie из браузера.
- Новый фронтенд использует `POST /api/v2/auth/refresh-token` (нужен CSRF),
  который возвращает `data.access_token`. Его кладут в
  `Authorization: Bearer …` для API. Значит, кроме `SESS` может понадобиться
  долгоживущая refresh-cookie. Её имя видно только после входа.

Чтобы проверить остальное, запустите `tools/probe-console.js` в консоли
браузера на sponsr.ru после входа. Скрипт печатает только структуру ответов,
без cookie и текстов.

## 10. Cloudflare: бесплатный план

Workers Free (по данным на конец 2026, лимиты могут меняться): 100 000
запросов в сутки, 10 мс CPU на запрос, ограничение на число подзапросов,
KV — 100 000 чтений и 1 000 записей в сутки. Для одного читателя этого с
запасом. Узкое место — CPU 10 мс, поэтому EPUB упаковывается без сжатия
(STORE), а картинки ужимает Cloudflare Images (на бесплатном плане есть
месячный лимит трансформаций), а не код Worker. Instapaper-плагин работает
на бесплатном плане.

## 11. Что нужно проверить вручную

- Живы ли эндпоинты `/memberships/subscribe/`, `/api/v2/content/posts/`,
  `/project/{id}/more-posts/`, `/feed`, и в каком формате общая лента.
- Как устроен вход (форма, капча, SMS) и сколько живёт `SESS`.
- Доступен ли sponsr.ru из Cloudflare Workers.
- Какая версия прошивки стоит на читалке и включены ли плагины.

## 12. Подтверждённое API (проверено с входом, 2026-12-12)

Новое API Sponsr — `https://sponsr.ru/api/v2/...`. Cookie оно не принимает,
нужен токен доступа.

**Вход**
- `SESS` — единственная cookie входа: HttpOnly, Secure, живёт 1 год.
- `GET /api/v2/auth/refresh-token` с `Cookie: SESS=…` →
  `{"message_code":"INFO_AUTH","data":{"email","access_token"}}`.
  `access_token` — JWT на **1 час** (`userId`, `userEmail`, `exp`, …).
  Без входа — 403.
- Дальше все запросы идут с `Authorization: Bearer <access_token>`.
- Сайт может выдать новую `SESS` в `Set-Cookie` (так ведёт себя `/csrf/fetch`):
  мост должен сохранять обновлённую cookie.
- Для POST сайт добавляет `x-csrf-token` из `GET /api/v2/csrf/fetch` (`data.csrfToken`).

**Данные**
- Подписки: `GET /api/v2/content/projects/subscribed?withoutPagination=true` →
  `{total, list:[{id, url, title, owner{name}, level{id,name,price}, status,
  last_paid, logo{1x,2x}}]}`. Старая страница `/memberships/subscribe/`
  показывает больше строк (6 против 3), видимо вместе с бесплатными
  подписками или истёкшими. Нужно сравнить.
- Лента подписок: `GET /api/v2/content/feed/posts?page=N&limit=M&feed_type=all&withFiles=true`
  → `{total, list:[{id, project_id, project_title, project_url, level_id,
  date, title, content_type, available, text{post_id,text}, text_truncated,
  files, duration_*}], page, limit}`. Текст в ленте обрезан.
- Посты проекта: `GET /api/v2/content/posts/?project_id=…&page=…&limit=…&orderBy=date&orderByType=desc`.
- Полный пост: `GET /api/v2/content/posts/{id}?project_id={pid}&text=true&tags=true&withFiles=true`
  → `list[0].text.text` — HTML (`p`, `em`, `b`, `a`, `br`, …), в примере 17 КБ.
- Отметки «просмотрено»: `GET /api/v2/content/visit-history/check?postIds=1,2,3`
  → `{visited:{"<id>":"<ISO-время>"}}`; запись —
  `POST /api/v2/content/visit-history/record` `{postId}`. Сайт ставит отметку,
  когда пост просто показан в ленте, поэтому это «видел», а не «прочитал».
  Статус «прочитано» плагин хранит сам, а при дочитывании дополнительно
  отправляет `record`.
- Личные RSS (`/api/v2/content/rss/user/{projectId}`) у всех трёх проектов
  отвечают 404: авторы RSS не включили. Вход без cookie через RSS не годится.
