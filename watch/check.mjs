// 鈞鈞抹茶帳・上架通知：檢查追蹤清單的官網庫存，從缺貨變有貨就推播到手機
import fs from 'node:fs';
import webpush from 'web-push';

const W = JSON.parse(fs.readFileSync('watch/watch.json', 'utf8'));
const STATUS = 'watch/status.json';
const old = fs.existsSync(STATUS) ? JSON.parse(fs.readFileSync(STATUS, 'utf8')) : { items: {} };
const V = JSON.parse(fs.readFileSync('push/vapid.json', 'utf8'));
const subs = fs.existsSync('push/subs.json') ? JSON.parse(fs.readFileSync('push/subs.json', 'utf8')) : [];
webpush.setVapidDetails(V.subject, V.publicKey, V.privateKey);

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // 日本日期

// 丸久國際官網（WooCommerce）：每個容量一列 product-form-row，缺貨會有 out-of-stock 與 disabled 按鈕
function parseMarukyu(html) {
  const rows = html.split('product-form-row woocommerce-variation').slice(1);
  const v = {};
  for (const r of rows) {
    const chunk = r.split('product-form-row')[0];
    const size = (chunk.match(/pa-size"><dt>Size<\/dt><dd>([^<]+)</) || [])[1] || '?';
    const price = (chunk.match(/woocs_price_JPY[\s\S]*?<\/span>([\d,]+)<\/bdi>/) || [])[1] || '';
    const out = /out-of-stock/.test(chunk) || /single_add_to_cart_button[^>]*disabled/.test(chunk);
    const has = /single_add_to_cart_button/.test(chunk);
    v[size.trim()] = { in: has && !out, price: price ? '¥' + price : '' };
  }
  return v;
}

async function send(payload) {
  let n = 0;
  for (const s of subs) {
    try { await webpush.sendNotification(s, JSON.stringify(payload), { TTL: 3600, urgency: 'high' }); n++; }
    catch (e) { console.log('push 失敗', e.statusCode || e.message); }
  }
  console.log(`推播 ${n}/${subs.length}：${payload.title}`);
}

const items = {};
const hits = [];
for (const w of W) {
  if (w.until && today > w.until) { items[w.id] = { name: w.name, url: w.url, ended: true }; continue; }
  try {
    const r = await fetch(w.url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en,ja;q=0.8' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const html = await r.text();
    const v = parseMarukyu(html);
    if (!Object.keys(v).length) throw new Error('看不懂頁面（可能改版或被擋）');
    const prev = (old.items[w.id] && old.items[w.id].variants) || {};
    for (const [k, x] of Object.entries(v)) {
      const was = prev[k] ? prev[k].in : false;
      x.since = (prev[k] && prev[k].in === x.in && prev[k].since) || new Date().toISOString();
      if (x.in && !was) hits.push({ w, size: k, price: x.price });
    }
    items[w.id] = { name: w.name, url: w.url, ok: true, variants: v };
  } catch (e) {
    console.log(w.id, '檢查失敗', e.message);
    items[w.id] = { ...(old.items[w.id] || {}), name: w.name, url: w.url, ok: false, err: String(e.message).slice(0, 120) };
  }
}

for (const h of hits) {
  await send({ title: '🍵 上架了！' + h.w.name, body: `${h.size} ${h.price} 現在可以加入購物車，快去搶！`, url: h.w.url, tag: h.w.id });
}
if (process.env.TEST_PUSH === '1') {
  await send({ title: '🍵 鈞鈞抹茶帳・測試通知', body: '收到這則就代表上架通知設定成功了！', url: 'https://s900116-arch.github.io/matcha-book/', tag: 'test' });
}

// 只在狀態有變化時更新檔案（避免每次都產生 commit）
const strip = o => JSON.stringify(o, (k, v) => (k === 'since' || k === 'checked' ? undefined : v));
const next = { checked: new Date().toISOString(), items };
if (strip(next.items) !== strip(old.items)) {
  fs.writeFileSync(STATUS, JSON.stringify(next, null, 1) + '\n');
  console.log('狀態有變化，已更新 status.json');
} else console.log('狀態沒變化');
console.log(JSON.stringify(items));
