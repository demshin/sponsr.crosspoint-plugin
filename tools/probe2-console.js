// Вторая проверка API Sponsr: подписки (JSON), личные RSS-ленты, лента,
// полный текст поста и отметки «просмотрено».
// Запуск: войти на https://sponsr.ru, F12 → Console, вставить, Enter.
// Только GET-запросы. Токены RSS, cookie и тексты постов не печатаются:
// выводится только структура (имена полей, типы, длины, имена HTML-тегов).
(async () => {
  const out = {};
  const API = '/api/v2';
  const shape = (v, d = 0) => {
    if (v === null) return 'null';
    if (Array.isArray(v)) return v.length ? [`len=${v.length}`, d < 4 ? shape(v[0], d + 1) : '…'] : '[]';
    if (typeof v === 'object') return d >= 4 ? '{…}' : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, d + 1)]));
    if (typeof v === 'string') return `str(${v.length})`;
    return typeof v;
  };
  const tags = (html) => {
    const counts = {};
    for (const m of String(html).matchAll(/<([a-zA-Z0-9-]+)/g)) counts[m[1].toLowerCase()] = (counts[m[1].toLowerCase()] || 0) + 1;
    return counts;
  };
  // Новый API принимает не cookie, а короткий токен: сайт получает его по
  // cookie SESS через /auth/refresh-token и шлёт как Authorization: Bearer.
  let bearer = null;
  const getJson = async (url) => {
    const r = await fetch(url, { credentials: 'include', headers: bearer ? { Authorization: `Bearer ${bearer}` } : {} });
    const t = await r.text();
    try { return { status: r.status, json: JSON.parse(t) }; } catch { return { status: r.status, text_len: t.length, ct: r.headers.get('content-type') }; }
  };

  // 0. Токен доступа (сам токен не печатается)
  const rt = await getJson(`${API}/auth/refresh-token`);
  bearer = rt.json?.data?.access_token ?? null;
  out.refresh_token = { status: rt.status, message_code: rt.json?.message_code ?? null, got_access_token: !!bearer, data_keys: rt.json?.data ? Object.keys(rt.json.data) : null };
  if (bearer) {
    try { const p = JSON.parse(atob(bearer.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))); out.refresh_token.jwt_claims = Object.keys(p); out.refresh_token.lifetime_s = p.exp && p.iat ? p.exp - p.iat : null; } catch { out.refresh_token.jwt = false; }
  }

  // 1. Подписки в JSON
  const subs = await getJson(`${API}/content/projects/subscribed?withoutPagination=true`);
  out.subscribed = { status: subs.status, shape: shape(subs.json) };
  const list = subs.json?.list || [];

  // 2. Личные RSS: включены ли у каждого проекта и что внутри ленты
  out.rss = [];
  for (const p of list) {
    const id = p.id ?? p.project_id;
    const url = p.project_url ?? p.url;
    const r = await getJson(`${API}/content/rss/user/${id}`);
    const row = { project_id: id, status: r.status, shape: shape(r.json), enabled: r.json?.data?.enabled ?? null };
    const token = r.json?.data?.token;
    if (row.enabled && token && url && !out.rss_sample) {
      const x = await fetch(`/rss/${url}/${token}.xml`, { credentials: 'omit' });
      const xml = await x.text();
      const doc = new DOMParser().parseFromString(xml, 'application/xml');
      const item = doc.querySelector('item');
      out.rss_sample = {
        status: x.status, ct: x.headers.get('content-type'), bytes: xml.length,
        items: doc.querySelectorAll('item').length,
        item_children: item ? [...item.children].map((c) => `${c.tagName}(${c.textContent.length})`) : null,
        enclosure: item?.querySelector('enclosure')?.getAttribute('type') ?? null,
      };
    }
    out.rss.push(row);
  }

  // 3. Лента подписок через API
  const feed = await getJson(`${API}/content/feed/posts?page=1&limit=3&feed_type=all&withFiles=true`);
  out.feed_api = { status: feed.status, shape: shape(feed.json) };
  const fp = feed.json?.list?.[0];
  if (fp) out.feed_api.first_text = { type: typeof fp.text, keys: fp.text && typeof fp.text === 'object' ? Object.keys(fp.text) : null, truncated: fp.text_truncated };

  // 4. Полный текст одного доступного поста
  const avail = (feed.json?.list || []).find((p) => p.available) || fp;
  if (avail) {
    const one = await getJson(`${API}/content/posts/${avail.id}?project_id=${avail.project_id}&text=true&tags=true&withFiles=true`);
    const post = one.json?.list ? one.json.list[0] : one.json;
    const txt = typeof post?.text === 'object' ? post.text?.text : post?.text;
    out.single_post = { status: one.status, shape: shape(one.json), text_len: txt?.length ?? null, text_tags: txt ? tags(txt) : null,
      img_hosts: txt ? [...new Set([...String(txt).matchAll(/src="([^"]+)"/g)].map((m) => { try { return new URL(m[1], location.href).host; } catch { return '?'; } }))] : null };

    // 5. Отметки «просмотрено»
    const ids = (feed.json?.list || []).map((p) => p.id).join(',');
    const vh = await getJson(`${API}/content/visit-history/check?postIds=${ids}`);
    out.visit_check = { status: vh.status, shape: shape(vh.json), sample: vh.json?.visited ? Object.values(vh.json.visited) : null };
  }

  const text = JSON.stringify(out, null, 1);
  console.log(text);
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff;padding:12px;display:flex;flex-direction:column;gap:8px';
  const ta = document.createElement('textarea');
  ta.value = text; ta.readOnly = true;
  ta.style.cssText = 'flex:1;font:12px monospace;width:100%';
  const copy = document.createElement('button');
  copy.textContent = 'Копировать'; copy.style.cssText = 'font-size:18px;padding:12px';
  copy.onclick = async () => { ta.select(); try { await navigator.clipboard.writeText(text); } catch { document.execCommand('copy'); } copy.textContent = 'Скопировано'; };
  const close = document.createElement('button');
  close.textContent = 'Закрыть'; close.style.cssText = 'font-size:18px;padding:12px';
  close.onclick = () => box.remove();
  box.append(copy, ta, close);
  document.body.append(box);
})();
