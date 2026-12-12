// Проверка API Sponsr из консоли браузера.
//
// Как запустить: войдите на https://sponsr.ru, откройте DevTools (F12) →
// вкладка Console, вставьте весь этот файл и нажмите Enter.
// Скрипт делает только GET-запросы к sponsr.ru от вашего имени и печатает
// СТРУКТУРУ ответов (имена полей, типы, длины). Значения cookie, токены и
// тексты постов не печатаются. Результат копируется в буфер обмена.
(async () => {
  const out = {};
  const shape = (v, depth = 0) => {
    if (v === null) return 'null';
    if (Array.isArray(v)) return v.length ? [`len=${v.length}`, depth < 3 ? shape(v[0], depth + 1) : '…'] : '[]';
    if (typeof v === 'object') {
      if (depth >= 3) return '{…}';
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, depth + 1)]));
    }
    if (typeof v === 'string') return `str(${v.length})`;
    return typeof v;
  };
  const nextData = (html) => {
    const m = html.match(/id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    return m ? JSON.parse(m[1]) : null;
  };
  const get = async (url, opts = {}) => {
    const r = await fetch(url, { credentials: 'include', redirect: 'manual', ...opts });
    return { status: r.status, type: r.type, ct: r.headers.get('content-type'), text: await r.text() };
  };

  // 1. Подписки (старая HTML-страница)
  try {
    const r = await get('/memberships/subscribe/');
    const doc = new DOMParser().parseFromString(r.text, 'text/html');
    const rows = [...doc.querySelectorAll('table.subs a.project_title')].map((a) => ({
      id: a.closest('tr')?.dataset.id, href: a.getAttribute('href'),
    }));
    out.subscribe_page = { status: r.status, type: r.type, ct: r.ct, rows: rows.length, sample: rows.slice(0, 2) };
    const nd = nextData(r.text);
    if (nd) out.subscribe_page.next = { page: nd.page, props: shape(nd.props?.pageProps) };
    out._projectIds = rows.map((x) => x.id).filter(Boolean);
  } catch (e) { out.subscribe_page = String(e); }

  // 2. Общая лента
  try {
    const r = await get('/feed/');
    const nd = nextData(r.text);
    out.feed = { status: r.status, ct: r.ct, page: nd?.page, props: nd ? shape(nd.props?.pageProps) : null };
  } catch (e) { out.feed = String(e); }

  // 3. Посты первого проекта из подписок, с текстом
  const pid = out._projectIds?.[0];
  if (pid) {
    try {
      const r = await get(`/api/v2/content/posts/?project_id=${pid}&withText=true&tags=true&withFiles=true&limit=2&page=1&orderBy=date&orderByType=desc`);
      const j = JSON.parse(r.text);
      out.api_v2_posts = { status: r.status, shape: shape(j), available: j.list?.map((p) => p.available) };
    } catch (e) { out.api_v2_posts = String(e); }
    try {
      const r = await get(`/project/${pid}/more-posts/?offset=0`);
      const j = JSON.parse(r.text);
      const p = j.response?.rows?.[0];
      out.more_posts = {
        status: r.status, rows_count: j.response?.rows_count,
        first: p && { _available: p._available, text_len: (p.post_text || '').length, small_len: (p.post_small_text || '').length, keys: Object.keys(p) },
      };
    } catch (e) { out.more_posts = String(e); }
  }

  // 4. Имена cookie, видимые из JS (httpOnly здесь не видны — их имена
  //    посмотрите в DevTools → Application → Cookies → https://sponsr.ru)
  out.js_cookie_names = document.cookie.split(';').map((c) => c.split('=')[0].trim()).filter(Boolean);

  delete out._projectIds;
  const text = JSON.stringify(out, null, 1);
  console.log(text);
  try { await navigator.clipboard.writeText(text); console.log('Скопировано в буфер обмена.'); } catch {}
})();
