# sponsr.crosspoint-plugin

Плагин для CrossPoint Reader (читалка Xteink X4 Pro, прошивка CrossPoint 2.1,
плагины включены). Задача: скачивать на читалку свежие посты из подписок
пользователя на sponsr.ru как EPUB, по одному файлу на пост, отмечать
прочитанное и давать навигацию по авторам. Потом опубликовать в Plugin Hub.

Общение с пользователем — по-русски.

## Где что

- `docs/RESEARCH.md` — полное исследование: как устроены плагины CrossPoint,
  аналоги, публикация, подводные камни. **Раздел 12 — проверенное API Sponsr
  и схема входа.** Прочитать первым.
- `docs/PROBE.md`, `tools/probe*-console.js`, `tools/probe-bookmarklet.txt` —
  скрипты для проверки API из консоли браузера пользователя. Они печатают
  только структуру ответов, без секретов.

## Принятые решения

- Архитектура как у `osteotek/instapaper.crosspoint-plugin` (взять за образец
  структуру репозитория, `scripts/build.mjs`, тесты, `release.yml`):
  1. **Cloudflare Worker** (бесплатный план) — мост и конвертер: хранит `SESS`,
     раз в час меняет её на access token, отдаёт JSON-каталог и EPUB, хранит
     статус «прочитано» в KV. Защищён своим токеном (аналог `ALLOWED_TOKEN`).
  2. **`device.json`** — списки «Непрочитанное», «Вся лента», по списку на
     каждого автора (`browse.lists_url`), Fetch EPUB с читалки, sidecar
     `{dest}.meta.json` с `sponsr_post_id`, событие `reader.exit` →
     мост помечает прочитанным при `end_percent == 100` и шлёт
     `visit-history/record` в Sponsr.
  3. **`plugin.js`** — карточка в веб-интерфейсе читалки: адрес моста, `SESS`,
     «Скачать всё новое».
  4. Публикация: папка `sponsr.crosspoint-plugin/`, topic `crosspoint-plugin`,
     релиз с тегом = версия в `manifest.json`.
- Отдельный EPUB на каждый пост.
- Вход только через cookie `SESS`: логин по паролю закрыт Яндекс-капчей,
  личные RSS у авторов пользователя выключены. Cookie HttpOnly, поэтому
  получить её можно только на компьютере через DevTools. Это описать в README.

## Ключевые факты API (подробно — RESEARCH.md §12)

- `GET https://sponsr.ru/api/v2/auth/refresh-token` с `Cookie: SESS=…` →
  `data.access_token` (JWT, 1 час). Дальше `Authorization: Bearer …`.
  Следить за `Set-Cookie: SESS` — сохранять новую.
- Подписки: `/api/v2/content/projects/subscribed?withoutPagination=true`.
- Лента: `/api/v2/content/feed/posts?page=&limit=&feed_type=all` (текст обрезан).
- Пост: `/api/v2/content/posts/{id}?project_id={pid}&text=true&withFiles=true`
  → `list[0].text.text` (HTML).
- Посты проекта без токена (старое API, работает с cookie):
  `/project/{pid}/more-posts/?offset=N`.

## Ограничения CrossPoint (docs/sd-plugins.md в репозитории прошивки)

- `api.relay` ≤ 64 КБ ответа; manifest ≤ 8 КБ; `page_size` ≤ 16;
  `lists_url` ≤ 16 КБ и ≤ 64 списка; имя файла ≤ 100 байт (кириллица 2 байта).
- Картинки — серый JPEG ≤ 800 px, обложка 528×800.

## Безопасность

`SESS` — полный доступ к аккаунту пользователя. Никогда не коммитить, не
логировать, не класть в тесты. В Worker хранить как secret или в KV.
