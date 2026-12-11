/**
 * The demo shop's page. Everything that matters happens on the shop's server
 * (`server.mjs`) or on FinFusion's checkout; this file only draws the shop,
 * asks the server for a checkout, and hands the session to the SDK.
 */

const STRINGS = {
  en: {
    skip: 'Skip to the shop',
    shopName: 'Chai & Clay',
    tagline: 'A demo shop that takes payments with FinFusion',
    sandbox: 'Sandbox — every payment here is a FinFusion test payment. No real money moves.',
    products: 'Products',
    cart: 'Your cart',
    cartEmpty: 'Your cart is empty.',
    item: 'Item',
    qty: 'Qty',
    amount: 'Amount',
    total: 'Total',
    payCart: 'Pay with FinFusion',
    donate: 'Support the potters',
    donateBody: 'A FinFusion pay button, rendered by the SDK from its configuration. Choose an amount.',
    orders: 'Orders',
    ordersEmpty: 'No orders yet.',
    order: 'Order',
    status: 'Status',
    refunded: 'Refunded',
    dispute: 'Dispute',
    actions: 'Actions',
    webhooks: 'Webhooks received',
    webhooksBody: "Every event FinFusion sent this shop's server, after its signature was checked.",
    eventsEmpty: 'None yet.',
    footer: "This page is a merchant's site on its own origin. It loads the FinFusion JS SDK; its server signs API requests and verifies webhooks.",
    add: 'Add one',
    remove: 'Remove one',
    inCart: 'in cart',
    refund: 'Refund',
    creating: 'Creating your order…',
    paid: 'Paid — thank you! Order {id}.',
    confirming: 'Checking the payment with FinFusion…',
    notPaid: 'The checkout closed without paying.',
    canceled: 'Payment canceled.',
    expired: 'The checkout expired.',
    redirecting: 'Opening FinFusion…',
    donated: 'Thank you for supporting the potters!',
    setup: 'The demo shop is not set up yet. With the stack running: node scripts/demo-shop-setup.mjs, then restart the shop.',
    failed: 'Something went wrong: {message}',
    st_pending: 'Awaiting payment',
    st_paid: 'Paid',
    st_refunded: 'Refunded',
    st_partially_refunded: 'Partly refunded',
    st_abandoned: 'Abandoned',
    dp_open: 'Opened',
    dp_evidence: 'Evidence',
    dp_review: 'In review',
    dp_won: 'Won',
    dp_lost: 'Lost',
    dp_withdrawn: 'Withdrawn',
    refunding: 'Refunding {id}…',
    refundDone: 'Refund sent for {id}. The order updates when the webhook arrives.',
    none: '—',
  },
  ur: {
    skip: 'دکان پر جائیں',
    shopName: 'چائے اور مٹی',
    tagline: 'ایک ڈیمو دکان جو FinFusion سے ادائیگیاں لیتی ہے',
    sandbox: 'سینڈ باکس — یہاں ہر ادائیگی FinFusion کی ٹیسٹ ادائیگی ہے۔ کوئی حقیقی رقم منتقل نہیں ہوتی۔',
    products: 'مصنوعات',
    cart: 'آپ کی ٹوکری',
    cartEmpty: 'آپ کی ٹوکری خالی ہے۔',
    item: 'چیز',
    qty: 'تعداد',
    amount: 'رقم',
    total: 'کل',
    payCart: 'FinFusion سے ادائیگی کریں',
    donate: 'کمہاروں کی مدد کریں',
    donateBody: 'FinFusion کا ادائیگی بٹن، جسے SDK اس کی ترتیب سے بناتا ہے۔ رقم منتخب کریں۔',
    orders: 'آرڈرز',
    ordersEmpty: 'ابھی کوئی آرڈر نہیں۔',
    order: 'آرڈر',
    status: 'حیثیت',
    refunded: 'واپس شدہ',
    dispute: 'تنازع',
    actions: 'اقدامات',
    webhooks: 'موصول شدہ ویب ہُکس',
    webhooksBody: 'ہر وہ ایونٹ جو FinFusion نے اس دکان کے سرور کو بھیجا، دستخط کی جانچ کے بعد۔',
    eventsEmpty: 'ابھی کوئی نہیں۔',
    footer: 'یہ صفحہ ایک تاجر کی اپنی ویب سائٹ ہے۔ یہ FinFusion JS SDK لوڈ کرتا ہے؛ اس کا سرور API درخواستوں پر دستخط کرتا اور ویب ہُکس کی تصدیق کرتا ہے۔',
    add: 'ایک شامل کریں',
    remove: 'ایک کم کریں',
    inCart: 'ٹوکری میں',
    refund: 'رقم واپس کریں',
    creating: 'آپ کا آرڈر بن رہا ہے…',
    paid: 'ادائیگی ہو گئی — شکریہ! آرڈر {id}۔',
    confirming: 'FinFusion سے ادائیگی کی تصدیق ہو رہی ہے…',
    notPaid: 'چیک آؤٹ ادائیگی کے بغیر بند ہو گیا۔',
    canceled: 'ادائیگی منسوخ کر دی گئی۔',
    expired: 'چیک آؤٹ کی مدت ختم ہو گئی۔',
    redirecting: 'FinFusion کھل رہا ہے…',
    donated: 'کمہاروں کی مدد کا شکریہ!',
    setup: 'ڈیمو دکان ابھی ترتیب نہیں دی گئی۔ اسٹیک چلا کر: node scripts/demo-shop-setup.mjs، پھر دکان دوبارہ شروع کریں۔',
    failed: 'کچھ غلط ہو گیا: {message}',
    st_pending: 'ادائیگی کا انتظار',
    st_paid: 'ادا شدہ',
    st_refunded: 'واپس شدہ',
    st_partially_refunded: 'جزوی طور پر واپس',
    st_abandoned: 'ترک شدہ',
    dp_open: 'کھولا گیا',
    dp_evidence: 'ثبوت',
    dp_review: 'جائزے میں',
    dp_won: 'جیت گئے',
    dp_lost: 'ہار گئے',
    dp_withdrawn: 'واپس لیا گیا',
    refunding: '{id} کی رقم واپس ہو رہی ہے…',
    refundDone: '{id} کی رقم واپسی بھیج دی گئی۔ ویب ہُک آنے پر آرڈر اپ ڈیٹ ہو جائے گا۔',
    none: '—',
  },
};

