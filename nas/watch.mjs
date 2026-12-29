// 鈞鈞抹茶帳・上架通知＋運送追蹤（QNAP 版）
// 在家裡的 NAS 上執行：定時讀一次丸久國際官網的「抹茶列表頁」，
// 追蹤清單裡的茶從缺貨變有貨，就推播到手機。
// 另外每小時查一次茶櫃裡「運送中」包裹的物流（DHL 官方 API、日本郵局 EMS、7-11 交貨便、網家速配），有新進度就推播並寫到 track/status.json。
// 設定與狀態都放在私人 repo（matcha-data）：watch/watch.json、watch/status.json、push/*.json
import webpush from 'web-push';

const TOKEN = process.env.GH_TOKEN, REPO = process.env.GH_REPO || 's900116-arch/matcha-data';
if (!TOKEN) { console.error('缺少 GH_TOKEN'); process.exit(1); }
const LIST = 'https://www.marukyu-koyamaen.co.jp/english/shop/products/catalog/matcha';
const UA = 'Mozilla/5.0 (compatible; matcha-book personal stock check; +https://s900116-arch.github.io/matcha-book/)';
const log = (...a) => console.log(new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false }), ...a);

// ── GitHub（私人 repo）讀寫 ──
async function gh(path, opt = {}) {
  const r = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, { ...opt, headers: { Authorization: 'Bearer ' + TOKEN, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(opt.headers || {}) } });
  if (r.status === 404 && !opt.method) return null;
  if (!r.ok) throw new Error('GitHub ' + r.status + ' ' + path);
  return r.json();
}
const readJson = async p => { const d = await gh(p); return d ? { sha: d.sha, data: JSON.parse(Buffer.from(d.content, 'base64').toString('utf8')) } : { sha: null, data: null }; };
const writeJson = (p, data, sha, msg) => gh(p, { method: 'PUT', body: JSON.stringify({ message: msg, content: Buffer.from(JSON.stringify(data, null, 1) + '\n').toString('base64'), ...(sha ? { sha } : {}) }) });

