// Settings card for the CrossPoint web interface. Everything lives inside the
// callback: plugin scripts share one page, so top-level names could collide.
CrossPoint.registerPlugin(async (container, api) => {
  const PLUGIN_VERSION = '0.5.2';
  const SERVICE_ID = 'sponsr-crosspoint';
  const HELP_REFS = { setup: 'helpSetup', update: 'helpUpdate', pages: 'helpPages' };
  const KEY_PATTERN = /^[A-Za-z0-9._~-]{32,128}$/;
  // 64 symbols, so a random byte masked to 6 bits picks one without bias.
  const KEY_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const KEY_LENGTH = 43;
  const KNOWN_CODES = [
    'NOT_CONFIGURED', 'BAD_KEY', 'SESSION_REJECTED', 'RATE_LIMITED', 'UPSTREAM_ERROR', 'BAD_RESPONSE', 'HISTORY_UNAVAILABLE',
  ];
  // The 0.5.2 catalog order: "new", "all", one row per project, "downloaded", "read".
  const SERVICE_LISTS = ['new', 'all', 'downloaded', 'read'];
  // Bridge 0.3.0 reports Sponsr throttling only as HTTP 503 with this exact text.
  const LEGACY_RATE_LIMITED = 'Sponsr ограничил частоту запросов. Повторите позже.';
  const ACCENT = '#4a7a62';
  // Scoped to the card root: plugin scripts share one page with web.css. web.css
  // sizes inputs by type, so the field width is forced to cover type=url too.
  const CSS = [
    '.sponsr-cp{background:#fff;color:#1f2421;line-height:1.5;padding:16px;border-radius:8px;max-width:100%;'
      + 'box-sizing:border-box;overflow-wrap:anywhere}',
    '.sponsr-cp *,.sponsr-cp *::before,.sponsr-cp *::after{box-sizing:border-box}',
    '.sponsr-cp [hidden]{display:none!important}',
    '.sponsr-cp h2{margin:0 0 8px;font-size:1.4em;line-height:1.25}',
    '.sponsr-cp h3{margin:24px 0 8px;font-size:1.1em;line-height:1.3}',
    '.sponsr-cp p{margin:0 0 12px}',
    '.sponsr-cp a{color:' + ACCENT + '}',
    '.sponsr-cp fieldset{border:0;margin:0;padding:0;min-width:0}',
    '.sponsr-cp .sponsr-cp-hint{color:#4d5550}',
    '.sponsr-cp .sponsr-cp-field{display:block;margin:0 0 16px}',
    '.sponsr-cp .sponsr-cp-label{display:block;margin:0 0 6px;font-weight:600;color:#1f2421}',
    '.sponsr-cp select.sponsr-cp-input,.sponsr-cp input.sponsr-cp-input{display:block!important;width:100%!important;max-width:none!important;min-width:0;'
      + 'margin:0;padding:10px 12px;font:inherit;color:#1f2421;background:#fff;border:1px solid #a9b0ab;border-radius:6px}',
    '.sponsr-cp input.sponsr-cp-key{font-family:ui-monospace,Menlo,Consolas,monospace;background:#f4f6f5}',
    '.sponsr-cp input.sponsr-cp-input:focus{outline:2px solid ' + ACCENT + ';outline-offset:1px;border-color:' + ACCENT + '}',
    '.sponsr-cp input.sponsr-cp-input[aria-invalid="true"]{border-color:#b3261e}',
    '.sponsr-cp .sponsr-cp-actions{display:flex;flex-wrap:wrap;gap:8px 12px;margin:0 0 16px}',
    '.sponsr-cp button.sponsr-cp-button{min-height:44px;margin:0;padding:10px 18px;font:inherit;font-weight:600;'
      + 'line-height:1.2;border:1px solid ' + ACCENT + ';border-radius:6px;background:#fff;color:' + ACCENT + ';cursor:pointer}',
    '.sponsr-cp button.sponsr-cp-primary{background:' + ACCENT + ';color:#fff}',
    '.sponsr-cp button.sponsr-cp-button:hover:not(:disabled){background:#eef4f0}',
    '.sponsr-cp button.sponsr-cp-primary:hover:not(:disabled){background:#3d6752;border-color:#3d6752}',
    '.sponsr-cp button.sponsr-cp-button:focus-visible{outline:2px solid #1f2421;outline-offset:2px}',
    '.sponsr-cp button.sponsr-cp-button:disabled{opacity:.55;cursor:default}',
    '.sponsr-cp .sponsr-cp-warning{margin:-8px 0 16px;padding:10px 12px;border:2px solid #b3261e;border-left-width:6px;'
      + 'border-radius:6px;background:#fdecea;color:#1f2421;font-weight:600;white-space:pre-line}',
    '.sponsr-cp .sponsr-cp-result{margin-top:8px}',
    '.sponsr-cp .sponsr-cp-details{white-space:pre-line}',
    '.sponsr-cp .sponsr-cp-versions{color:#4d5550;font-size:.9em}',
    '@media (max-width:480px){.sponsr-cp{padding:12px}.sponsr-cp .sponsr-cp-actions{flex-direction:column}'
      + '.sponsr-cp button.sponsr-cp-button{width:100%}}',
  ].join('');
  // Features are compared with the bridge capabilities; the version only hints
  // which part of the paired release to update. A bridge missing a required
  // feature cannot serve device.json 0.5.2, so the key is never sent to it.
  const FEATURES = [
    { name: 'feature.catalog', requires: ['catalog'] },
    { name: 'feature.download', requires: ['bundle', 'epub'] },
    { name: 'feature.history', requires: ['history'] },
    { name: 'feature.images', requires: ['images'], optional: true },
  ];
  const ERROR_HELP = {
    'address.empty': 'setup', 'address.invalid': 'setup', 'address.https': 'setup', 'address.path': 'setup',
    'token.empty': 'setup', 'token.newAddress': 'setup', 'token.invalid': 'setup',
    'service.unreachable': 'setup', 'service.unreachableWorkersDev': 'pages',
    'service.foreign': 'setup', 'service.down': 'setup', 'service.outdated': 'update', HISTORY_UNAVAILABLE: 'update',
    NOT_CONFIGURED: 'setup', BAD_KEY: 'setup', SESSION_REJECTED: 'update', BAD_RESPONSE: 'update', unknown: 'update',
  };

  // The browser UI and the saved catalog language are independent.
  const KEY_RECOVERY_RU = 'Если ключ потерян, сгенерируй новый, замени BRIDGE_TOKEN в том же Worker,'
    + ' введи адрес моста заново и нажми «Проверить и сохранить».';
  const KEY_RECOVERY_EN = 'If you lost the key, generate a new one and replace BRIDGE_TOKEN on the same Worker.'
    + ' Enter the address again and select Test and save.';
  const STRINGS = {
    en: {
      title: 'Sponsr',
      intro: 'Connect your personal bridge to read posts from your Sponsr subscriptions on your reader.',
      'help.setup': 'Setup guide',
      'help.update': 'How to update the bridge',
      'help.pages': 'Connect through Cloudflare Pages',
      'help.newTab': ' (opens in a new tab)',
      'key.heading': '1. Bridge key',
      'key.hint': 'This browser generates the key locally. During the connection test, your reader sends the key only'
        + ' to your bridge. After you save, the key is stored on the SD card. Set BRIDGE_TOKEN to this key when'
        + ' deploying the bridge. Keep a copy in a password manager. Neither the plugin nor Cloudflare will show it again.',
      'key.generate': 'Generate key',
      'key.label': 'New key',
      'key.copy': 'Copy',
      'key.generated': 'The new key is in the Bridge key field. Copy it to the BRIDGE_TOKEN secret.',
      'key.keepsSaved': 'Your reader still has the old key. After changing BRIDGE_TOKEN, save the new key on the reader too.',
      'key.addressCleared': 'We cleared the address to avoid sending the new key to your previous bridge. Enter the new'
        + ' address, or enter the same one again if you updated BRIDGE_TOKEN on that bridge.',
      'key.unavailable': 'This browser cannot generate a random key. Open this page in a recent version of Chrome, Firefox or Safari.',
      'copy.done': 'Key copied.',
      'copy.manual': 'Your browser blocked copying. Press Ctrl+C (⌘C on Mac) to copy the selected key, or select it manually.',
      'bridge.heading': '2. Connection',
      'language.label': 'Catalog language on the reader',
      'folder.label': 'Download folder on the SD card',
      'folder.hint': 'Leave blank for /sponsr or enter a folder such as /Books/Articles. Each project gets a subfolder. Existing books stay where they are.',
      'stage.folder': 'download folder',
      'error.folder.invalid.cause': 'This folder is not a valid download location.',
      'error.folder.invalid.fix': 'Use / or a folder such as /Books/Articles. Avoid hidden folders, system folders, special characters and double dots.',
      'error.save.tooLarge.cause': 'The settings exceed the reader’s 2 KB limit.',
      'error.save.tooLarge.fix': 'Shorten the folder path or check config.json for unused fields.',
      'address.label': 'Bridge address',
      'address.placeholder': 'https://sponsr-bridge.example.workers.dev',
      'address.changed': 'This address differs from the saved address {saved}.\n'
        + 'Only use another address for the same bridge and Sponsr account, such as a Pages URL or a custom domain'
        + ' for the same Worker.\nThe reader will send queued events and future reading updates for existing books'
        + ' to the new address, including article titles and reading status.\n'
        + 'Before saving, connect the reader to Wi-Fi and reopen the Sponsr catalog to sync with the old address.\n'
        + 'The saved key will not be sent to the new address. Enter the same Worker key manually, even for Pages.',
      'token.label': 'Bridge key',
      'token.saved': 'Key saved. Leave blank to keep it',
      'action.save': 'Test and save',
      'action.check': 'Test connection',
      'progress.load': 'Reading saved settings…',
      'progress.service': 'Checking the bridge address…',
      'progress.catalog': 'Checking Sponsr access and loading projects…',
      'progress.save': 'Saving settings to the SD card…',
      'load.empty': 'Generate a key, follow the setup guide to deploy the bridge, then paste its address.',
      'load.saved': 'Bridge configured. Open Home → Plugins → Sponsr on the reader.',
      'load.failed': 'Could not read settings from the SD card. Reload the page.',
      'load.corrupt': 'The settings file is damaged. Test and save the connection again.',
      'result.checkFailed': 'Connection test failed.',
      'result.saveFailed': 'Could not save. Your previous settings are unchanged.',
      'result.checked': 'Connected. Subscribed projects: {count}.',
      'result.saved': 'Settings saved. Subscribed projects: {count}. Open Home → Plugins → Sponsr on the reader.',
      'detail.stage': 'Checking {stage}.',
      'detail.cause': '{cause}',
      'detail.bridgeSaid': 'Bridge response: {message}',
      'detail.code': 'Error code: {code}.',
      'detail.fix': '{fix}',
      'stage.address': 'the address and key',
      'stage.service': 'the bridge connection',
      'stage.catalog': 'Sponsr access and the project list',
      'stage.history': 'reading history',
      'stage.save': 'the SD card',
      'ok.service': '✓ The reader reached the bridge.',
      'ok.catalog': '✓ Sponsr accepted the session and returned the project list.',
      'ok.history': '✓ Reading history is available.',
      'ok.truncated': 'Some projects do not fit on the reader. Find their posts under All posts.',
      'ok.download': 'Try downloading a post on the reader under Home → Plugins → Sponsr.',
      'ok.events': 'The reader sends download and reading updates the next time it connects to Wi-Fi.',
      'versions.plugin': 'Plugin version {plugin}.',
      'versions.both': 'Plugin version {plugin}. Bridge version {bridge}.',
      'versions.unknown': 'unknown',
      'versions.bridgeOlder': 'Bridge {bridge} is older than plugin {plugin}. Update the bridge to {plugin}.',
      'versions.bridgeNewer': 'Bridge {bridge} is newer than plugin {plugin}. Update the Sponsr plugin to {bridge}.',
      'caps.all': 'The bridge supports all plugin features.',
      'caps.missing': 'Update the bridge to use {feature}.',
      'caps.textWorks': 'You can still download the article text.',
      'feature.catalog': 'the subscription catalog',
      'feature.download': 'EPUB downloads',
      'feature.history': 'reading history',
      'feature.images': 'images in EPUBs',
      'error.address.empty.cause': 'The bridge address is missing.',
      'error.address.empty.fix': 'Paste the Worker address from Cloudflare, for example https://sponsr-bridge.example.workers.dev.',
      'error.address.invalid.cause': 'The bridge address is invalid.',
      'error.address.invalid.fix': 'Copy the full Worker address from Cloudflare.',
      'error.address.https.cause': 'The address must start with https://.',
      'error.address.https.fix': 'Use an HTTPS address to send the key over a secure connection.',
      'error.address.path.cause': 'The address contains a path, parameters or a username.',
      'error.address.path.fix': 'Use only the origin, for example https://sponsr-bridge.example.workers.dev.',
      'error.token.empty.cause': 'The bridge key is missing.',
      'error.token.empty.fix': 'Paste the bridge key or select Generate key. ' + KEY_RECOVERY_EN,
      'error.token.newAddress.cause': 'The saved key belongs to a different bridge address.',
      'error.token.newAddress.fix': 'Paste the key for the same Worker from your password manager. ' + KEY_RECOVERY_EN,
      'error.token.invalid.cause': 'The key must contain 32–128 letters (A–Z, a–z), digits or . _ ~ - characters.',
      'error.token.invalid.fix': 'Copy the entire key without spaces or quotes.',
      'error.service.unreachable.cause': 'The reader could not reach the bridge.',
      'error.service.unreachable.fix': 'Check the bridge address and make sure the reader has internet access over Wi-Fi.',
      'error.service.unreachableWorkersDev.cause': 'The reader could not reach the bridge.',
      'error.service.unreachableWorkersDev.fix': 'Check Wi-Fi and the address. If your network blocks workers.dev, use Cloudflare Pages.',
      'error.service.foreign.cause': 'This address did not return a Sponsr bridge response (HTTP {status}).',
      'error.service.foreign.fix': 'Check the Worker address in Cloudflare. The key was not sent.',
      'error.service.down.cause': 'The bridge returned HTTP {status}.',
      'error.service.down.fix': 'Open the address in a browser and check the Worker deployment in Cloudflare. The key was not sent.',
      'error.service.outdated.cause': 'The bridge lacks features required by plugin {plugin}: {features}.',
      'error.service.outdated.fix': 'Follow the guide to update the bridge to {plugin}, then try again. The key was not sent.',
      'error.catalog.unreachable.cause': 'The connection dropped while loading the catalog.',
      'error.catalog.unreachable.fix': 'Run the test again.',
      'error.NOT_CONFIGURED.cause': 'A bridge secret is missing or invalid.',
      'error.NOT_CONFIGURED.fix': 'Replace both examples in the Worker. Set BRIDGE_TOKEN to the plugin key and'
        + ' SPONSR_SESSION to the SESS cookie value from Sponsr. Enter the cookie only in the Worker.'
        + ' If you generated a new key, save it on the reader too.',
      'error.BAD_KEY.cause': 'The bridge rejected the key.',
      'error.BAD_KEY.fix': 'Paste the full key without spaces. ' + KEY_RECOVERY_EN,
      'error.SESSION_REJECTED.cause': 'The Sponsr session expired or you signed out.',
      'error.SESSION_REJECTED.fix': 'Sign in at sponsr.ru, copy the new SESS value and replace SPONSR_SESSION on the same Worker.',
      'error.RATE_LIMITED.cause': 'Sponsr temporarily limited requests.',
      'error.RATE_LIMITED.fix': 'Wait a few minutes and try again.',
      'error.UPSTREAM_ERROR.cause': 'Sponsr did not respond or returned an error.',
      'error.UPSTREAM_ERROR.fix': 'Try again later. If the problem persists, open sponsr.ru in your browser to check the site.',
      'error.BAD_RESPONSE.cause': 'The bridge returned an unrecognized catalog format.',
      'error.BAD_RESPONSE.fix': 'Follow the guide to update the bridge.',
      'error.HISTORY_UNAVAILABLE.cause': 'The bridge could not open your reading history.',
      'error.HISTORY_UNAVAILABLE.fix': 'Check the D1 binding named DB on the Worker in Cloudflare, then try again.',
      'error.unknown.cause': 'The bridge returned HTTP {status}.',
      'error.unknown.fix': 'Try again. If the problem persists, follow the guide to update the bridge.',
      'error.save.readFailed.cause': 'Could not read the current settings from the SD card.',
      'error.save.readFailed.fix': 'Reload this page and save again.',
      'error.save.writeFailed.cause': 'Could not write settings to the SD card.',
      'error.save.writeFailed.fix': 'Check the SD card and try again.',
      'error.unexpected.cause': 'An unexpected error occurred on this page.',
      'error.unexpected.fix': 'Reload this page and try again.',
    },
    ru: {
      title: 'Sponsr',
      intro: 'Подключи личный мост, чтобы читать посты из подписок Sponsr на ридере.',
      'help.setup': 'Инструкция по настройке',
      'help.update': 'Как обновить мост',
      'help.pages': 'Мост через Cloudflare Pages',
      'help.newTab': ' (откроется в новой вкладке)',
      'key.heading': '1. Ключ моста',
      'key.hint': 'Ключ создаётся в этом браузере и остаётся в нём до проверки и сохранения. При проверке ридер передаёт'
        + ' ключ только твоему мосту, после сохранения ключ хранится на SD-карте ридера. Впиши его в секрет'
        + ' BRIDGE_TOKEN при развёртывании моста. Сохрани копию в менеджере паролей.'
        + ' После сохранения ни плагин, ни Cloudflare не покажут ключ.',
      'key.generate': 'Сгенерировать ключ',
      'key.label': 'Новый ключ',
      'key.copy': 'Скопировать',
      'key.generated': 'Ключ создан и подставлен в поле «Ключ моста». Скопируй его в секрет BRIDGE_TOKEN.',
      'key.keepsSaved': 'На ридере пока сохранён прежний ключ. После замены BRIDGE_TOKEN сохрани новый ключ и на ридере.',
      'key.addressCleared': 'Поле «Адрес моста» очищено, чтобы новый ключ не ушёл на прежний мост. Введи адрес снова:'
        + ' адрес нового моста или прежний, если ты заменил в нём BRIDGE_TOKEN.',
      'key.unavailable': 'Браузер не умеет создавать случайный ключ. Открой страницу в свежей версии Chrome, Firefox или Safari.',
      'copy.done': 'Ключ скопирован.',
      'copy.manual': 'Браузер не разрешил копирование. Ключ выделен: нажми Ctrl+C (на Mac ⌘C) или выдели его вручную.',
      'bridge.heading': '2. Подключение',
      'language.label': 'Язык каталога на ридере',
      'folder.label': 'Папка загрузки на SD-карте',
      'folder.hint': 'Оставь поле пустым для /sponsr или укажи, например, /Книги/Статьи. У каждого проекта будет своя подпапка. Старые книги останутся на месте.',
      'stage.folder': 'папка загрузки',
      'error.folder.invalid.cause': 'в эту папку нельзя скачивать статьи.',
      'error.folder.invalid.fix': 'Укажи / или путь вроде /Книги/Статьи. Избегай скрытых и системных папок, спецсимволов и двух точек подряд.',
      'error.save.tooLarge.cause': 'размер настроек превышает лимит ридера в 2 КБ.',
      'error.save.tooLarge.fix': 'Сократи путь или проверь, нет ли в config.json лишних полей.',
      'address.label': 'Адрес моста',
      'address.placeholder': 'https://sponsr-bridge.example.workers.dev',
      'address.changed': 'Внимание: адрес отличается от сохранённого моста {saved}.\n'
        + 'Меняй адрес, только если это другой адрес того же личного моста с тем же аккаунтом Sponsr,'
        + ' например адрес Pages или свой домен того же Worker.\n'
        + 'Иначе ридер отправит на новый адрес названия и статусы уже скачанных статей: накопленные отметки'
        + ' и отметки о прочтении старых книг.\n'
        + 'Сначала синхронизируй ридер с прежним мостом: подключи его к Wi-Fi и открой каталог Sponsr заново,'
        + ' пока сохранён прежний адрес.\n'
        + 'Сохранённый ключ на новый адрес не отправляется. Введи ключ того же Worker вручную, даже для Pages.',
      'token.label': 'Ключ моста',
      'token.saved': 'Ключ сохранён. Оставь пустым, чтобы не менять',
      'action.save': 'Проверить и сохранить',
      'action.check': 'Проверить подключение',
      'progress.load': 'Читаю сохранённые настройки…',
      'progress.service': 'Проверяю, что по адресу отвечает мост…',
      'progress.catalog': 'Проверяю доступ к Sponsr и загружаю список проектов…',
      'progress.save': 'Сохраняю настройки на SD-карту…',
      'load.empty': 'Создай ключ, разверни мост по инструкции и вставь его адрес.',
      'load.saved': 'Мост настроен. На ридере открой Home → Plugins → Sponsr.',
      'load.failed': 'Не удалось прочитать сохранённые настройки с SD-карты. Обнови страницу.',
      'load.corrupt': 'Файл настроек повреждён. Проверь и сохрани подключение заново.',
      'result.checkFailed': 'Проверка не пройдена.',
      'result.saveFailed': 'Не сохранено. Прежние настройки не изменены.',
      'result.checked': 'Подключение работает. Проектов в подписках: {count}.',
      'result.saved': 'Настройки сохранены. Проектов в подписках: {count}. На ридере открой Home → Plugins → Sponsr.',
      'detail.stage': 'Этап: {stage}.',
      'detail.cause': 'Причина: {cause}',
      'detail.bridgeSaid': 'Мост сообщил: {message}',
      'detail.code': 'Код ошибки: {code}.',
      'detail.fix': 'Что сделать: {fix}',
      'stage.address': 'адрес и ключ',
      'stage.service': 'связь с мостом',
      'stage.catalog': 'доступ к Sponsr и список проектов',
      'stage.history': 'история постов',
      'stage.save': 'сохранение на SD-карту',
      'ok.service': '✓ Ридер связался с мостом.',
      'ok.catalog': '✓ Sponsr принял сессию, список проектов получен.',
      'ok.history': '✓ История постов доступна.',
      'ok.truncated': 'Ридер покажет не все проекты: остальные посты доступны во «Всей ленте».',
      'ok.download': 'Скачивание поста проверь на ридере: Home → Plugins → Sponsr.',
      'ok.events': 'Отметки о скачивании и прочтении ридер отправит мосту при следующем подключении к Wi-Fi.',
      'versions.plugin': 'Версия плагина: {plugin}.',
      'versions.both': 'Версия плагина: {plugin}. Версия моста: {bridge}.',
      'versions.unknown': 'неизвестна',
      'versions.bridgeOlder': 'Мост {bridge} старше плагина {plugin}: обнови мост до версии {plugin}.',
      'versions.bridgeNewer': 'Мост {bridge} новее плагина {plugin}: обнови плагин Sponsr до версии {bridge}.',
      'caps.all': 'Мост поддерживает все функции плагина.',
      'caps.missing': 'Для функции «{feature}» нужно обновить мост.',
      'caps.textWorks': 'Текст постов скачивается и без этого.',
      'feature.catalog': 'каталог подписок',
      'feature.download': 'скачивание EPUB на ридер',
      'feature.history': 'история постов',
      'feature.images': 'иллюстрации в EPUB',
      'error.address.empty.cause': 'не указан адрес моста.',
      'error.address.empty.fix': 'Вставь адрес Worker из Cloudflare, например https://sponsr-bridge.example.workers.dev.',
      'error.address.invalid.cause': 'адрес моста записан с ошибкой.',
      'error.address.invalid.fix': 'Скопируй адрес Worker из Cloudflare целиком.',
      'error.address.https.cause': 'адрес должен начинаться с https://.',
      'error.address.https.fix': 'Укажи HTTPS-адрес: ключ передаётся только по защищённому соединению.',
      'error.address.path.cause': 'в адресе есть путь, параметры или имя пользователя.',
      'error.address.path.fix': 'Оставь только начало адреса, например https://sponsr-bridge.example.workers.dev.',
      'error.token.empty.cause': 'не указан ключ моста.',
      'error.token.empty.fix': 'Вставь ключ моста или создай его кнопкой «Сгенерировать ключ». ' + KEY_RECOVERY_RU,
      'error.token.newAddress.cause': 'сохранённый ключ относится к другому адресу моста.',
      'error.token.newAddress.fix': 'Вставь ключ того же Worker из менеджера паролей. ' + KEY_RECOVERY_RU,
      'error.token.invalid.cause': 'ключ должен состоять из 32–128 латинских букв, цифр и знаков . _ ~ -.',
      'error.token.invalid.fix': 'Скопируй ключ целиком, без пробелов и кавычек.',
      'error.service.unreachable.cause': 'ридер не смог связаться с мостом.',
      'error.service.unreachable.fix': 'Проверь, что ридер подключён к Wi-Fi с выходом в интернет, и проверь адрес моста.',
      'error.service.unreachableWorkersDev.cause': 'ридер не смог связаться с мостом.',
      'error.service.unreachableWorkersDev.fix': 'Проверь Wi-Fi ридера и адрес. Если адреса workers.dev недоступны из твоей сети, разверни мост через Cloudflare Pages.',
      'error.service.foreign.cause': 'по этому адресу отвечает не мост Sponsr (HTTP {status}).',
      'error.service.foreign.fix': 'Проверь адрес: нужен адрес Worker из Cloudflare. Ключ не отправлялся.',
      'error.service.down.cause': 'мост ответил ошибкой HTTP {status}.',
      'error.service.down.fix': 'Открой адрес моста в браузере. Если Cloudflare сообщает об ошибке, проверь развёртывание Worker. Ключ не отправлялся.',
      'error.service.outdated.cause': 'мост не поддерживает функции, нужные плагину {plugin}: {features}.',
      'error.service.outdated.fix': 'Обнови мост до версии {plugin} по инструкции и повтори проверку. Ключ не отправлялся.',
      'error.catalog.unreachable.cause': 'связь с мостом прервалась при загрузке каталога.',
      'error.catalog.unreachable.fix': 'Повтори проверку.',
      'error.NOT_CONFIGURED.cause': 'в мосте отсутствует или неверно задан один из секретов.',
      'error.NOT_CONFIGURED.fix': 'Проверь оба секрета в Worker и замени значения из примера. В BRIDGE_TOKEN вставь ключ из плагина,'
        + ' в SPONSR_SESSION — значение SESS с сайта Sponsr. Сессию вводи только в Worker.'
        + ' Если создал новый ключ, сохрани его и на ридере.',
      'error.BAD_KEY.cause': 'мост не принял ключ.',
      'error.BAD_KEY.fix': 'Вставь ключ моста целиком, без пробелов. ' + KEY_RECOVERY_RU,
      'error.SESSION_REJECTED.cause': 'Sponsr не принял сессию: она истекла или ты вышел из аккаунта.',
      'error.SESSION_REJECTED.fix': 'Войди на sponsr.ru, скопируй новое значение SESS и замени секрет SPONSR_SESSION в том же Worker.',
      'error.RATE_LIMITED.cause': 'Sponsr временно ограничил частоту запросов.',
      'error.RATE_LIMITED.fix': 'Подожди несколько минут и повтори проверку.',
      'error.UPSTREAM_ERROR.cause': 'Sponsr не ответил или вернул ошибку.',
      'error.UPSTREAM_ERROR.fix': 'Повтори позже. Если ошибка не проходит, открой sponsr.ru в браузере и проверь, что сайт работает.',
      'error.BAD_RESPONSE.cause': 'мост вернул каталог в неизвестном формате.',
      'error.BAD_RESPONSE.fix': 'Обнови мост по инструкции.',
      'error.HISTORY_UNAVAILABLE.cause': 'мост не смог открыть историю постов.',
      'error.HISTORY_UNAVAILABLE.fix': 'Проверь в настройках Worker в Cloudflare привязку базы D1 с именем DB и повтори проверку.',
      'error.unknown.cause': 'мост ответил ошибкой HTTP {status}.',
      'error.unknown.fix': 'Повтори проверку. Если ошибка не проходит, обнови мост по инструкции.',
      'error.save.readFailed.cause': 'не удалось прочитать текущие настройки на SD-карте.',
      'error.save.readFailed.fix': 'Обнови страницу и повтори сохранение.',
      'error.save.writeFailed.cause': 'не удалось записать настройки на SD-карту.',
      'error.save.writeFailed.fix': 'Проверь карту памяти и повтори сохранение.',
      'error.unexpected.cause': 'непредвиденная ошибка на странице.',
      'error.unexpected.fix': 'Обнови страницу и повтори.',
    },
  };

  const languages = [].concat(globalThis.navigator?.languages ?? [], globalThis.navigator?.language ?? []);
  const locale = languages.map(tag => String(tag).toLowerCase().split('-')[0]).find(tag => tag === 'ru' || tag === 'en') ?? 'en';
  const DOCS_URL = 'https://github.com/demshin/sponsr.crosspoint-plugin/'
    + (locale === 'ru' ? 'blob/v' + PLUGIN_VERSION + '/README.ru.md' : 'tree/v' + PLUGIN_VERSION);
  const HELP = { setup: DOCS_URL + '#setup', update: DOCS_URL + '#update', pages: DOCS_URL + '#pages' };

  function t(key, vars) {
    const text = STRINGS[locale][key] ?? STRINGS.ru[key] ?? key;
    return vars ? text.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match)) : text;
  }

  function esc(value) {
    return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }

  function helpLink(name) {
    return '<a href="' + esc(HELP[name]) + '" target="_blank" rel="noopener noreferrer">'
      + esc(t('help.' + name)) + esc(t('help.newTab')) + '</a>';
  }

  // The label wraps its input, so no element ids are needed on a page shared by plugins.
  function field(label, input) {
    return '<label class="sponsr-cp-field"><span class="sponsr-cp-label">' + esc(label) + '</span>' + input + '</label>';
  }

  // Only static, escaped strings go through innerHTML; runtime data uses textContent.
  // The form never submits natively: it starts disabled and its handler always
  // prevents the default, so the key cannot end up in a URL or a request body.
  container.innerHTML = [
    '<div lang="' + esc(locale) + '" class="sponsr-cp">',
    '<style>' + CSS + '</style>',
    '<h2>' + esc(t('title')) + '</h2>',
    '<p>' + esc(t('intro')) + '</p>',
    '<p>' + helpLink('setup') + '</p>',
    '<form data-ref="form" method="post" autocomplete="off" novalidate><fieldset data-ref="fields" disabled>',
    '<h3>' + esc(t('key.heading')) + '</h3>',
    '<p class="sponsr-cp-hint">' + esc(t('key.hint')) + '</p>',
    '<div class="sponsr-cp-actions"><button type="button" class="sponsr-cp-button" data-ref="generate">'
      + esc(t('key.generate')) + '</button></div>',
    '<div data-ref="keyBox" hidden>'
      + field(t('key.label'), '<input class="sponsr-cp-input sponsr-cp-key" data-ref="generated" type="text" readonly'
        + ' spellcheck="false" autocomplete="off" autocapitalize="off">')
      + '<div class="sponsr-cp-actions"><button type="button" class="sponsr-cp-button" data-ref="copy">'
      + esc(t('key.copy')) + '</button></div></div>',
    '<h3>' + esc(t('bridge.heading')) + '</h3>',
    field(t('language.label'), '<select class="sponsr-cp-input" data-ref="language">'
      + '<option value="ru" lang="ru">Русский</option><option value="en" lang="en">English</option></select>'),
    field(t('folder.label'), '<input class="sponsr-cp-input" data-ref="folder" type="text" placeholder="/sponsr"'
      + ' spellcheck="false" autocapitalize="off" aria-describedby="sponsr-folder-hint">'),
    '<p id="sponsr-folder-hint" class="sponsr-cp-hint">' + esc(t('folder.hint')) + '</p>',
    field(t('address.label'), '<input class="sponsr-cp-input" data-ref="address" name="address" type="url" inputmode="url"'
      + ' spellcheck="false" autocapitalize="off" placeholder="' + esc(t('address.placeholder')) + '">'),
    '<p class="sponsr-cp-warning" data-ref="originWarning" role="alert" hidden></p>',
    field(t('token.label'), '<input class="sponsr-cp-input" data-ref="token" name="token" type="password" autocomplete="off"'
      + ' spellcheck="false" autocapitalize="off" data-1p-ignore data-lpignore="true">'),
    '<div class="sponsr-cp-actions">'
      + '<button type="submit" class="sponsr-cp-button sponsr-cp-primary" data-ref="save">' + esc(t('action.save')) + '</button>'
      + '<button type="button" class="sponsr-cp-button" data-ref="check">' + esc(t('action.check')) + '</button></div>',
    '</fieldset></form>',
    '<div class="sponsr-cp-result" role="status" aria-live="polite"><p data-ref="status"></p>'
      + '<p class="sponsr-cp-details" data-ref="details"></p></div>',
    '<p data-ref="helpSetup" hidden>' + helpLink('setup') + '</p>',
    '<p data-ref="helpUpdate" hidden>' + helpLink('update') + '</p>',
    '<p data-ref="helpPages" hidden>' + helpLink('pages') + '</p>',
    '<p class="sponsr-cp-versions" data-ref="versions"></p>',
    '</div>',
  ].join('');

  const el = {};
  for (const ref of ['form', 'fields', 'generate', 'keyBox', 'generated', 'copy', 'language', 'address', 'originWarning', 'token', 'check',
    'folder', 'status', 'details', 'helpSetup', 'helpUpdate', 'helpPages', 'versions']) {
    el[ref] = container.querySelector('[data-ref="' + ref + '"]');
  }

  const configPath = api.dir + '/config.json';
  let saved = {};
  let loaded = false;
  let busy = false;

  function show(status, details = [], help = []) {
    el.status.textContent = status;
    el.details.textContent = details.join('\n');
    for (const [name, ref] of Object.entries(HELP_REFS)) el[ref].hidden = !help.includes(name);
  }

  function selectAll(input) {
    input.focus?.();
    input.select?.();
    // iOS Safari ignores select() on readonly inputs.
    try { input.setSelectionRange?.(0, String(input.value).length); } catch { /* Not a text input. */ }
  }

  function originOf(value) {
    try {
      const url = new URL(String(value));
      return url.protocol === 'https:' ? url.origin : '';
    } catch {
      return '';
    }
  }

  function parseJson(body) {
    if (body && typeof body === 'object') return body;
    try { return JSON.parse(String(body ?? '')); } catch { return null; }
  }

  function cleanMessage(value, token) {
    if (typeof value !== 'string') return '';
    // Defensive: a bridge error must never echo the key back onto the page.
    const text = token ? value.split(token).join('…') : value;
    return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
  }

  function toBase64(text) {
    let binary = '';
    for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
    return btoa(binary);
  }

  function failure(stage, error, extra = {}) {
    return { ok: false, stage, error, ...extra };
  }

  async function readConfig() {
    let response;
    try {
      response = await fetch('/download?path=' + encodeURIComponent(configPath), { cache: 'no-store' });
    } catch {
      return { state: 'failed', config: {} };
    }
    // CrossPoint answers 404 for a missing file. Any other refusal is a read error:
    // treating it as "no config" would let a save drop the stored fields.
    if (response.status === 404) return { state: 'missing', config: {} };
    if (!response.ok) return { state: 'failed', config: {} };
    let text;
    try { text = await response.text(); } catch { return { state: 'failed', config: {} }; }
    const data = parseJson(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { state: 'corrupt', config: {} };
    return { state: 'ok', config: data };
  }

  function parseAddress(raw) {
    let text = String(raw ?? '').trim();
    if (!text) return { error: 'address.empty' };
    // Accept a pasted host without a scheme; "host:port" must not be read as a scheme.
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = 'https://' + text;
    let url;
    try { url = new URL(text); } catch { return { error: 'address.invalid' }; }
    if (url.protocol !== 'https:') return { error: 'address.https' };
    if (!url.hostname) return { error: 'address.invalid' };
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return { error: 'address.path' };
    return { origin: url.origin, hostname: url.hostname };
  }

  // The saved address as the reader uses it, including a legacy non-HTTPS one.
  function savedBridge() {
    const text = typeof saved.worker_url === 'string' ? saved.worker_url.trim() : '';
    if (!text) return '';
    try {
      const origin = new URL(text).origin;
      return origin && origin !== 'null' ? origin : text;
    } catch {
      return text;
    }
  }

  // Queued events and sidecars of books already on the card go to whatever
  // address is saved, so a switch to a foreign host would hand it article
  // titles and statuses. Only a warning: Pages and custom domains of the same
  // bridge are legitimate, and the queue is not ours to read or clear.
  function updateOriginWarning() {
    const previous = savedBridge();
    const typed = parseAddress(el.address.value);
    const changed = Boolean(previous && typed.origin && typed.origin !== previous);
    el.originWarning.textContent = changed ? t('address.changed', { saved: previous }) : '';
    el.originWarning.hidden = !changed;
  }

  // CrossPoint falls back to the manifest if it rejects dest_dir. Catch unsafe FAT paths before saving.
  function downloadFolder(value) {
    const raw = value.trim();
    if (!raw) return '';
    if (/[\x00-\x1f\x7f<>:"\\|?*]/.test(value) || raw.includes('..')) return null;
    const parts = raw.split('/').filter(Boolean);
    // CrossPoint's LibraryBuilder skips these roots, including their subfolders.
    const skippedRoots = ['fonts', 'dictionaries', 'plugins', 'sleep', 'sleep-overlay'];
    if (skippedRoots.includes(parts[0]?.toLowerCase())) return null;
    for (const part of parts) {
      if (part.startsWith('.') || part.endsWith('.') || part !== part.trim() ||
          part.length > 255 || /~[0-9]/.test(part)) return null;
    }
    return '/' + parts.join('/');
  }

  function readTarget() {
    const address = parseAddress(el.address.value);
    if (address.error) return { error: address.error, field: el.address };
    const typed = String(el.token.value ?? '').trim();
    let token = typed;
    if (!token) {
      if (typeof saved.token !== 'string' || !saved.token) return { error: 'token.empty', field: el.token };
      if (originOf(saved.worker_url) !== address.origin) return { error: 'token.newAddress', field: el.token };
      token = saved.token;
    }
    if (!KEY_PATTERN.test(token)) return { error: typed ? 'token.invalid' : 'token.empty', field: el.token };
    const folder = downloadFolder(el.folder.value);
    if (folder === null) return { error: 'folder.invalid', field: el.folder };
    const language = el.language.value === 'en' ? 'en' : 'ru';
    return { origin: address.origin, hostname: address.hostname, token, language, folder };
  }

  // Runs without the key: we only send it once we know the address is our bridge.
  async function checkService(target) {
    let result;
    try {
      result = await api.relay('GET', target.origin + '/', {}, '');
    } catch {
      result = null;
    }
    if (!result || typeof result.status !== 'number' || result.status === 0) {
      const workersDev = /(^|\.)workers\.dev$/i.test(target.hostname);
      return failure('service', workersDev ? 'service.unreachableWorkersDev' : 'service.unreachable');
    }
    const data = parseJson(result.body);
    if (result.status === 200 && data?.service === SERVICE_ID) {
      return {
        ok: true,
        version: typeof data.version === 'string' && /^\d+\.\d+\.\d+/.test(data.version) ? data.version.slice(0, 32) : '',
        capabilities: Array.isArray(data.capabilities) ? data.capabilities.filter(item => typeof item === 'string') : null,
      };
    }
    const vars = { status: result.status };
    return failure('service', result.status >= 500 ? 'service.down' : 'service.foreign', { vars });
  }

  async function checkCatalog(target) {
    let result;
    try {
      result = await api.relay('GET', target.origin + '/lists', {
        Authorization: 'Bearer ' + target.token, 'X-Sponsr-Language': locale,
      }, '');
    } catch {
      result = null;
    }
    if (!result || typeof result.status !== 'number' || result.status === 0) {
      return failure('catalog', 'catalog.unreachable');
    }
    const data = parseJson(result.body);
    if (result.status !== 200) {
      let code = typeof data?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(data.code) ? data.code : '';
      // Bridges before 0.4.0 answer with only an error text; the status still tells a few cases apart.
      if (!code && result.status === 401) code = 'BAD_KEY';
      if (!code && result.status === 429) code = 'RATE_LIMITED';
      if (!code && result.status === 503 && cleanMessage(data?.error, target.token) === LEGACY_RATE_LIMITED) {
        code = 'RATE_LIMITED';
      }
      const known = KNOWN_CODES.includes(code);
      // History is checked apart from Sponsr access: a broken D1 binding must
      // not read as an expired session or as "every post is new".
      return failure(code === 'HISTORY_UNAVAILABLE' ? 'history' : 'catalog', known ? code : 'unknown', {
        vars: { status: result.status },
        code: known ? '' : code,
        message: known ? '' : cleanMessage(data?.error, target.token),
      });
    }
    if (!validLists(data?.lists)) return failure('catalog', 'BAD_RESPONSE');
    return { ok: true, projects: data.lists.length - SERVICE_LISTS.length, truncated: data.truncated === true };
  }

  function validLists(lists) {
    if (!Array.isArray(lists) || lists.length < SERVICE_LISTS.length) return false;
    const ids = lists.map(item => (item && typeof item === 'object' ? item.id : undefined));
    const projects = ids.slice(2, -2);
    // Every row needs a title: the reader shows it as the list name.
    return lists.every(item => typeof item?.title === 'string' && item.title.trim() !== '')
      && [ids[0], ids[1], ...ids.slice(-2)].every((id, index) => id === SERVICE_LISTS[index])
      && projects.every(id => (typeof id === 'string' || typeof id === 'number') && /^\d+$/.test(String(id)));
  }

  function parseVersion(version) {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
    return match ? match.slice(1).map(Number) : null;
  }

  // Negative when the bridge is older than the plugin, positive when newer, 0 when equal or unknown.
  function compareVersions(bridge, plugin) {
    const a = parseVersion(bridge);
    const b = parseVersion(plugin);
    if (!a || !b) return 0;
    for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return a[index] - b[index];
    return 0;
  }

  function missingFeatures(capabilities, optional) {
    return FEATURES.filter(feature => Boolean(feature.optional) === optional
      && feature.requires.some(name => !capabilities?.includes(name)));
  }

  function checkCompatibility(service) {
    const missing = missingFeatures(service.capabilities, false);
    if (!missing.length) return { ok: true };
    const features = missing.map(feature => t(feature.name)).join(', ');
    return failure('service', 'service.outdated', { vars: { plugin: PLUGIN_VERSION, features } });
  }

  async function saveConfig(target) {
    // Re-read right before writing so fields from older plugin versions survive.
    const current = await readConfig();
    if (current.state === 'failed') return failure('save', 'save.readFailed');
    const config = { ...current.config, worker_url: target.origin, token: target.token, catalog_language: target.language };
    if (target.folder && target.folder !== '/sponsr') config.dest_dir = target.folder;
    else delete config.dest_dir;
    const json = JSON.stringify(config);
    // PluginHttp loads the whole config (including the token) from a 2 KiB file.
    if (new TextEncoder().encode(json).length > 2048) return failure('save', 'save.tooLarge');
    try {
      const written = await api.writeFile(configPath, toBase64(json));
      if (written === false) return failure('save', 'save.writeFailed');
    } catch {
      return failure('save', 'save.writeFailed');
    }
    saved = config;
    el.folder.value = config.dest_dir ?? '';
    return { ok: true };
  }

  // Required features were already checked; only optional ones remain here.
  function capabilityNotes(service) {
    const missing = missingFeatures(service.capabilities, true);
    const lines = missing.length
      ? [...missing.map(feature => t('caps.missing', { feature: t(feature.name) })), t('caps.textWorks')]
      : [t('caps.all')];
    let update = missing.length > 0;
    const order = compareVersions(service.version, PLUGIN_VERSION);
    const vars = { bridge: service.version, plugin: PLUGIN_VERSION };
    if (order < 0) {
      lines.push(t('versions.bridgeOlder', vars));
      update = true;
    } else if (order > 0) {
      lines.push(t('versions.bridgeNewer', vars));
    }
    return { lines, update };
  }

  function showVersions(bridgeVersion) {
    el.versions.textContent = bridgeVersion === undefined
      ? t('versions.plugin', { plugin: PLUGIN_VERSION })
      : t('versions.both', { plugin: PLUGIN_VERSION, bridge: bridgeVersion || t('versions.unknown') });
  }

  function reportFailure(result, store) {
    const vars = result.vars ?? {};
    const details = [
      t('detail.stage', { stage: t('stage.' + result.stage) }),
      t('detail.cause', { cause: t('error.' + result.error + '.cause', vars) }),
    ];
    if (result.message) details.push(t('detail.bridgeSaid', { message: result.message }));
    if (result.code) details.push(t('detail.code', { code: result.code }));
    details.push(t('detail.fix', { fix: t('error.' + result.error + '.fix', vars) }));
    const help = ERROR_HELP[result.error];
    show(t(store ? 'result.saveFailed' : 'result.checkFailed'), details, help ? [help] : []);
  }

  function reportSuccess(service, catalog, store) {
    const details = [t('ok.service'), t('ok.catalog'), t('ok.history')];
    if (catalog.truncated) details.push(t('ok.truncated'));
    const notes = capabilityNotes(service);
    details.push(...notes.lines, t('ok.download'), t('ok.events'));
    const vars = { count: catalog.projects };
    show(t(store ? 'result.saved' : 'result.checked', vars), details, notes.update ? ['update'] : []);
  }

  function clearInvalid() {
    el.folder.removeAttribute('aria-invalid');
    el.address.removeAttribute('aria-invalid');
    el.token.removeAttribute('aria-invalid');
  }

  async function run(store) {
    // The flag is set before any await, so a second click or Enter is ignored.
    if (!loaded || busy) return;
    busy = true;
    clearInvalid();
    // A version from an earlier check must not describe the bridge checked now.
    showVersions();
    // The address may have been filled without an input event, e.g. by autofill.
    updateOriginWarning();
    const target = readTarget();
    if (target.error) {
      busy = false;
      reportFailure({ stage: target.field === el.folder ? 'folder' : 'address', error: target.error }, store);
      target.field.setAttribute('aria-invalid', 'true');
      target.field.focus?.();
      return;
    }
    el.fields.disabled = true;
    let stage = 'service';
    try {
      show(t('progress.service'));
      const service = await checkService(target);
      if (!service.ok) return reportFailure(service, store);
      showVersions(service.version);
      const compatible = checkCompatibility(service);
      if (!compatible.ok) return reportFailure(compatible, store);
      stage = 'catalog';
      show(t('progress.catalog'));
      const catalog = await checkCatalog(target);
      if (!catalog.ok) return reportFailure(catalog, store);
      if (store) {
        stage = 'save';
        show(t('progress.save'));
        const result = await saveConfig(target);
        if (!result.ok) return reportFailure(result, store);
        // The saved key is never shown again.
        el.token.value = '';
        el.token.placeholder = t('token.saved');
        el.generated.value = '';
        el.keyBox.hidden = true;
        el.address.value = target.origin;
        updateOriginWarning();
      }
      reportSuccess(service, catalog, store);
    } catch {
      reportFailure({ stage, error: 'unexpected' }, store);
    } finally {
      el.fields.disabled = false;
      busy = false;
    }
  }

  function generateKey() {
    if (!loaded || busy) return;
    const random = globalThis.crypto;
    // getRandomValues works on plain-HTTP LAN pages, unlike crypto.subtle and randomUUID.
    if (!random || typeof random.getRandomValues !== 'function') {
      show(t('key.unavailable'));
      return;
    }
    const bytes = new Uint8Array(KEY_LENGTH);
    random.getRandomValues(bytes);
    let key = '';
    for (const byte of bytes) key += KEY_ALPHABET[byte & 63];
    el.generated.value = key;
    el.token.value = key;
    el.keyBox.hidden = false;
    clearInvalid();
    selectAll(el.generated);
    // A new key is meant for a new or re-keyed bridge. Left next to the saved
    // address, a stray check would send it to the old bridge, so the user must
    // type the address again. This holds even when config.json has an address
    // but no key. A different address they already typed is kept.
    const clearAddress = showsSavedAddress();
    if (clearAddress) {
      el.address.value = '';
      // The shown version belongs to the old bridge, not to the one the key is for.
      showVersions();
      updateOriginWarning();
    }
    const hasSavedKey = typeof saved.token === 'string' && saved.token !== '';
    const status = hasSavedKey ? t('key.generated') + ' ' + t('key.keepsSaved') : t('key.generated');
    show(status, clearAddress ? [t('key.addressCleared')] : []);
  }

  function showsSavedAddress() {
    const typed = String(el.address.value ?? '').trim();
    if (!typed) return false;
    const savedOrigin = originOf(saved.worker_url);
    if (savedOrigin && parseAddress(typed).origin === savedOrigin) return true;
    // A saved address that is not valid HTTPS is shown verbatim on load.
    return typeof saved.worker_url === 'string' && typed === saved.worker_url.trim();
  }

  async function copyKey() {
    const key = el.generated.value;
    if (!key) return;
    selectAll(el.generated);
    let copied = false;
    const clipboard = globalThis.navigator?.clipboard;
    // The async clipboard exists only in secure contexts; the reader page is plain HTTP.
    if (globalThis.isSecureContext === true && typeof clipboard?.writeText === 'function') {
      try {
        await clipboard.writeText(key);
        copied = true;
      } catch { /* Fall back to the selection copy below. */ }
    }
    if (!copied) {
      try { copied = globalThis.document?.execCommand?.('copy') === true; } catch { copied = false; }
    }
    if (!copied) selectAll(el.generated);
    show(t(copied ? 'copy.done' : 'copy.manual'));
  }

  el.form.addEventListener('submit', event => {
    event.preventDefault();
    return run(true);
  });
  el.check.addEventListener('click', () => run(false));
  el.address.addEventListener('input', updateOriginWarning);
  el.address.addEventListener('change', updateOriginWarning);
  el.generate.addEventListener('click', generateKey);
  el.copy.addEventListener('click', copyKey);
  el.generated.addEventListener('focus', () => selectAll(el.generated));
  el.generated.addEventListener('click', () => selectAll(el.generated));

  showVersions();
  show(t('progress.load'));
  const initial = await readConfig();
  saved = initial.config;
  el.folder.value = typeof saved.dest_dir === 'string' ? saved.dest_dir : '';
  // Pre-0.5.1 readers have no catalog_language. Keep their existing Russian catalog.
  el.language.value = initial.state === 'missing' ? locale : (saved.catalog_language === 'en' ? 'en' : 'ru');
  const savedOrigin = originOf(saved.worker_url);
  el.address.value = savedOrigin || (typeof saved.worker_url === 'string' ? saved.worker_url : '');
  const hasKey = typeof saved.token === 'string' && saved.token !== '';
  if (hasKey) el.token.placeholder = t('token.saved');
  if (initial.state === 'failed') show(t('load.failed'));
  else if (initial.state === 'corrupt') show(t('load.corrupt'));
  else if (hasKey && savedOrigin) show(t('load.saved'));
  else show(t('load.empty'), [], ['setup']);
  loaded = true;
  el.fields.disabled = false;
});
