# Sponsr

Download posts from your Sponsr subscriptions as EPUBs. To get started,
you’ll need a computer with a browser and a Cloudflare account. Your personal
Worker fetches posts and D1 stores reading history.
[Setup guide for 0.5.3](https://github.com/demshin/sponsr.crosspoint-plugin/tree/v0.5.3#setup).

1. Connect the reader and computer to the same trusted network. On the reader,
   open File Transfer → Join a Network. Open the address it shows in your
   computer’s browser and select Plugins → Sponsr.
2. Choose Set up from scratch. Generate a key, save it in a password manager
   and follow the wizard to deploy your bridge with D1. If you already have
   an up-to-date bridge, choose I already have a bridge.
3. Enter the bridge’s HTTPS address and key, choose a catalog language and
   select Test and save. Exit File Transfer after saving.
4. Open Home → Plugins → Sponsr → New. If it’s empty, open All posts.
   Select a post to download it.
5. Open the EPUB in Browse Files under the project folder. The default base
   folder is /sponsr. To change it, open Plugins → Sponsr in the File Transfer
   web interface from step 1. Edit Download folder on the SD card and select
   Test and save. Clear the field to reset it. Existing books stay in place.

For [updates](https://github.com/demshin/sponsr.crosspoint-plugin/tree/v0.5.3#update),
use your existing Worker and D1 database. For a manual plugin update, copy the
six files from the ZIP, including `DETAILS.md`, into the existing plugin folder.
Keep `config.json`, `events.jsonl`, and your EPUBs and metadata.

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
с браузером и аккаунт Cloudflare. Личный Worker получает посты, D1 хранит
историю чтения.
[Инструкция по установке 0.5.3](https://github.com/demshin/sponsr.crosspoint-plugin/blob/v0.5.3/README.ru.md#setup).

1. Подключи ридер и компьютер к одной доверенной сети. На ридере открой
   «Передача файлов → Подключиться к сети» (File Transfer → Join a Network).
   Открой адрес с экрана в браузере компьютера и выбери Plugins → Sponsr.
2. Выбери «Настроить с нуля». Создай ключ, сохрани его в менеджере паролей
   и разверни мост с D1 по шагам мастера. Если у тебя уже есть обновлённый
   мост, выбери «У меня уже есть мост».
3. Введи HTTPS-адрес и ключ моста, выбери язык каталога и нажми
   «Проверить и сохранить». После сохранения выйди из «Передачи файлов».
4. Открой Home → Plugins → Sponsr → «Новые». Если список пуст, открой
   «Всю ленту». Выбери пост, чтобы скачать его.
5. В Browse Files открой EPUB в папке проекта. По умолчанию проекты лежат
   в /sponsr. Чтобы изменить путь, открой Plugins → Sponsr в веб-интерфейсе
   «Передачи файлов» из шага 1. Заполни «Папка загрузки на SD-карте» и нажми
   «Проверить и сохранить». Очисти поле для возврата к /sponsr. Старые книги
   останутся на месте.

При [обновлении](https://github.com/demshin/sponsr.crosspoint-plugin/blob/v0.5.3/README.ru.md#update)
используй существующий Worker и базу D1. Для ручного обновления плагина
скопируй шесть файлов из ZIP, включая `DETAILS.md`, в существующую папку
плагина. Сохрани `config.json`, `events.jsonl`, EPUB и их метаданные.

После синхронизации в «Скачанных» видны недочитанные статьи.
Если закрыть книгу на последней странице, она перейдёт в «Прочитанные».
Для перечитывания скачай её ещё раз. Для продолжения открой сохранённый EPUB.
Вся лента показывает доступные статьи с отметками. При засыпании ридер
пробует отправить отметки даже из открытой статьи. Для этого он может
подключиться к сохранённой сети при заряде от 20%. Это замедляет засыпание
и расходует заряд. Если сети нет, открой список после следующего подключения.

Для чтения уже скачанных постов Wi-Fi не нужен. Если ссылка устарела,
открой ленту заново. При проблемах проверь подключение в веб-настройках.