let lang = localStorage.getItem('chai-lang') === 'ur' ? 'ur' : 'en';
const t = (key, vars = {}) => (STRINGS[lang][key] ?? STRINGS.en[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
const $ = (sel) => document.querySelector(sel);

let config = null;
let ff = null;
let donateButton = null;
const cart = new Map();

function cents(v) {
  const [w, f = ''] = String(v).split('.');
  return BigInt(w) * 100n + BigInt((f + '00').slice(0, 2));
}
function major(c) {
  return `${c / 100n}.${String(c % 100n).padStart(2, '0')}`;
}

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function setStatus(el, text, ok = false) {
  el.textContent = text;
  el.classList.toggle('ok', ok);
}

// --- Language -------------------------------------------------------------------------------------

function applyLanguage() {
  document.documentElement.lang = lang;
  document.documentElement.dir = lang === 'ur' ? 'rtl' : 'ltr';
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  for (const b of document.querySelectorAll('[data-lang]')) b.setAttribute('aria-pressed', String(b.dataset.lang === lang));
  renderProducts();
  renderCart();
  mountDonate();
  void refresh(true);
}

for (const b of document.querySelectorAll('[data-lang]')) {
  b.addEventListener('click', () => {
    lang = b.dataset.lang === 'ur' ? 'ur' : 'en';
    localStorage.setItem('chai-lang', lang);
    applyLanguage();
  });
}

// --- Products and cart ------------------------------------------------------------------------------

function renderProducts() {
  const list = $('#products');
  list.textContent = '';
  for (const p of config?.catalog ?? []) {
    const li = document.createElement('li');
    li.className = 'product';
    const h = document.createElement('h3');
    h.id = `p-${p.sku}`;
    h.textContent = p.name[lang];
    const price = document.createElement('p');
    price.className = 'price';
    price.innerHTML = '<bdi dir="ltr"></bdi>';
    price.firstChild.textContent = `${p.price} USD`;
    const qty = document.createElement('div');
    qty.className = 'qty';
    qty.setAttribute('role', 'group');
    qty.setAttribute('aria-labelledby', h.id);
    const minus = document.createElement('button');
    minus.type = 'button';
    minus.textContent = '−';
    minus.setAttribute('aria-label', `${t('remove')}: ${p.name[lang]}`);
    const out = document.createElement('output');
    out.setAttribute('aria-live', 'polite');
    out.setAttribute('aria-label', t('inCart'));
    out.textContent = String(cart.get(p.sku) ?? 0);
    const plus = document.createElement('button');
    plus.type = 'button';
    plus.textContent = '+';
    plus.setAttribute('aria-label', `${t('add')}: ${p.name[lang]}`);
    plus.dataset.add = p.sku;
    minus.addEventListener('click', () => change(p.sku, -1, out));
    plus.addEventListener('click', () => change(p.sku, 1, out));
    qty.append(minus, out, plus);
    li.append(h, price, qty);
    list.append(li);
  }
}

function change(sku, delta, out) {
  const next = Math.max(0, Math.min(10, (cart.get(sku) ?? 0) + delta));
  if (next === 0) cart.delete(sku);
  else cart.set(sku, next);
  out.textContent = String(next);
  renderCart();
}

function renderCart() {
  const lines = $('#cart-lines');
  lines.textContent = '';
  let total = 0n;
  for (const [sku, qty] of cart) {
    const p = config.catalog.find((x) => x.sku === sku);
    const amount = cents(p.price) * BigInt(qty);
    total += amount;
    const tr = document.createElement('tr');
    const name = document.createElement('td');
    name.textContent = p.name[lang];
    const q = document.createElement('td');
    q.textContent = String(qty);
    const a = document.createElement('td');
    a.className = 'num';
    a.innerHTML = '<bdi dir="ltr"></bdi>';
    a.firstChild.textContent = `${major(amount)} USD`;
    tr.append(name, q, a);
    lines.append(tr);
  }
  $('#cart-total').textContent = `${major(total)} USD`;
  $('#cart-table').hidden = cart.size === 0;
  $('#cart-empty').hidden = cart.size > 0;
  $('#pay').disabled = cart.size === 0 || !ff;
}

// --- Paying for the cart: the checkout widget --------------------------------------------------------

$('#pay').addEventListener('click', async () => {
  const status = $('#pay-status');
  const button = $('#pay');
  button.disabled = true;
  setStatus(status, t('creating'));
  let order = null;
  try {
    // checkout() is called before anything is awaited, so the SDK opens the window
    // inside this click; the shop's server creates the order and session meanwhile.
    const result = await ff.checkout({
      createSession: async () => {
        order = await api('POST', '/api/orders', { lang, items: [...cart].map(([sku, qty]) => ({ sku, qty })) });
        return order.sessionId;
      },
    });
    if (result.status === 'redirected') return setStatus(status, t('redirecting'));
    if (result.status === 'completed') {
      // The browser's word is a hint; the shop's server asks FinFusion.
      setStatus(status, t('confirming'));
      const confirmed = await api('POST', `/api/orders/${order.id}/confirm`);
      if (confirmed.status === 'paid') {
        cart.clear();
        renderProducts();
        renderCart();
        setStatus(status, t('paid', { id: order.id }), true);
      } else {
        setStatus(status, t('notPaid'));
      }
    } else {
      setStatus(status, t(result.status === 'canceled' ? 'canceled' : result.status === 'expired' ? 'expired' : 'notPaid'));
    }
  } catch (e) {
    setStatus(status, t('failed', { message: e.message }));
  } finally {
    renderCart();
    void refresh();
  }
});

// --- The pay button --------------------------------------------------------------------------------

function mountDonate() {
  if (!ff || !config?.buttonId) return;
  donateButton?.destroy();
  donateButton = ff.button({
    buttonId: config.buttonId,
    container: '#donate',
    locale: lang,
    onComplete: () => {
      setStatus($('#donate-status'), t('donated'), true);
      void refresh();
    },
  });
}

// --- Orders and webhooks ---------------------------------------------------------------------------

/** What was last drawn, so the 3-second poll redraws only on news — and never moves keyboard focus for nothing. */
let drawn = '';

async function refresh(force = false) {
  if (!config?.configured) return;
  const [{ data: orders }, { data: events }] = await Promise.all([api('GET', '/api/orders'), api('GET', '/api/events')]);
  const snapshot = JSON.stringify([lang, orders, events.slice(0, 20)]);
  if (!force && snapshot === drawn) return;
  drawn = snapshot;
  const body = $('#orders');
  body.textContent = '';
  for (const o of orders) {
    const tr = document.createElement('tr');
    tr.dataset.order = o.id;
    const id = document.createElement('td');
    id.innerHTML = '<code></code>';
    id.firstChild.textContent = o.id;
    const total = document.createElement('td');
    total.className = 'num';
    total.innerHTML = '<bdi dir="ltr"></bdi>';
    total.firstChild.textContent = `${o.total} USD`;
    const st = document.createElement('td');
    st.innerHTML = '<span class="badge"></span>';
    st.firstChild.textContent = t(`st_${o.status}`);
    st.firstChild.classList.add(o.status);
    const refunded = document.createElement('td');
    refunded.innerHTML = '<bdi dir="ltr"></bdi>';
    refunded.firstChild.textContent = o.refunded === '0.00' ? t('none') : `${o.refunded} USD`;
    const dispute = document.createElement('td');
    dispute.textContent = o.dispute ? t(`dp_${o.dispute.state}`) : t('none');
    const act = document.createElement('td');
    if (o.status === 'paid') {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'secondary';
      b.textContent = t('refund');
      b.setAttribute('aria-label', `${t('refund')} ${o.id}`);
      b.addEventListener('click', async () => {
        const note = $('#orders-status');
        b.disabled = true;
        setStatus(note, t('refunding', { id: o.id }));
        try {
          await api('POST', `/api/orders/${o.id}/refund`, {});
          setStatus(note, t('refundDone', { id: o.id }), true);
        } catch (e) {
          setStatus(note, t('failed', { message: e.message }));
          b.disabled = false;
        }
      });
      act.append(b);
    }
    tr.append(id, total, st, refunded, dispute, act);
    body.append(tr);
  }
  $('#orders-table').hidden = orders.length === 0;
  $('#orders-empty').hidden = orders.length > 0;

  const list = $('#events');
  list.textContent = '';
  for (const e of events.slice(0, 20)) {
    const li = document.createElement('li');
    li.innerHTML = '<code></code> <span></span>';
    li.firstChild.textContent = e.type;
    li.lastChild.textContent = `· ${new Date(e.receivedAt).toLocaleTimeString(lang === 'ur' ? 'ur-PK' : 'en-GB')}`;
    list.append(li);
  }
  $('#events-empty').hidden = events.length > 0;
}

// --- Start -------------------------------------------------------------------------------------------

function loadSdk(webUrl) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = `${webUrl.replace(/\/$/, '')}/sdk/finfusion.js`;
    s.onload = () => resolve(window.FinFusion);
    s.onerror = () => reject(new Error(`could not load ${s.src}`));
    document.head.append(s);
  });
}

async function start() {
  config = await api('GET', '/config.json');
  if (!config.configured) {
    const el = $('#setup');
    el.textContent = t('setup');
    el.hidden = false;
  }
  try {
    const FinFusion = await loadSdk(config.webUrl);
    ff = FinFusion({ checkoutUrl: config.webUrl });
  } catch (e) {
    const el = $('#setup');
    el.textContent = t('failed', { message: e.message });
    el.hidden = false;
  }
  applyLanguage();

  // Back from a redirect-mode checkout: ask the server how the order stands.
  const params = new URLSearchParams(location.search);
  const orderId = params.get('order');
  if (orderId && /^ord_[0-9a-f]{8}$/.test(orderId) && config.configured) {
    const order = await api('POST', `/api/orders/${orderId}/confirm`).catch(() => null);
    if (order?.status === 'paid') setStatus($('#pay-status'), t('paid', { id: order.id }), true);
    history.replaceState(null, '', '/');
    void refresh();
  }
  setInterval(() => void refresh(), 3000);
}

void start();
