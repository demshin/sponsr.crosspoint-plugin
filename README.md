# Sponsr for CrossPoint

**English** · [Русский](README.ru.md)

[Setup](#setup) · [Reading](#use) · [Updates](#update) · [Troubleshooting](#errors)

Browse your [Sponsr](https://sponsr.ru/) subscriptions on your e-reader.
Download each post as an EPUB, read offline and see which articles you’ve
finished. Posts and project names stay in their original language.

## What you need

- A reader running CrossPoint 2.1.0, Wi-Fi and a computer with Chrome or Firefox.
- A Sponsr account with subscriptions and a Cloudflare account for your personal bridge.
- A GitHub or GitLab account for the Deploy button. You can also
  [set up the bridge manually](#manual-worker) without either account.

You don’t need a custom domain or an always-on computer. Once setup is complete,
the reader only needs Wi-Fi to download and sync. A phone hotspot works too.
Use the computer again for updates or to renew your Sponsr session.

<details>
<summary><b>How the bridge works</b></summary>

```text
Reader ── HTTPS + bridge key ──► Cloudflare Worker ── SESS ──► Sponsr
                                       │
                                       D1
                                reading history
```

The Worker runs in your Cloudflare account. It fetches a post on demand,
builds the EPUB and saves download and reading status in D1. Your Sponsr
session stays in a Worker secret. The reader uses a separate bridge key.

</details>

<a id="setup"></a>
## Setup

### 1. Install the plugin

1. Enable **Settings → Connectivity → Plugins** on the reader.
2. Install **Plugin Hub → Community Plugins → Sponsr**. For manual installation,
   download `sponsr.crosspoint-plugin-0.5.2.zip` from
   [Releases](https://github.com/demshin/sponsr.crosspoint-plugin/releases)
   and extract it into `/.crosspoint/plugins/` on the SD card.
   Check that `/.crosspoint/plugins/sponsr/manifest.json` exists.
   Before a release you can [build the ZIP locally](#dev).
3. Restart the reader.

<a id="key"></a>
### 2. Generate a bridge key

**File Transfer sends the key over unencrypted HTTP.** Use a trusted network.
After saving the settings, press Back on the reader to exit File Transfer.

1. Connect the reader and computer to the same network. On the reader,
   open **File Transfer → Join a Network**.
2. Open the address shown on the reader in your browser. Select **Plugins → Sponsr**.
3. Select **Generate key** and save the key in a password manager. If your
   browser blocks copying, select the key and copy it manually.
4. Leave this tab open until step 5.

<details>
<summary>Example in Chrome (Russian interface)</summary>

<img src="docs/images/chrome.png" width="420" alt="The generated key appears in the Bridge key field. The example key is fictitious.">

</details>

<a id="sess"></a>
### 3. Copy your Sponsr session

**The `SESS` cookie grants access to your account.** Paste its value only
into your own Worker secret. Keep it off the reader and out of chats,
repositories and screenshots.

1. Sign in to [sponsr.ru](https://sponsr.ru/) in a new tab.
2. Open Developer Tools with **⌥⌘I** on Mac or **Ctrl+Shift+I** on Windows or Linux.
3. Find the site cookies.
   - In Chrome, open **Application → Storage → Cookies → https://sponsr.ru**.
   - In Firefox, open **Storage → Cookies → https://sponsr.ru**.
4. Copy the entire **Value** of the `SESS` row without the `SESS=` prefix.

<a id="deploy"></a>
### 4. Deploy the bridge

**Already have a bridge?** Follow the [update instructions](#update) to keep
your address and history. Use the button below only for a new installation.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/demshin/sponsr.crosspoint-plugin/tree/release-0.5.2/worker)

The button uses the `release-0.5.2` branch. If the form won’t open, use the
[manual installation instructions](#manual-worker).

1. Open the button in a new tab. Sign in to Cloudflare, connect GitHub or
   GitLab and choose where to create your copy of the project. Check
   **Workers & Pages** for an unused Worker name. The suggested name is
   `sponsr-reader`. Remember the name you choose for future updates.
2. Replace both example **Secret** values. The bridge rejects the
   `example-…` placeholders and the key in the screenshot.

   | Secret | Value |
   | --- | --- |
   | `BRIDGE_TOKEN` | Bridge key from step 2 |
   | `SPONSR_SESSION` | Value of the `SESS` cookie from step 3 |

3. If the form asks for a D1 database for `DB`, select **Create new** and
   choose an unused name such as `sponsr-reader-history`. Check the database
   name separately if you rename the Worker. Select **Deploy**.
   If the form didn’t ask about secrets, go to **Workers & Pages → your Worker
   → Settings → Variables and Secrets → Add**. Add both values as **Secret**
   and deploy again.
4. Check the [D1 binding](#d1).
5. Copy the Worker address, for example `https://sponsr-reader.example.workers.dev`.
   Open it in a browser. You should see a short JSON response with
   `"service":"sponsr-crosspoint"` and the bridge version.

<a id="d1"></a>
#### D1 database

The catalog requires a D1 database. The Deploy button can
[create it automatically](https://developers.cloudflare.com/workers/platform/deploy-buttons/#automatic-resource-provisioning).
Go to **Workers & Pages → your Worker → Bindings**. Look for a D1 binding named
`DB`. If it’s missing, add it manually.

1. If the bridge already has a history database, use that database.
   Otherwise open **D1 SQL Database → Create Database** and choose a name
   such as `sponsr-history`.
2. Go to **Workers & Pages → your Worker → Bindings → Add binding → D1 database**.
   Enter `DB` as the **Variable name**, select your database and save.
   See [Cloudflare’s binding guide](https://developers.cloudflare.com/d1/get-started/#3-bind-your-worker-to-your-d1-database).

The bridge creates its tables automatically. No SQL is required.
Use a separate bridge and database for each Sponsr account.

<a id="manual-worker"></a>
<details>
<summary><b>Manual installation without GitHub or GitLab</b></summary>

1. Download `sponsr-worker.js` and `SHA256SUMS` from the same
   [release](https://github.com/demshin/sponsr.crosspoint-plugin/releases).
   Before publication use the files in `dist/preview-052/` from a
   [local build](#dev). Compare the Worker’s SHA-256 with the entry in `SHA256SUMS`.
2. In Cloudflare, open **Workers & Pages → Create application → Start with Hello World**.
   Choose an unused name and select **Deploy**.
3. Open **Edit code**. Replace the entire script with the contents of
   `sponsr-worker.js` and select **Deploy**.
4. Add `BRIDGE_TOKEN` and `SPONSR_SESSION` as described in [step 4](#deploy).
5. Create and bind the [D1 database](#d1).

</details>

### 5. Connect the reader

1. Return to the reader’s browser tab. Paste the bridge address without a path
   or query parameters. Choose **Catalog language on the reader**.
2. Check that **Bridge key** matches `BRIDGE_TOKEN`. Select **Test and save**.
3. Exit File Transfer and open **Home → Plugins → Sponsr → New**. Select a post.
4. When the download finishes, go to **Browse Files → sponsr → project folder**
   and open the EPUB.

<details>
<summary>Example in Firefox (Russian interface)</summary>

<img src="docs/images/firefox.png" width="420" alt="The connection test confirms access to the bridge, Sponsr and reading history. The example address and subscription are fictitious.">

</details>

If the test fails, the plugin identifies the step, explains the problem and
links to the relevant instructions. See [Troubleshooting](#errors).

<a id="language"></a>
### Change the language

The settings page uses the first supported browser language, English or
Russian, and defaults to English. The reader catalog has its own setting.
In **File Transfer → Plugins → Sponsr**, choose **English** or **Русский**
and select **Test and save**. Keep the same address and leave the saved key
field blank. Reopen the catalog. Existing 0.5.0 installations keep Russian
until you select English. The plugin does not translate posts or change
file names, reading positions or history.

<a id="pages"></a>
## If the reader can’t reach workers.dev

Cloudflare Pages provides a second address for the same bridge. Deploy the
Worker first.

1. Get `sponsr-pages-0.5.2.zip` from the same release or from
   `dist/preview-052/` after a [local build](#dev). The ZIP contains
   `_worker.js` at the root.
2. Go to **Workers & Pages → Create application → Pages → Upload assets**.
   Create a project with a unique name, upload the ZIP and deploy.
3. In the Pages project, open **Bindings → Add → Service binding**.
   Enter `SPONSR_WORKER`, select your Worker and the Production environment.
   Save and deploy the ZIP again to activate the binding.
4. Open `https://your-project.pages.dev`. If the response contains
   `sponsr-crosspoint`, enter the Pages address in the plugin settings
   and re-enter the saved bridge key. The secrets stay on the Worker.

If you lost the key, select **Generate key**, save a copy and replace
`BRIDGE_TOKEN` on the same Worker. Generating a key clears the address field.
Paste the Pages address again and select **Test and save**. The old key stops
working once the new secret takes effect. Keep the same `SPONSR_SESSION` and D1 database.

<a id="use"></a>
## Reading

| List | What you’ll find |
| --- | --- |
| **New** and individual projects | Posts with no download or reading mark |
| **All posts** | Every available post, with its status |
| **Downloaded** | Posts you’ve downloaded but haven’t finished |
| **Read** | Posts you closed on the last page |

The second line shows the UTC date and project name. By default, each project has a folder
such as `/sponsr/marahovsky/`. In `2026-12-16 Итоги дня [456-1].epub`,
`456` identifies the post and `1` identifies this copy.

<a id="folder"></a>

**Download folder.** Open **File Transfer → Plugins → Sponsr** in your
browser. In **Download folder on the SD card**, enter a path such as
`/Books/Articles` and select **Test and save**. A new download from
`snmi` will go to `/Books/Articles/snmi/`, whether you chose it in a feed
or a project. Use `/` for project folders at the root of the card. Clear
the field and save to restore `/sponsr`. Existing books and reading history
stay in place. The connection test does not check SD card permissions.

**Selecting a post always downloads it.** To continue reading, open the
saved EPUB in **Browse Files**. To start over, download the article again
from **Read**. The new copy, for example `[456-2]`, appears in **Downloaded**.
The old EPUB and its bookmarks stay where they are.

When the reader goes to sleep, it tries to sync even if the article is still
open. This works without **Sync On Sleep**. The reader may reconnect to a
saved Wi-Fi network, which can delay sleep and use extra battery power.
The lists reflect updates after the reader sends them.

<details>
<summary><b>Sync, catalog and image limits</b></summary>

- Below 20% battery, CrossPoint won’t reconnect just to send updates. If
  Wi-Fi is unavailable or other plugins fill the queue, reopen the catalog
  after reconnecting. Long offline periods can cause missed updates.
- Reading on the Sponsr website does not affect the reader’s history.
  Moving a finished EPUB to Read keeps its status.
- History starts with version 0.5.0. Older downloads are not imported.
- The catalog holds four built-in lists and up to 60 projects. Long titles
  can reduce that number. Find posts from other projects under **All posts**.
- EPUBs preserve headings, paragraphs, links, lists and emphasis. The bridge
  tries to include up to six JPEG or PNG images hosted by Sponsr. Limits are
  512 KiB per image, 2 MiB per post, 4096 pixels per side and five seconds
  for all images combined. Other images appear as links or captions.

</details>

<a id="update"></a>
## Updates

Use the plugin and bridge from the same [release](https://github.com/demshin/sponsr.crosspoint-plugin/releases).
Back up your Worker code and the plugin folder first. The English catalog
requires Worker 0.5.1 or later. An older bridge continues to return Russian labels.

1. Open **your existing Worker** and check its [D1 binding](#d1). If the
   binding is missing, reconnect the database that holds your history.
   Create a database only if the bridge has never had one.
2. Update the bridge in your browser or terminal as described below.
3. Update the plugin through Plugin Hub or replace the five files from the
   ZIP in `/.crosspoint/plugins/sponsr/`. Keep `config.json` and
   `events.jsonl`. They contain the address, key, preferences and pending
   updates. Leave your downloaded EPUBs in place.
4. Select **Test connection** in the plugin settings. To switch an existing
   installation to English, [save the language](#language) and reopen the catalog.
   Try downloading a new post.

Check the catalog after updating both components. Plugin 0.4.0 can incorrectly
ask you to update a bridge that is already up to date.

<details>
<summary><b>Update the bridge in a browser</b></summary>

1. Download `sponsr-worker.js` from the release you want.
2. In Cloudflare, open your Worker and select **Edit code**. Replace the
   entire script with the downloaded file and select **Deploy**. The
   secrets and the `DB` binding stay in place.
3. Open the bridge address and check the version in the response.

If your Worker uses Git integration, a later build from an outdated copy
can overwrite your changes. Update your copy or disable automatic production
builds before editing code in Cloudflare.

</details>

<details>
<summary><b>Update the bridge in a terminal</b></summary>

Download the source for the release tag. In your local `worker/wrangler.toml`,
set `database_name` and `database_id` in the `DB` binding to the existing
history database. Replace `YOUR_WORKER_NAME` with the current Worker name.
Omitting `--name` targets the template name `sponsr-reader`, which may
create a second bridge or update a different installation in your account.

```sh
cd worker
npm ci
npm run wrangler -- login
npm run wrangler -- deploy --keep-vars --name YOUR_WORKER_NAME
```

</details>

<a id="session"></a>
### Renew your Sponsr session

Sign in to Sponsr again, copy `SESS` as shown in [step 3](#sess) and replace
`SPONSR_SESSION` on the same Worker. Keep your bridge address, key and database.

Alternatively run the following commands from the repository root. The script
prompts for the cookie without echoing it, checks your subscriptions and
saves the secret through Wrangler. Use `--check-only` instead of `--name`
to test the session without saving it.

```sh
npm --prefix worker run wrangler -- login
python3 tools/set-sponsr-session.py --name YOUR_WORKER_NAME
```

### Roll back

Open **Deployments** on the Worker, select the last working version and
choose **Rollback**. Restore the matching plugin version. Keep the current
`config.json`, `events.jsonl`, D1 database and downloaded articles.

<a id="errors"></a>
## Troubleshooting

| Problem | What to do |
| --- | --- |
| Bridge unreachable | Open the address in a browser, check Wi-Fi on the reader and try [Pages](#pages). |
| Bridge not configured (`NOT_CONFIGURED`) | Check both [Worker secrets](#deploy). Replace the examples with the [bridge key](#key) in `BRIDGE_TOKEN` and the [SESS value](#sess) in `SPONSR_SESSION`. If you generated a new key, re-enter the address and select **Test and save**. |
| Invalid key | If you just changed `BRIDGE_TOKEN`, wait a couple of minutes and retry with the same key. Otherwise paste your saved key. If you lost it, generate a new one, update `BRIDGE_TOKEN`, re-enter the address and save. |
| Sponsr rejected the session | [Renew the session](#session) on the same Worker. |
| History unavailable | Check the [D1 binding](#d1) named `DB`, database availability and Cloudflare limits. |
| Expired or used EPUB link | Reopen the feed. Links expire after 15 minutes or one successful download. A transfer interrupted after the bridge served the file also needs a new link. |
| Missing subscriptions | Check your Sponsr account and **All posts**. Some posts require a higher subscription tier. |
| Status hasn’t changed | Put the reader to sleep near a saved Wi-Fi network, then reopen the list. If updates are still pending, enter and exit **File Transfer → Join a Network**. Other plugins can delay delivery. |
| Missing `.epub.meta.json` | Without this companion file the reader cannot queue updates. Check free space, reopen the list and download the post again. Keep both files together. |
| Catalog still in Russian | Check that the Worker runs 0.5.1 or later, select **English**, then **Test and save** and reopen Sponsr on the reader. |

## Frequently asked questions

**Do I need a custom domain?** A `workers.dev` address or [Pages](#pages) is enough.

**Why does the bridge need a cookie?** The bridge uses `SESS` to access your
subscriptions. It never needs your Sponsr password. A connection test will
tell you when to [renew your session](#session).

**What if I lose the key or the reader?** Replace `BRIDGE_TOKEN` in Cloudflare
to revoke the old key. Connect the reader with a [new key](#key) and save
the address again.

**Which devices have been tested?** We upgraded an **Xteink X4 Pro running
CrossPoint 2.1.0** from Sponsr 0.5.0 to 0.5.1. Through the reader’s HTTP
relay, the same subscriptions appeared in both Russian and English.
The saved settings, key, event queue and books stayed intact. Other devices need
`catalog.lists`, `catalog.list_index_mapping` and `catalog.bundle_install`.

Verification notes in Russian for [0.5.1](docs/plan-0.5.1.md) and [0.5.0](docs/verification-0.5.0.md) · [CI status](https://github.com/demshin/sponsr.crosspoint-plugin/actions/workflows/check.yml)

## Data and limitations

This plugin uses Sponsr’s internal API for personal reading of your subscriptions.
Changes to that API may require a bridge update.

- **Cloudflare.** Your Worker processes post titles, text and images. D1 stores
  project and post IDs, copy numbers and status.
- **SD card.** The reader stores the bridge address and key, catalog language,
  EPUBs, metadata and queued updates. During sync it sends the file path
  including the title, copy number and exit progress to your bridge.
- **KOSync.** If metadata sync is enabled, KOSync may receive post IDs from
  companion files.
- **Network.** File Transfer uses HTTP. Set up the reader on a trusted network,
  verify the bridge address is yours and exit File Transfer when done.
- **Keys and links.** Anyone with the key can read posts available to your
  account. Keep temporary EPUB links private too.

<a id="dev"></a>
## Development

See the [bridge protocol](docs/bridge-api.md), [catalog rules](docs/catalog.md)
and [personal Worker design](docs/adr/0001-personal-cloudflare-worker.md)
in Russian. Run the following from the repository root with Node.js 24 and Python 3.11+.

```sh
npm --prefix worker ci
npm --prefix worker test
python3 -B -m unittest discover -s tools -p 'test_*.py'
python3 -B tools/release.py check --tag v0.5.2
python3 -B tools/release.py build --tag v0.5.2 --out dist/preview-052
```

The local build writes the plugin ZIP, Worker module, Pages ZIP,
`SHA256SUMS` and release notes to `dist/preview-052/`. It publishes nothing.
See the [0.5.1 plan](docs/plan-0.5.1.md) for the language and upgrade checks.

[MIT license](LICENSE).
