# AGENTS.md — sponsr.crosspoint-plugin

Backlog storage: versioned

Плагин для CrossPoint Reader (читалка Xteink X4 Pro, прошивка CrossPoint 2.1,
плагины включены). Читатель скачивает на ридер посты из своих подписок
на sponsr.ru, по одному EPUB на пост, и видит новые, скачанные и прочитанные
статьи в общей ленте и по проектам. Первый публичный выпуск — 0.5.0,
публикация через GitHub Release и Plugin Hub.

Общение с пользователем — по-русски.

## Где что

- `README.md` — установка, обновление, данные и ограничения для читателя.
  `GLOSSARY.md` — термины.
- `docs/bridge-api.md` — протокол плагина и моста. `docs/catalog.md` —
  списки и имена файлов. `docs/post-history.md` — история постов.
  `docs/adr/` — принятые решения.
- `docs/verification-*.md` — результаты проверок по версиям.
  `docs/first-release.md` — порядок публикации и отката.
- `docs/backlog/` — отложенные задачи (хранятся в репозитории).
- `docs/RESEARCH.md` — исходное исследование плагинов CrossPoint и API Sponsr,
  **раздел 12 — проверенное API и схема входа**. Часть решений оттуда
  пересмотрена, актуальное состояние — в документах выше.
- `docs/PROBE.md`, `tools/probe*-console.js`, `tools/probe-bookmarklet.txt` —
  скрипты для проверки API из консоли браузера пользователя. Они печатают
  только структуру ответов, без секретов.

## Устройство

1. **Личный Cloudflare Worker** (`worker/`, Workers Free) в аккаунте читателя.
   Секреты `BRIDGE_TOKEN` (ключ моста для ридера) и `SPONSR_SESSION`
   (значение cookie `SESS`). Меняет сессию на access token и держит его
   в памяти isolate до 55 минут. Новую `SESS` из `Set-Cookie` тоже держит
   только в памяти, секрет не перезаписывает. Отдаёт списки, страницы
   постов и EPUB по подписанным ссылкам со сроком 15 минут. Историю
   скачиваний и прочтений хранит в D1 с привязкой `DB`, таблицы создаёт сам.
   Отметки о просмотре на сайте Sponsr не читает и не меняет.
2. **Cloudflare Pages** (`pages/public/_worker.js`) — второй адрес того же
   моста через service binding `SPONSR_WORKER`, если ридер не видит workers.dev.
3. **`device.json`** — каталог на ридере. Списки «Новые», «Вся лента»,
   проекты, «Скачанные», «Прочитанные». Скачивание пакетом из EPUB и
   `.epub.meta.json` с полем `sponsr_copy`. События `book.downloaded`,
   `reader.exit` и `sleep.enter` уходят в `POST /events`. Статья считается
   прочитанной при `end_percent` 100.
4. **`plugin.js`** — карточка в веб-интерфейсе ридера. Генерирует ключ моста,
   принимает HTTPS-адрес моста и сохраняет его вместе с ключом в `config.json`
   после проверки. Показывает версии плагина и моста. `SESS` через ридер
   не проходит.
5. **Выпуск** — `tools/release.py` проверяет манифесты, версию Worker и
   собирает ZIP плагина, `sponsr-worker.js`, ZIP Pages и `SHA256SUMS`.
   `.github/workflows/check.yml` гоняет проверки на ветках,
   `release.yml` публикует GitHub Release по тегу `vX.Y.Z`, равному версии
   в `manifest.json`. Плагин и мост выпускаются парой одной версии.
   Папка плагина `sponsr.crosspoint-plugin/`, тема репозитория `crosspoint-plugin`.

## Принятые решения

- Отдельный EPUB на каждый пост. Повторное скачивание создаёт новый
  экземпляр с номером копии в имени файла.
- Вход только через cookie `SESS`. Логин по паролю закрыт Яндекс-капчей,
  личные RSS у авторов пользователя выключены. Cookie HttpOnly, поэтому
  получить её можно только на компьютере через DevTools. Это описано в README.
- У каждого читателя свой мост и своя база D1, общего сервиса нет
  ([ADR 0001](docs/adr/0001-personal-cloudflare-worker.md)).

## Ключевые факты API (подробно — RESEARCH.md §12)

- `GET https://sponsr.ru/api/v2/auth/refresh-token` с `Cookie: SESS=…` →
  `data.access_token` (JWT, 1 час). Дальше `Authorization: Bearer …`.
  Следить за `Set-Cookie: SESS`.
- Подписки: `/api/v2/content/projects/subscribed?withoutPagination=true`.
- Лента: `/api/v2/content/feed/posts?page=&limit=&feed_type=all` (текст обрезан).
- Посты проекта: `/api/v2/content/posts/?project_id=&orderBy=date&orderByType=desc&page=&limit=`.
- Пост: `/api/v2/content/posts/{id}?project_id={pid}&text=true&withFiles=true`
  → `list[0].text.text` (HTML).
- Посты проекта без токена (старое API, работает с cookie):
  `/project/{pid}/more-posts/?offset=N`. Мост его не использует.

## Ограничения CrossPoint (docs/sd-plugins.md в репозитории прошивки)

- `api.relay` ≤ 64 КБ ответа; manifest ≤ 8 КБ; `page_size` ≤ 16;
  `lists_url` ≤ 16 КБ и ≤ 64 списка; имя файла ≤ 100 байт (кириллица 2 байта).
- Рекомендация исследования для картинок — серый JPEG ≤ 800 px, обложка
  528×800. Мост встраивает до шести JPEG или PNG по лимитам из README.
- Очередь событий плагина — 4 КиБ, строка — 512 байт, лимит попыток
  отправки общий для всех плагинов.

## Безопасность

`SESS` — полный доступ к аккаунту пользователя. Никогда не коммитить, не
логировать, не класть в тесты. В Worker хранить только как secret.
`BRIDGE_TOKEN`, адрес личного моста, `config.json` и `events.jsonl` тоже
не попадают в репозиторий, выпуск и скриншоты.
