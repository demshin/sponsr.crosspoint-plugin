# Sponsr

Download posts from your Sponsr subscriptions as EPUBs. To get started,
you’ll need a computer with a browser and a Cloudflare account for your
personal bridge. [Setup guide](https://github.com/demshin/sponsr.crosspoint-plugin/tree/v0.5.2#setup).

1. Open File Transfer on your reader and visit the address it shows.
2. In Plugins → Sponsr, generate a key and save it in a password manager.
   Deploy bridge 0.5.2 with D1, enter its HTTPS address, choose a catalog
   language and select Test and save.
3. Exit File Transfer. Open Home → Plugins → Sponsr and select New or
   a project. Selecting a post starts a download.
4. Open the EPUB in Browse Files under the project folder. The default base
   folder is /sponsr. Change Download folder in Plugins → Sponsr and select
   Test and save. Clear the field to reset it. Existing books stay in place.

After sync, Downloaded shows unfinished articles. Close a book on its last
page to move it to Read. Download it again to start over, or open the saved
EPUB to resume. All posts shows available articles and their status.
The reader tries to sync on sleep, even while you’re reading. At 20% battery
or higher it may reconnect to saved Wi-Fi, which takes time and battery power.
If offline, reopen the catalog after reconnecting.

Downloaded articles work offline. Reopen the feed to renew an expired link.
If a problem persists, test the connection in the web settings.

## Русский

Скачивай статьи из подписок в EPUB. Для первой настройки нужны компьютер
с браузером и аккаунт Cloudflare. Личный мост работает в твоём
аккаунте Cloudflare. [Инструкция по установке](https://github.com/demshin/sponsr.crosspoint-plugin/blob/v0.5.2/README.ru.md#setup).

1. Открой File Transfer на ридере и перейди по показанному адресу в браузере.
2. В Plugins → Sponsr создай ключ и сохрани его в менеджере паролей.
   Разверни мост 0.5.2 с базой D1 и вставь его
   HTTPS-адрес. Выбери язык каталога и нажми «Проверить и сохранить».
3. Выйди из File Transfer. Открой Home → Plugins → Sponsr, выбери «Новые»
   или проект. Выбор поста запускает скачивание.
4. В Browse Files открой EPUB в папке проекта. По умолчанию проекты лежат
   в /sponsr. Чтобы изменить путь, заполни «Папка загрузки на SD-карте»
   в Plugins → Sponsr и нажми «Проверить и сохранить». Очисти поле для
   возврата к /sponsr. Старые книги останутся на месте.

После синхронизации в «Скачанных» видны недочитанные статьи.
Если закрыть книгу на последней странице, она перейдёт в «Прочитанные».
Для перечитывания скачай её ещё раз. Для продолжения открой сохранённый EPUB.
Вся лента показывает доступные статьи с отметками. При засыпании ридер
пробует отправить отметки даже из открытой статьи. Для этого он может
подключиться к сохранённой сети при заряде от 20%. Это замедляет засыпание
и расходует заряд. Если сети нет, открой список после следующего подключения.

Для чтения уже скачанных постов Wi-Fi не нужен. Если ссылка устарела,
открой ленту заново. При проблемах проверь подключение в веб-настройках.
