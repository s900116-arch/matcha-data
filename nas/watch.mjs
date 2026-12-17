// 鈞鈞抹茶帳・上架通知（QNAP 版）
// 在家裡的 NAS 上執行：定時讀一次丸久國際官網的「抹茶列表頁」，
// 追蹤清單裡的茶從缺貨變有貨，就推播到手機。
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
    if (w.kind === 'shopify') {
      try {
        const r = await shopify(w.url), wasIn = !!prev.anyIn;
        items[w.id] = { name: w.name, url: w.url, ok: true, anyIn: r.in, variants: r.variants, since: wasIn === r.in && prev.since ? prev.since : new Date().toISOString() };
        if (r.in && !wasIn) { const sizes = Object.entries(r.variants).filter(([, x]) => x.in).map(([k, x]) => `${k} ${x.price}`).join('、') || '有貨'; await push(subs, V.data, { title: '🍵 上架了！' + w.name, body: `${sizes}，現在可以加入購物車，快去搶！`, url: w.url, tag: w.id }); }
      } catch (e) { items[w.id] = { ...prev, name: w.name, url: w.url, ok: false, err: e.message }; }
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
  const strip = o => JSON.stringify(o, (k, v) => (k === 'since' || k === 'checked' ? undefined : v));
  if (req || (first && ver !== prevVer) || strip(items) !== strip(old)) {
    await writeJson('watch/status.json', { checked: new Date().toISOString(), by: 'nas', ver, ...(req ? { reqAt: req } : {}), items }, ST.sha, req ? '上架通知：立即檢查（NAS）' : '上架通知：狀態更新（NAS）');
    log(req ? '立即檢查完成，已存到 GitHub' : '狀態有變化，已存到 GitHub');
  }
  log('檢查完成', Object.values(items).map(x => `${x.name}：${x.ended ? '結束' : x.ok ? (x.anyIn ? '有貨' : '缺貨') + (x.src ? `(${x.src})` : '') : '失敗'}`).join('｜'));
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
  if (++tick % 120 === 0) await checkUpdate(); // 約每小時檢查一次新版
  await new Promise(r => setTimeout(r, 30e3));
}
