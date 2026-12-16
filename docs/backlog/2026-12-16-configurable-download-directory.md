---
title: Выбирать папку для скачивания статей Sponsr
scope: .
kind: improvement
where: sponsr.crosspoint-plugin/device.json:39
added: 2026-12-16
found-in: Проверка Sponsr 0.4.0 на X4 Pro
status: open
jira:
---

## Что сделать

Добавить в настройки плагина выбор базовой папки на SD. По умолчанию
оставить `/sponsr`. Сохранять подпапки проектов при скачивании из общей
ленты и из подписки. Например, при выборе `/Books/Articles` пост СНМИ
должен попасть в `/Books/Articles/snmi/`.

## Основание

16 декабря 2026 года владелец попросил выбирать папку. Сейчас базовый
путь задан в `device.json`. В CrossPoint 2.1.0-rc+a2b0d48
[downloadDir()](https://github.com/crosspoint-reader/crosspoint-reader/blob/a2b0d48/src/activities/plugins/PluginCatalogActivity.cpp#L560-L570)
читает `dest_dir` из конфигурации до обращения к значению по умолчанию.

## Следующий шаг

Проверить сохранение `dest_dir` в `config.json` и обработку недопустимых путей.
Проверить смену папки и возврат к исходной без переноса старых EPUB
и потери истории скачиваний.