// ── 丸久頁面解析 ──
async function page(url) {
  // 加時間參數、要求不要快取：避免拿到網站快取的舊頁面（舊頁面的庫存可能不準）
  const r = await fetch(url + (url.includes('?') ? '&' : '?') + 't=' + Date.now(), { headers: { 'User-Agent': UA, 'Accept-Language': 'en', 'Cache-Control': 'no-cache', Pragma: 'no-cache' } });
  if (!r.ok) throw new Error('官網 HTTP ' + r.status);
  return r.text();
}
// 列表頁：每個商品一個 <li class="product ... instock|outofstock">，用商品網址對應
function parseList(html) {
  const m = {};
  for (const x of html.matchAll(/<li class="product ([^"]*)" id="item-\d+">\s*<a class="woocommerce-loop-product__link" href="([^"]+)" title="([^"]*)"/g)) {
    m[x[2].replace(/\/$/, '')] = { in: /\binstock\b/.test(x[1]), title: x[3] };
  }
  return m;
}
// 商品頁：每個容量一列；缺貨會有 out-of-stock 與 disabled 按鈕
function parseProduct(html) {
  const v = {};
  for (const r of html.split('product-form-row woocommerce-variation').slice(1)) {
    const c = r.split('product-form-row')[0];
    const size = ((c.match(/pa-size"><dt>Size<\/dt><dd>([^<]+)</) || [])[1] || '?').trim();
    const price = (c.match(/woocs_price_JPY[\s\S]*?<\/span>([\d,]+)<\/bdi>/) || [])[1] || '';
    const out = /out-of-stock/.test(c) || /single_add_to_cart_button[^>]*disabled/.test(c);
    const btn = /single_add_to_cart_button/.test(c);
    // 沒登入時頁面只寫「You must register and login to shop」、沒有購買按鈕：這種看不出庫存，不算
    if (!out && !btn) continue;
    v[size] = { in: btn && !out, price: price ? '¥' + price : '' };
  }
  return v;
}

// Shopify 商店（中村藤吉國際站、YUGEN）：商品網址加 .js 就是公開的商品資料
async function shopify(url) {
  const r = await fetch(url.replace(/\/$/, '').split('?')[0] + '.js', { headers: { 'User-Agent': UA, Accept: 'application/json' } });
  if (!r.ok) throw new Error('官網 HTTP ' + r.status);
  const p = await r.json(), v = {};
  for (const x of p.variants || []) v[x.title === 'Default Title' ? '一般' : x.title] = { in: !!x.available, price: x.price ? (x.price / 100).toLocaleString() : '' };
  return { in: !!p.available, variants: v };
}
async function push(subs, V, payload) {
  webpush.setVapidDetails(V.subject, V.publicKey, V.privateKey);
  let n = 0;
  for (const s of subs) { try { await webpush.sendNotification(s, JSON.stringify(payload), { TTL: 3600, urgency: 'high' }); n++; } catch (e) { log('推播失敗', e.statusCode || e.message); } }
  log(`推播 ${n}/${subs.length}：${payload.title}`);
}

async function round(first, req) {
  const [W, V, S, ST] = await Promise.all([readJson('watch/watch.json'), readJson('push/vapid.json'), readJson('push/subs.json'), readJson('watch/status.json')]);
  const watch = W.data || [], subs = S.data || [], old = (ST.data && ST.data.items) || {};
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const items = {}; let list = null, listErr = '';
  try { if (!watch.some(w => (w.kind || 'marukyu') === 'marukyu')) throw new Error('（不需要）'); list = parseList(await page(LIST)); if (!Object.keys(list).length) throw new Error('看不懂列表頁（可能改版）'); }
  catch (e) { listErr = e.message; if (e.message !== '（不需要）') log('列表頁讀取失敗', e.message); }
  for (const w of watch) {
    if (w.until && today > w.until) { items[w.id] = { name: w.name, url: w.url, ended: true }; continue; }
    const prev = old[w.id] || {};
    // ShopServe 商品列表頁（お茶の井ヶ田 喜久水庵）：每個商品一個 <h2 class="goods">，售完會寫「在庫 ×」
    if (w.kind === 'shopserve-list') {
      if (prev.at && Date.now() - prev.at < 60 * 60e3) { items[w.id] = { ...prev, name: w.name, url: w.url }; continue; }
      try {
        const r = await fetch(w.url + (w.url.includes('?') ? '&' : '?') + 't=' + Date.now(), { headers: { 'User-Agent': UA, 'Accept-Language': 'ja' } });
        if (!r.ok) throw new Error('官網 HTTP ' + r.status);
        const html = await r.text(), v = {};
        for (const c of html.split(/<h2 class="goods">/).slice(1)) {
          const n = (c.match(/<a[^>]*>([^<]+)<\/a>/) || [])[1]; if (!n) continue;
          const name = ent(n).replace(/\s+/g, ' ').trim(), body = c.split('</td>')[0];
          const pr = (body.match(/([\d,]+)円/) || [])[1];
          v[name] = { in: !/在庫\s*×|品切|売切/.test(body), price: pr ? '¥' + pr : '' };
        }
        if (!Object.keys(v).length) throw new Error('看不懂列表頁（可能改版）');
        const was = prev.variants || {}, newly = Object.entries(v).filter(([k, x]) => x.in && was[k] && !was[k].in).map(([k]) => k);
        items[w.id] = { name: w.name, url: w.url, ok: true, at: Date.now(), anyIn: Object.values(v).some(x => x.in), variants: v, since: prev.since || new Date().toISOString() };
        if (newly.length) await push(subs, V.data, { title: '🍵 補貨了！' + w.name, body: newly.join('、') + ' 現在有貨，快去看！', url: w.url, tag: w.id });
      } catch (e) { items[w.id] = { ...prev, name: w.name, url: w.url, ok: false, at: Date.now(), err: e.message }; }
      continue;
    }
    // Laravel/Inertia 商品列表頁（星野製茶園）：<div id="app" data-page="…JSON…">，每款看 product_classes 的 stock
    if (w.kind === 'inertia-list') {
      if (prev.at && Date.now() - prev.at < 60 * 60e3) { items[w.id] = { ...prev, name: w.name, url: w.url }; continue; }
      try {
        const r = await fetch(w.url + (w.url.includes('?') ? '&' : '?') + 't=' + Date.now(), { headers: { 'User-Agent': UA, 'Accept-Language': 'ja' } });
        if (!r.ok) throw new Error('官網 HTTP ' + r.status);
        const html = await r.text(), m = html.match(/data-page="([^"]*)"/);
        if (!m) throw new Error('看不懂列表頁（可能改版）');
        const dp = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
        const v = {};
        for (const p of (dp.props && dp.props.products) || []) {
          const cs = p.product_classes || [], name = String(p.name || '').replace(/【SOLD OUT】/gi, '').replace(/\s+/g, ' ').trim();
          v[name] = { in: cs.some(c => Number(c.stock) > 0 || Number(c.stock_unlimited) === 1), price: p.price ? '¥' + String(p.price).replace(/円/, '') : '' };
        }
        if (!Object.keys(v).length) throw new Error('列表裡沒有商品（可能改版）');
        const was = prev.variants || {}, newly = Object.entries(v).filter(([k, x]) => x.in && was[k] && !was[k].in).map(([k]) => k);
        items[w.id] = { name: w.name, url: w.url, ok: true, at: Date.now(), anyIn: Object.values(v).some(x => x.in), variants: v, since: prev.since || new Date().toISOString() };
        if (newly.length) await push(subs, V.data, { title: '🍵 補貨了！' + w.name, body: newly.join('、') + ' 現在有貨，快去看！', url: w.url, tag: w.id });
      } catch (e) { items[w.id] = { ...prev, name: w.name, url: w.url, ok: false, at: Date.now(), err: e.message }; }
      continue;
    }
    // Shopify 整個分類（例如中村藤吉國際站的全部抹茶）：讀 /products.json，每款一列；任何一款從缺貨變有貨就推播
    if (w.kind === 'shopify-collection') {
      if (prev.at && Date.now() - prev.at < 60 * 60e3) { items[w.id] = { ...prev, name: w.name, url: w.url }; continue; }
      try {
        // 讀 /products.json（即時庫存；分類頁 HTML 會被快取，補貨後幾分鐘內可能還顯示售完）
        const base = w.url.replace(/\/$/, '').split('?')[0], v = {};
        const r = await fetch(base + '/products.json?limit=250&t=' + Date.now(), { headers: { 'User-Agent': UA, Accept: 'application/json', 'Cache-Control': 'no-cache' } });
        if (r.status === 429) throw new Error('官網 HTTP 429');
        if (!r.ok) throw new Error('官網 HTTP ' + r.status);
        for (const p of (await r.json()).products || []) {
          // 有 size（例如 "30g"）就只看那個容量；沒有就看任一容量
          const all = p.variants || [], pick = w.size ? all.filter(x => String(x.title || '').includes(w.size)) : [], vs = pick.length ? pick : all;
          v[p.title] = { sizes: Object.fromEntries(all.map(x => [String(x.title || ''), !!x.available])), in: vs.some(x => x.available), price: vs[0] && vs[0].price ? (w.cur || 'NT$') + Math.round(Number(vs[0].price)).toLocaleString() : '' };
        }
        if (!Object.keys(v).length) throw new Error('分類裡沒有商品（可能改版）');
        const was = (prev.variants) || {}, newly = Object.entries(v).filter(([k, x]) => x.in && was[k] && !was[k].in).map(([k]) => k);
        const anyIn = Object.values(v).some(x => x.in);
        items[w.id] = { name: w.name, url: w.url, ok: true, at: Date.now(), anyIn, variants: v, since: prev.since || new Date().toISOString() };
        if (newly.length) await push(subs, V.data, { title: '🍵 補貨了！' + w.name, body: newly.join('、') + ' 現在有貨，快去看！', url: w.url, tag: w.id });
      } catch (e) { items[w.id] = { ...prev, name: w.name, url: w.url, ok: false, at: Date.now(), err: e.message }; }
      continue;
    }
    if (w.kind === 'shopify') {
      // Shopify 商店查太頻繁會回 HTTP 429：每家至少隔 60 分鐘才查一次，中間沿用上次結果
      if (prev.at && Date.now() - prev.at < 60 * 60e3) { items[w.id] = { ...prev, name: w.name, url: w.url }; continue; }
      try {
        const r = await shopify(w.url), wasIn = !!prev.anyIn;
        items[w.id] = { name: w.name, url: w.url, ok: true, at: Date.now(), anyIn: r.in, variants: r.variants, since: wasIn === r.in && prev.since ? prev.since : new Date().toISOString() };
        if (r.in && !wasIn) { const sizes = Object.entries(r.variants).filter(([, x]) => x.in).map(([k, x]) => `${k} ${x.price}`).join('、') || '有貨'; await push(subs, V.data, { title: '🍵 上架了！' + w.name, body: `${sizes}，現在可以加入購物車，快去搶！`, url: w.url, tag: w.id }); }
      } catch (e) { items[w.id] = { ...prev, name: w.name, url: w.url, ok: false, at: Date.now(), err: e.message }; }
      continue;
    }
    // 判斷順序：① WooCommerce 商店 API（即時庫存，不吃網頁快取）② 商品頁 ③ 列表頁
    const hit = list && list[w.url.replace(/\/$/, '')];
    let variants = {}, anyIn = null, src = '';
    try {
      const slug = w.url.replace(/\/$/, '').split('/').pop(), base = w.url.split('/products/')[0];
      const r = await fetch(`${base}/wp-json/wc/store/v1/products?slug=${slug}&t=${Date.now()}`, { headers: { 'User-Agent': UA, Accept: 'application/json', 'Cache-Control': 'no-cache' } });
      if (r.ok) { const j = await r.json(); const p = Array.isArray(j) ? j[0] : null; if (p && typeof p.is_in_stock === 'boolean') { anyIn = p.is_in_stock; src = 'api'; } }
      else log(w.name, '商店 API', r.status);
    } catch (e) { log(w.name, '商店 API 失敗', e.message); }
    try { const v = parseProduct(await page(w.url)); if (Object.keys(v).length) { variants = v; if (anyIn === null) { anyIn = Object.values(v).some(x => x.in); src = 'page'; } } } catch (e) { log(w.name, '商品頁讀取失敗', e.message); }
    if (anyIn === null) {
      if (!hit) { items[w.id] = { ...prev, name: w.name, url: w.url, ok: false, err: list ? '列表頁找不到這款' : listErr }; continue; }
      anyIn = hit.in; src = 'list';
    }
    if (hit && hit.in !== anyIn) log(`${w.name}：列表頁${hit.in ? '有貨' : '缺貨'}、${src === 'api' ? '商店 API' : '商品頁'}${anyIn ? '有貨' : '缺貨'}（以後者為準）`);
    await new Promise(r => setTimeout(r, 1500)); // 每頁間隔一下，不要連續狂抓
    const wasIn = !!prev.anyIn;
    items[w.id] = { name: w.name, url: w.url, ok: true, anyIn, src, variants, since: wasIn === anyIn && prev.since ? prev.since : new Date().toISOString() };
    if (anyIn && !wasIn) {
      const sizes = Object.entries(variants).filter(([, x]) => x.in).map(([k, x]) => `${k} ${x.price}`).join('、') || '有貨';
      await push(subs, V.data, { title: '🍵 上架了！' + w.name, body: `${sizes}，現在可以加入購物車，快去搶！`, url: w.url, tag: w.id });
    }
  }
  // 容器每次啟動推一則「重新啟動／已更新」通知，附上這輪檢查結果
  const prevVer = ST.data && ST.data.ver, ver = mySha ? mySha.slice(0, 7) : '';
  if (first) {
    const updated = prevVer && ver && prevVer !== ver;
    let what = '';
    if (updated) { try { const r = await fetch(`https://api.github.com/repos/${REPO}/commits?path=nas/watch.mjs&per_page=1`, { headers: { Authorization: 'Bearer ' + TOKEN } }); const c = (await r.json())[0]; what = c.commit.message.split('\n')[0].replace(/^上架通知：/, ''); } catch {} }
    const result = Object.values(items).map(x => `${x.name.replace(/（.*?）/g, '')}：${x.ended ? '結束' : x.ok ? (x.anyIn ? '有貨' : '缺貨') : '檢查失敗'}`).join('、') || '追蹤清單是空的';
    await push(subs, V.data, { title: updated ? '🍵 NAS 已更新到新版' : '🍵 NAS 已重新啟動', body: (updated && what ? `新功能：${what}。` : '上架通知持續追蹤中。') + result, url: 'https://s900116-arch.github.io/matcha-book/', tag: 'nas-start' });
  }
  const strip = o => JSON.stringify(o, (k, v) => (k === 'since' || k === 'checked' || k === 'at' ? undefined : v));
  if (req || (first && ver !== prevVer) || strip(items) !== strip(old)) {
    await writeJson('watch/status.json', { checked: new Date().toISOString(), by: 'nas', ver, ...(req ? { reqAt: req } : {}), items }, ST.sha, req ? '上架通知：立即檢查（NAS）' : '上架通知：狀態更新（NAS）');
    log(req ? '立即檢查完成，已存到 GitHub' : '狀態有變化，已存到 GitHub');
  }
  log('檢查完成', Object.values(items).map(x => `${x.name}：${x.ended ? '結束' : x.ok ? (x.anyIn ? '有貨' : '缺貨') + (x.src ? `(${x.src})` : '') : '失敗'}`).join('｜'));
}


// ── 運送追蹤 ──
// 單號從 data.json 裡「運送中」品項的購買紀錄抓：DHL 10 碼、EMS 兩英文＋9 碼＋兩英文
const DHL_KEY = process.env.DHL_API_KEY || '';
const ent = t => t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
function shipsFrom(items) {
  const G = {};
  for (const i of items || []) {
    if (i.st !== 'ship') continue;
    const b = (i.trk ? i.trk + '・' : '') + (i.buy || ''); let m, car = '', no = '';
    if ((m = b.match(/DHL[^0-9]{0,20}(\d{10})/))) { car = 'DHL'; no = m[1]; }
    else if ((m = b.match(/\b([A-Z]{2}\d{9}[A-Z]{2})\b/))) { car = 'EMS'; no = m[1]; }
    else if ((m = b.match(/(?:7-11|交貨便)[^A-Z]{0,30}\b([A-Z]\d{11})\b/))) { car = '7-11'; no = m[1]; }
    else if ((m = b.match(/網家速配[^0-9]{0,10}(\d{10,14})/))) { car = '網家速配'; no = m[1]; }
    if (!no) continue;
    const k = car + ' ' + no; (G[k] = G[k] || { car, no, names: [] }).names.push(i.name);
  }
  return G;
}
// 日本郵局：把表格拆成一格一格的文字，日期開頭的那列就是一筆履歴（日期、狀態、詳細、取扱局、県名・国名）
function parseJP(html) {
  const rows = html.replace(/\r?\n/g, ' ').split(/<tr[\s>]/i).map(r => r.split(/<\/t[dh]>/i).map(c => ent(c.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()));
  const ev = [];
  for (const r of rows) {
    const k = r.findIndex(c => /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/.test(c));
    if (k < 0 || !r[k + 1]) continue;
    const [t, s, d, office, pref] = r.slice(k, k + 5);
    ev.push({ t: t.slice(5).replace('/', '-'), s: s + (d ? '（' + d + '）' : ''), loc: [office, pref].filter(Boolean).join('・') });
  }
  return ev;
}
async function trackEMS(no) {
  const r = await fetch(`https://trackings.post.japanpost.jp/services/srv/search/direct?reqCodeNo1=${no}&locale=ja&t=${Date.now()}`, { headers: { 'User-Agent': UA, 'Accept-Language': 'ja' } });
  if (!r.ok) throw new Error('日本郵局 HTTP ' + r.status);
  const html = await r.text(), events = parseJP(html);
  if (!events.length) throw new Error(html.includes(no.slice(2, 11)) ? '看不懂日本郵局的頁面（可能改版）' : '日本郵局查無資料');
  const last = events[events.length - 1];
  return { events, status: last.s, delivered: /配達完了|お届け済み|交付済/.test(last.s), src: '日本郵局' };
}
// 7-11 交貨便：官方貨態頁帶單號就會直接顯示紀錄（不需驗證碼）
async function track711(no) {
  const r = await fetch(`https://eservice.7-11.com.tw/E-Tracking/search.aspx?CRM_PaymentNo=${no}&FLAG=40&FROM=C2CPlatform`, { headers: { 'User-Agent': UA, 'Accept-Language': 'zh-TW' } });
  if (!r.ok) throw new Error('7-11 HTTP ' + r.status);
  const txt = ent((await r.text()).replace(/<(br|\/p|\/li|\/tr|\/div|\/td|\/span)[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ');
  // 頁面格式：狀態文字在上一行、時間在下一行（2026/12/21 17:22）；也容許同一行「時間 狀態」
  const lines = txt.split('\n').map(x => x.replace(/^[\s*•·]+/, '').trim()).filter(Boolean), events = [], seen = new Set();
  const D = /^(\d{4}\/\d{1,2}\/\d{1,2})\s+(\d{1,2}:\d{2})(?::\d{2})?\s*(.*)$/;
  lines.forEach((l, k) => {
    const m = l.match(D); if (!m) return;
    const s2 = (m[3] || lines[k - 1] || '').trim(); if (!s2 || D.test(s2)) return;
    const t = m[1].slice(5).replace('/', '-') + ' ' + m[2];
    if (!seen.has(t + s2)) { seen.add(t + s2); events.push({ t, s: s2, loc: '' }); }
  });
  const eta = (txt.match(/預計貨到門市日\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || '', due = (txt.match(/取貨截止日\s*(\d{4}-\d{2}-\d{2})/) || [])[1] || '';
  if (!events.length && /不允許查詢/.test(txt)) throw new Error('7-11 頁面顯示「不允許查詢」');
  if (!events.length) throw new Error(txt.includes(no) ? '看不懂 7-11 的頁面（可能改版）' : '7-11 查無資料');
  events.sort((a, b) => a.t.localeCompare(b.t));
  const last = events[events.length - 1];
  return { events, status: last.s, delivered: /已取件|取貨完成|取件完成|已完成取貨/.test(last.s), eta: eta ? '預計 ' + eta.slice(5) + ' 到店' + (due ? '・取貨截止 ' + due.slice(5) : '') : '', src: '7-11 交貨便' };
}
// 網家速配（PChome 宅配）：官方貨態頁網址帶單號就直接顯示結果（不需登入、沒有驗證碼）
// 結果是 div 表格：每筆 <div class="list"> 裡兩個 <p class="td">＝運送狀態、資料登入時間
async function trackGo(no) {
  const r = await fetch(`https://www.gopchome.com.tw/delivery/historyList/${no}`, { headers: { 'User-Agent': UA, 'Accept-Language': 'zh-TW' } });
  if (!r.ok) throw new Error('網家速配 HTTP ' + r.status);
  const html = await r.text(), cell = c => ent(c.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  const events = [];
  for (const blk of html.split(/<div class="list/i).slice(1)) {
    const td = [...blk.split(/<\/div>/i)[0].matchAll(/<p class="td">([\s\S]*?)<\/p>/gi)].map(x => cell(x[1]));
    const s = td[0] || '', raw = td[1] || '';
    if (!s || /查無此單/.test(s)) continue;
    const m = raw.match(/(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})\D+(\d{1,2}:\d{2})/);
    events.push({ t: m ? `${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')} ${m[4].padStart(5, '0')}` : raw, s, loc: '' });
  }
  if (!events.length) throw new Error(/查無此單/.test(html) ? '網家速配目前查無此單（物流士還沒刷單號，稍後會再查）' : html.includes(no) ? '看不懂網家速配的頁面（可能改版）' : '網家速配查無資料');
  events.sort((a, b) => a.t.localeCompare(b.t));
  const last = events[events.length - 1];
  return { events, status: last.s, delivered: /配送完成|配達完成|已配達|已送達|送達完成|簽收|已投遞/.test(last.s), src: '網家速配' };
}
async function trackDHL(no) {
  if (!DHL_KEY) throw new Error('還沒設定 DHL_API_KEY');
  const r = await fetch(`https://api-eu.dhl.com/track/shipments?trackingNumber=${no}&service=express&language=zh`, { headers: { 'DHL-API-Key': DHL_KEY, Accept: 'application/json' } });
  if (r.status === 401 || r.status === 403) throw new Error('DHL 金鑰無效（' + r.status + '）');
  if (r.status === 429) throw new Error('DHL 今日查詢次數已滿');
  if (!r.ok) throw new Error('DHL API HTTP ' + r.status);
  const sh = ((await r.json()).shipments || [])[0];
  if (!sh) throw new Error('DHL 查無資料');
  const events = (sh.events || []).map(e => ({ t: String(e.timestamp || '').slice(5, 16).replace('T', ' '), s: e.description || e.status || '', loc: (e.location && e.location.address && e.location.address.addressLocality) || '' })).reverse();
  const st = sh.status || {};
  return { events, status: st.description || st.status || '', delivered: st.statusCode === 'delivered', eta: sh.estimatedTimeOfDelivery || '', src: 'DHL API' };
}
let trackAt = 0;
async function trackRound() {
  const [D, T, V, S] = await Promise.all([readJson('data.json'), readJson('track/status.json'), readJson('push/vapid.json'), readJson('push/subs.json')]);
  const G = shipsFrom(D.data && D.data.items), old = (T.data && T.data.ships) || {}, ships = {};
  for (const [k, g] of Object.entries(G)) {
    const prev = old[k];
    // 沒有 DHL 金鑰時不查 DHL：保留 Claude 用瀏覽器讀 MyDHL 寫進來的紀錄，不要蓋成錯誤
    if (g.car === 'DHL' && !DHL_KEY) { if (prev) ships[k] = { ...prev, names: g.names }; continue; }
    try {
      const r = g.car === 'DHL' ? await trackDHL(g.no) : g.car === '7-11' ? await track711(g.no) : g.car === '網家速配' ? await trackGo(g.no) : await trackEMS(g.no);
      // EMS：日本境內照日本郵便；到台灣後照中華郵政（Claude 依你貼的中華郵政頁面寫進 cp）。中華郵政還沒更新到的新進度，暫時沿用日本郵便
      if (g.car === 'EMS' && prev && prev.cp && (prev.cp.events || []).length) {
        const TW = e => /TAIWAN|台灣|臺灣/.test(e.loc || '');
        const tw = prev.cp.events.filter(e => !/^日本/.test(e.loc || '')).map(e => ({ ...e, src: '中華郵政' }));
        const twLast = tw.length ? tw[tw.length - 1].t : '';
        const jp = r.events.filter(e => !TW(e) || e.t > twLast).map(e => ({ ...e, src: '日本郵便' }));
        r.events = [...jp, ...tw].sort((a, b) => a.t.localeCompare(b.t));
        const L = r.events[r.events.length - 1]; r.status = L.s; r.src = '日本郵便（日本）＋中華郵政（台灣）';
      }
      ships[k] = { ...g, ok: true, ...r, ...(prev && prev.cp ? { cp: prev.cp } : {}) };
      const n0 = prev && prev.events ? prev.events.length : 0;
      if (prev && r.events.length > n0) {
        const e = r.events[r.events.length - 1];
        await push(S.data || [], V.data, { title: (r.delivered ? '📦 已送達！' : '📦 運送更新：') + g.names.join('、'), body: `${e.t} ${e.s}${e.loc ? '（' + e.loc + '）' : ''}`, url: 'https://s900116-arch.github.io/matcha-book/#ship', tag: 'track-' + g.no });
      }
    } catch (e) {
      // DHL 金鑰無效時，保留 Claude 讀 MyDHL 寫進來的紀錄，不標成失敗
      if (g.car === 'DHL' && prev && prev.readAt) { ships[k] = { ...prev, names: g.names }; log('運送追蹤', k, e.message, '（保留 MyDHL 紀錄）'); }
      else { ships[k] = { ...(prev || {}), ...g, ok: false, err: e.message }; log('運送追蹤', k, e.message); }
    }
    await new Promise(r => setTimeout(r, 1500));
  }
  const strip = o => JSON.stringify(o);
  if (strip(ships) !== strip(old)) {
    await writeJson('track/status.json', { checked: new Date().toISOString(), by: 'nas', ships }, T.sha, '運送追蹤：狀態更新（NAS）');
    log('運送追蹤有變化，已存到 GitHub');
  }
  log('運送追蹤完成', Object.entries(ships).map(([k, x]) => `${k}：${x.ok ? (x.status || '—') : '失敗 ' + x.err}`).join('｜') || '沒有運送中的包裹');
}
// 日本平日 9:00–18:00（官網常補貨的時段）每 5 分鐘，其他時間每 20 分鐘
function nextMin() { const j = new Date(Date.now() + 9 * 3600e3); const d = j.getUTCDay(), h = j.getUTCHours(); return d >= 1 && d <= 5 && h >= 9 && h < 18 ? 5 : 20; }
// App 按「立即檢查」會寫 watch/request.json；這裡每 30 秒看一次（只讀 GitHub，不會連丸久）
const readReq = async () => { try { const r = await readJson('watch/request.json'); return r.data && r.data.at || null; } catch { return null; } };
// 程式自動更新：nas/watch.mjs 有新版就結束，容器會自動重啟並下載新版
let mySha = null;
async function checkUpdate() { try { const d = await gh('nas/watch.mjs'); if (!d) return; if (mySha && d.sha !== mySha) { log('偵測到新版程式，重新啟動'); process.exit(0); } mySha = d.sha; } catch {} }
let first = true, nextAt = 0, lastRound = 0, lastReq = await readReq(), tick = 0;
await checkUpdate();
for (;;) {
  const req = await readReq();
  const asked = req && req !== lastReq;
  if (asked || Date.now() >= nextAt) {
    if (asked && Date.now() - lastRound < 60e3) await new Promise(r => setTimeout(r, 60e3 - (Date.now() - lastRound))); // 至少隔 1 分鐘，避免太頻繁
    try { await round(first, asked ? req : null); } catch (e) { log('這輪失敗', e.message); }
    if (asked) lastReq = req;
    first = false; lastRound = Date.now(); nextAt = Date.now() + nextMin() * 60e3;
  }
  if (Date.now() - trackAt >= 60 * 60e3) { trackAt = Date.now(); try { await trackRound(); } catch (e) { log('運送追蹤失敗', e.message); } } // 每小時查一次物流
  if (++tick % 120 === 0) await checkUpdate(); // 約每小時檢查一次新版
  await new Promise(r => setTimeout(r, 30e3));
}
