/* POS ออกงาน Event บน iPad — 10/12/2026 (ตกลงกับ Sun)
 * - ขายได้แม้ไม่มีเน็ต: เมนู/ราคา/โปรของงาน ("แพ็ก") + บิล เก็บใน IndexedDB ของเครื่อง
 * - มีเน็ตเมื่อไร ส่งบิลเข้า ERP เอง (POST /api/pos/bills) — ERP ข้ามบิลที่มีแล้วเสมอ (bill uuid) ส่งซ้ำได้ปลอดภัย
 * - ไม่มีเน็ตเลย: Export ไฟล์ .gdpos (มี sha256) ไปนำเข้าที่ ERP › อีเวนต์ › POS ออกงาน › นำเข้าไฟล์
 * - PromptPay: สร้าง QR พร้อมยอด (EMVCo + CRC16) ในเครื่อง ไม่ใช้ API ธนาคาร — พนักงานกดยืนยันเมื่อเห็น SMS เงินเข้า
 * - เลขคิว: เริ่ม 1 ทุกวัน (วันที่ของเครื่อง) — ใช้เครื่องเดียวต่องาน
 * ERP: Modules/Api/Controllers/PosApiController.php · Modules/Event/Services/PosIngestService.php
 */
(function () {
  'use strict';

  var APP_VERSION = '20270101c';
  var app = document.getElementById('app');
  var sheetRoot = document.getElementById('sheet-root');

  // ================================================================== utils
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function r2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
  function money(n) { n = r2(n); return n.toLocaleString('th-TH', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 }); }
  function pad(n) { return ('0' + n).slice(-2); }
  function today() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function nowStr() { var d = new Date(); return today() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }
  function thDate(ymd) { var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd || ''); return m ? (+m[3]) + '/' + (+m[2]) + '/' + m[1] : ''; }
  function hhmm(s) { var m = /(\d{2}):(\d{2})/.exec(s || ''); return m ? m[1] + ':' + m[2] : ''; }
  function uuid() {
    var b = new Uint8Array(16); crypto.getRandomValues(b);
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    var h = Array.prototype.map.call(b, function (x) { return ('0' + x.toString(16)).slice(-2); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }
  // ---- SweetAlert2 (ไฟล์ในแอป sweetalert2.min.js — ใช้ได้ออฟไลน์) : ทุก popup / ยืนยัน / แจ้งเตือน (10/12/2026 Sun)
  var SW = window.Swal ? Swal.mixin({
    confirmButtonColor: '#8B0000', cancelButtonColor: '#9a8f80', denyButtonColor: '#B54708', reverseButtons: true,
    heightAuto: false, returnFocus: false, customClass: { popup: 'gd-swal' }, cancelButtonText: 'ยกเลิก'
  }) : null;
  var TOAST = window.Swal ? Swal.mixin({ toast: true, position: 'top', showConfirmButton: false, timerProgressBar: true, customClass: { popup: 'gd-toast' } }) : null;
  var toastTimer;
  function toast(msg, isErr) {
    // Swal เปิดได้ทีละอัน — ถ้ามี popup ค้างอยู่ (เช่น กำลังเลือกท็อปปิ้ง) ใช้แถบแจ้งเตือนเดิม ไม่ให้ toast ปิด popup ทิ้ง
    if (TOAST && !popupOpen()) { TOAST.fire({ icon: isErr ? 'error' : 'success', title: msg, timer: isErr ? 5000 : 2000 }); return; }
    var t = document.getElementById('toast');
    t.textContent = msg; t.className = 'show' + (isErr ? ' err' : '');
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.className = ''; }, isErr ? 5000 : 2200);
  }
  /** ถามยืนยัน → Promise<boolean> */
  function ask(title, html, okText, danger) {
    if (!SW) return Promise.resolve(window.confirm(title));
    return SW.fire({ icon: danger ? 'warning' : 'question', title: title, html: html || '', showCancelButton: true,
      confirmButtonText: okText || 'ตกลง', confirmButtonColor: danger ? '#C2410C' : '#8B0000' }).then(function (r) { return r.isConfirmed; });
  }
  /** รูปพอดีกรอบ: รูปจริงแสดงครบ (contain) ทับบนพื้นหลังเบลอจากรูปเดียวกัน — ไม่ตัดขอบรูป (11/12/2026) */
  function fitImg(src, cls) {
    return '<span class="fit ' + (cls || '') + '"><img class="fit-bg" src="' + esc(src) + '" alt="" aria-hidden="true"><img class="fit-fg" src="' + esc(src) + '" alt=""></span>';
  }
  function popupOpen() { return !!(window.Swal && Swal.isVisible() && !document.querySelector('.swal2-toast')); }

  /* SHA-256 (ไฟล์ Export) — เขียนเองเพราะ crypto.subtle ใช้ไม่ได้เมื่อเปิดผ่าน http (LAN) */
  function sha256(str) {
    var bytes = new TextEncoder().encode(str);
    var K = [0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
      0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
      0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
      0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
      0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
      0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2];
    var H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    var l = bytes.length, withPad = ((l + 9 + 63) >> 6) << 6, m = new Uint8Array(withPad);
    m.set(bytes); m[l] = 0x80;
    var bits = l * 8, dv = new DataView(m.buffer);
    dv.setUint32(withPad - 4, bits >>> 0); dv.setUint32(withPad - 8, Math.floor(bits / 0x100000000));
    var w = new Uint32Array(64);
    for (var off = 0; off < withPad; off += 64) {
      for (var i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
      for (i = 16; i < 64; i++) {
        var s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
        var s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (i = 0; i < 64; i++) {
        var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        var ch = (e & f) ^ (~e & g);
        var t1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
        var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        var mj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + mj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return H.map(function (x) { return ('00000000' + x.toString(16)).slice(-8); }).join('');
  }

  // ================================================================== IndexedDB
  var DB = null;
  function openDB() {
    return new Promise(function (resolve, reject) {
      if (!window.indexedDB) { reject(new Error('เครื่องนี้เก็บข้อมูลไม่ได้ (ปิดโหมดส่วนตัวของ Safari ก่อน)')); return; }
      var rq = indexedDB.open('gaedam_pos', 1);
      rq.onupgradeneeded = function () {
        var db = rq.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
        if (!db.objectStoreNames.contains('bills')) { var b = db.createObjectStore('bills', { keyPath: 'uuid' }); b.createIndex('synced', 'synced'); b.createIndex('event_date', ['event_id', 'sale_date']); }
        if (!db.objectStoreNames.contains('voids')) { var v = db.createObjectStore('voids', { keyPath: 'bill_uuid' }); v.createIndex('synced', 'synced'); }
      };
      rq.onsuccess = function () { DB = rq.result; resolve(DB); };
      rq.onerror = function () { reject(rq.error || new Error('เปิดฐานข้อมูลในเครื่องไม่ได้')); };
    });
  }
  function tx(store, mode, fn) {
    return new Promise(function (resolve, reject) {
      var t = DB.transaction(store, mode), s = t.objectStore(store), out;
      var r = fn(s);
      if (r) r.onsuccess = function () { out = r.result; };
      t.oncomplete = function () { resolve(out); };
      t.onerror = t.onabort = function () { reject(t.error || new Error('บันทึกในเครื่องไม่สำเร็จ')); };
    });
  }
  function kvGet(k) { return tx('kv', 'readonly', function (s) { return s.get(k); }).then(function (r) { return r ? r.v : null; }); }
  function kvSet(k, v) { return tx('kv', 'readwrite', function (s) { return s.put({ k: k, v: v }); }).then(function (r) { if (k === 'cart' || k === 'carts' || k === 'eventId') stPush(); return r; }); }
  function put(store, obj) { return tx(store, 'readwrite', function (s) { return s.put(obj); }); }
  function getAll(store) { return tx(store, 'readonly', function (s) { return s.getAll(); }).then(function (r) { return r || []; }); }
  function getOne(store, key) { return tx(store, 'readonly', function (s) { return s.get(key); }); }

  // ================================================================== เชื่อม ERP
  // เปิดจาก GitHub Pages (ลิงก์คงที่) → หา URL ล่าสุดของ ERP จาก url.json · เปิดจาก ERP เอง (/pos/) → ใช้โดเมนเดียวกัน
  var ON_GH = /\.github\.io$/i.test(location.hostname);
  var GH_OWNER = ON_GH ? location.hostname.split('.')[0] : '';
  var GH_REPO = ON_GH ? (location.pathname.split('/')[1] || '') : '';

  function fetchT(url, opt, ms) {
    var ctrl = window.AbortController ? new AbortController() : null;
    var t = setTimeout(function () { if (ctrl) ctrl.abort(); }, ms || 15000);
    opt = opt || {}; if (ctrl) opt.signal = ctrl.signal;
    return fetch(url, opt).then(function (r) { clearTimeout(t); return r; }, function (e) { clearTimeout(t); throw e; });
  }
  function discoverBase() {
    if (!ON_GH) return Promise.resolve(location.origin);
    var api = 'https://api.github.com/repos/' + GH_OWNER + '/' + GH_REPO + '/contents/url.json?t=' + Date.now();
    return fetchT(api, { headers: { Accept: 'application/vnd.github.raw+json' }, cache: 'no-store' }, 8000)
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .catch(function () { return fetchT(new URL('../url.json', location.href).href + '?t=' + Date.now(), { cache: 'no-store' }, 8000).then(function (r) { return r.json(); }); })
      .then(function (j) {
        var u = (j && j.url ? String(j.url) : '').replace(/\/+$/, '');
        if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(u)) throw new Error('no url');
        S.base = u; kvSet('base', u);
        return u;
      });
  }
  function baseUrl(force) {
    if (!ON_GH) return Promise.resolve(location.origin);
    if (S.base && !force) return Promise.resolve(S.base);
    return discoverBase();
  }
  /** คืน {ok, status, data, error, code} ไม่ throw */
  function api(method, path, body, retried) {
    return baseUrl(false).then(function (base) {
      var opt = { method: method, headers: { Accept: 'application/json' }, cache: 'no-store' };
      if (S.token) opt.headers['X-Pos-Token'] = S.token;
      if (body) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
      return fetchT(base + '/api/pos' + path, opt, 20000).then(function (res) {
        if (res.status === 530 || (res.status >= 520 && res.status <= 527)) throw new Error('tunnel');
        return res.json().catch(function () { return { success: false, error: 'server ตอบกลับผิดรูปแบบ (' + res.status + ')' }; })
          .then(function (j) { setOnline(true); return { ok: !!j.success, status: res.status, data: j.data, error: j.error, code: j.code, act: j.act }; });
      });
    }).catch(function () {
      if (ON_GH && !retried) { return discoverBase().then(function () { return api(method, path, body, true); }, function () { setOnline(false); return { ok: false, status: 0, code: 'NETWORK', error: 'ไม่มีเน็ต หรือเครื่อง ERP ปิดอยู่' }; }); }
      setOnline(false);
      return { ok: false, status: 0, code: 'NETWORK', error: 'ไม่มีเน็ต หรือเครื่อง ERP ปิดอยู่' };
    }).then(function (r) {
      if (r.status === 401 && path !== '/login') { S.token = ''; kvSet('token', ''); S.needPin = true; }
      if (path.slice(0, 7) !== '/device' && r.act === 0) taken();
      return r;
    });
  }
  function setOnline(v) { if (S.online !== v) { S.online = v; refreshTopOnly(); } }

  // ================================================================== state
  var S = {
    view: 'boot', token: '', device: '', base: '', online: null, needPin: false,
    events: [], eventId: 0, pack: null, cat: 'ALL',
    cart: [], disc: null, pending: 0, syncing: false, lastSync: '', lastSyncMsg: '', attn: {},
    pay: null, done: null, pin: '', pinMsg: '', busy: false, sheet: null, dayDate: '', dayBills: [],
    menuById: {}, groupById: {}, catById: {},
    pr: { on: 0, w: 80, r: 1, k: 1, join: 0, via: 0, lang: 0, fast: 1, tr: 114, tk: 40, hk: 4, dr: 0, dp: 0, sm: 2, v: 2 },   // sm = 2 ลื่น (ข้อมูลครึ่งเดียว) · 1 คมชัด · 0 ปรับการส่งเอง · v = รุ่นของค่าที่จำ · dr = เปิดลิ้นชักเงินหลังใบเสร็จ (1 ทุกใบ · 2 เฉพาะเงินสด · 0 ปิด), dp = แบบคำสั่งเปิดลิ้นชัก (ลำดับใน KICKS) · tr/tk = เลื่อนกระดาษท้ายใบเสร็จ/ใบครัว, hk = หัวใบครัว (จุด, 8 = 1 มม.) · ตั้งค่าเครื่องพิมพ์ของเครื่องนี้ · join 1 = พิมพ์ต่อกันเป็นใบยาวใบเดียว (ฉีกเอง)
    prStat: {}, prWait: null, prNext: null, prHint: false, prRet: null, doneFrom: '',
    so: {},   // สินค้าหมดชั่วคราวของงานนี้ (ดู soSync)
    look: null, carts: {},   // look = งานอื่นที่กำลังเปิดดู (ไม่จำข้ามการเปิดแอป)
    taken: '', since: '', ticket: '', devs: [],   // taken = เวลาที่ชื่อเครื่องนี้ถูกย้ายไปขายที่อื่น · devs = รายการเครื่องให้เลือก (ดู ทะเบียนเครื่อง)
    hold: null, held: []   // hold = บิลพักที่เปิดอยู่บนหน้าขาย · held = บิลพักทั้งหมดในเครื่อง (ทุกงาน)
  };

  function indexPack() {
    S.menuById = {}; S.groupById = {}; S.catById = {};
    if (!S.pack) return;
    S.pack.menus.forEach(function (m) { S.menuById[m.id] = m; });
    S.pack.topping_groups.forEach(function (g) { S.groupById[g.id] = g; });
    S.pack.categories.forEach(function (c) { S.catById[c.id] = c; });
  }
  /** กลุ่มท็อปปิ้งของเมนู (หลายกลุ่มได้ 16/12/2026) — ชุดข้อมูลเก่ามีแค่ topping_group_id */
  function menuGroups(m) {
    if (!m) return [];
    var ids = m.topping_group_ids || (m.topping_group_id ? [m.topping_group_id] : []);
    return ids.map(function (id) { return S.groupById[id]; }).filter(function (g) { return g && g.toppings.length; });
  }
  // รายการที่กดค้างยังไม่จ่ายของงานอื่น เก็บแยกตามงานที่ kv 'carts' (26/12/2026) · งานที่ขายอยู่ยังใช้ kv 'cart' เดิม · S.carts = จำนวนรายการ ไว้แสดงป้าย
  function cartsLoad(v) { S.carts = {}; for (var k in v || {}) S.carts[k] = v[k].cart.length; }
  function cartKeep(evId) {
    if (!evId) return Promise.resolve();
    return kvGet('carts').then(function (v) {
      v = v || {};
      if (S.cart.length && !S.hold) v[evId] = { cart: S.cart, disc: S.disc }; else delete v[evId];
      cartsLoad(v); return kvSet('carts', v);
    });
  }
  function cartTake(evId) {
    return kvGet('carts').then(function (v) {
      v = v || {}; var c = v[evId];
      S.cart = c ? c.cart : []; S.disc = c ? c.disc || null : null; S.hold = null;
      return Promise.resolve(saveCart()).then(function () { delete v[evId]; cartsLoad(v); return c ? kvSet('carts', v) : null; });
    });
  }
  function saveCart() { return kvSet('cart', { event_id: S.eventId, cart: S.cart, disc: S.disc, hold: S.hold }); }

  // ================================================================== โปรโมชั่น + ยอดเงิน
  function lineUnit(l) { return r2(l.unit_price + l.toppings.reduce(function (s, t) { return s + t.price; }, 0)); }
  function promoActive(p, date) { return (!p.date_from || date >= p.date_from) && (!p.date_to || date <= p.date_to); }

  /** คิดโปรจากตะกร้า — สินค้า 1 ชิ้นได้โปรเดียว ตามลำดับ (priority) · ส่วนลดคิดจากราคาแก้ว/ชิ้น ไม่รวมท็อปปิ้ง */
  function computePromos(cart, pack, date) {
    var units = [];
    cart.forEach(function (l) { for (var i = 0; i < l.qty; i++) units.push({ menu_id: l.menu_id, cat: l.category_id, price: l.unit_price, name: l.name, used: false }); });
    var promos = (pack.promotions || []).filter(function (p) { return promoActive(p, date); })
      .sort(function (a, b) { return (a.priority - b.priority) || (a.id - b.id); });
    var out = [];
    promos.forEach(function (p) {
      var c = p.config || {};
      if (p.type === 'COMBO') {
        var need = c.items || [], sets = 0, normal = 0;
        if (!need.length) return;
        for (var guard = 0; guard < 200; guard++) {
          var picked = [];
          var ok = need.every(function (n) {
            var got = 0;
            for (var k = 0; k < units.length && got < n.qty; k++) {
              var u = units[k];
              if (!u.used && picked.indexOf(u) < 0 && u.menu_id === n.menu_id) { picked.push(u); got++; }
            }
            return got === n.qty;
          });
          if (!ok) break;
          var sum = picked.reduce(function (s, u) { return s + u.price; }, 0);
          if (sum - c.price < 0.005) break;      // ราคาเซ็ตไม่ถูกกว่า ไม่ต้องใช้
          picked.forEach(function (u) { u.used = true; });
          sets++; normal += sum;
        }
        if (sets) out.push({ kind: 'PROMO', promo_id: p.id, label: p.name + (sets > 1 ? ' ×' + sets : '') + ' (ราคาเซ็ต ' + money(c.price) + ')', amount: r2(normal - sets * c.price) });
      } else if (p.type === 'BUY_X_GET_Y') {
        var buy = c.buy | 0, free = c.free | 0, ids = c.ids || [], ex = c.exclude || [];
        if (buy < 1 || free < 1) return;
        var elig = units.filter(function (u) {
          return !u.used && ex.indexOf(u.menu_id) < 0 && (c.scope === 'ITEMS' ? ids.indexOf(u.menu_id) >= 0 : ids.indexOf(u.cat) >= 0);
        });
        var groups = Math.floor(elig.length / (buy + free));
        if (!groups) return;
        elig.sort(function (a, b) { return a.price - b.price; });
        var freeUnits = elig.slice(0, groups * free), paidUnits = elig.slice(elig.length - groups * buy);
        freeUnits.concat(paidUnits).forEach(function (u) { u.used = true; });
        var amt = r2(freeUnits.reduce(function (s, u) { return s + u.price; }, 0));
        if (amt <= 0) return;
        var cnt = {};
        freeUnits.forEach(function (u) { var k = u.name + ' ' + money(u.price); cnt[k] = (cnt[k] || 0) + 1; });
        var what = Object.keys(cnt).map(function (k) { return k + (cnt[k] > 1 ? ' ×' + cnt[k] : ''); }).join(', ');
        out.push({ kind: 'PROMO', promo_id: p.id, label: p.name + ' — ฟรี ' + what, amount: amt });
      }
    });
    return out;
  }

  function totals() {
    var sub = r2(S.cart.reduce(function (s, l) { return s + lineUnit(l) * l.qty; }, 0));
    var promos = S.pack ? computePromos(S.cart, S.pack, sday()) : [];
    var promoAmt = r2(promos.reduce(function (s, d) { return s + d.amount; }, 0));
    if (promoAmt > sub) promoAmt = sub;
    var base = r2(sub - promoAmt), billAmt = 0, billLabel = '';
    if (S.disc && S.disc.value > 0 && base > 0) {
      billAmt = S.disc.mode === 'PERCENT' ? r2(base * Math.min(100, S.disc.value) / 100) : Math.min(r2(S.disc.value), base);
      billLabel = 'ส่วนลดท้ายบิล' + (S.disc.mode === 'PERCENT' ? ' ' + S.disc.value + '%' : '') + (S.disc.reason ? ' (' + S.disc.reason + ')' : '');
    }
    var discounts = promos.slice();
    if (billAmt > 0) discounts.push({ kind: 'BILL', label: billLabel, amount: billAmt });
    return { sub: sub, promos: promos, promoAmt: promoAmt, billAmt: billAmt, billLabel: billLabel, discounts: discounts, total: r2(base - billAmt) };
  }

  // ================================================================== PromptPay (EMVCo) + QR
  function tlv(id, v) { return id + pad(v.length) + v; }
  function crc16(s) {
    var crc = 0xFFFF;
    for (var i = 0; i < s.length; i++) {
      crc ^= s.charCodeAt(i) << 8;
      for (var j = 0; j < 8; j++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
    }
    return ('0000' + crc.toString(16).toUpperCase()).slice(-4);
  }
  function promptPayPayload(type, id, amount) {
    id = String(id || '').replace(/\D/g, '');
    var acc = type === 'TAXID' ? tlv('02', id) : tlv('01', '0066' + id.replace(/^0/, ''));
    var s = tlv('00', '01') + tlv('01', amount > 0 ? '12' : '11') + tlv('29', tlv('00', 'A000000677010111') + acc)
      + tlv('53', '764') + (amount > 0 ? tlv('54', amount.toFixed(2)) : '') + tlv('58', 'TH') + '6304';
    return s + crc16(s);
  }
  function qrSvg(text) {
    var q = qrcode(0, 'M'); q.addData(text); q.make();
    var n = q.getModuleCount(), p = '';
    for (var r = 0; r < n; r++) for (var c = 0; c < n; c++) if (q.isDark(r, c)) p += 'M' + c + ' ' + r + 'h1v1h-1z';
    return '<svg viewBox="-2 -2 ' + (n + 4) + ' ' + (n + 4) + '" shape-rendering="crispEdges" role="img" aria-label="QR พร้อมเพย์"><rect x="-2" y="-2" width="' + (n + 4) + '" height="' + (n + 4) + '" fill="#fff"/><path d="' + p + '" fill="#000"/></svg>';
  }

  // ================================================================== บิล / คิว / ส่งข้อมูล
  // ---------- รอบขาย (1/1/2027 Sun): คิวและวันที่ของยอดไม่เปลี่ยนตอนเที่ยงคืน เริ่มที่บิลแรก จบเมื่อปิดยอด
  // kv 'round' = { d วันที่เปิดขาย, st [เวลาเริ่มของแต่ละรอบในวันนั้น], n คิวล่าสุด, evs {งานที่ขายแล้วยังไม่ปิดยอด}, last บิลล่าสุด, c 1 = จบแล้ว, ca เวลาที่จบ, u แก้ล่าสุด }
  function rdOn(r) { return !!r && !r.c; }
  function rdStart(r) { return r.st[r.st.length - 1]; }
  /** รอบสำหรับบิลที่กำลังจะบันทึก (คัดลอก) : รอบที่เปิดอยู่ หรือเปิดรอบใหม่ คิวเริ่ม 1 */
  function rdFor(r, now) {
    if (rdOn(r)) return Object.assign({}, r, { st: r.st.slice(), evs: Object.assign({}, r.evs) });
    var d = now.slice(0, 10);
    return { d: d, st: (r && r.d === d ? r.st : []).concat(now), n: 0, evs: {}, last: now, c: 0, u: 0 };
  }
  function rdHas(r, b) { return b.sale_date === r.d && b.sold_at >= rdStart(r); }
  /** บิลเวลานี้เป็นรอบที่เท่าไรของวัน (บิลที่ดึงกลับจาก ERP ไม่มีเลขรอบ) */
  function rdNo(r, b) { return r && r.d === b.sale_date ? Math.max(1, r.st.filter(function (t) { return t <= b.sold_at; }).length) : 1; }
  function rdOld(date, n, evs, last) { return n > 0 ? { d: date, st: [date + ' 00:00:00'], n: n, evs: evs, last: last || '', c: 0, u: 0 } : null; }   // ข้อมูลจากรุ่นก่อนมีรอบขาย
  /** รอบที่เริ่มทีหลังชนะ · รอบเดียวกันใช้ตัวที่แก้ล่าสุด */
  function rdPick(a, b) {
    if (!a || !b) return a || b || null;
    if (rdStart(a) !== rdStart(b)) return rdStart(a) > rdStart(b) ? a : b;
    var w = (a.u || 0) >= (b.u || 0) ? a : b;
    return w.c ? w : Object.assign({}, w, { n: Math.max(a.n || 0, b.n || 0) });
  }
  /** วันที่ของยอดที่กำลังขาย = วันที่เปิดรอบ ไม่ใช่วันที่ตอนนี้ */
  function sday() { return rdOn(S.rd) ? S.rd.d : today(); }
  /** วันที่หน้าสรุปยอดขายเปิดมาเจอ: ปิดยอดหลังเที่ยงคืนแล้วยังเห็นยอดที่เพิ่งปิด */
  function dayHome() { return S.rd && S.rd.c && (S.rd.ca || '').slice(0, 10) === today() ? S.rd.d : sday(); }
  function rdEdit(fn) {
    var out = null;
    return tx('kv', 'readwrite', function (s) {
      var g = s.get('round');
      g.onsuccess = function () { out = fn(g.result ? g.result.v : null); if (out) s.put({ k: 'round', v: out }); };
    }).then(function () { if (out) S.rd = out; return S.rd; });
  }
  function rdLoad() {
    return kvGet('round').then(function (r) {
      if (r) { S.rd = r; return; }
      var d = today();
      return Promise.all([kvGet('q:' + d), getAll('bills')]).then(function (x) {
        var evs = {}, last = '';
        x[1].forEach(function (b) { if (b.sale_date === d) { evs[b.event_id] = 1; if (b.sold_at > last) last = b.sold_at; } });
        var o = rdOld(d, x[0], evs, last);
        return o ? rdEdit(function (cur) { return cur || o; }) : null;
      });
    });
  }
  /** งานอื่นที่ขายหรือพักบิลในรอบนี้แล้วยังไม่ปิดยอด (งานที่ ERP ปิดไปแล้วไม่นับ) */
  function rdOthers(r, ev) {
    var m = {};
    Object.keys(r.evs || {}).forEach(function (k) { m[k] = 1; });
    S.held.forEach(function (b) { m[b.event_id] = 1; });
    return Object.keys(m).filter(function (k) { return +k !== ev && (!S.events.length || S.events.some(function (e) { return e.id === +k; })); }).map(Number);
  }
  function evNames(ids) { return ids.map(function (id) { var e = S.events.filter(function (x) { return x.id === id; })[0]; return e ? e.name : 'งาน ' + id; }).join(', '); }
  /** ปิดยอดของงานนี้แล้ว → จบรอบเมื่อครบทุกงานที่ขายในรอบ */
  function rdClose(ev, date) {
    return rdEdit(function (r) {
      if (!rdOn(r) || r.d !== date) return null;
      r = rdFor(r); delete r.evs[ev]; r.u = Date.now();
      if (!rdOthers(r, ev).length) { r.c = 1; r.ca = nowStr(); }
      return r;
    }).then(function () { stPush(); });
  }
  function rdMsg(ev, date) {
    var r = S.rd; if (!r || r.d !== date) return '';
    if (r.c) return '<div class="note ok rd-end" style="text-align:left;margin-top:8px">บิลถัดไปเริ่มคิว 1</div>';
    var o = rdOthers(r, ev);
    return o.length && !r.evs[ev] ? '<div class="note rd-end" style="text-align:left;margin-top:8px">คิวยังนับต่อ จนกว่าจะปิดยอด: ' + esc(evNames(o)) + '</div>' : '';
  }
  /** ลืมปิดยอด: ข้ามวันแล้ว และไม่มีบิลเกิน 4 ชั่วโมง */
  function rdLate() {
    var r = S.rd; if (!rdOn(r) || r.d >= today() || S.rdAck === rdStart(r) + today()) return false;
    var t = new Date((r.last || rdStart(r)).replace(' ', 'T')).getTime();
    return !(Date.now() - t < 4 * 3600e3);
  }
  function rdRemind() {
    if (S.view !== 'sell' || S.busy || popupOpen() || !S.pack || !rdLate()) return;
    var r = S.rd, evs = Object.keys(r.evs).map(Number), here = !evs.length || !!r.evs[S.eventId];
    SW.fire({
      icon: 'warning', title: 'ยังไม่ได้ปิดยอดวันที่ ' + thDate(r.d), width: 560, allowOutsideClick: false, allowEscapeKey: false,
      html: '<div class="note" style="text-align:left">รอบนี้ขายถึงคิว <b>' + r.n + '</b>' + (evs.length ? ' · ' + esc(evNames(evs)) : '') + '<br>ถ้าขายต่อ บิลถัดไปเป็นคิว <b>' + (r.n + 1) + '</b> และยอดลงวันที่ <b>' + thDate(r.d) + '</b></div>',
      showCancelButton: true, confirmButtonText: 'ไปปิดยอด', cancelButtonText: 'ขายต่อรอบเดิม', reverseButtons: true
    }).then(function (x) {
      if (!x.isConfirmed) { S.rdAck = rdStart(r) + today(); return; }
      if (!here) { go('events'); toast('เลือกงาน ' + evNames(evs) + ' แล้วกดปิดยอดที่หน้าสรุปยอดขาย'); return; }
      S.dayDate = r.d; S.dayFilter = 'all';
      return loadDay().then(function () { go('day'); });
    });
  }
  function nextQueue() { return kvGet('round').then(function (r) { return rdOn(r) ? r.n + 1 : 1; }); }

  function billItems() {
    return S.cart.map(function (l) {
      return { menu_id: l.menu_id, category_id: l.category_id, name: l.name, unit_price: l.unit_price, qty: l.qty,
        toppings: l.toppings.map(function (x) { return { id: x.id, name: x.name, price: x.price }; }), line_total: r2(lineUnit(l) * l.qty),
        note: l.note || '' };
    });
  }
  /** บันทึกบิลที่จ่ายแล้ว · บิลพักใช้ uuid + เลขคิวเดิม และลบออกจากรายการพักใน transaction เดียวกัน (กันรับเงินซ้ำ) */
  function saveBill(channel, extra) {
    var t = totals(), now = nowStr(), h = S.hold, items = billItems(), rd = null;
    return new Promise(function (resolve, reject) {
      var x = DB.transaction(['bills', 'kv'], 'readwrite'), kv = x.objectStore('kv'), err = null, bill = null, reprint = false;
      var gq = kv.get('round'), gh = kv.get('held');
      gh.onsuccess = function () {
        var list = (gh.result && gh.result.v) || [];
        rd = rdFor(gq.result && gq.result.v, now);
        var rec = h ? list.filter(function (b) { return b.uuid === h.uuid; })[0] : null;
        if (h && !rec) { err = new Error('บิลพักนี้รับเงินหรือยกเลิกไปแล้ว'); x.abort(); return; }
        var sameRd = !!rec && rec.sale_date === rd.d && (rec.rd || 1) === rd.st.length;   // พักข้ามรอบขาย → ยอดเข้ารอบที่รับเงิน และใช้เลขคิวใหม่ของรอบนั้น
        bill = {
          uuid: rec ? rec.uuid : uuid(), event_id: S.eventId, sale_date: rd.d, rd: rd.st.length, sold_at: now, queue_no: sameRd ? rec.queue_no : rd.n + 1, device_name: S.device,
          items: items,
          discounts: t.discounts, subtotal: t.sub, promo_discount: t.promoAmt, bill_discount: t.billAmt,
          bill_discount_reason: S.disc && t.billAmt > 0 ? (S.disc.reason || '') : '', total: t.total,
          payment_channel_id: channel.id, payment_kind: channel.kind, channel_name: channel.name,
          cash_received: extra && extra.cash != null ? extra.cash : null, change: extra && extra.change != null ? extra.change : null,
          status: 'PAID', synced: 0, pack_version: S.pack.version
        };
        if (extra && extra.qr) bill.qr = extra.qr;   // QR ที่ลูกค้าสแกน (25/12/2026) เก็บในเครื่อง ไม่ส่งเข้า ERP
        if (rec) {
          reprint = kitchenStale(rec, items);
          bill.hold = Object.assign({}, rec.hold, reprint ? { fix: 1 } : null);
          kv.put({ k: 'held', v: list.filter(function (b) { return b.uuid !== rec.uuid; }) });
        }
        x.objectStore('bills').put(bill);
        if (!sameRd) rd.n++;
        rd.evs[S.eventId] = 1; rd.last = now; rd.u = Date.now(); kv.put({ k: 'round', v: rd });
      };
      x.oncomplete = function () { S.rd = rd; resolve((reprint ? prForget(bill.uuid, h.date) : Promise.resolve()).then(loadHeld).then(function () { return bill; })); };
      x.onerror = x.onabort = function () { reject(err || x.error || new Error('บันทึกในเครื่องไม่สำเร็จ')); };
    });
  }

  // ================================================================== พักบิล (23/12/2026 Sun): สั่งก่อน จ่ายทีหลัง เช่น สั่งเช้า รับเย็น
  // เก็บที่ kv 'held' (ไม่เพิ่ม object store — ถอยแอปกลับรุ่นเก่าได้) ไม่ใช่ใน 'bills' จึงไม่นับยอดและไม่ส่งเข้า ERP จนกว่าจะรับเงิน
  // ได้เลขคิวตอนพัก (พิมพ์ใบครัวได้เลย) · เปิดบิลพักมาแก้/รับเงิน ตัวที่เก็บไว้ยังอยู่จนกว่าจะรับเงินหรือยกเลิก
  function isHeld(b) { return b.status === 'HELD'; }
  function heldHere(evId) { return S.held.filter(function (b) { return b.event_id === (evId || S.eventId); }); }
  function heldSum(list) { return r2(list.reduce(function (n, b) { return n + b.total; }, 0)); }
  function loadHeld() {
    return kvGet('held').then(function (v) {
      S.held = v || [];
      var days = {}; S.held.forEach(function (b) { days[b.sale_date] = 1; });
      return Promise.all(Object.keys(days).map(prLoad));
    }).then(function () { stPush(); return S.held; });
  }
  function itemsKey(items) { return JSON.stringify(items.map(function (i) { return [i.name, i.qty, i.toppings.map(function (t) { return t.name; }), i.note || '']; })); }
  /** พิมพ์ใบครัวไปแล้ว แต่รายการเปลี่ยน → ต้องพิมพ์ใบใหม่ */
  function kitchenStale(rec, items) { return prDone(rec, 'k') && itemsKey(rec.items) !== itemsKey(items); }
  function prForget(id, date) {
    var key = 'pr:' + date;
    return tx('kv', 'readwrite', function (st) {
      var g = st.get(key);
      g.onsuccess = function () { var all = (g.result && g.result.v) || {}; if (all[id]) { delete all[id].k; st.put({ k: key, v: all }); } };
    }).then(function () { return prLoad(date); });
  }
  /** พักบิลบนหน้าขาย (ใหม่ หรือเก็บบิลพักที่เปิดมาแก้กลับเข้าที่) แล้วเคลียร์หน้าขาย → { rec, reprint } */
  function holdSave(name) {
    var t = totals(), now = nowStr(), h = S.hold, items = billItems(), out = {}, rd = null;
    return new Promise(function (resolve, reject) {
      var x = DB.transaction('kv', 'readwrite'), kv = x.objectStore('kv'), err = null;
      var gq = kv.get('round'), gh = kv.get('held');
      gh.onsuccess = function () {
        var list = (gh.result && gh.result.v) || [];
        rd = rdFor(gq.result && gq.result.v, now);
        var rec = h ? list.filter(function (b) { return b.uuid === h.uuid; })[0] : null;
        if (h && !rec) { err = new Error('บิลพักนี้รับเงินหรือยกเลิกไปแล้ว'); x.abort(); return; }
        if (rec) { out.reprint = kitchenStale(rec, items); if (out.reprint) rec.hold.fix = 1; }
        else {
          rec = { uuid: uuid(), event_id: S.eventId, sale_date: rd.d, rd: rd.st.length, sold_at: now, queue_no: ++rd.n, status: 'HELD', hold: { at: now } };
          list.push(rec); rd.last = now; rd.u = Date.now(); kv.put({ k: 'round', v: rd }); out.rd = rd;
        }
        rec.hold.name = name; rec.items = items; rec.discounts = t.discounts; rec.subtotal = t.sub; rec.total = t.total;
        rec.cart = S.cart; rec.disc = S.disc;
        kv.put({ k: 'held', v: list }); out.rec = rec;
      };
      x.oncomplete = function () { if (out.rd) S.rd = out.rd; resolve(); };
      x.onerror = x.onabort = function () { reject(err || x.error || new Error('บันทึกในเครื่องไม่สำเร็จ')); };
    }).then(function () { return out.reprint ? prForget(out.rec.uuid, out.rec.sale_date) : null; }).then(function () {
      S.cart = []; S.disc = null; S.hold = null; saveCart();
      return loadHeld();
    }).then(function () { return out; });
  }
  function holdFail(e) { S.busy = false; toast('พักบิลไม่สำเร็จ: ' + e.message, true); }
  function holdPopup() {
    if (!S.cart.length || S.busy) return;
    var h = S.hold, t = totals();
    SW.fire({
      title: h ? 'พักบิลคิว ' + h.queue_no + ' ต่อ' : 'พักบิลนี้ไว้ก่อน', width: 560,
      html: '<div class="note" style="text-align:left">ยอด ' + money(t.total) + ' บาท ยังไม่ได้รับเงิน · ' + (h ? 'รายการที่แก้จะถูกเก็บไว้' : 'ลูกค้าได้เลขคิวเลย แล้วมาจ่ายทีหลัง') + '</div>' +
        '<label class="field" style="margin-top:12px;text-align:left"><span class="small muted">ชื่อ / เบอร์ / เวลามารับ (ไม่ใส่ก็ได้)</span><input id="holdName" maxlength="60" placeholder="เช่น คุณแอน รับ 17:00" value="' + esc(h ? h.name : '') + '"></label>',
      showCancelButton: true, confirmButtonText: 'พักบิล',
      preConfirm: function () { return document.getElementById('holdName').value.replace(/\s+/g, ' ').trim(); }
    }).then(function (r) {
      if (!r.isConfirmed || S.busy || !S.cart.length) return;
      S.busy = true;
      return holdSave(r.value).then(function (o) {
        S.busy = false;
        if (h && !(o.reprint && prKindsOf(o.rec).length)) { go('sell'); afterRenderSell(); toast('พักบิลคิว ' + o.rec.queue_no + ' ไว้แล้ว'); return; }
        S.done = o.rec; S.doneFrom = ''; S.prNext = null; S.prHint = false; go('done');
      });
    }).catch(holdFail);
  }
  /** เปิดบิลพักขึ้นหน้าขาย เพื่อแก้หรือรับเงิน */
  function holdOpen(id) {
    if (S.busy) return;
    if (S.hold && S.hold.uuid === id && S.cart.length) { go('sell'); afterRenderSell(); return; }
    if (S.cart.length && !S.hold) {
      ask('มีบิลที่ยังไม่จ่ายอยู่บนหน้าขาย', 'พักบิลนั้นหรือล้างบิลก่อน แล้วค่อยเปิดบิลพักใบนี้', 'พักบิลนั้น').then(function (yes) { if (yes) { go('sell'); afterRenderSell(); holdPopup(); } });
      return;
    }
    S.busy = true;
    (S.hold && S.cart.length ? holdSave(S.hold.name) : loadHeld()).then(function () {
      var rec = S.held.filter(function (b) { return b.uuid === id; })[0];
      S.busy = false;
      if (!rec) { toast('บิลพักนี้รับเงินหรือยกเลิกไปแล้ว', true); render(); return; }
      S.cart = JSON.parse(JSON.stringify(rec.cart)); S.disc = rec.disc || null;
      S.hold = { uuid: rec.uuid, queue_no: rec.queue_no, name: rec.hold.name || '', date: rec.sale_date };
      saveCart(); go('sell'); afterRenderSell();
    }).catch(holdFail);
  }
  function holdCancel(id) {
    var rec = S.held.filter(function (b) { return b.uuid === id; })[0]; if (!rec) return;
    ask('ยกเลิกบิลพักคิว ' + rec.queue_no + '?', money(rec.total) + ' บาท' + (rec.hold.name ? ' · ' + esc(rec.hold.name) : '') + '<br>บิลนี้ยังไม่ได้รับเงิน ยกเลิกแล้วเรียกคืนไม่ได้' + (prDone(rec, 'k') ? '<br><b>พิมพ์ใบครัวไปแล้ว แจ้งครัวด้วย</b>' : ''), 'ยกเลิกบิลนี้', true).then(function (yes) {
      if (!yes) return;
      return tx('kv', 'readwrite', function (st) {
        var g = st.get('held');
        g.onsuccess = function () { st.put({ k: 'held', v: ((g.result && g.result.v) || []).filter(function (b) { return b.uuid !== id; }) }); };
        var gn = st.get('gone');   // จำไว้ว่ายกเลิกแล้ว ไม่ให้กลับมาจากข้อมูลสำรอง
        gn.onsuccess = function () { st.put({ k: 'gone', v: ((gn.result && gn.result.v) || []).concat(id).slice(-300) }); };
      }).then(function () {
        if (S.hold && S.hold.uuid === id) { S.cart = []; S.disc = null; S.hold = null; saveCart(); }
        return loadHeld();
      }).then(function () { render(); toast('ยกเลิกบิลพักแล้ว'); });
    }).catch(function (e) { toast('ยกเลิกไม่สำเร็จ: ' + e.message, true); });
  }
  function heldWhen(b) { return (b.hold.at.slice(0, 10) === today() ? '' : thDate(b.hold.at) + ' ') + hhmm(b.hold.at); }
  function viewHeld() {
    var list = heldHere();
    return topBar('บิลพัก รอรับเงิน', S.pack.event.name, '<button class="btn bk" data-act="go" data-v="sell">' + ICON.back + ' กลับหน้าขาย</button>') +
      '<div class="page"><div class="hd-sum"><b>' + list.length + ' ใบ · ' + money(heldSum(list)) + ' บาท</b><span class="muted">ยังไม่นับเป็นยอดขาย และต้องเคลียร์ให้หมดก่อนปิดยอดวัน</span></div>' +
      (list.length ? '<div class="list">' + list.map(function (b) {
        var u = '" data-u="' + b.uuid + '">';
        return '<section class="card hd"><div class="hd-q"><small>คิว</small><b>' + b.queue_no + '</b></div><div class="grow">' +
          '<div class="hd-n">' + (b.hold.name ? esc(b.hold.name) : 'ไม่ได้ใส่ชื่อ') + '</div><div class="muted small">พักไว้ ' + esc(heldWhen(b)) + (prDone(b, 'k') ? ' · พิมพ์ใบครัวแล้ว' : '') + (S.hold && S.hold.uuid === b.uuid ? ' · เปิดอยู่บนหน้าขาย' : '') + '</div>' +
          '<div class="hd-it">' + b.items.map(function (i) { return esc(i.name + ' ×' + i.qty + (i.toppings.length ? ' (' + i.toppings.map(function (t) { return t.name; }).join(', ') + ')' : '')) + (i.note ? ' <span class="dnote">📝 ' + esc(i.note) + '</span>' : ''); }).join(', ') + '</div></div>' +
          '<div class="hd-t">' + money(b.total) + '</div><div class="hd-a"><button class="btn pri lg" data-act="holdOpen' + u + 'รับเงิน / แก้บิล</button><div class="row">' +
          (prKindsOf(b).length ? '<button class="btn out grow" data-act="holdPrint' + u + 'ใบครัว</button>' : '') + '<button class="btn danger grow" data-act="holdCancel' + u + 'ยกเลิก</button></div></div></section>';
      }).join('') + '</div>' : '<div class="empty">ไม่มีบิลพัก</div>') + '</div>';
  }
  /** มีบิลพัก → ปิดยอดวันไม่ได้ */
  function heldBlock(list) {
    return SW.fire({ icon: 'warning', title: 'ยังปิดยอดไม่ได้', width: 600, showCancelButton: true, cancelButtonText: 'ปิด', confirmButtonText: 'ไปที่บิลพัก',
      html: '<div>มีบิลพักที่ยังไม่ได้รับเงิน <b>' + list.length + ' ใบ · ' + money(heldSum(list)) + ' บาท</b><br>รับเงินหรือยกเลิกให้หมดก่อน แล้วกดปิดยอดอีกครั้ง</div>' +
        '<div class="hd-pop"><table class="t">' + list.map(function (b) { return '<tr><td>คิว <b>' + b.queue_no + '</b></td><td>' + esc(b.hold.name || '-') + '<div class="small muted">พักไว้ ' + esc(heldWhen(b)) + '</div></td><td class="n b">' + money(b.total) + '</td></tr>'; }).join('') + '</table></div>'
    }).then(function (r) { if (r.isConfirmed) go('held'); });
  }

  function countPending() {
    return Promise.all([getAll('bills'), getAll('voids')]).then(function (r) {
      S.pending = r[0].filter(function (b) { return !b.synced; }).length + r[1].filter(function (v) { return !v.synced; }).length;
      S.rejected = r[0].filter(function (b) { return !b.synced && b.sync_error; }).length;   // บิลที่ ERP ไม่รับ (17/12/2026) — แสดงแดงที่แถบบน
      return S.pending;
    });
  }

  function billPayload(b) {
    var o = {}; for (var k in b) if (k !== 'synced' && k !== 'sync_error' && k !== 'payment_kind' && k !== 'channel_name' && k !== 'pack_version' && k !== 'hold' && k !== 'qr' && k !== 'rd') o[k] = b[k];
    return o;
  }

  /** ข้อความ "ต้องจัดการ" จาก ERP ต่องาน+วัน (17/12/2026) — msg null = ล้าง */
  function setAttn(eventId, date, msg) {
    var k = eventId + '|' + String(date || '').slice(0, 10);
    if (msg) S.attn[k] = { msg: msg, at: nowStr() }; else delete S.attn[k];
    kvSet('attn', S.attn);
  }
  /** วันขายอยู่นอกช่วงวันงาน (ตามเมนูที่โหลดล่าสุด) → ยอดจะไม่เข้าใบยอดขาย */
  function outOfRange(date) {
    var e = S.pack && S.pack.event; if (!e || !e.start_date || !e.end_date) return false;
    return date < String(e.start_date).slice(0, 10) || date > String(e.end_date).slice(0, 10);
  }
  function rangeNote(date) {
    if (!outOfRange(date)) return '';
    var e = S.pack.event;
    return '<div class="note bad"><b>⚠ วันที่ ' + esc(thDate(date)) + ' ไม่อยู่ในช่วงวันงาน ' + esc(e.code) + ' (' + esc(thDate(e.start_date)) + ' – ' + esc(thDate(e.end_date)) + ')</b><br>' +
      'บิลยังเก็บและส่งได้ แต่ยอดจะไม่เข้าใบยอดขาย — เลือกงานให้ถูก (ปุ่ม "เปลี่ยนงาน") หรือให้เจ้าของร้านแก้วันงานใน ERP แล้วกด "โหลดข้อมูลจากส่วนกลาง"</div>';
  }
  var syncTimer = null;
  function sync(manual) {
    if (S.syncing) return Promise.resolve();
    if (!S.token) { if (manual) toast('ต้องใส่ PIN ก่อนส่งข้อมูล', true); return Promise.resolve(); }
    S.syncing = true; S.syncRes = false; refreshTopOnly();   // syncRes = true เฉพาะเมื่อ ERP รับครบจริง
    return Promise.all([getAll('bills'), getAll('voids')]).then(function (r) {
      var bills = r[0].filter(function (b) { return !b.synced; }), voids = r[1].filter(function (v) { return !v.synced; });
      if (!bills.length && !voids.length) { S.lastSyncMsg = 'ไม่มีบิลค้างส่ง ส่งครบแล้ว'; S.syncRes = true; return null; }
      var chunks = [];
      for (var i = 0; i < bills.length; i += 200) chunks.push({ bills: bills.slice(i, i + 200), voids: [] });
      if (!chunks.length) chunks.push({ bills: [], voids: [] });
      chunks[chunks.length - 1].voids = voids;
      var sent = 0, skipped = 0, errs = [], attention = [];
      return chunks.reduce(function (p, ch) {
        return p.then(function (stop) {
          if (stop) return true;
          return api('POST', '/bills', { bills: ch.bills.map(billPayload), voids: ch.voids.map(function (v) { return { bill_uuid: v.bill_uuid, reason: v.reason, voided_at: v.voided_at }; }) })
            .then(function (res) {
              if (!res.ok) { S.lastSyncMsg = res.error || 'ส่งไม่สำเร็จ'; return true; }
              var d = res.data, okSet = {};
              d.accepted.concat(d.skipped).forEach(function (u) { okSet[u] = 1; });
              sent += d.accepted.length; skipped += d.skipped.length;
              (d.errors || []).forEach(function (e) { errs.push(e); });
              (d.days || []).forEach(function (x) { if (x.status !== 'OK') attention.push(x); setAttn(x.event_id, x.date, x.status === 'OK' ? null : x.message); });
              var vOk = {}; d.voids_accepted.concat(d.voids_skipped).forEach(function (u) { vOk[u] = 1; });
              var errMap = {}; (d.errors || []).forEach(function (e) { errMap[e.uuid] = e.error; });
              return Promise.all(ch.bills.map(function (b) {
                if (okSet[b.uuid]) { b.synced = 1; delete b.sync_error; return put('bills', b); }
                if (errMap[b.uuid]) { b.sync_error = errMap[b.uuid]; return put('bills', b); }
                return null;
              }).concat(ch.voids.map(function (v) { if (vOk[v.bill_uuid]) { v.synced = 1; return put('voids', v); } return null; }))).then(function () { return false; });
            });
        });
      }, Promise.resolve(false)).then(function (stopped) {
        if (!stopped) {
          S.syncRes = !errs.length;
          S.lastSync = nowStr();
          S.lastSyncMsg = 'ส่งแล้ว ' + sent + ' บิล' + (skipped ? ' (มีอยู่แล้ว ' + skipped + ')' : '') + (errs.length ? ' · ERP ไม่รับ ' + errs.length + ' บิล: ' + errs[0].error : '')
            + (attention.length ? ' · ERP แจ้งให้จัดการ ' + attention.length + ' วัน' : '');
          kvSet('lastSync', { at: S.lastSync, msg: S.lastSyncMsg });
          if (manual) toast(S.lastSyncMsg, errs.length > 0);
          else if (errs.length && errs.length !== S.lastErrN) toast('ERP ไม่รับ ' + errs.length + ' บิล: ' + errs[0].error + ' — แจ้งเจ้าของร้าน', true);
          S.lastErrN = errs.length;
        } else if (manual) { toast(S.lastSyncMsg, true); }
        return null;
      });
    }).catch(function (e) { S.lastSyncMsg = e.message; }).then(function () {
      S.syncing = false;
      return countPending();
    }).then(function () { if (S.view === 'day') loadDay().then(render); else if (S.view === 'taken') render(); else refreshTopOnly(); });
  }
  function scheduleSync() {
    clearInterval(syncTimer);
    syncTimer = setInterval(function () { if (S.pending > 0 && S.token && navigator.onLine !== false) sync(false); stPush(); }, 45000);
  }
  window.addEventListener('online', function () { if (S.pending > 0) sync(false); stPush(1); });

  /** Export ทั้งงาน (บิล + การยกเลิก) เป็นไฟล์ .gdpos */
  function exportFile() {
    return Promise.all([getAll('bills'), getAll('voids')]).then(function (r) {
      var bills = r[0].filter(function (b) { return b.event_id === S.eventId; });
      var ids = {}; bills.forEach(function (b) { ids[b.uuid] = 1; });
      var voids = r[1].filter(function (v) { return ids[v.bill_uuid]; }).map(function (v) { return { bill_uuid: v.bill_uuid, reason: v.reason, voided_at: v.voided_at }; });
      if (!bills.length) { toast('งานนี้ยังไม่มีบิล', true); return; }
      var payload = JSON.stringify({ bills: bills.map(billPayload), voids: voids });
      var file = JSON.stringify({ format: 'gaedam-pos', version: 1, event_id: S.eventId, event_code: S.pack.event.code, device_name: S.device,
        exported_at: nowStr(), bill_count: bills.length, sha256: sha256(payload), payload: payload });
      var d = new Date();
      var name = 'POS_' + (S.pack.event.code || S.eventId) + '_' + today().replace(/-/g, '') + '_' + pad(d.getHours()) + pad(d.getMinutes()) + '.gdpos';
      var blob = new Blob([file], { type: 'application/json' });
      var f = null;
      try { f = new File([blob], name, { type: 'application/json' }); } catch (e) { f = null; }
      if (f && navigator.canShare && navigator.canShare({ files: [f] })) {
        return navigator.share({ files: [f], title: name }).then(function () { toast('ส่งไฟล์แล้ว — นำเข้าที่ ERP › POS ออกงาน › นำเข้าไฟล์'); }, function (err) {
          if (!err || err.name !== 'AbortError') download(blob, name);   // Safari ไม่ยอมแชร์ (ไม่ได้กดโดยตรง) → ดาวน์โหลดแทน
        });
      }
      download(blob, name);
    });
  }
  function download(blob, name) {
      var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
      document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
      toast('บันทึกไฟล์ ' + name + ' แล้ว (แอป ไฟล์ › ดาวน์โหลด)');
  }

  // ================================================================== แพ็ก / งาน
  function loadPack(eventId, fromServer) {
    var p = fromServer ? api('GET', '/pack?event_id=' + eventId).then(function (r) {
      if (!r.ok) throw new Error(r.error || 'โหลดเมนูไม่สำเร็จ');
      r.data.loaded_at = nowStr();   // เวลาโหลดล่าสุดของเครื่องนี้ เก็บแยกตามงาน
      return kvSet('pack:' + eventId, r.data).then(function () { return r.data; });
    }) : kvGet('pack:' + eventId);
    return p.then(function (pack) {
      if (!pack) throw new Error('ยังไม่มีเมนูของงานนี้ในเครื่อง — ต่อเน็ตแล้วกด "โหลดข้อมูลจากส่วนกลาง"');
      S.pack = pack; S.eventId = eventId; indexPack();
      if (pack.app_version) S.serverApp = pack.app_version;
      return Promise.all([kvSet('eventId', eventId), soLoad(eventId)]);
    });
  }
  // ปุ่มโหลดข้อมูลจากส่วนกลาง: แสดงว่ากำลังทำงานอย่างน้อย 3 วินาที (โหลดนานกว่านั้นก็หมุนต่อจนเสร็จ) · ขึ้น "เสร็จแล้ว" เฉพาะเมื่อโหลดสำเร็จจริง · ผิดพลาดแจ้งทันที
  var LOAD_MS = 3000;
  function loadBtn(cls, icon, label, busy) {
    var l = S.load || {}, on = l.st === 1, ok = l.st === 2;
    return '<button class="' + cls + ' ld' + (on ? ' ld-on' : ok ? ' ld-ok' : '') + '" data-act="reloadPack"' + (on ? ' disabled aria-busy="true"' : '') + '>' +
      (on ? '<i class="ld-bar" style="animation-delay:-' + (Date.now() - l.at) + 'ms"></i>' : '') +
      '<span class="ld-in" role="status">' + (ok ? '<b>✓</b>' : icon) + (on ? busy : ok ? 'โหลดเสร็จแล้ว' : label) + '</span></button>';
  }
  function reloadPack() {
    if (S.load && S.load.st === 1) return;
    var me = S.load = { st: 1, at: Date.now() };
    function show() { if (S.view === 'open' || S.view === 'day') render(); }
    show();
    loadPack(S.eventId, true).then(function () {
      setTimeout(function () {
        if (S.load !== me) return;
        me.st = 2; toast('โหลดข้อมูลจากส่วนกลางแล้ว'); show(); if (S.view === 'sell') { render(); afterRenderSell(); }
        setTimeout(function () { if (S.load === me) { S.load = null; show(); } }, 2000);
      }, Math.max(0, LOAD_MS - (Date.now() - me.at)));
    }, function (e) { S.load = null; show(); toast(e.message, true); });
  }
  // ปุ่มปิดยอด / ส่งข้อมูล (26/12/2026 Sun): แสดงว่ากำลังทำงานอย่างน้อย 2 วินาที แล้วขึ้นไอคอนซิงก์สำเร็จเฉพาะเมื่อสำเร็จจริง · ไม่สำเร็จแจ้งทันที
  var ACT_MS = 2000;
  var SYNC_OK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 10A9 9 0 0 0 5 6.2L3 8.2M3 3.6v4.6h4.6M3.5 14A9 9 0 0 0 19 17.8l2-2M21 20.4v-4.6h-4.6M8.6 12.2l2.4 2.4 4.4-4.8"/></svg>';
  function actShow() { if (S.view === 'day') render(); }
  function actStart(k) { var me = S.act = { k: k, st: 1, at: Date.now() }; actShow(); return me; }
  function actFail(me) { if (S.act === me) { S.act = null; actShow(); } }
  function actDone(me) {
    return new Promise(function (res) {
      setTimeout(function () {
        if (S.act === me) { me.st = 2; actShow(); setTimeout(function () { actFail(me); }, 2500); }
        res();
      }, Math.max(0, ACT_MS - (Date.now() - me.at)));
    });
  }
  function actBtn(k, cls, act, label, sub, busy, done) {
    var a = S.act || {}, me = a.k === k, on = me && a.st === 1, ok = me && a.st === 2;
    return '<button class="' + cls + ' ld act' + (on ? ' ld-on' : ok ? ' ld-ok' : '') + '" data-act="' + act + '"' + (a.st || S.syncing ? ' disabled' : '') + (on ? ' aria-busy="true"' : '') + '>' +
      (on ? '<i class="ld-bar" style="animation-delay:-' + (Date.now() - a.at) + 'ms"></i>' : '') +
      '<span class="ld-in" role="status">' + (on ? DV_ICON.reload + busy : ok ? SYNC_OK + done : '<span class="a2">' + label + '<small>' + sub + '</small></span>') + '</span></button>';
  }
  function syncNow() {
    if (S.act || S.syncing) return;
    if (!S.token) { sync(true); return; }
    var me = actStart('sync');
    sync(false).then(function () {
      if (!S.syncRes) { actFail(me); toast(S.lastSyncMsg || 'ส่งไม่สำเร็จ', true); return; }
      return actDone(me).then(function () { toast(S.lastSyncMsg); });
    }).catch(function (e) { actFail(me); toast(e.message, true); });
  }
  function loadEvents() {
    return api('GET', '/events').then(function (r) {
      if (r.ok) { S.events = r.data; return kvSet('events', r.data); }
      return kvGet('events').then(function (ev) { S.events = ev || []; if (r.status !== 401) toast(r.error || 'โหลดรายชื่องานไม่ได้ — แสดงรายการที่เก็บไว้', true); });
    });
  }

  // ================================================================== render
  var ICON = {
    off: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M2 2l20 20M8.5 16.5a5 5 0 0 1 7 0M5 13a10 10 0 0 1 5.2-2.8M19 13a10 10 0 0 0-2.1-1.6M12 20h.01"/></svg>',
    on: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M2 9a15 15 0 0 1 20 0M12 20h.01"/></svg>',
    menu: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/></svg>',
    back: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
    cal: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="5" width="16" height="16" rx="2"/><path d="M4 10h16M8 3v4M16 3v4"/></svg> ',
    pin: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M12 21s7-6.2 7-11a7 7 0 0 0-14 0c0 4.8 7 11 7 11z"/><circle cx="12" cy="10" r="2.5"/></svg> ',
    eye: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
    chart: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M4 20h16M7 16v-4M12 16V5M17 16V9"/></svg>',
    gear: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h9M19 7h1M4 17h1M11 17h9"/><circle cx="16" cy="7" r="3"/><circle cx="8" cy="17" r="3"/></svg>',
    book: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 6c-2-1.5-5-2-9-2v14c4 0 7 .5 9 2 2-1.5 5-2 9-2V4c-4 0-7 .5-9 2zM12 6v14"/></svg>',
    full: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5"/></svg>',
    x: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>'
  };

  function statusPill() {
    if (S.view === 'dev') return '';   // เพิ่งใส่ PIN กำลังเลือกเครื่อง
    if (S.syncing) return '<span class="pill blue">กำลังส่งข้อมูล…</span>';
    // บิลที่ ERP ไม่รับ ส่งซ้ำกี่ครั้งก็ไม่ผ่าน — ต้องให้เจ้าของร้านดู (เดิมขึ้นแค่ "รอส่ง" เหมือนรอเน็ต)
    if (S.rejected) return '<span class="pill red">⚠ ERP ไม่รับ ' + S.rejected + ' บิล' + (S.pending > S.rejected ? ' · รอส่ง ' + (S.pending - S.rejected) : '') + ' — ดูที่ สรุปยอดขาย</span>';
    var p = S.pending ? ' · รอส่ง ' + S.pending + ' บิล' : '';
    if (S.online === false) return '<span class="pill warn">' + ICON.off + ' ออฟไลน์' + p + '</span>';
    if (S.needPin || !S.token) return '<span class="pill warn">ต้องใส่ PIN เพื่อส่งข้อมูล' + p + '</span>';
    return S.pending ? '<span class="pill warn">' + ICON.on + ' รอส่ง ' + S.pending + ' บิล</span>' : '<span class="pill ok">' + ICON.on + ' ส่งครบแล้ว</span>';
  }
  function topBar(title, sub, right) {
    return '<header class="top"><div class="grow"><div class="sub">' + esc(sub || '') + '</div><h1>' + esc(title) + '</h1></div><span id="pill">' + statusPill() + '</span>' + (right || '') + '</header>';
  }
  function refreshTopOnly() { var el = document.getElementById('pill'); if (el) el.innerHTML = statusPill(); }

  function render() {
    if (S.paying) return;
    if (S.taken && TAKEN_OFF.indexOf(S.view) >= 0) S.view = 'taken';
    var v = S.view, h = '';
    if (v === 'boot') h = '<div class="boot">กำลังเปิด POS…</div>';
    else if (v === 'login') h = viewLogin();
    else if (v === 'dev') h = viewDev();
    else if (v === 'taken') h = viewTaken();
    else if (v === 'events') h = viewEvents();
    else if (v === 'open') h = viewOpen();
    else if (v === 'sell') h = viewSell();
    else if (v === 'cash') h = viewCash();
    else if (v === 'qr') h = viewQr();
    else if (v === 'other') h = viewOther();
    else if (v === 'done') h = viewDone();
    else if (v === 'day') h = viewDay();
    else if (v === 'look') h = viewLook();
    else if (v === 'held') h = viewHeld();
    else if (v === 'guide') h = viewGuide();
    else if (v === 'moved' || v === 'prret') h = viewPrNote();
    else if (v === 'fatal') h = '<div class="page"><h2>เปิด POS ไม่ได้</h2><div class="note">' + esc(S.fatal) + '</div></div>';
    if (v === 'login' || v === 'dev' || v === 'taken' || v === 'events' || v === 'open' || v === 'day' || v === 'look' || v === 'guide') h += footBar();
    app.innerHTML = '<div class="screen v-' + v + '">' + h + '</div>';
    renderSheet();
    if (v === 'sell' || v === 'open') afterRenderSell();
  }
  function go(v) { S.view = v; S.prOpen = 0; render(); window.scrollTo(0, 0); }

  // ---------- แจ้งแอปเวอร์ชันใหม่ (ERP มีแอปใหม่กว่าตัวที่เปิดอยู่)
  function updateBanner() {
    if (!S.serverApp || S.serverApp <= APP_VERSION) return '';
    var tried = sessionStorage.getItem('gd_pos_upd') === S.serverApp;
    return '<div class="note blue row wrap" style="align-items:center"><span class="grow">มีแอปเวอร์ชันใหม่ <b>v' + esc(S.serverApp) + '</b> (เครื่องนี้ v' + APP_VERSION + ')' +
      (tried ? ' — กดแล้วยังเป็นตัวเดิม: ให้เจ้าของร้านกด "ส่งแอป POS ขึ้น GitHub" ใน ERP แล้วลองใหม่' : '') + '</span>' +
      '<button class="btn pri" data-act="appUpdate">อัปเดตแอป</button></div>';
  }

  // ---------- คู่มือ (เนื้อหา guide.json — ไฟล์เดียวกับหน้า ERP › POS ออกงาน › คู่มือ · เก็บในเครื่อง เปิดได้แม้ไม่มีเน็ต)
  function footBar() {
    return '<footer class="gbar"><span class="b">คู่มือ</span>' +
      '<button class="btn' + (S.view === 'guide' && S.guideDoc === 'setup' ? ' pri' : '') + '" data-act="guide" data-doc="setup" aria-label="คู่มือการตั้งค่า" title="คู่มือการตั้งค่า">' + ICON.gear + '<span class="lb">คู่มือการตั้งค่า</span></button>' +
      '<button class="btn' + (S.view === 'guide' && S.guideDoc === 'use' ? ' pri' : '') + '" data-act="guide" data-doc="use" aria-label="คู่มือการใช้งาน" title="คู่มือการใช้งาน">' + ICON.book + '<span class="lb">คู่มือการใช้งาน</span></button>' +
      '<span class="grow"></span>' + fullBtn() + '<span class="small muted">v' + APP_VERSION + '</span></footer>';
  }
  function viewGuide() {
    var g = S.guide && S.guide[S.guideDoc];
    var back = '<button class="btn bk" data-act="guideBack">' + ICON.back + ' กลับ</button>';
    if (!g) return topBar('คู่มือ', '', back) + '<div class="page"><div class="note">ยังโหลดคู่มือไม่ได้ — เปิดแอปตอนมีเน็ตอีกครั้ง</div></div>';
    var toc = g.sections.map(function (sec, i) { return '<button class="chip" data-act="guideJump" data-i="' + i + '">' + esc(sec.h) + '</button>'; }).join('');
    var body = g.sections.map(function (sec, i) {
      return '<section class="card guide-sec" id="g' + i + '"><h3>' + esc(sec.h) + '</h3><ol>' + (sec.steps || []).map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ol>' +
        (sec.tips || []).map(function (x) { return '<div class="note" style="margin-top:8px">' + esc(x) + '</div>'; }).join('') + '</section>';
    }).join('');
    return topBar(g.title, g['for'] || '', back) + '<div class="page"><div class="guide-toc">' + toc + '</div>' + body + '</div>';
  }

  // ---------- เข้าระบบ
  function viewLogin() {
    var dots = ''; for (var i = 0; i < 6; i++) dots += '<i class="' + (i < S.pin.length ? 'f' : '') + '"></i>';
    var keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '⌫'].map(function (k) { return '<button data-act="pin" data-k="' + k + '" aria-label="' + k + '">' + k + '</button>'; }).join('');
    return '<div class="page" style="max-width:520px">' +
      '<div class="center"><h2>POS ออกงาน · แกะดำ</h2><p class="muted">ใส่ PIN ของร้าน (ต้องมีเน็ต)</p></div>' +
      '<div class="dots">' + dots + '</div>' + (S.pinMsg ? '<div class="note center">' + esc(S.pinMsg) + '</div>' : '') +
      '<div class="pinpad">' + keys + '</div>' +
      (S.pack ? '<button class="btn block" data-act="go" data-v="sell">ขายต่อโดยยังไม่ใส่ PIN (ส่งข้อมูลทีหลัง)</button>' : '') +
      '<div class="small muted center">' + (ON_GH ? 'เชื่อมต่อ ERP ผ่านลิงก์ล่าสุดอัตโนมัติ' : 'เชื่อมต่อ ' + esc(location.host)) + '</div></div>';
  }
  function pinKey(k) {
    if (S.busy) return;
    if (k === 'C') S.pin = ''; else if (k === '⌫') S.pin = S.pin.slice(0, -1); else if (S.pin.length < 6) S.pin += k;
    if (S.pin.length === 6) {
      S.busy = true; S.pinMsg = 'กำลังตรวจ PIN…'; render();
      api('POST', '/login', { pin: S.pin, pick: 1, date: today(), device_name: S.device || 'iPad-POS' }).then(function (r) {
        S.busy = false; S.pin = '';
        if (!r.ok) { S.pinMsg = r.error || 'เข้าระบบไม่สำเร็จ'; render(); return; }
        if (r.data.ticket) { S.pinMsg = ''; S.ticket = r.data.ticket; S.devs = r.data.devices; return devAfterPin(); }
        // ERP รุ่นก่อนมีทะเบียนเครื่อง: เข้าแบบเดิม
        S.token = r.data.token; S.device = r.data.device_name; S.needPin = false; S.pinMsg = '';
        return Promise.all([kvSet('token', S.token), kvSet('device', S.device)]).then(function () {
          if (S.pending) sync(false);
          kvGet('printer').then(function (p) { if (p) prPush(); else prRestore(); });
          return loadEvents().then(function () { go(S.pack ? 'open' : 'events'); });
        });
      });
      return;
    }
    render();
  }

  // ================================================================== ทะเบียนเครื่อง (28/12/2026 Sun): เข้าออกระบบทางไหนก็ขายต่อได้
  // PIN ร้าน → เลือกเครื่องจากรายการ → ERP คืนคิว บิลวันนี้ บิลพัก และรายการที่กดค้าง · ชื่อหนึ่งขายได้ทีละที่ ที่เดิมหยุดขายแต่ยังส่งบิลค้างได้
  // kv 'st' = { dev, rev, base } สำเนาที่ ERP มีล่าสุด ใช้รู้ว่าเครื่องนี้แก้อะไรเพิ่มหลังจากนั้น · kv 'gone' = บิลพักที่ยกเลิกแล้ว
  // kv 'since' = วันที่หน้านี้เปลี่ยนไปใช้ชื่ออื่น บิลของชื่อเดิมตั้งแต่วันนั้นไม่นับรวมในหน้าสรุปยอด
  var TAKEN_OFF = ['sell', 'open', 'events', 'cash', 'qr', 'other', 'held', 'day', 'look'];
  var stT = 0, stBusy = false, stHello = 0, stOff = false, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  function ownBill(b) { return !S.since || !b.synced || !b.device_name || b.device_name === S.device || b.sale_date < S.since; }
  function same(a, b) { return JSON.stringify(a || null) === JSON.stringify(b || null); }
  function hasCart(c) { return !!(c && c.cart && c.cart.length); }
  function kvMany(keys) {
    var out = {};
    return tx('kv', 'readonly', function (s) { keys.forEach(function (k) { var g = s.get(k); g.onsuccess = function () { out[k] = g.result ? g.result.v : null; }; }); }).then(function () { return out; });
  }
  function stSnap(v) { var r = v.round; return { event_id: v.eventId || 0, q: { d: r ? r.d : today(), n: rdOn(r) ? r.n : 0, rd: r || null }, cart: v.cart || null, carts: v.carts || {}, held: v.held || [] }; }

  /** สำรองขึ้น ERP หลังมีการเปลี่ยน 2 วินาที · hello = เปิดแอป/เน็ตกลับมา ถามเลขคิวล่าสุดของ ERP ด้วย */
  function stPush(hello) {
    if (hello) stHello = 1;
    if (!S.token || S.taken || stOff) return;
    clearTimeout(stT); stT = setTimeout(stRun, hello ? 0 : 2000);
  }
  function stRun() {
    if (stBusy) { stPush(); return; }
    if (!S.token || S.taken) return;
    var date = sday(), h = stHello, dev = S.device, tok = S.token;
    stBusy = true;
    kvMany(['eventId', 'round', 'cart', 'carts', 'held', 'st']).then(function (v) {
      var st = v.st && v.st.dev === dev ? v.st : null, snap = stSnap(v);
      if (!h && st && same(snap, st.base)) return null;
      return api('POST', '/device/state', { rev: st ? st.rev : null, state: JSON.stringify(snap), date: date, hello: h }).then(function (r) {
        if (S.token !== tok || S.device !== dev) return null;
        if (r.ok) { stHello = 0; return kvSet('st', { dev: dev, rev: r.data.rev, base: snap }).then(function () { return h && rdOn(v.round) ? queueUp(rdStart(v.round), r.data.q) : null; }); }
        if (r.code === 'DEVICE_TAKEN') { taken(); return null; }
        if (r.code === 'STATE_CONFLICT') return stMerge(dev, r.data, date).then(function () { stPush(); });
        if (r.status === 404 || r.status === 413) stOff = true;   // ERP ยังเป็นรุ่นเก่า หรือบิลพักเยอะเกินจะสำรอง → ขายต่อได้ตามเดิม
        return null;
      });
    }).catch(function () {}).then(function () { stBusy = false; });
  }
  /** เลขคิวใน ERP มากกว่าในเครื่อง → ใช้ของ ERP */
  function queueUp(start, n) {
    return rdEdit(function (r) { return rdOn(r) && rdStart(r) === start && (+n || 0) > r.n ? Object.assign({}, r, { n: +n, u: Date.now() }) : null; }).then(afterRenderSell);
  }

  /**
   * รวมข้อมูลจาก ERP กับที่มีในเครื่อง → { evId, cart }
   * บิลพัก = ของ ERP + ที่เครื่องนี้พักเพิ่มหลังสำรองครั้งล่าสุด − ที่เครื่องนี้รับเงินหรือยกเลิกไปแล้ว
   */
  function stMerge(name, d, date) {
    return Promise.all([getAll('bills'), kvMany(['gone', 'st', 'device'])]).then(function (r) {
      var drop = {}, st0 = r[1].st, wasDev = st0 ? st0.dev : r[1].device, srv = null, out = {};
      r[0].forEach(function (b) { drop[b.uuid] = 1; });
      (r[1].gone || []).concat(d.paid || []).forEach(function (u) { drop[u] = 1; });
      try { srv = d.state ? JSON.parse(d.state) : null; } catch (e) { srv = null; }
      srv = srv || { event_id: d.event_id, q: null, cart: null, carts: {}, held: [] };
      var keys = ['eventId', 'round', 'cart', 'carts', 'held', 'st'];
      return tx('kv', 'readwrite', function (s) {
        var v = {}, left = keys.length;
        keys.forEach(function (k) { var g = s.get(k); g.onsuccess = function () { v[k] = g.result ? g.result.v : null; if (!--left) done(); }; });
        function done() {
          var loc = stSnap(v), base = v.st ? v.st.base : null, isMe = wasDev === name;   // base ว่าง = เครื่องนี้ไม่เคยสำรอง ข้อมูลในเครื่องต้องไม่หาย
          var inBase = {}, inLoc = {}, held = [], seen = {};
          (base ? base.held : []).forEach(function (b) { inBase[b.uuid] = 1; });
          loc.held.forEach(function (b) { inLoc[b.uuid] = 1; });
          (srv.held || []).forEach(function (b) {
            if (!b || !UUID.test(b.uuid) || !b.cart || !b.items || !b.hold || drop[b.uuid] || seen[b.uuid] || (isMe && inBase[b.uuid] && !inLoc[b.uuid])) return;
            b.queue_no = +b.queue_no || 0; seen[b.uuid] = 1; held.push(b);
          });
          loc.held.forEach(function (b) { if (!seen[b.uuid] && !inBase[b.uuid] && !drop[b.uuid]) { seen[b.uuid] = 1; held.push(b); } });
          // รายการที่กดค้าง: ฝั่งที่แก้หลังสุดชนะ แก้ทั้งคู่ใช้ของ ERP
          var lc = loc.cart, sc = srv.cart, bc = base && base.cart, cart = hasCart(sc) ? sc : null;
          if (!base ? hasCart(lc) : isMe ? !same(lc, bc) && (same(sc, bc) || !hasCart(sc)) : hasCart(lc) && !same(lc, bc) && !hasCart(sc)) cart = lc;
          if (cart && cart.hold && !seen[cart.hold.uuid]) cart = cart === lc && hasCart(sc) && !(sc.hold && !seen[sc.hold.uuid]) ? sc : null;
          var sr = srv.q && srv.q.rd, evs = {}, rd;
          if (sr) { if (!sr.c) sr = Object.assign({}, sr, { n: Math.max(+sr.n || 0, +d.q || 0) }); }
          else {
            if (srv.event_id || d.event_id) evs[srv.event_id || d.event_id] = 1;
            sr = rdOld(date, Math.max(+d.q || 0, srv.q && srv.q.d === date ? +srv.q.n || 0 : 0), evs, nowStr());
          }
          rd = rdPick(sr, isMe || !base ? v.round : null);
          if (rdOn(rd)) {
            r[0].forEach(function (b) { if (b.device_name === name && rdHas(rd, b)) rd.n = Math.max(rd.n, b.queue_no || 0); });
            held.forEach(function (b) { if (b.sale_date === rd.d && (b.rd || 1) === rd.st.length) rd.n = Math.max(rd.n, b.queue_no); });
          }
          var carts = !base ? Object.assign({}, loc.carts, srv.carts) : isMe && !same(loc.carts, base.carts) ? loc.carts : (srv.carts || {});
          var evId = hasCart(cart) ? cart.event_id : (!base && v.eventId) || srv.event_id || d.event_id || 0;
          cart = cart || { event_id: evId, cart: [], disc: null, hold: null };
          s.put({ k: 'held', v: held }); s.put({ k: 'cart', v: cart }); s.put({ k: 'carts', v: carts }); if (rd) s.put({ k: 'round', v: rd }); else s.delete('round');
          s.put({ k: 'st', v: { dev: name, rev: d.rev || 0, base: srv } });
          out = { evId: evId, cart: cart, carts: carts, rd: rd, moved: !!base && !isMe, changed: !same(cart.cart, S.cart) };
        }
      }).then(function () {
        S.rd = out.rd; cartsLoad(out.carts);
        if (out.changed && S.pack && out.cart.event_id === S.eventId && !S.busy && !S.paying) {
          S.cart = out.cart.cart || []; S.disc = out.cart.disc || null; S.hold = out.cart.hold || null;
        }
        return loadHeld();
      }).then(function () { if (S.view === 'sell') { render(); afterRenderSell(); } return out; });
    });
  }

  /** ชื่อเครื่องนี้ถูกเปิดใช้ที่อื่นแล้ว → หยุดขายที่นี่ (กำลังบันทึกบิลหรือพิมพ์ใบอยู่ ให้จบก่อน) */
  function taken() {
    if (S.taken) return;
    S.taken = nowStr(); kvSet('taken', S.taken); clearTimeout(stT);
    if (S.paying || S.busy || TAKEN_OFF.indexOf(S.view) < 0) return;
    if (popupOpen()) Swal.close();
    go('taken');
  }
  function viewTaken() {
    return topBar('POS', S.device, '') + '<div class="page" style="max-width:620px"><section class="card center tk"><h2>' + esc(S.device) + ' ย้ายไปเปิดที่อื่นแล้ว</h2>' +
      '<p>หน้านี้หยุดขายไว้ตั้งแต่ ' + hhmm(S.taken) + ' เพื่อไม่ให้คิวซ้ำกัน</p>' +
      (S.pending ? '<div class="note">ยังส่งเข้า ERP ไม่ครบ เหลือ ' + S.pending + ' รายการ · อย่าลบข้อมูลเว็บ มีเน็ตแล้วระบบส่งเอง</div>' : '<div class="note ok">บิลในเครื่องนี้ส่งเข้า ERP ครบแล้ว</div>') +
      '<button class="btn xl pri block" data-act="devBack">กลับมาขายที่นี่</button><button class="btn lg block" data-act="devList">เลือกเครื่องอื่น</button></section></div>';
  }

  function devAuth(o) { o.date = today(); if (S.ticket) o.ticket = S.ticket; return o; }
  function devFail(e) { S.busy = false; toast(e.message, true); if (e.pin) { S.ticket = ''; go('login'); } else render(); }
  function devCall(path, body) {
    return api('POST', '/device/' + path, devAuth(body)).then(function (r) {
      if (r.ok) return r.data;
      var e = new Error(r.error || 'เชื่อม ERP ไม่ได้'); e.pin = r.status === 401; e.code = r.code; throw e;
    });
  }
  function devList() { return devCall('list', {}).then(function (d) { S.devs = d.devices; }); }
  /** ใส่ PIN ผ่านแล้ว: ข้อมูลเดิมยังอยู่ครบและไม่มีที่อื่นใช้ → ขายต่อเลย ไม่ต้องเลือก */
  function devAfterPin() {
    return kvGet('st').then(function (st) {
      var me = S.devs.filter(function (d) { return d.name === S.device; })[0];
      if (me && st && st.dev === me.name && st.rev === me.rev && !me.live && !S.taken) return devClaim(me.name, false, 0);
      go('dev');
    }).catch(devFail);
  }
  function devWhen(d) { return !d.last_at ? '' : d.last_at.slice(0, 10) === today() ? 'วันนี้ ' + hhmm(d.last_at) : thDate(d.last_at) + ' ' + hhmm(d.last_at); }
  function viewDev() {
    return topBar('เลือกเครื่องที่จะใช้', 'POS ออกงาน · แกะดำ', S.taken ? '<button class="btn bk" data-act="go" data-v="taken">' + ICON.back + ' กลับ</button>' : '') + '<div class="page"><div class="dvl">' +
      S.devs.map(function (d, i) {
        var me = d.name === S.device, on = me || (!S.devs.some(function (x) { return x.name === S.device; }) && !i && d.q > 0 && !d.live);
        return '<section class="ev dv' + (on ? ' on' : '') + '"><span class="ev-m"><span class="t">' + esc(d.name) + '</span><span class="dl">' + (d.last_at ? 'ขายล่าสุด <b>' + esc(devWhen(d)) + '</b>' : 'ยังไม่เคยขาย') + '</span>' +
          '<span class="dl">' + (d.q ? 'คิวล่าสุด <b>' + (+d.q) + '</b>' : 'รอบนี้ยังไม่มีบิล') + '</span>' + (d.event ? '<span class="dl">' + esc(d.event) + '</span>' : '') + '</span>' +
          (d.live ? '<span class="pill live">เปิดใช้อยู่ที่อื่น</span>' : '') +
          '<button class="btn lg ' + (d.q && !d.live ? 'pri' : 'out') + '" data-act="devPick" data-i="' + i + '">' + (d.live ? 'ย้ายมาที่นี่' : d.q ? 'ขายต่อ' : 'ใช้เครื่องนี้') + '</button></section>';
      }).join('') + (S.devs.length ? '' : '<div class="empty">ยังไม่มีเครื่องในระบบ</div>') + '</div><button class="btn lg block" data-act="devAdd">+ เพิ่มเครื่องใหม่</button></div>';
  }
  /** เช็กเลขคิวก่อนขายต่อ · แก้ได้เฉพาะให้มากขึ้น (มีบิลที่ยังไม่ได้ส่งเข้า ERP) */
  function devPick(d) {
    if (!d || S.busy) return;
    kvMany(['st', 'device', 'round']).then(function (v) {
      var mine = (v.st ? v.st.dev : v.device) === d.name && rdOn(v.round) && !(d.rc && d.rs >= rdStart(v.round)), next = Math.max(+d.q || 0, mine ? v.round.n : 0) + 1;
      function row(k, t) { return '<tr><td>' + k + '</td><td class="n">' + t + '</td></tr>'; }
      return SW.fire({
        title: (next > 1 ? 'ขายต่อจาก ' : 'ใช้เครื่อง ') + esc(d.name), width: 520, showCancelButton: true, confirmButtonText: next > 1 ? 'ขายต่อ' : 'ใช้เครื่องนี้', cancelButtonText: 'กลับ', reverseButtons: true,
        html: '<div class="rs-q"><span>คิวถัดไป</span><b>' + next + '</b><button type="button" class="btn sm" id="qEdit">แก้เลขคิว</button></div><table class="t rs">' +
          (d.event ? row('งาน', esc(d.event)) : '') + row('บิลรอบนี้', (+d.bills) + ' บิล') + row('บิลพัก', (+d.held) + ' บิล') + row('รายการที่กดค้างไว้', (+d.cart) + ' รายการ') + '</table>',
        didOpen: function (el) {
          el.querySelector('#qEdit').addEventListener('click', function () {
            el.querySelector('.rs-q').innerHTML = '<span>คิวถัดไป</span><input id="qNew" type="number" inputmode="numeric" min="' + next + '" max="9999" value="' + next + '" aria-label="คิวถัดไป">';
            el.querySelector('#qNew').focus();
          });
        },
        preConfirm: function () {
          var i = document.getElementById('qNew'), n = i ? parseInt(i.value, 10) : next;
          if (!(n >= next && n <= 9999)) { Swal.showValidationMessage('คิวถัดไปต้องไม่น้อยกว่า ' + next); return false; }
          return { n: n > next ? n : 0 };
        }
      }).then(function (r) { if (r.isConfirmed) return devClaim(d.name, false, r.value.n); });
    }).catch(devFail);
  }
  function devAdd() {
    if (S.busy) return;
    SW.fire({
      title: 'เพิ่มเครื่องใหม่', width: 520, showCancelButton: true, confirmButtonText: 'เพิ่มเครื่อง', cancelButtonText: 'กลับ', reverseButtons: true,
      html: '<label class="field" style="text-align:left"><span>ชื่อเครื่อง</span><input id="devName" maxlength="40" placeholder="เช่น iPOS-02" autocomplete="off"></label><div class="note bad" id="devDup" style="margin-top:10px;text-align:left" hidden></div>',
      didOpen: function (el) {
        var i = el.querySelector('#devName'), box = el.querySelector('#devDup');
        i.addEventListener('input', function () {
          var n = devName(i.value), f = S.devs.filter(function (d) { return d.name.toLowerCase() === n.toLowerCase(); })[0];
          box.hidden = !f; box.innerHTML = f ? '<b>มีชื่อ ' + esc(f.name) + ' แล้ว</b><br>ถ้าเป็นเครื่องเดิม กด "กลับ" แล้วเลือกจากรายการ' : '';
          SW.getConfirmButton().disabled = !!f || !n;
        });
        SW.getConfirmButton().disabled = true; i.focus();
      },
      preConfirm: function () { return devName(document.getElementById('devName').value) || false; }
    }).then(function (r) { if (r.isConfirmed) return devClaim(r.value, true, 0); }).catch(devFail);
  }
  function devName(v) { return v.replace(/\s+/g, ' ').trim(); }
  function devClaim(name, isNew, next) {
    var date = today(), m = null;
    S.busy = true; toast('กำลังเตรียมข้อมูลของ ' + name + '…');
    clearTimeout(stT);
    return devCall('claim', { name: name, 'new': isNew ? 1 : 0 }).then(function (d) {
      return stMerge(d.device_name, d, date).then(function (m) {
        if (d.token) S.token = d.token;
        S.device = d.device_name; S.needPin = false; S.ticket = ''; S.taken = ''; stOff = false;
        if (m.moved) S.since = m.rd ? m.rd.d : date;
        return Promise.all([kvSet('token', S.token), kvSet('device', S.device), kvSet('taken', ''), kvSet('since', S.since), next ? rdEdit(function (r) { r = rdFor(r, nowStr()); r.n = Math.max(r.n, next - 1); r.u = Date.now(); return r; }) : null, restoreBills(d.bills)]).then(function () { return m; });
      });
    }).then(function (x) {
      m = x;
      kvGet('printer').then(function (p) { if (p) prPush(); else prRestore(); });
      return countPending().then(loadEvents).then(function () {
        if (S.pending) sync(false);
        if (!m.evId || !S.events.some(function (e) { return e.id === m.evId; })) return false;
        return loadPack(m.evId, true).catch(function () { return loadPack(m.evId, false); }).then(function () {
          S.cart = []; S.disc = null; S.hold = null;
          return cartBoot(m.evId, m.cart);
        }).then(function () { return true; }, function (e) { toast(e.message, true); return false; });
      });
    }).then(function (ok) {
      S.busy = false; S.cat = 'ALL'; stPush(1);
      if (!ok) {   // งานเดิมปิดไปแล้ว หรือโหลดเมนูไม่ได้ → เลือกงานเอง · รายการที่กดค้างเก็บไว้กับงานเดิม
        S.cart = (m.cart && m.cart.cart) || []; S.disc = (m.cart && m.cart.disc) || null; S.hold = (m.cart && m.cart.hold) || null;
        return cartKeep(m.evId).then(function () { S.pack = null; S.eventId = 0; S.cart = []; S.disc = null; S.hold = null; go('events'); });
      }
      go(isNew ? 'open' : 'sell'); afterRenderSell();
      if (S.taken) go('taken');
    }).catch(function (e) {
      if (e.code === 'NAME_TAKEN') return devList().then(function () { devFail(e); }, devFail);
      devFail(e);
    });
  }
  /** บิลของวันนี้ที่ ERP มี แต่เครื่องนี้ไม่มี → เก็บลงเครื่อง ให้หน้าสรุปยอดและปิดยอดตรงกัน */
  function restoreBills(list) {
    return tx('bills', 'readwrite', function (s) {
      (list || []).forEach(function (b) {
        if (!UUID.test(b.uuid)) return;
        b.queue_no = +b.queue_no || 0; b.synced = 1; b.rd = rdNo(S.rd, b);
        var g = s.get(b.uuid);
        g.onsuccess = function () {
          var o = g.result;
          if (!o) s.put(b);
          else if (b.status === 'VOID' && o.status !== 'VOID') { o.status = 'VOID'; o.void_reason = b.void_reason; o.voided_at = b.voided_at; s.put(o); }
        };
      });
    });
  }

  // ---------- เลือกงาน
  function viewEvents() {
    // เรียงตามวันเริ่มงาน (งานที่เริ่มก่อนอยู่บน)
    var cur = S.pack ? S.pack.event : null;
    function card(e, mine) {
      var sc = { ACTIVE: 'live', PLANNED: 'blue' }[e.status] || 'warn';
      var st = { ACTIVE: 'กำลังขาย', PLANNED: 'วางแผน', DRAFT: 'ร่าง', PAUSED: 'พักงาน', CLOSING: 'กำลังปิดงาน' }[e.status] || e.status;
      var hn = heldHere(e.id).length, left = mine ? S.cart.length : S.carts[e.id];
      return '<section class="ev' + (mine ? ' on' : '') + '"><span class="ev-m"><span class="t">' + esc(e.name) + '</span><span class="d">' + ICON.cal + thDate(e.start_date) + ' – ' + thDate(e.end_date) + '</span><span class="l' + (e.location ? '' : ' no') + '">' + ICON.pin + (e.location ? esc(e.location) : 'ยังไม่ได้ระบุสถานที่') + '</span></span>' +
        '<span class="ev-s"><span class="pill ' + sc + '">' + esc(st) + '</span>' + (left ? '<span class="pill warn">มีรายการค้างยังไม่จ่าย</span>' : '') + (hn ? '<span class="pill warn">บิลพัก ' + hn + ' ใบ</span>' : '') + '<span class="c">' + esc(e.code) + '</span></span>' +
        '<span class="ev-b">' + (mine ? '<button class="btn pri" data-act="go" data-v="sell">กลับไปขายต่อ</button>'
          : (cur ? '<button class="btn out" data-act="look" data-id="' + e.id + '">' + ICON.eye + 'ดูยอด</button>' : '') + '<button class="btn' + (cur ? '' : ' pri') + '" data-act="pickEvent" data-id="' + e.id + '">' + (cur ? 'ย้ายมาขาย' : 'เลือกงานนี้') + '</button>') + '</span></section>';
    }
    // เรียงตามวันเริ่มงาน (งานที่เริ่มก่อนอยู่บน) · งานที่เครื่องนี้ขายอยู่แยกไว้บนสุด
    var list = S.events.filter(function (e) { return !cur || e.id !== cur.id; }).sort(function (a, b) { return String(a.start_date || '9').localeCompare(String(b.start_date || '9')) || a.id - b.id; }).map(function (e) { return card(e, false); }).join('');
    return topBar('เลือกงาน', 'งานที่ยังไม่ปิดจาก ERP', cur ? '<button class="btn bk" data-act="go" data-v="sell">' + ICON.back + ' กลับหน้าขาย</button>' : '') +
      '<div class="page">' + (cur ? '<div class="evh">งานที่เครื่องนี้ขายอยู่</div>' + card(S.events.filter(function (e) { return e.id === cur.id; })[0] || cur, true) : '') +
      '<div class="row"><div class="grow evh">' + (cur ? 'งานอื่น' : 'แตะงานที่จะขาย') + '</div><button class="btn" data-act="reloadEvents">โหลดรายชื่องานใหม่</button></div>' +
      '<div class="list">' + (list || '<div class="empty">ไม่มีงาน' + (cur ? 'อื่น' : '') + 'ที่ยังไม่ปิด (หรือยังไม่มีเน็ต)</div>') + '</div></div>';
  }

  // ---------- เปิดร้าน
  function viewOpen() {
    var p = S.pack, e = p.event;
    var ch = p.channels.map(function (c) { return c.name; }).join(', ');
    var noPP = p.channels.some(function (c) { return c.kind === 'PROMPTPAY'; }) && ppMode(p.promptpay) === 'NONE';
    var at = p.loaded_at || p.generated_at;   // เวลาที่เครื่องนี้โหลด (เมนูที่โหลดก่อนรุ่นนี้ไม่มี ใช้เวลาที่ ERP สร้างชุดข้อมูล)
    function row(k, v, sub, c) { return '<tr><td>' + k + '</td><td class="' + c + '"><b>' + esc(v) + '</b>' + (sub ? '<small>' + esc(sub) + '</small>' : '') + '</td></tr>'; }
    return topBar(e.name, e.code + ' · ' + thDate(e.start_date) + ' – ' + thDate(e.end_date), '<button class="btn bk" data-act="go" data-v="events">' + ICON.menu + ' เปลี่ยนงาน</button>') +
      '<div class="page">' + updateBanner() + rangeNote(sday()) + (heldHere().length ? '<div class="note row wrap"><span class="grow">มีบิลพักรอรับเงิน <b>' + heldHere().length + ' ใบ · ' + money(heldSum(heldHere())) + ' บาท</b></span><button class="btn" data-act="go" data-v="held">ดูบิลพัก</button></div>' : '') + '<div class="cols"><div class="card"><h2 style="font-size:20px;margin-bottom:10px">เตรียมเปิดร้าน</h2>' +
      '<table class="t rd">' +
      row('เมนูที่เปิดขาย', p.menus.length + ' เมนู', p.categories.length + ' หมวด', p.menus.length ? 'c-blue' : 'c-warn') +
      row('ท็อปปิ้ง', p.topping_groups.reduce(function (s, g) { return s + g.toppings.length; }, 0) + ' รายการ', '', 'c-blue') +
      row('โปรโมชั่นของงานนี้', p.promotions.length + ' โปร', '', p.promotions.length ? 'c-red' : 'c-off') +
      row('ช่องทางชำระ', ch || 'ยังไม่ได้เลือก', '', ch ? 'c-green' : 'c-warn') +
      (ppMode(p.promptpay) === 'NUMBER' ? row('PromptPay', 'เลข ' + p.promptpay.id, p.promptpay.name + ' · QR มียอดในตัว', 'c-green')
        : ppMode(p.promptpay) === 'IMAGE' ? row('PromptPay', 'รูป QR ของร้าน', 'ลูกค้าพิมพ์ยอดเอง', 'c-green') : row('PromptPay', 'ยังไม่ได้ตั้ง', '', 'c-warn')) +
      row('เครื่องนี้โหลดล่าสุด', thDate(at) || 'ยังไม่มีข้อมูล', at ? hhmm(at) + ' น.' : '', 'c-gold') + '</table></div>' +
      '<div class="card" style="display:flex;flex-direction:column;gap:12px">' +
      (noPP ? '<div class="note">ยังไม่ได้ตั้งเลขพร้อมเพย์หรือรูป QR ใน ERP — ปุ่ม PromptPay จะแสดง QR ไม่ได้</div>' : '') +
      '<div class="note">เมนูและราคาเก็บไว้ในเครื่องแล้ว ขายต่อได้แม้เน็ตหลุด · ถ้าเจ้าของร้านแก้ราคาใน ERP ให้กด "โหลดข้อมูลจากส่วนกลาง" ตอนมีเน็ตก่อนเปิดร้าน</div>' +
      loadBtn('btn', DV_ICON.reload, 'โหลดข้อมูลจากส่วนกลาง', 'กำลังโหลดข้อมูลจากส่วนกลาง…') +
      '<button class="btn pri xl" data-act="go" data-v="sell">เปิดร้าน · เริ่มขาย</button></div></div></div>';
  }

  // ---------- หน้าขาย
  function viewSell() {
    var p = S.pack, t = totals();
    var cats = '<button class="chip' + (S.cat === 'ALL' ? ' on' : '') + '" data-act="cat" data-id="ALL">ทั้งหมด</button>' +
      p.categories.slice().sort(function (a, b) { return (a.sort - b.sort) || a.name.localeCompare(b.name, 'th'); }).map(function (c) {
        return '<button class="chip' + (String(S.cat) === String(c.id) ? ' on' : '') + '" data-act="cat" data-id="' + c.id + '">' + esc(c.name) + '</button>';
      }).join('');
    // มีรูปเมนูอย่างน้อย 1 รายการ → การ์ดแบบมีรูปทั้งหมด (เมนูที่ไม่มีรูปแสดงตัวอักษรแรกแทน ให้การ์ดเท่ากัน)
    var inBill = {}; S.cart.forEach(function (l) { inBill[l.menu_id] = 1; });   // เมนูที่อยู่ในบิลแล้ว → ขอบแดงเลือดหมู
    var withImg = p.menus.some(function (m) { return m.image; });
    var menus = p.menus.filter(function (m) { return S.cat === 'ALL' || String(m.category_id) === String(S.cat); })
      .sort(function (a, b) { return (a.sort - b.sort) || a.name.localeCompare(b.name, 'th'); })
      .map(function (m) {
        var pic = !withImg ? '' : '<span class="mimg">' + (m.image ? fitImg(m.image) : '<span class="ph">' + esc(Array.from(m.name)[0] || '') + '</span>') + '</span>';
        return '<button class="mcard' + (withImg ? ' has-img' : '') + (inBill[m.id] ? ' in' : '') + (soOff('m', m.id) ? ' so' : '') + '" data-act="add" data-id="' + m.id + '">' + pic + (soOff('m', m.id) ? '<span class="so-tag">หมดชั่วคราว</span>' : '') + '<span class="mbody"><span class="n">' + esc(m.name) + '</span><span class="p"><b>' + money(m.price) + '</b><span>' + (menuGroups(m).length ? 'มีท็อปปิ้ง' : '') + '</span></span></span></button>';
      }).join('');
    var lines = S.cart.map(function (l, i) {
      var m = S.menuById[l.menu_id], hasTop = menuGroups(m).length > 0;
      return '<div class="line">' + (m && m.image ? '<img class="lthumb" src="' + esc(m.image) + '" alt="">' : '<span class="lthumb ph">' + esc(Array.from(l.name)[0] || '') + '</span>') + '<div class="grow"><div class="nm">' + esc(l.name) + (soLine(l) ? ' <span class="so-lt">' + (soOff('m', l.menu_id) ? '' : esc(soLine(l)) + ' ') + 'หมด</span>' : '') + '</div><div class="tp">' + money(l.unit_price) +
        (l.toppings.length ? ' + ' + esc(l.toppings.map(function (x) { return x.name + (x.price ? ' ' + money(x.price) : ''); }).join(', ')) : '') + '</div>' +
        '<div class="lacts">' + (hasTop ? '<a href="#" data-act="editTop" data-i="' + i + '" class="small b">' + (l.toppings.length ? 'แก้ท็อปปิ้ง' : '+ ท็อปปิ้ง') + '</a>' : '') +
        (l.note ? '' : '<a href="#" data-act="note" data-i="' + i + '" class="small b addnote">+ หมายเหตุ</a>') + '</div></div>' +
        '<div class="qty"><button data-act="qty" data-i="' + i + '" data-d="-1" aria-label="ลด">−</button><span>' + l.qty + '</span><button data-act="qty" data-i="' + i + '" data-d="1" aria-label="เพิ่ม">+</button></div>' +
        '<div class="lt">' + money(lineUnit(l) * l.qty) + '</div>' +
        (l.note ? '<button class="lnote" data-act="note" data-i="' + i + '"><span class="ic">📝</span><span class="tx">' + esc(l.note) + '</span><span class="ed">แก้</span></button>' : '') + '</div>';
    }).join('');
    var promos = t.promos.map(function (d) { return '<div class="r promo"><span>' + esc(d.label) + '</span><span>−' + money(d.amount) + '</span></div>'; }).join('');
    var pay = p.channels.map(function (c) {
      return '<button class="btn ' + (c.kind === 'PROMPTPAY' ? 'pri' : 'out') + '" data-act="pay" data-id="' + c.id + '"' + (S.cart.length ? '' : ' disabled') + '>' + esc(c.name) + '</button>';
    }).join('');
    var hl = heldHere(), h = S.hold, soN = soCount();
    return topBar(p.event.name, p.event.code + ' · วันที่ ' + thDate(sday()) + (sday() !== today() ? ' (ยังไม่ปิดยอด)' : '') + (outOfRange(sday()) ? ' · ⚠ นอกช่วงวันงาน' : ''),
      '<div class="q-next"><div class="sub">คิวถัดไป</div><b id="qn">…</b></div><button class="btn bk sum" data-act="go" data-v="day" aria-label="สรุปยอดขาย" title="สรุปยอดขาย">' + ICON.chart + '<span class="lb">สรุปยอดขาย</span></button>') +
      '<div class="sell"><main class="menu-side"><div class="catrow"><div class="cats">' + cats + '</div><button class="so-btn' + (soN ? ' has' : '') + '" data-act="soldout">' + SO_ICON + '<span>สินค้าหมด</span>' + (soN ? '<b>' + soN + '</b>' : '') + '</button></div><div class="grid">' + (menus || '<div class="empty">ไม่มีเมนูในหมวดนี้</div>') + '</div></main>' +
      '<aside class="cart"><div class="cart-head"><h2>' + (h ? 'บิลพัก คิว ' + h.queue_no : 'บิลปัจจุบัน') + '</h2><div class="row"><button class="btn hold-b" data-act="hold"' + (S.cart.length ? '' : ' disabled') + '>' + (h ? 'พักต่อ' : 'พักบิล') + '</button>' +
      (h ? '<button class="btn danger" data-act="holdCancel" data-u="' + h.uuid + '">ยกเลิก</button>' : '<button class="btn danger" data-act="clear"' + (S.cart.length ? '' : ' disabled') + '>ล้างบิล</button>') + '</div></div>' +
      (h ? '<div class="hold-on">กำลังเปิดบิลพัก' + (h.name ? ' · <b>' + esc(h.name) + '</b>' : '') + '</div>' : '') +
      (hl.length ? '<button class="hold-strip" data-act="go" data-v="held"><span>บิลพัก รอรับเงิน <b>' + hl.length + ' ใบ</b></span><span>' + money(heldSum(hl)) + ' ›</span></button>' : '') +
      '<div class="lines">' + (lines || '<div class="empty">แตะเมนูเพื่อเพิ่มลงบิล</div>') + '</div>' +
      '<div class="foot"><div class="r"><span class="muted">รวมรายการ</span><span>' + money(t.sub) + '</span></div>' + promos +
      '<div class="r" style="align-items:center"><button class="btn" style="height:40px;border-style:dashed" data-act="disc"' + (S.cart.length ? '' : ' disabled') + '>' +
      (t.billAmt > 0 ? esc(t.billLabel) : '+ ส่วนลดท้ายบิล') + '</button><span class="promo">' + (t.billAmt > 0 ? '−' + money(t.billAmt) : '') + '</span></div>' +
      '<div class="grand"><span class="b">ยอดชำระ</span><b>' + money(t.total) + '</b></div><div class="paybtns">' + (pay || '<div class="small muted">ยังไม่ได้เลือกช่องทางชำระใน ERP (ตั้งค่า POS)</div>') + '</div></div></aside></div>';
  }
  function afterRenderSell() { nextQueue().then(function (q) { var el = document.getElementById('qn'); if (el) el.textContent = q; }); rdRemind(); }

  // ---------- สินค้าหมดชั่วคราว (28/12/2026 Sun) — พนักงานปิด/เปิดขายเมนูและท็อปปิ้งเอง ปิดค้างจนกว่าจะเปิด
  // S.so = { 'm:12' | 't:5': { o: 1 หมด/0 ขาย, t: เวลาที่กด (ms), d: 1 = ยังไม่ได้ส่งเข้า ERP } } ต่องาน เก็บใน kv 'so:<งาน>'
  // มีเน็ต: ใช้ร่วมกันทุกเครื่องของงาน (GET/POST /api/pos/soldout) คนกดหลังสุดชนะ · ไม่มีเน็ต: มีผลเฉพาะเครื่องนี้ก่อน ต่อเน็ตแล้วส่งเอง
  var soTab = 'm', soBusy = false, soAgain = false, soLast = 0, SO_MS = 20000;
  var SO_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M5.8 5.8l12.4 12.4"/></svg>';
  function soOff(k, id) { var x = S.so[k + ':' + id]; return !!(x && x.o); }
  function soAt(k, id) { var d = new Date(S.so[k + ':' + id].t), h = pad(d.getHours()) + ':' + pad(d.getMinutes()), ymd = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); return (ymd === today() ? '' : thDate(ymd) + ' ') + h; }
  function soCount(k) {   // นับเฉพาะที่มีขายในงานนี้
    var n = 0;
    if (k !== 't') S.pack.menus.forEach(function (m) { if (soOff('m', m.id)) n++; });
    if (k !== 'm') S.pack.topping_groups.forEach(function (g) { g.toppings.forEach(function (t) { if (soOff('t', t.id)) n++; }); });
    return n;
  }
  /** รายการในบิลใช้ของที่หมดอยู่ไหม → ชื่อของที่หมด ('' = ไม่มี) */
  function soLine(l) {
    if (soOff('m', l.menu_id)) return l.name;
    var t = l.toppings.filter(function (x) { return soOff('t', x.id); })[0];
    return t ? t.name : '';
  }
  function soLoad(evId) { S.so = {}; return kvGet('so:' + evId).then(function (v) { S.so = v || {}; soLast = 0; soSync(); }); }
  function soSave() { return kvSet('so:' + S.eventId, S.so); }
  function soSet(k, id, off) {
    var was = S.so[k + ':' + id];
    S.so[k + ':' + id] = { o: off ? 1 : 0, t: Math.max(Date.now(), was ? was.t + 1 : 0), d: 1 };   // นาฬิกาเครื่องนี้ช้ากว่าเครื่องอื่น ก็ยังกดทับได้
    soSave(); soShow(); soSync();
  }
  /** วาดใหม่โดยไม่เลื่อนจอ (อาจมาจากเครื่องอื่นกดระหว่างที่กำลังขาย) */
  function soShow() {
    var box = document.getElementById('so-b');
    if (box) { var li = box.querySelector('.so-list'), y = li ? li.scrollTop : 0; box.innerHTML = soBody(); box.querySelector('.so-list').scrollTop = y; }
    if (S.view !== 'sell' || S.paying) return;
    var keep = ['.cats', '.grid', '.menu-side', '.lines', '.cart'].map(function (q) { var e = app.querySelector(q); return [q, e ? e.scrollTop : 0, e ? e.scrollLeft : 0]; }), wy = window.scrollY;
    render();
    keep.forEach(function (x) { var e = app.querySelector(x[0]); if (e) { e.scrollTop = x[1]; e.scrollLeft = x[2]; } });
    window.scrollTo(0, wy);
  }
  /** ส่งที่กดค้างไว้ + รับสถานะล่าสุดของงาน — ทีละคำขอ คำตอบเก่าจึงไม่ทับของใหม่ */
  function soSync() {
    if (!S.eventId || !S.token) return;
    if (soBusy) { soAgain = true; return; }
    soBusy = true; soLast = Date.now();
    var ev = S.eventId, send = [];
    for (var k in S.so) if (S.so[k].d) send.push({ k: k, o: S.so[k].o, t: S.so[k].t });
    (send.length ? api('POST', '/soldout', { event_id: ev, items: send }) : api('GET', '/soldout?event_id=' + ev)).then(function (r) {
      if (!r.ok || !r.data || ev !== S.eventId) return;
      send.forEach(function (x) { var c = S.so[x.k]; if (c && c.t === x.t && c.o === x.o) delete c.d; });
      var srv = r.data.items || {}, out = {}, i;
      for (i in srv) out[i] = { o: srv[i].o, t: srv[i].t };
      for (i in S.so) if (S.so[i].d) out[i] = S.so[i];   // กดระหว่างรอคำตอบ
      if (soSig(out) === soSig(S.so)) { S.so = out; if (send.length) soSave(); return; }
      S.so = out; soSave(); soShow();
    }).catch(function () {}).then(function () { soBusy = false; if (soAgain) { soAgain = false; soSync(); } });
  }
  function soSig(v) { return Object.keys(v).filter(function (k) { return v[k].o; }).sort().map(function (k) { return k + v[k].t; }).join(); }
  setInterval(function () {   // ออฟไลน์: ลองห่างขึ้น
    if (S.view === 'sell' && !document.hidden && Date.now() - soLast >= (S.online === false ? 120000 : SO_MS)) soSync();
  }, 5000);
  window.addEventListener('online', function () { soSync(); });
  function soBody() {
    function row(k, x) {
      var off = soOff(k, x.id);
      return '<button type="button" class="so-row' + (off ? ' off' : '') + '" role="switch" aria-checked="' + !off + '" data-so="tog" data-k="' + k + '" data-id="' + x.id + '"><span class="so-n"><b>' + esc(x.name) + '</b><small>' + (off ? 'หมดชั่วคราว · ปิดเมื่อ ' + soAt(k, x.id) : 'ขายอยู่') + '</small></span><i class="so-sw"></i></button>';
    }
    function by(a, b) { return (a.sort - b.sort) || a.name.localeCompare(b.name, 'th'); }
    var gs = soTab === 'm' ? S.pack.categories.slice().sort(by).map(function (c) { return { name: c.name, l: S.pack.menus.filter(function (m) { return m.category_id === c.id; }).sort(by) }; })
      : S.pack.topping_groups.map(function (g) { return { name: g.name, l: g.toppings }; });
    function tab(k, t) { var n = soCount(k); return '<button type="button" class="' + (soTab === k ? 'on' : '') + '" data-so="tab" data-k="' + k + '">' + t + (n ? ' <em>หมด ' + n + '</em>' : '') + '</button>'; }
    return (S.pack.topping_groups.some(function (g) { return g.toppings.length; }) ? '<div class="so-tabs">' + tab('m', 'เมนู') + tab('t', 'ท็อปปิ้ง') + '</div>' : '') +
      '<div class="so-list">' + gs.filter(function (g) { return g.l.length; }).map(function (g) { return '<div class="tp-gh">' + esc(g.name) + '</div><div class="so-g">' + g.l.map(function (x) { return row(soTab, x); }).join('') + '</div>'; }).join('') + '</div>';
  }
  function soPopup() {
    soTab = 'm'; soSync();
    SW.fire({
      title: 'ปิดขายชั่วคราว', html: '<div id="so-b">' + soBody() + '</div>', width: 760, confirmButtonText: 'เสร็จ',
      didOpen: function (popup) {
        popup.addEventListener('click', function (e) {
          var b = e.target.closest('[data-so]'); if (!b) return;
          if (b.dataset.so === 'tab') { soTab = b.dataset.k; document.getElementById('so-b').innerHTML = soBody(); return; }
          soSet(b.dataset.k, b.dataset.id, !soOff(b.dataset.k, b.dataset.id));
        });
      }
    });
  }
  function soAsk(m) {
    SW.fire({ title: esc(m.name) + ' หมดชั่วคราว', html: '<div class="center">ปิดขายเมื่อ ' + soAt('m', m.id) + '<br>ถ้ามีของแล้ว กดเปิดขายได้เลย</div>', width: 460, showCancelButton: true, confirmButtonText: 'เปิดขาย', cancelButtonText: 'ปิดหน้าต่าง' })
      .then(function (r) { if (r.isConfirmed) { soSet('m', m.id, false); toast('เปิดขาย ' + m.name + ' แล้ว'); } });
  }

  function addMenu(id) {
    var m = S.menuById[id]; if (!m) return;
    if (soOff('m', id)) { soAsk(m); return; }
    if (menuGroups(m).length) { toppingPopup(id, {}, 1, -1); return; }
    addLine(m, [], 1);
  }
  /** เลือกท็อปปิ้ง (SweetAlert2) — editIdx >= 0 = แก้รายการเดิมในบิล */
  function toppingPopup(menuId, sel, qty, editIdx) {
    var m = S.menuById[menuId], gs = menuGroups(m), all = [];
    gs.forEach(function (g) { all = all.concat(g.toppings); });
    var st = { sel: Object.assign({}, sel), qty: qty };
    /** ของที่หมดที่เลือกไว้: รายการเดิมในบิลคงไว้ได้ แต่เพิ่มจำนวนหรือเลือกเพิ่มไม่ได้ */
    function soBad() {
      var more = editIdx < 0 || st.qty > qty;
      if (more && soOff('m', menuId)) return m.name;
      var t = all.filter(function (x) { return st.sel[x.id] && soOff('t', x.id) && (more || !sel[x.id]); })[0];
      return t ? t.name : '';
    }
    // เลือกได้ไม่เกินกี่อย่างต่อกลุ่ม (26/12/2026) — 0/ไม่มีค่า (ข้อมูลเก่าในเครื่อง) = ไม่จำกัด · จำกัด 1 = แตะอันใหม่แทนอันเดิม
    function maxOf(g) { return +g.max_select || 0; }
    function cnt(g) { return g.toppings.filter(function (t) { return st.sel[t.id]; }).length; }
    function limChip(g) { var x = maxOf(g), c = cnt(g); return x ? '<span class="tp-lim' + (c > x ? ' over' : c === x ? ' full' : '') + '">เลือกได้ ' + x + ' อย่าง · เลือกแล้ว ' + c + '</span>' : ''; }
    function pick(id) {
      if (st.sel[id]) { st.sel[id] = false; return; }
      if (soOff('t', id) && !sel[id]) { toast('ท็อปปิ้งนี้หมดชั่วคราว', true); return; }
      var g = gs.filter(function (x) { return x.toppings.some(function (t) { return t.id === +id; }); })[0], x = g ? maxOf(g) : 0;
      if (x === 1) g.toppings.forEach(function (t) { st.sel[t.id] = false; });
      else if (x && cnt(g) >= x) { toast(g.name + ' เลือกได้ไม่เกิน ' + x + ' อย่าง — เอาอันเดิมออกก่อน', true); return; }
      st.sel[id] = true;
    }
    function total() { var add = 0; all.forEach(function (t) { if (st.sel[t.id]) add += t.price; }); return { add: add, sum: r2((m.price + add) * st.qty) }; }
    function optBtn(t, full) {
      var so = soOff('t', t.id);
      return '<button type="button" class="opt' + (st.sel[t.id] ? ' on' : full && !so ? ' dim' : '') + (so ? ' so' : '') + '"' + (so && !st.sel[t.id] && !sel[t.id] ? ' disabled' : '') + ' data-tp="sel" data-id="' + t.id + '">' +
        (t.image ? '<img class="othumb" src="' + esc(t.image) + '" alt="">' : '<span class="othumb ph">' + esc(Array.from(t.name)[0] || '') + '</span>') + '<span class="otx"><span class="onm">' + esc(t.name) + '</span>' + (so ? '<b>หมดชั่วคราว</b>' : t.price ? '<b>+' + money(t.price) + '</b>' : '') + '</span></button>';
    }
    function draw() {
      var tt = total(), box = document.getElementById('tp-body');
      if (!box) return;
      box.innerHTML = '<div class="tp-sub">ราคา ' + money(m.price) + (gs.length === 1 ? ' · ' + esc(gs[0].name) + ' ' + limChip(gs[0]) : '') + (gs.some(maxOf) ? '' : ' (เลือกได้หลายอย่าง)') + '</div>' +
        gs.map(function (g) {
          var full = maxOf(g) > 1 && cnt(g) >= maxOf(g);
          return (gs.length > 1 ? '<div class="tp-gh">' + esc(g.name) + ' ' + limChip(g) + '</div>' : '') + '<div class="opts">' + g.toppings.map(function (t) { return optBtn(t, full); }).join('') + '</div>';
        }).join('') +
        '<div class="tp-qty"><span class="b">จำนวน</span><div class="qty"><button type="button" data-tp="qty" data-d="-1" aria-label="ลด">−</button><span>' + st.qty +
        '</span><button type="button" data-tp="qty" data-d="1" aria-label="เพิ่ม">+</button></div></div>' +
        '<div class="note ok">(' + money(m.price) + ' + ท็อปปิ้ง ' + money(tt.add) + ') × ' + st.qty + ' = ' + money(tt.sum) + '</div>';
      var b = Swal.getConfirmButton(); if (b) b.textContent = (editIdx >= 0 ? 'บันทึก' : 'ใส่บิล') + ' ' + money(tt.sum);
    }
    SW.fire({
      title: esc(m.name), html: (m.image ? fitImg(m.image, 'tp-img') : '') + '<div id="tp-body"></div>',
      width: 860, showCancelButton: true, confirmButtonText: 'ใส่บิล',
      didOpen: function (popup) {
        draw();
        popup.addEventListener('click', function (e) {
          var b = e.target.closest('[data-tp]'); if (!b) return;
          if (b.dataset.tp === 'sel') { pick(b.dataset.id); Swal.resetValidationMessage(); }
          else st.qty = Math.max(1, Math.min(99, st.qty + (+b.dataset.d)));
          draw();
        });
      },
      preConfirm: function () {   // รายการเดิมในบิลที่เลือกไว้ก่อนตั้งจำนวน อาจเกิน
        var ov = gs.filter(function (g) { return maxOf(g) && cnt(g) > maxOf(g); })[0];
        if (soBad()) { draw(); Swal.showValidationMessage(esc(soBad()) + ' หมดชั่วคราว'); return false; }
        if (ov) { Swal.showValidationMessage(esc(ov.name) + ' เลือกได้ไม่เกิน ' + maxOf(ov) + ' อย่าง'); return false; }
        return true;
      }
    }).then(function (r) {
      if (!r.isConfirmed) return;
      var tops = all.filter(function (t) { return st.sel[t.id]; }).map(function (t) { return { id: t.id, name: t.name, price: t.price }; });
      var keepNote = '';
      if (editIdx >= 0) { keepNote = (S.cart[editIdx] || {}).note || ''; S.cart.splice(editIdx, 1); }
      addLine(m, tops, st.qty, keepNote, editIdx);
    });
  }
  // ---------- หมายเหตุต่อรายการ (16/12/2026) เช่น "ผสมกัน มะพร้าว2 เผือก1" — ไม่มีผลกับราคา · จำ 8 ข้อความล่าสุดไว้กดซ้ำได้
  function recentNotes() { try { return JSON.parse(localStorage.getItem('gd_pos_notes') || '[]'); } catch (e) { return []; } }
  function rememberNote(n) {
    if (!n) return;
    var a = recentNotes().filter(function (x) { return x !== n; }); a.unshift(n);
    try { localStorage.setItem('gd_pos_notes', JSON.stringify(a.slice(0, 8))); } catch (e) {}
  }
  function notePopup(i) {
    var l = S.cart[i]; if (!l) return;
    var chips = recentNotes().map(function (n) { return '<button type="button" class="nchip" data-n="' + esc(n) + '">' + esc(n) + '</button>'; }).join('');
    SW.fire({
      title: 'หมายเหตุ · ' + esc(l.name) + (l.qty > 1 ? ' ×' + l.qty : ''), width: 600,
      html: '<textarea id="noteTxt" class="note-in" maxlength="100" rows="3" placeholder="เช่น ผสมกัน มะพร้าว2 เผือก1 · หวานน้อย · แยกถุง">' + esc(l.note || '') + '</textarea>' +
        '<div class="note-cnt"><span id="noteCnt">' + (l.note || '').length + '</span>/100</div>' +
        (chips ? '<div class="small muted" style="margin:8px 0 6px">ใช้บ่อย (แตะเพื่อใส่)</div><div class="nchips">' + chips + '</div>' : ''),
      showCancelButton: true, showDenyButton: !!l.note, denyButtonText: 'ลบหมายเหตุ', confirmButtonText: 'บันทึกหมายเหตุ',
      didOpen: function (popup) {
        var ta = document.getElementById('noteTxt');
        ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
        ta.addEventListener('input', function () { document.getElementById('noteCnt').textContent = ta.value.length; });
        popup.addEventListener('click', function (e) {
          var b = e.target.closest('.nchip'); if (!b) return;
          var v = ta.value.trim(), add = b.dataset.n;
          ta.value = (v ? v + ' ' : '') + add; ta.value = ta.value.slice(0, 100); ta.dispatchEvent(new Event('input')); ta.focus();
        });
      },
      preConfirm: function () { return document.getElementById('noteTxt').value.replace(/\s+/g, ' ').trim().slice(0, 100); }
    }).then(function (r) {
      var line = S.cart[i]; if (!line) return;
      if (r.isConfirmed) { line.note = r.value; rememberNote(r.value); }
      else if (r.isDenied) line.note = '';
      else return;
      saveCart(); render();
    });
  }
  function discountPopup() {
    var t = totals(), base = r2(t.sub - t.promoAmt), mode = S.disc ? S.disc.mode : 'AMOUNT';
    var reasons = (S.pack.discount_reasons || []).map(function (r) { return '<option' + (S.disc && S.disc.reason === r ? ' selected' : '') + '>' + esc(r) + '</option>'; }).join('');
    function draw() {
      document.querySelectorAll('[data-dm]').forEach(function (b) { b.classList.toggle('on', b.dataset.dm === mode); });
      var l = document.getElementById('discLbl'); if (l) l.textContent = mode === 'PERCENT' ? 'ลดกี่ %' : 'ลดกี่บาท';
    }
    SW.fire({
      title: 'ส่วนลดท้ายบิล', width: 560,
      html: '<div class="tp-sub">ยอดหลังโปรโมชั่น ' + money(base) + ' บาท</div>' +
        '<div class="row" style="justify-content:center;margin:10px 0"><button type="button" class="chip" data-dm="AMOUNT">ลดเป็นบาท</button><button type="button" class="chip" data-dm="PERCENT">ลดเป็น %</button></div>' +
        '<label class="field"><span class="small muted" id="discLbl"></span><input id="discVal" inputmode="decimal" value="' + esc(S.disc ? S.disc.value : '') + '"></label>' +
        '<label class="field" style="margin-top:10px"><span class="small muted">เหตุผล (จำเป็น)</span><select id="discReason">' + reasons + '</select></label>',
      showCancelButton: true, showDenyButton: !!S.disc, denyButtonText: 'ไม่ลด', confirmButtonText: 'ใช้ส่วนลด',
      didOpen: function (popup) {
        draw();
        popup.addEventListener('click', function (e) { var b = e.target.closest('[data-dm]'); if (b) { mode = b.dataset.dm; draw(); } });
      },
      preConfirm: function () {
        var val = parseFloat(String(document.getElementById('discVal').value || '').replace(/,/g, ''));
        var reason = document.getElementById('discReason').value || '';
        if (!(val > 0)) { Swal.showValidationMessage('กรอกจำนวนส่วนลด'); return false; }
        if (mode === 'PERCENT' && val > 100) { Swal.showValidationMessage('ส่วนลดเกิน 100%'); return false; }
        if (mode === 'AMOUNT' && val > base) { Swal.showValidationMessage('ส่วนลดมากกว่ายอด (' + money(base) + ' บาท)'); return false; }
        if (!reason) { Swal.showValidationMessage('เลือกเหตุผลของส่วนลด'); return false; }
        return { mode: mode, value: r2(val), reason: reason };
      }
    }).then(function (r) {
      if (r.isConfirmed) S.disc = r.value; else if (r.isDenied) S.disc = null; else return;
      saveCart(); render();
    });
  }
  function voidPopup(b) {
    SW.fire({
      icon: 'warning', title: 'ยกเลิกบิลคิว ' + b.queue_no + ' (' + money(b.total) + ' บาท)', width: 560,
      html: '<div class="note" style="text-align:left">บิลที่ยกเลิกไม่นับยอด และส่งการยกเลิกเข้า ERP (ถ้าวันนั้นยืนยันยอดไปแล้ว ERP จะแจ้งให้ผู้จัดการแก้)</div>' +
        '<label class="field" style="margin-top:10px"><span class="small muted">เหตุผล</span><select id="voidReason"><option>ลูกค้ายกเลิก</option><option>กดผิด/คีย์ผิด</option><option>ทำสินค้าไม่ได้/ของหมด</option><option>อื่นๆ</option></select></label>' +
        '<label class="field" style="margin-top:10px"><span class="small muted">รายละเอียดเพิ่มเติม</span><input id="voidNote" maxlength="120"></label>',
      showCancelButton: true, confirmButtonText: 'ยืนยันยกเลิกบิล', confirmButtonColor: '#C2410C', cancelButtonText: 'ไม่ยกเลิก',
      preConfirm: function () {
        var note = document.getElementById('voidNote').value.trim();
        return document.getElementById('voidReason').value + (note ? ': ' + note : '');
      }
    }).then(function (r) {
      if (!r.isConfirmed) return;
      var reasonV = r.value;
      getOne('bills', b.uuid).then(function (bill) {
        if (!bill || bill.status === 'VOID') return;
        bill.status = 'VOID'; bill.void_reason = reasonV; bill.voided_at = nowStr();
        return put('bills', bill).then(function () { return put('voids', { bill_uuid: b.uuid, reason: reasonV, voided_at: bill.voided_at, synced: 0 }); });
      }).then(countPending).then(loadDay).then(function () { render(); toast('ยกเลิกบิลแล้ว'); sync(false); });
    });
  }
  function lineKey(menuId, tops, note) { return menuId + ':' + tops.map(function (t) { return t.id; }).sort().join(',') + '|' + (note || ''); }
  function addLine(m, tops, qty, note, at) {
    note = note || '';
    var k = lineKey(m.id, tops, note), f = null;
    S.cart.forEach(function (l) { if (lineKey(l.menu_id, l.toppings, l.note) === k) f = l; });
    var nl = { menu_id: m.id, category_id: m.category_id, name: m.name, unit_price: m.price, toppings: tops, qty: qty, note: note };
    if (f) f.qty += qty; else if (at >= 0) S.cart.splice(at, 0, nl); else S.cart.push(nl);
    saveCart(); render();
  }

  // ---------- popup ทั้งหมดใช้ SweetAlert2 แล้ว (10/12/2026) — คงฟังก์ชันไว้ให้ render() เรียกได้
  function renderSheet() { sheetRoot.innerHTML = ''; }

  // ---------- จ่ายเงิน
  function discNotes(discounts) {
    if (!discounts.length) return '';
    return '<div class="disc-notes"><div class="b">ส่วนลดในบิลนี้</div>' + discounts.map(function (d) { return '<div><span>' + esc(d.label) + '</span><span>−' + money(d.amount) + ' บาท</span></div>'; }).join('') + '</div>';
  }
  // ---------- รับเงินสด (10/12/2026 ปรับให้ทอนง่าย): ยอดที่รับบ่อย · แป้นตัวเลข · เงินทอนตัวใหญ่ + แยกแบงก์/เหรียญ
  var NOTES = [1000, 500, 100, 50, 20], COINS = [10, 5, 2, 1];
  function changeParts(n) {
    var baht = Math.floor(n + 1e-9), out = [];
    NOTES.concat(COINS).forEach(function (v) { var c = Math.floor(baht / v); if (c) { out.push([v, c]); baht -= c * v; } });
    return { list: out, satang: Math.round((n - Math.floor(n + 1e-9)) * 100) };
  }
  // ---------- รับเงินสด (11/12/2026 ออกแบบใหม่เพื่อลดความผิดพลาด)
  // หลัก: ① รับเงิน → ② ตรวจยอด → ③ ยืนยัน · ปุ่มกรอกเงินเป็นสีกลาง (ไม่แย่งสายตา) · สีมีความหมาย: เขียว = ครบ/ทอนได้, เหลืองอำพัน = ยังขาด
  // เริ่มที่ 0 ทุกครั้ง (ไม่ใส่ยอดพอดีให้เอง กันกดยืนยันทั้งที่ยังไม่ได้รับเงิน) · ปุ่มยืนยันกดได้เมื่อเงินครบเท่านั้น
  function viewCash() {
    var t = totals(), recv = S.pay.recv, ok = recv >= t.total - 0.001 && recv > 0, change = r2(recv - t.total);
    var opts = [t.total];
    [20, 50, 100, 500, 1000].forEach(function (v) { var x = Math.ceil(t.total / v) * v; if (x > t.total && opts.indexOf(x) < 0) opts.push(x); });
    opts = opts.slice(0, 4);
    var quick = opts.map(function (v, i) { return '<button class="qk' + (i === 0 ? ' exact' : '') + (S.pay.mode === 'quick' && recv === v ? ' on' : '') + '" data-act="cashQuick" data-v="' + v + '">' + (i === 0 ? '<small>พอดี</small>' : '') + money(v) + '</button>'; }).join('');
    var keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'ล้าง', '0', '⌫'].map(function (k) { return '<button data-act="cashKey" data-k="' + k + '"' + (k === '⌫' ? ' aria-label="ลบ"' : k === 'ล้าง' ? ' class="kclr" aria-label="ล้างยอดเงิน"' : '') + '>' + k + '</button>'; }).join('');
    var how = S.pay.mode === 'quick' ? 'แตะยอด' : S.pay.mode === 'key' ? 'พิมพ์ยอด' : '';
    var step1 = !ok;
    return topBar('รับเงินสด', S.pack.event.name, '<button class="btn bk" data-act="go" data-v="sell">' + ICON.back + ' กลับไปแก้บิล</button>') +
      '<div class="pay cashpay v2"><section class="cash-left step' + (step1 ? ' active' : '') + '">' +
        '<div class="sh"><span class="no">1</span><b>รับเงินจากลูกค้า</b></div>' +
        '<div class="sub2"><span>แตะยอดที่รับมา</span></div><div class="quick">' + quick + '</div>' +
        '<div class="sub2"><span>หรือพิมพ์ยอด</span></div><div class="keypad">' + keys + '</div>' +
      '</section><aside class="cash-right">' +
        '<div class="sh"><span class="no">2</span><b>ตรวจยอด</b></div>' +
        '<div class="sumcard"><div class="r due"><span>ยอดชำระ</span><b>' + money(t.total) + '</b></div>' +
          '<div class="r recv' + (recv > 0 ? '' : ' empty') + '"><span>รับมา<small>' + esc(how) + '</small></span><b>' + money(recv) + '</b>' +
          '</div></div>' +
        (recv <= 0 ? '<div class="resbox wait"><div class="t">รอรับเงิน</div><div class="h">แตะหรือพิมพ์ยอดในขั้นที่ 1</div></div>'
          : ok ? '<div class="resbox ok"><div class="t">' + (change > 0 ? 'ทอนลูกค้า (บาท)' : 'รับพอดี ไม่ต้องทอน') + '</div><div class="v">' + money(change) + '</div></div>'
          : '<div class="resbox short"><div class="t">⚠ เงินยังไม่ครบ ขาดอีก (บาท)</div><div class="v">' + money(t.total - recv) + '</div></div>') +
        discNotes(t.discounts) + '<div class="grow"></div>' +
        '<div class="sh"><span class="no">3</span><b>ยืนยัน</b></div>' +
        '<button class="btn xl gobtn' + (ok ? ' ready' : '') + '" data-act="payOk"' + (ok ? '' : ' disabled') + '>' +
          (ok ? (change > 0 ? 'ทอนแล้ว · ยืนยัน' : 'ยืนยันรับเงิน') : 'รับเงินให้ครบก่อน') + '</button>' +
      '</aside></div>';
  }
  function viewQr() {
    var t = totals(), pp = S.pack.promptpay, mode = ppMode(pp);
    S.pay.qr = null;
    // ยังไม่ได้ตั้งเลข/รูป → บอกวิธีตั้ง แต่ยังรับเงินได้ (เช่น ลูกค้าโอนจากป้าย QR หน้าร้าน)
    if (mode === 'NONE') return viewOther('<div class="note">ยังไม่ได้ตั้งเลขพร้อมเพย์หรือรูป QR — เจ้าของร้านตั้งที่ ERP › อีเวนต์ › POS ออกงาน › ตั้งค่า แล้วกด "โหลดข้อมูลจากส่วนกลาง"</div>');
    if (mode === 'IMAGE') {
      // รูป QR ร้าน (Thai QR ของธนาคาร) ไม่มียอดในตัว — แสดงยอดตัวใหญ่ให้ลูกค้าพิมพ์เอง
      return '<div class="pay-qr"><div class="pp-brand"><span>PromptPay</span> สแกนแล้วพิมพ์ยอด</div>' +
        '<button class="qrimg" data-act="qrZoom" aria-label="ขยาย QR"><img src="' + esc(pp.image || '') + '" alt="QR ของร้าน"></button><div class="small muted">แตะรูปเพื่อขยาย</div>' +
        '<div class="amt-ask">ลูกค้ากรุณาพิมพ์ยอด</div><div class="big-amt">' + money(t.total) + ' <small>บาท</small></div>' + discNotes(t.discounts) +
        '<div class="grow"></div><div class="row" style="width:100%;max-width:760px"><button class="btn lg" style="width:200px" data-act="go" data-v="sell">กลับไปแก้บิล</button>' +
        '<button class="btn pri lg grow" data-act="payOk">เห็น SMS เงินเข้า ยอดตรงแล้ว · ยืนยันรับเงิน</button></div>' +
        '<div class="small muted">ปุ่มสำหรับพนักงาน — QR นี้ลูกค้าพิมพ์ยอดเอง ตรวจยอดใน SMS ให้ตรง ' + money(t.total) + ' บาท ก่อนกด</div></div>';
    }
    var svg = '';
    try {
      var text = promptPayPayload(pp.type, pp.id, t.total);
      svg = qrSvg(text);
      if (t.total > 0) S.pay.qr = { text: text, name: pp.name, id: maskPP(pp.id) };   // เก็บกับบิลตอนยืนยันรับเงิน = QR เดียวกับที่ลูกค้าเห็น
    } catch (e) { svg = '<div class="note">สร้าง QR ไม่ได้: ' + esc(e.message) + '</div>'; }
    return '<div class="pay-qr"><div class="pp-brand"><span>PromptPay</span> สแกนเพื่อจ่าย</div><div class="qrbox">' + svg + '</div>' +
      '<div class="big-amt">' + money(t.total) + ' <small>บาท</small></div><div class="muted" style="font-size:18px">' + esc(pp.name) + ' · พร้อมเพย์ ' + esc(maskPP(pp.id)) + '</div>' + discNotes(t.discounts) +
      '<div class="grow"></div><div class="row" style="width:100%;max-width:760px"><button class="btn lg" style="width:200px" data-act="go" data-v="sell">กลับไปแก้บิล</button>' +
      '<button class="btn pri lg grow" data-act="payOk">เห็น SMS เงินเข้าแล้ว · ยืนยันรับเงิน</button></div>' +
      '<div class="small muted">ปุ่มสำหรับพนักงาน — ตรวจยอดจาก SMS เงินเข้าก่อนกด</div></div>';
  }
  /** วิธี PromptPay ของแพ็ก: NUMBER / IMAGE / NONE (แพ็กเก่าไม่มี mode → ดูจากเลข) */
  function ppMode(pp) { return pp ? (pp.mode || (pp.id ? 'NUMBER' : 'NONE')) : 'NONE'; }
  function maskPP(id) { id = String(id); return id.length === 10 ? id.slice(0, 3) + '-xxx-' + id.slice(6) : id.slice(0, 1) + '-xxxx-xxxxx-' + id.slice(-3); }
  /** เปิด QR เดิมของบิลที่รับเงินแล้ว (หน้าสรุปยอดขาย › ปุ่ม QR) */
  function qrHistory(b) {
    return SW.fire({ title: 'QR ของคิว ' + b.queue_no, showConfirmButton: false, showCloseButton: true, customClass: { popup: 'gd-swal qrhist' },
      html: '<div class="qrbox">' + qrSvg(b.qr.text) + '</div><div class="big-amt">' + money(b.total) + ' <small>บาท</small></div>' +
        '<div class="muted">' + esc(b.qr.name) + ' · พร้อมเพย์ ' + esc(b.qr.id) + '<br>' + esc(thDate(b.sold_at)) + ' ' + hhmm(b.sold_at) + '</div>' +
        '<div class="note">บิลนี้กดยืนยันรับเงินแล้ว ถ้าลูกค้าสแกนจ่ายอีก เงินจะเข้าซ้ำ</div>' });
  }
  function viewOther(note) {
    var t = totals(), c = S.pay.channel;
    return topBar('รับชำระ: ' + c.name, S.pack.event.name, '<button class="btn bk" data-act="go" data-v="sell">' + ICON.back + ' กลับไปแก้บิล</button>') +
      '<div class="done"><div class="muted" style="font-size:22px">ยอดชำระ</div><div class="big-amt">' + money(t.total) + ' <small>บาท</small></div>' + discNotes(t.discounts) + (note || '') +
      '<button class="btn pri xl" style="min-width:360px;margin-top:16px" data-act="payOk">ได้รับเงินแล้ว · ยืนยัน</button></div>';
  }
  function viewDone() {
    var b = S.done, held = isHeld(b), pr = prKindsOf(b).length > 0, back = S.doneFrom === 'day' || S.doneFrom === 'held';
    var h = '<div class="done"><div style="font-size:22px;color:var(--' + (held ? 'orange' : 'teal') + ');font-weight:600">' + (held ? 'พักบิลแล้ว · ยังไม่จ่าย ' + money(b.total) + ' บาท' + (b.hold.name ? ' · ' + esc(b.hold.name) : '') : 'ชำระแล้ว ' + money(b.total) + ' บาท · ' + esc(b.channel_name) +
      (b.change ? ' · ทอน ' + money(b.change) + ' บาท' : '')) + '</div><div class="muted" style="font-size:28px">หมายเลขคิวของคุณ</div><div class="qnum">' + b.queue_no + '</div>' +
      (b.discounts.length ? discNotes(b.discounts) : '') +
      (b.items.some(function (i) { return i.note; }) ? '<div class="done-notes"><div class="b">หมายเหตุในบิลนี้</div>' + b.items.filter(function (i) { return i.note; }).map(function (i) {
        return '<div><b>' + esc(i.name) + ' ×' + i.qty + '</b> <span class="dnote">📝 ' + esc(i.note) + '</span></div>'; }).join('') + '</div>' : '') +
      '<div class="muted" style="font-size:18px">' + (held ? 'แจ้งเลขคิวนี้ตอนมารับและจ่ายเงินค่ะ' : 'กรุณารอเรียกคิว · ขอบคุณค่ะ') + '</div>' +
      (pr ? '' : '<button class="btn pri xl" style="min-width:320px;margin-top:18px" data-act="nextBill">บิลถัดไป</button>') + '</div>';
    if (!pr) return h;
    return '<div class="done-pr">' + h + '<aside>' + prPanel(b) + (back ? '<button class="btn xl" data-act="prBack">' + (S.doneFrom === 'held' ? 'กลับไปบิลพัก' : 'กลับไปหน้ายอดขาย') + '</button>' : '<button class="btn xl" data-act="nextBill">บิลถัดไป</button>') + '</aside></div>';
  }
  // ================================================================== พิมพ์ใบเสร็จ + ใบครัว (22/12/2026)
  // Safari บน iPad ต่อบลูทูธเองไม่ได้ → ส่งใบ (HTML) ให้แอป Star PassPRNT ผ่าน starpassprnt:// แล้วแอปเปิดหน้านี้กลับมาพร้อม ?passprnt_code=
  // ตั้งค่าต่อเครื่อง: kv 'printer' (ปิดไว้จนกว่าจะเปิดเอง) · งานที่กำลังพิมพ์: kv 'prjob' · สถานะพิมพ์: kv 'pr:วันที่' = { uuid: { r, k } }
  // สถานะไม่เก็บในตัวบิล เพราะ billPayload ส่งทุกฟิลด์ของบิลเข้า ERP และ sync() เขียนบิลทับ
  // Android (23/12/2026): PassPRNT หาเจอแต่ปริ้นเตอร์ Star → ยี่ห้ออื่นวาดใบเป็นภาพ ESC/POS แล้วส่งให้แอป RawBT (rawbt.ru) · แอปนี้ไม่ส่งผลกลับ
  var ANDROID = /Android/i.test(navigator.userAgent), STORE = ANDROID ? 'Play Store' : 'App Store';
  // iPad + ปริ้นเตอร์ยี่ห้ออื่น: เบราว์เซอร์ที่มี Web Bluetooth (เช่น Bluefy) → ส่งตรงเข้าปริ้นเตอร์ · Safari → แชร์ภาพใบให้แอปของปริ้นเตอร์ · ทั้งสองแบบต้องเปิดผ่าน https
  // S.pr.via: 0 = ยี่ห้อทั่วไป, 1 = Star PassPRNT · S.pr.lang: 0 = ESC/POS ทีละแถบ (ESC *), 2 = ESC/POS ภาพยาว (GS v 0), 1 = TSPL
  function prMode() {
    if (S.pr.via === 1) return 'star';
    if (ANDROID) return 'rawbt';
    if (navigator.bluetooth && navigator.bluetooth.requestDevice) return 'ble';
    return navigator.share && navigator.canShare ? 'share' : 'none';
  }
  function prApp() { return prMode() === 'rawbt' ? 'RawBT' : 'Star PassPRNT'; }
  var PR_NAME = { r: 'ใบเสร็จ', k: 'ใบครัว', d: 'ใบสรุปยอด' };   // d = ใบสรุปยอดรายวัน (30/12/2026) ออกหลังปิดยอด
  function prKinds() { return S.pr.on ? ['r', 'k'].filter(function (k) { return S.pr[k]; }) : []; }
  function prKindsOf(b) { return prKinds().filter(function (k) { return k === 'k' || !isHeld(b); }); }   // บิลพักยังไม่จ่าย → มีแต่ใบครัว
  function prNames(ks) { return ks.map(function (k) { return PR_NAME[k]; }).join(' + '); }
  function prStat(b, k) { return ((S.prStat[b.sale_date] || {})[b.uuid] || {})[k] || null; }
  function prDone(b, k) { var x = prStat(b, k); return !!x && x.s !== 'err'; }
  function prMiss(b) { return prKindsOf(b).filter(function (k) { return !prDone(b, k); }); }
  function prLoad(date) { return kvGet('pr:' + date).then(function (v) { S.prStat[date] = v || {}; }); }
  /** บันทึกสถานะใน transaction เดียว · 'sent' ที่มาช้ากว่าไม่ทับผลจริงของงานเดียวกัน */
  function prMark(job, kinds, s, msg) {
    if (job.test) return Promise.resolve();
    var key = 'pr:' + job.date;
    return tx('kv', 'readwrite', function (st) {
      var g = st.get(key);
      g.onsuccess = function () {
        var all = (g.result && g.result.v) || {}, x = all[job.uuid] = all[job.uuid] || {};
        kinds.forEach(function (k) {
          if (s === 'sent' && x[k] && x[k].job === job.id && x[k].s !== 'sent') return;
          x[k] = { s: s, at: nowStr(), job: job.id, msg: msg || '' };
        });
        st.put({ k: key, v: all });
      };
    }).then(function () { return prLoad(job.date); });
  }
  function billNo(b) {
    var d = b.sale_date;
    return S.pack.event.code + '-' + d.slice(8, 10) + d.slice(5, 7) + d.slice(2, 4) + (b.rd > 1 ? '-R' + b.rd : '') + '-' + (b.queue_no < 100 ? ('00' + b.queue_no).slice(-3) : b.queue_no);
  }
  /** ใบเดียว (r = ใบเสร็จ, k = ใบครัว) — ใช้ style ในตัวทั้งหมด เพราะไปแสดงในแอปอื่น · w = ความกว้างกระดาษเป็นจุด */
  function slip(kind, b, copy) {
    var wide = S.pr.w === 80, w = wide ? 576 : 384, f = w / (wide ? 440 : 330);
    function u(n) { return Math.round(n * f) + 'px'; }
    function fs(n, more) { return 'font-size:' + u(n) + ';' + (more || ''); }
    function row(a, c, st) { return '<div style="display:flex;justify-content:space-between;' + (st || '') + '"><span style="padding-right:' + u(12) + '">' + esc(a) + '</span><span style="white-space:nowrap">' + esc(c) + '</span></div>'; }
    var hr = '<div style="border-top:' + u(2) + ' dashed #000;margin:' + u(12) + ' 0 ' + u(18) + '"></div>';   // เว้นใต้เส้นให้พอเป็นแถบของตัวเอง ข้อมูลน้อยลง
    if (kind === 'd') return paper(daySlip(b, copy, { u: u, fs: fs, row: row, n: wide ? 18 : 16, wide: wide }));
    var n = wide ? 18 : 16, shop = S.pack.receipt || {}, pcs = b.items.reduce(function (t, i) { return t + i.qty; }, 0), h;
    if (kind === 'k') {
      n = wide ? 20 : 18;
      h = '<div style="display:flex;justify-content:space-between;align-items:center">' +
          '<span style="' + fs(n + 4, 'font-weight:700') + '">ใบครัว' + (b.hold && b.hold.fix ? '<br>(แก้ไข)' : copy ? '<br>(พิมพ์ซ้ำ)' : '') + '</span><span style="' + fs(wide ? 96 : 84, 'font-weight:700;line-height:1.1') + '">' + b.queue_no + '</span></div>' +
        row('สั่งเวลา ' + hhmm(b.hold ? b.hold.at : b.sold_at), b.items.length + ' รายการ · ' + pcs + ' ชิ้น', fs(n - 4, 'font-weight:600;margin-top:' + u(10))) +
        (b.hold ? '<div style="' + fs(n, 'font-weight:700;margin-top:' + u(4)) + '">พักบิล' + (isHeld(b) ? ' ยังไม่จ่าย' : '') + (b.hold.name ? ' · ' + esc(b.hold.name) : '') + '</div>' : '') +
        b.items.map(function (i) {
          return hr + '<div style="display:flex"><div style="' + fs(n + 14, 'font-weight:700;line-height:1.25;flex:none;min-width:' + u(wide ? 58 : 50)) + '">' + i.qty + '×</div><div style="flex:1;min-width:0">' +
            '<div style="' + fs(n + 8, 'font-weight:700;line-height:1.35') + '">' + esc(i.name) + '</div>' +
            i.toppings.map(function (t) { return '<div style="display:flex;align-items:center;' + fs(n + 2, 'font-weight:600;margin-top:' + u(4)) + '"><span style="flex:none;box-sizing:border-box;width:' + u(18) + ';height:' + u(18) + ';border:' + u(2) + ' solid #000;margin-right:' + u(10) + '"></span><span>' + esc(t.name) + '</span></div>'; }).join('') +
            (i.note ? '<div style="margin-top:' + u(8) + ';' + fs(n + 2, 'font-weight:700') + '">หมายเหตุ: ' + esc(i.note) + '</div>' : '') + '</div></div>';
        }).join('') + hr + '<div style="text-align:center;' + fs(n - 4) + '">' + esc(S.pack.event.name) + ' · ' + esc(thDate(b.sold_at)) + '</div>';
    } else {
      h = '<div style="text-align:center"><div style="' + fs(n + 8, 'font-weight:700') + '">' + esc(shop.shop || 'แกะดำ') + '</div>' +
          (shop.address ? '<div style="' + fs(n - 3) + '">' + esc(shop.address).replace(/\r?\n/g, '<br>') + '</div>' : '') +
          (shop.tax_id ? '<div style="' + fs(n - 3) + '">เลขประจำตัวผู้เสียภาษี ' + esc(shop.tax_id) + '</div>' : '') +
          '<div style="' + fs(n - 3) + '">' + esc(S.pack.event.name) + ' · ' + esc(S.pack.event.code) + '</div></div>' +
        '<div style="text-align:center;border:' + u(3) + ' solid #000;border-radius:' + u(10) + ';padding:' + u(13) + ' 0 ' + u(8) + ';margin:' + u(12) + ' 0"><div style="' + fs(n + 2, 'font-weight:600') + '">หมายเลขคิว</div><div style="' + fs(wide ? 110 : 92, 'font-weight:700;line-height:1.1') + '">' + b.queue_no + '</div></div>' +
        '<div style="text-align:center;margin-bottom:' + u(8) + ';' + fs(n + 4, 'font-weight:700') + '">ใบเสร็จรับเงิน' + (copy ? ' (สำเนา)' : '') + '</div>' +
        '<div style="' + fs(n - 2) + '">' + row('เลขที่', billNo(b)) + row('วันที่', thDate(b.sold_at) + ' ' + hhmm(b.sold_at)) + '</div>' + hr +
        b.items.map(function (i, x) {
          return '<div style="' + fs(n, x ? 'margin-top:' + u(12) : '') + '">' + row(i.qty + ' × ' + i.name, money(i.line_total), 'font-weight:700') +
            i.toppings.map(function (t) { return row('+ ' + t.name, money(t.price) + (i.qty > 1 ? ' × ' + i.qty : ''), 'padding-left:' + u(26) + ';padding-right:' + u(44) + ';' + fs(n - 2)); }).join('') +
            (i.note ? '<div style="padding-left:' + u(26) + ';' + fs(n - 2) + '">หมายเหตุ: ' + esc(i.note) + '</div>' : '') + '</div>';
        }).join('') + hr +
        '<div style="' + fs(n) + '">' + row('รวม ' + b.items.length + ' รายการ (' + pcs + ' ชิ้น)', money(b.subtotal)) +
          b.discounts.map(function (d) { return row(d.label, '−' + money(d.amount)); }).join('') + '</div>' +
        row('ยอดรวม', '฿' + money(b.total), fs(n + 14, 'font-weight:700;margin:' + u(6) + ' 0')) +
        '<div style="' + fs(n) + '">' + (b.payment_kind === 'CASH' && b.cash_received != null ? row('เงินสด', money(b.cash_received)) + row('เงินทอน', money(b.change || 0)) : row('ชำระโดย', b.channel_name)) + '</div>' + hr +
        '<div style="text-align:center;' + fs(n - 2) + '">' + esc(shop.footer || 'กรุณารอเรียกคิว · ขอบคุณค่ะ').replace(/\r?\n/g, '<br>') + '</div>';
    }
    return paper(h);
    function paper(h) { return '<div style="box-sizing:border-box;width:' + w + 'px;padding:' + u(12) + ' ' + u(wide ? 14 : 8) + ' ' + u(20) + ';background:#fff;color:#000;line-height:1.45;text-align:left;font-family:\'Noto Sans Thai\',Thonburi,\'Sukhumvit Set\',sans-serif;overflow-wrap:anywhere">' + h + '</div>'; }
  }
  function prEnc(s) { return encodeURIComponent(s).replace(/[!'()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); }); }
  function prUrl(kinds, b, copies) {
    var w = S.pr.w === 80 ? 576 : 384;
    var cutLine = '<div style="border-top:4px dashed #000;margin:36px 0"></div>';
    var html = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=' + w + '"><meta name="format-detection" content="telephone=no"><style>body{margin:0;background:#fff}</style></head><body>' +
      kinds.map(function (k) { return slip(k, b, copies[k]); }).join(cutLine) + '</body></html>';
    return 'starpassprnt://v1/print/nopreview?back=' + prEnc(location.origin + location.pathname) + '&size=' + w + '&cut=partial&popup=enable&html=' + prEnc(html);
  }
  // ---------- ใบสรุปยอดรายวัน (30/12/2026 Sun เลือกแบบ A): ยอด ณ ตอนปิดยอดของเครื่องนี้ เก็บที่ kv 'close:<งาน>|<วัน>' พิมพ์ซ้ำได้ยอดเดิม
  function closeKey(ev, date) { return 'close:' + ev + '|' + date; }
  function isClose(id) { return /^close:/.test(id); }
  /** bills = บิลของงานและวันนั้นในเครื่องนี้ (รวมที่ยกเลิก) · erp = ยอดที่ ERP ได้รับ */
  function closeRec(ev, date, bills, erp) {
    var paid = bills.filter(function (b) { return b.status !== 'VOID'; }), ch = {}, it = {}, tp = {};
    function sum(l, k) { return r2(l.reduce(function (s, b) { return s + (b[k] || 0); }, 0)); }
    function add(o, k, name, n, amt) { var x = o[k] = o[k] || { name: name, n: 0, amt: 0 }; x.n += n; x.amt = r2(x.amt + amt); }
    function list(o) { return Object.keys(o).map(function (k) { return o[k]; }).sort(function (x, y) { return y.amt - x.amt || y.n - x.n; }); }
    paid.forEach(function (b) {
      add(ch, b.payment_channel_id, b.channel_name, 1, b.total);
      ch[b.payment_channel_id].cash = b.payment_kind === 'CASH';
      b.items.forEach(function (i) {
        var top = 0;
        i.toppings.forEach(function (t) { var m = r2(t.price * i.qty); top += m; add(tp, t.id + '|' + t.name, t.name, i.qty, m); });
        add(it, i.menu_id + '|' + i.name, i.name, i.qty, i.line_total - top);
      });
    });
    var qs = bills.map(function (b) { return b.queue_no; }), at = bills.map(function (b) { return b.sold_at; }).sort();
    var rq = {}, out;
    bills.forEach(function (b) { var k = b.rd || 1, x = rq[k] = rq[k] || [b.queue_no, b.queue_no]; x[0] = Math.min(x[0], b.queue_no); x[1] = Math.max(x[1], b.queue_no); });
    out = { event_id: ev, sale_date: date, name: S.pack.event.name, code: S.pack.event.code, device: S.device,
      q: [Math.min.apply(null, qs), Math.max.apply(null, qs)], from: at[0], to: at[at.length - 1],
      bills: paid.length, total: sum(paid, 'total'), subtotal: sum(paid, 'subtotal'), promo: sum(paid, 'promo_discount'), disc: sum(paid, 'bill_discount'),
      ch: list(ch).sort(function (x, y) { return (y.cash ? 1 : 0) - (x.cash ? 1 : 0); }), items: list(it), tops: list(tp),
      voids: bills.filter(function (b) { return b.status === 'VOID'; }).sort(function (x, y) { return x.queue_no - y.queue_no; }).map(function (b) { return { q: b.queue_no, why: b.void_reason || '', amt: b.total }; }),
      erp: { bills: erp.bills, total: erp.total } };
    if (Object.keys(rq).length > 1) out.rq = rq;   // วันเดียวหลายรอบขาย: ใบเดียวรวมทั้งวัน บอกคิวแยกรอบ
    return out;
  }
  /** ปิดยอดซ้ำโดยที่ยอดไม่เปลี่ยน → ใช้ใบเดิม จะได้ไม่พิมพ์เองซ้ำอีกใบ */
  function closeSave(rec) {
    var key = closeKey(rec.event_id, rec.sale_date);
    return kvGet(key).then(function (old) {
      if (old) { var o = Object.assign({}, old); delete o.uuid; delete o.closed_at; if (JSON.stringify(o) === JSON.stringify(rec)) return old; }
      rec.uuid = key + '#' + Date.now(); rec.closed_at = nowStr();
      return kvSet(key, rec).then(function () { return rec; });
    }).then(function (x) { if (S.eventId === x.event_id && S.dayDate === x.sale_date) S.closed = x; return x; });
  }
  function daySlip(d, copy, p) {
    var u = p.u, fs = p.fs, row = p.row, n = p.n, same = d.erp.bills === d.bills && Math.abs(d.erp.total - d.total) < 0.01;
    var hr = '<div style="border-top:' + u(2) + ' dashed #000;margin:' + u(10) + ' 0 ' + u(12) + '"></div>', B = 'font-weight:700;';
    function head(t, c) { return row(t, c || '', fs(n + 1, B + 'margin-bottom:' + u(4))); }
    function sec(h, sz) { return '<div style="' + fs(sz || n) + '">' + h + '</div>'; }
    // เส้นเขียนมือเป็นเส้นประ: เส้นทึบยาวทำให้ ruleCols มองทั้งแถบเป็นเส้นคั่น ตัวหนังสือในแถบเดียวกันจะเลอะ
    function blank(t, mt) { return '<div style="display:flex;align-items:flex-end;margin-top:' + u(mt || 12) + '"><span style="margin-right:' + u(10) + '">' + t + '</span><span style="flex:1;border-top:' + u(2) + ' dashed #000;margin-bottom:' + u(5) + '"></span></div>'; }
    function item(a, q, m, st) { return '<div style="display:flex;' + (st || '') + '"><span style="flex:1;min-width:0">' + esc(a) + '</span><span style="flex:none;min-width:' + u(44) + ';text-align:right">' + esc(q) + '</span><span style="flex:none;min-width:' + u(p.wide ? 96 : 76) + ';text-align:right;white-space:nowrap">' + esc(m) + '</span></div>'; }
    function tot(l, t, st) { return item(t, l.reduce(function (s, x) { return s + x.n; }, 0), money(l.reduce(function (s, x) { return s + x.amt; }, 0)), B + (st || '')); }
    function rows(l) { return l.map(function (x) { return item(x.name, x.n, money(x.amt)); }).join(''); }
    var cash = d.ch.reduce(function (s, c) { return s + (c.cash ? c.amt : 0); }, 0), vs = d.voids.reduce(function (s, v) { return s + v.amt; }, 0);
    return '<div style="text-align:center"><div style="' + fs(n + 8, B) + '">' + esc((S.pack.receipt || {}).shop || 'แกะดำ') + '</div><div style="' + fs(n + 4, B) + '">ใบสรุปยอดรายวัน' + (copy ? ' (พิมพ์ซ้ำ)' : '') + '</div><div style="' + fs(n) + '">' + esc(d.name) + ' · ' + esc(d.code) + '</div></div>' +
      '<div style="' + fs(n, 'margin-top:' + u(8)) + '">' + row('วันที่ขาย', thDate(d.sale_date)) + row('ปิดยอดเมื่อ', thDate(d.closed_at) + ' ' + hhmm(d.closed_at)) + row('เครื่อง', d.device || '-') +
        (d.rq ? Object.keys(d.rq).map(function (k) { return row('คิว รอบ ' + k, d.rq[k][0] === d.rq[k][1] ? d.rq[k][0] : d.rq[k][0] + ' – ' + d.rq[k][1]); }).join('') : row('คิว', d.q[0] === d.q[1] ? d.q[0] : d.q[0] + ' – ' + d.q[1])) + row('ขายตั้งแต่', hhmm(d.from) + ' – ' + hhmm(d.to)) + '</div>' + hr +
      row('ยอดขายสุทธิ', money(d.total), fs(n + 10, B + 'line-height:1.3')) + sec(row('จำนวนบิลที่ขายได้', d.bills + ' บิล')) + hr +
      head('รับเงินตามช่องทาง') + sec(d.ch.map(function (c) { return row(c.name + ' (' + c.n + ' บิล)', money(c.amt)); }).join('')) + hr +
      head('ที่มาของยอด') + sec(row('ราคาก่อนลด', money(d.subtotal)) + (d.promo ? row('โปรโมชั่น', '−' + money(d.promo)) : '') + (d.disc ? row('ส่วนลดท้ายบิล', '−' + money(d.disc)) : '') + row('ยอดขายสุทธิ', money(d.total), B)) + hr +
      (d.items.length ? sec(item('สินค้าที่ขาย', 'ชิ้น', 'บาท', B + 'margin-bottom:' + u(4)) + rows(d.items) + tot(d.items, 'รวมสินค้า') +
        (d.tops.length ? item('ท็อปปิ้ง', '', '', B + 'margin-top:' + u(8)) + rows(d.tops) + tot(d.tops, 'รวมท็อปปิ้ง') : '')) + hr : '') +
      (d.voids.length ? head('บิลที่ยกเลิก', d.voids.length + ' บิล · ' + money(vs)) + sec(d.voids.map(function (v) { return row('คิว ' + v.q + (v.why ? ' · ' + v.why : ''), money(v.amt)); }).join('')) + hr : '') +
      head('นับเงินสด') + sec(row('ขายเงินสดในระบบ', money(cash), B) + blank('เงินทอนตั้งต้น') + blank('จ่ายหน้างาน') + blank('นับได้จริง') + blank('ขาด / เกิน')) + hr +
      (same ? '<div style="text-align:center;' + fs(n, B) + '">ERP รับครบ ' + d.bills + ' บิล ยอดตรงกัน</div>'
        : head('ยอดไม่ตรงกับ ERP') + sec(row('เครื่องนี้ (' + d.bills + ' บิล)', money(d.total)) + row('ERP ได้รับ (' + d.erp.bills + ' บิล)', money(d.erp.total)) + '<div>ยอด ERP รวมทุกเครื่องของงานนี้</div>')) +
      sec(blank('ผู้ส่งยอด', 26) + blank('ผู้รับยอด', 26));
  }
  /** สถานะพิมพ์ใบสรุป → { s: '' | 'go' | 'ok' | 'err', t: ข้อความ } */
  function dayStat(d) {
    var g = ble.going[d.uuid + 'd'], x = prStat(d, 'd');
    if (g) return { s: 'go', t: g === 'wait' ? 'รอพิมพ์ต่อจากใบก่อนหน้า' : ble.dev ? 'กำลังพิมพ์ใบสรุปยอด…' : 'เลือกปริ้นเตอร์จากรายการ' };
    if (x && x.s === 'err') return { s: 'err', t: 'พิมพ์ใบสรุปไม่สำเร็จ · ' + (x.msg || 'ลองกดพิมพ์อีกครั้ง') };
    if (x) return { s: 'ok', t: (x.s === 'ok' ? 'พิมพ์ใบสรุปแล้ว ' : 'ส่งใบสรุปไปพิมพ์แล้ว ') + hhmm(x.at) };
    return { s: '', t: '' };
  }
  function dayStale(d, bills) {   // ขายหรือยกเลิกบิลเพิ่มหลังปิดยอด
    var paid = bills.filter(function (b) { return b.status !== 'VOID'; });
    return paid.length !== d.bills || bills.length - paid.length !== d.voids.length || Math.abs(paid.reduce(function (s, b) { return s + b.total; }, 0) - d.total) > 0.009;
  }
  function dayBtn(d) {
    var st = dayStat(d);
    return '<span class="a2">' + (prDone(d, 'd') ? 'พิมพ์ใบสรุปอีกครั้ง' : 'พิมพ์ใบสรุปยอด') + '<small>' + (st.s === 'go' ? st.t : dayStale(d, S.dayBills) ? 'ยอดตอน ' + hhmm(d.closed_at) + ' มีบิลเปลี่ยน ให้ปิดยอดใหม่' : 'ปิดยอดล่าสุด ' + hhmm(d.closed_at)) + '</small></span>';
  }
  /** วาดเฉพาะปุ่มและข้อความของใบสรุป ในหน้าต่างปิดยอดและหน้าสรุปยอดขาย */
  function dayShow() {
    var d = S.closed;
    if (!d) return;
    var st = dayStat(d), pop = document.querySelector('.ds-stat'), btn = document.querySelector('[data-act="prDay"].act');
    if (btn) btn.innerHTML = dayBtn(d);
    if (!pop) return;
    pop.className = 'ds-stat note' + (st.s === 'err' ? ' bad' : ' ok'); pop.hidden = !st.t; pop.textContent = st.t;
    var pb = document.querySelector('.swal2-deny'); if (pb) pb.textContent = prDone(d, 'd') ? 'พิมพ์อีกครั้ง' : 'พิมพ์ใบสรุปยอด';
  }
  function dayPrint(d) { S.doneFrom = 'day'; prStart(['d'], d); dayShow(); }
  function dayAuto(d) { return prMode() === 'ble' && !!ble.ch && ble.dev.gatt.connected && !prDone(d, 'd'); }   // ยังไม่ต่อ = ต้องให้กดปุ่มเอง เบราว์เซอร์จึงยอมเปิดบลูทูธ
  /** วาดใบจาก HTML ของ slip() ลง canvas ทีละชิ้น (ไม่ใช้รูป data:/blob: เพราะ CSP ของ ERP กันไว้) */
  function slipCanvas(html) {
    var host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:0;top:0;visibility:hidden;pointer-events:none';
    host.innerHTML = html;
    document.body.appendChild(host);
    var root = host.firstChild, o = root.getBoundingClientRect(), cv = document.createElement('canvas');
    cv.width = Math.round(o.width); cv.height = Math.ceil(o.height);
    var c = cv.getContext('2d'), rg = document.createRange();
    c.fillStyle = '#fff'; c.fillRect(0, 0, cv.width, cv.height);
    (function walk(el) {
      var st = getComputedStyle(el), q = el.getBoundingClientRect(), x = Math.round(q.left - o.left), y = Math.round(q.top - o.top), w = Math.round(q.width), h = Math.round(q.height);
      var bw = Math.round(parseFloat(st.borderTopWidth)) || 0, rad = parseFloat(st.borderTopLeftRadius) || 0;
      function box(d, fill) {
        var rr = Math.max(0, rad - d), X = x + d, Y = y + d, W = w - 2 * d, H = h - 2 * d;
        c.fillStyle = fill; c.beginPath(); c.moveTo(X + rr, Y);
        c.arcTo(X + W, Y, X + W, Y + H, rr); c.arcTo(X + W, Y + H, X, Y + H, rr); c.arcTo(X, Y + H, X, Y, rr); c.arcTo(X, Y, X + W, Y, rr); c.fill();
      }
      if (st.backgroundColor === 'rgb(0, 0, 0)') box(0, '#000');
      if (bw && st.borderTopStyle === 'solid') { box(0, '#000'); box(bw, '#fff'); }
      if (bw && st.borderTopStyle === 'dashed') { c.fillStyle = '#000'; for (var dx = 0; dx < w; dx += bw * 9) c.fillRect(x + dx, y, Math.min(bw * 3, w - dx), bw); }   // ขีดห่าง: เส้นประถี่กินข้อมูลราว 1 ใน 3 ของใบ
      [].forEach.call(el.childNodes, function (n) {
        if (n.nodeType === 1) { walk(n); return; }
        if (n.nodeType !== 3) return;
        // แบ่งข้อความตามบรรทัดที่เบราว์เซอร์ตัดให้ (สระ/วรรณยุกต์กว้าง 0 อยู่กับตัวก่อนหน้า)
        var t = n.nodeValue, seg = null;
        c.font = st.fontWeight + ' ' + st.fontSize + ' ' + st.fontFamily; c.fillStyle = st.color;
        function flush() { if (seg) c.fillText(t.slice(seg.a, seg.b), seg.x - o.left, seg.y - o.top + (c.measureText('ก').fontBoundingBoxAscent || seg.h * 0.76)); }
        for (var i = 0; i < t.length; i++) {
          rg.setStart(n, i); rg.setEnd(n, i + 1);
          var b = rg.getClientRects()[0];
          if (seg && (!b || !b.width || Math.abs(b.top - seg.y) < b.height / 2)) { seg.b = i + 1; continue; }
          if (!b) continue;
          flush(); seg = { a: i, b: i + 1, x: b.left, y: b.top, h: b.height };
        }
        flush();
      });
    })(root);
    document.body.removeChild(host);
    return cv;
  }
  /** canvas → คำสั่งภาพ GS v 0 เป็นช่วงสั้น ๆ · ช่วงว่างใช้เลื่อนกระดาษ (ESC J) แทน ข้อมูลจะได้สั้น */
  function escRaster(cv, out) {
    var w = cv.width, h = cv.height, bw = w >> 3, px = cv.getContext('2d').getImageData(0, 0, w, h).data, rows = [], y = 0, i;
    for (; y < h; y++) {
      var row = new Uint8Array(bw), ink = false;
      for (i = 0; i < bw * 8; i++) if (px[(y * w + i) * 4] < 150) { row[i >> 3] |= 128 >> (i & 7); ink = true; }
      rows.push(ink ? row : null);
    }
    for (y = 0; y < h;) {
      var a = y;
      if (!rows[y]) { while (y < h && !rows[y] && y - a < 200) y++; out.push(27, 74, y - a); continue; }
      while (y < h && rows[y] && y - a < 128) y++;
      out.push(29, 118, 48, 0, bw & 255, bw >> 8, (y - a) & 255, (y - a) >> 8);
      for (i = a; i < y; i++) for (var k = 0; k < bw; k++) out.push(rows[i][k]);
    }
  }
  /** canvas → ESC * 33 ทีละแถบ 24 จุด: ปริ้นเตอร์รับครบแถบก่อนแล้วค่อยพิมพ์ กระดาษจึงเดินเต็มระยะแม้บลูทูธช้า
   *  (RP21UB-Y พิมพ์ GS v 0 แล้วภาพหดครึ่งหนึ่งและช่องว่างสั้น ๆ หาย) · ช่องว่างรวมอยู่ในระยะบรรทัดของแถบก่อนหน้า ไม่สั่งเลื่อนแยก */
  function escStripes(cv, head, tail, out) {
    var ls = stripeLines(cv, head, tail, S.pr.sm === 2 && prMode() === 'ble');
    ls.forEach(function (l) { putLine(l, out); });
    out.push(27, 50);
  }
  function putLine(l, out) { for (var i = 0; i < l.d.length; i++) out.push(l.d[i]); out.push(27, 51, l.n, 10); }
  /** แถบที่มีแต่เส้นคั่นหรือขอบกล่อง → ESC * 0 (จุดสูง 3 แถว คอลัมน์ละ 1 ไบต์) ข้อมูลเหลือหนึ่งในสาม · คืน null = มีตัวหนังสือ ใช้แบบละเอียด */
  function ruleCols(col) {
    var ink = 0, all = 0, out = col.map(function (c) {
      if (!c) return 0;
      var v = c[0] << 16 | c[1] << 8 | c[2], q = 0;
      ink++; all |= v;
      for (var i = 0; i < 8; i++) if (v >> (21 - i * 3) & 7) q |= 128 >> i;
      return q;
    });
    if (!(all & 0x1FFFFF)) return out;   // หมึกสูงไม่เกิน 3 แถวแรก = เส้นคั่น
    if (ink < col.length * 0.85) return null;
    for (var x = 0; x < col.length; x++) {   // ขอบกล่อง: ยอมให้เพี้ยนได้ไม่เกิน 2 แถว
      if (!col[x]) continue;
      var o = col[x][0] << 16 | col[x][1] << 8 | col[x][2], near = o | o << 1 | o >> 1 | o << 2 | o >> 2;
      for (var k = 0; k < 8; k++) if (out[x] & 128 >> k && (near >> (21 - k * 3) & 7) !== 7) return null;
    }
    return out;
  }
  /** ภาพ → รายการแถบ { d: คำสั่งภาพของแถบ, n: ระยะเลื่อนกระดาษหลังแถบ } · half = ลดความละเอียดแนวนอนครึ่งหนึ่ง (ESC * 32) */
  function stripeLines(cv, head, tail, half) {
    var w = cv.width, h = cv.height, px = cv.getContext('2d').getImageData(0, 0, w, h).data, y = 0, ls = [], m = half ? 2 : 1;
    function dark(x, v) { return v < h && x < w && px[(v * w + x) * 4] < 150; }
    function last(v) { for (var x = w - 1; x >= 0; x--) if (dark(x, v)) return x; return -1; }
    function feed(n) { while (n > 0) { var f = Math.min(n, 240); ls.push({ d: [], n: f }); n -= f; } }
    while (y < h && last(y) < 0) y++;
    feed(head + y);
    while (y < h) {
      var col = [], d = [], cw = Math.ceil(w / m), x, v, x1;
      for (x = 0; x < cw; x++) {
        var c3 = [0, 0, 0];
        for (v = 0; v < 24; v++) if (dark(x * m, y + v) || (half && dark(x * m + 1, y + v))) c3[v >> 3] |= 128 >> (v & 7);
        col.push(c3[0] || c3[1] || c3[2] ? c3 : null);
      }
      var rule = half && ruleCols(col);
      if (rule) d.push(27, 42, 0, cw & 255, cw >> 8);
      for (x = 0; rule && x < cw; x++) d.push(rule[x]);
      // ส่งเฉพาะช่วงที่มีหมึก ช่องว่างกว้าง ๆ ใช้เลื่อนตำแหน่ง (ESC $) แทน ข้อมูลเหลือราวครึ่งเดียว
      for (x = rule ? cw : 0; x < cw; x = x1) {
        x1 = x + 1;
        if (!col[x]) continue;
        for (var gapX = 0; x1 + gapX < cw && gapX < 4;) { if (col[x1 + gapX]) { x1 += gapX + 1; gapX = 0; } else gapX++; }
        if (x) d.push(27, 36, (x * m) & 255, (x * m) >> 8);
        d.push(27, 42, half ? 32 : 33, (x1 - x) & 255, (x1 - x) >> 8);
        for (v = x; v < x1; v++) { var q = col[v] || [0, 0, 0]; d.push(q[0], q[1], q[2]); }
      }
      var nx = y + 24;
      while (nx < h && last(nx) < 0) nx++;
      var gap = (nx >= h ? Math.max(h, y + 24) + tail : nx) - y, one = Math.min(gap, 240);
      ls.push({ d: d, n: one });
      feed(gap - one);
      y = nx;
    }
    return ls;
  }
  /** canvas → TSPL หนึ่งใบต่อหนึ่ง PRINT (กระดาษม้วนต่อเนื่อง GAP 0) · ใน BITMAP บิต 0 = ดำ · ข้ามแถวว่าง */
  function tsplRaster(cv, head, tail, out) {
    var w = cv.width, h = cv.height, bw = w >> 3, px = cv.getContext('2d').getImageData(0, 0, w, h).data, y = 0, i;
    function txt(t) { for (var j = 0; j < t.length; j++) out.push(t.charCodeAt(j)); }
    function ink(v) { for (var x = 0; x < bw * 8; x++) if (px[(v * w + x) * 4] < 150) return true; return false; }
    txt('\r\nSIZE ' + bw + ' mm,' + Math.ceil((head + h + tail) / 8) + ' mm\r\nGAP 0 mm,0 mm\r\nDIRECTION 0\r\nCLS\r\n');
    while (y < h) {
      if (!ink(y)) { y++; continue; }
      var a = y;
      while (y < h && y - a < 128 && ink(y)) y++;
      txt('BITMAP 0,' + (head + a) + ',' + bw + ',' + (y - a) + ',0,');
      for (i = a; i < y; i++) for (var k = 0; k < bw; k++) {
        var v = 255;
        for (var t = 0; t < 8; t++) if (px[(i * w + k * 8 + t) * 4] < 150) v &= ~(128 >> t);
        out.push(v);
      }
      txt('\r\n');
    }
    txt('PRINT 1,1\r\n');
  }
  function prTail(k) { return k !== 'k' ? S.pr.tr : S.pr.tk; }
  function prHead(k) { return k !== 'k' ? 0 : S.pr.hk; }
  // ---------- ลิ้นชักเงินที่เสียบกับปริ้นเตอร์ (25/12/2026) · TSPL ยังไม่รองรับ
  // ปริ้นเตอร์ทั่วไปรับไม่เหมือนกัน → ให้ลองทีละแบบแล้วจำแบบที่เปิดได้ · ขา 2 = ช่อง 1, ขา 5 = ช่อง 2
  var KICKS = [[27, 112, 0, 25, 250], [27, 112, 1, 25, 250],     // ESC p 50 ms
    [27, 112, 0, 100, 250], [27, 112, 1, 100, 250],              // ESC p 200 ms (ลิ้นชักฝืด/ไฟอ่อน)
    [16, 20, 1, 0, 2], [16, 20, 1, 1, 2],                        // DLE DC4 200 ms
    [27, 112, 48, 100, 250], [27, 112, 49, 100, 250]];           // ESC p แบบเลขช่องเป็นตัวอักษร
  function KICK() { return KICKS[S.pr.dp] || KICKS[0]; }
  function prDrawer() { var m = prMode(); return (m === 'ble' || m === 'rawbt') && S.pr.lang !== 1; }
  /** เปิดเฉพาะใบเสร็จครั้งแรกของบิลจริง · สำเนา ใบครัว และใบทดลอง ไม่เปิด */
  function prKick(k, b, copy) { return k === 'r' && !copy && b.uuid !== 'test' && (S.pr.dr === 1 || (S.pr.dr === 2 && b.payment_kind === 'CASH')); }
  /** ใบทั้งชุดเป็นคำสั่งของปริ้นเตอร์ ตามภาษาที่ตั้งไว้ */
  function prBytes(kinds, b, copies) {
    var out = S.pr.lang === 1 ? [] : [27, 64];
    kinds.forEach(function (k) {
      var cv = slipCanvas(slip(k, b, copies[k]));
      if (S.pr.lang === 1) { tsplRaster(cv, prHead(k), prTail(k), out); return; }
      if (S.pr.lang === 0) escStripes(cv, prHead(k), prTail(k), out);
      else {
        if (prHead(k)) out.push(27, 74, prHead(k));
        escRaster(cv, out);
        out.push(27, 74, prTail(k));   // เลื่อนให้พ้นที่ฉีก
      }
      if (prKick(k, b, copies[k])) out.push.apply(out, KICK());   // ต่อท้ายใบเสร็จ → เปิดหลังพิมพ์ใบเสร็จจบ
    });
    return out;
  }
  function prRawUrl(kinds, b, copies) {
    return rawUrl(prBytes(kinds, b, copies));
  }
  function rawUrl(out) {
    var s = '';
    for (var i = 0; i < out.length; i += 8192) s += String.fromCharCode.apply(null, out.slice(i, i + 8192));
    return 'intent:base64,' + btoa(s) + '#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';   // ยังไม่ได้ลงแอป → Chrome พาไป Play Store
  }
  function prSample() {
    return { uuid: 'test', sale_date: today(), sold_at: nowStr(), queue_no: 15, subtotal: 303, total: 290, payment_kind: 'CASH', cash_received: 500, change: 210, channel_name: 'เงินสด',
      discounts: [{ label: 'ส่วนลดท้ายบิล', amount: 13 }], items: [
        { name: 'มินิโทสต์ (ทดลองพิมพ์)', qty: 1, line_total: 79, note: '', toppings: [{ name: 'เผือก', price: 10 }, { name: 'มะพร้าวอ่อน', price: 10 }] },
        { name: 'บ้าบิ่นมะพร้าว', qty: 2, line_total: 110, note: '', toppings: [{ name: 'ฝอยทอง', price: 15 }] },
        { name: 'ไอศครีมโทสต์', qty: 1, line_total: 114, note: 'แยกน้ำราด', toppings: [{ name: 'วิปครีม', price: 15 }, { name: 'ไข่มุก', price: 10 }] }] };
  }
  /** เริ่มพิมพ์ — ต้องเรียกจากการกดปุ่มโดยตรง (Safari ไม่ให้เปิดแอปอื่นเองถ้าไม่ได้กด) */
  function prStart(kinds, b, test) {
    if (!kinds.length) return;
    var copies = {};
    kinds.forEach(function (k) { copies[k] = !test && prDone(b, k); });
    prSend({ id: Date.now(), uuid: b.uuid, date: b.sale_date, test: !!test, from: S.doneFrom || '', copies: copies, i: 0,
      parts: S.pr.join || prMode() !== 'star' ? [kinds] : kinds.map(function (k) { return [k]; }) }, b);
  }
  // ---------- ส่งตรงเข้าปริ้นเตอร์ด้วยบลูทูธ (Web Bluetooth)
  // บริการ BLE ที่ปริ้นเตอร์ใบเสร็จทั่วไปใช้ (เบราว์เซอร์ให้อ่านเฉพาะที่ขอไว้)
  var BLE_SV = ['000018f0', '0000ff00', '0000fff0', '0000ffe0', '0000ae30', '0000fee7', '0000ff80'].map(function (x) { return x + '-0000-1000-8000-00805f9b34fb'; })
    .concat(['e7810a71-73ae-499d-8c15-faa9aef0c3f3', '49535343-fe7d-4ae5-8fa9-9fafd205e455']);
  // รายชื่อปกติแสดงเฉพาะเครื่องที่ชื่อหรือบริการเหมือนปริ้นเตอร์ (Bluefy แสดงเครื่องที่ไม่มีชื่อเป็นรหัสยาว ๆ เลือกไม่ถูก) · ปุ่ม "ดูทั้งหมด" ไม่กรอง
  var BLE_NAME = ['RP', 'Printer', 'printer', 'Thermal', 'BlueTooth Printer', 'MTP', 'MPT', 'PT-', 'POS', 'XP-', 'GP-'];
  function bleAsk(all) {
    var o = { optionalServices: BLE_SV };
    if (all) o.acceptAllDevices = true;
    else o.filters = BLE_NAME.map(function (n) { return { namePrefix: n }; }).concat(BLE_SV.map(function (u) { return { services: [u] }; }));
    return navigator.bluetooth.requestDevice(o);
  }
  // run = เลขรอบ (กดใหม่ระหว่างรอเลือกเครื่อง → รอบเก่าถูกทิ้ง) · busy = ต่อหรือส่งอยู่จริง · note = บอกบนจอว่าถึงขั้นไหน
  var ble = { dev: null, ch: null, busy: false, run: 0, step: '', note: '', bad: false, wait: [], going: {} };
  function bleNote(t, bad) {
    ble.note = t; ble.bad = !!bad;
    [].forEach.call(document.querySelectorAll('.ble-note'), function (el) { el.outerHTML = bleNoteHtml(); });
  }
  function bleNoteHtml() { return '<div class="ble-note note' + (ble.bad ? ' bad' : '') + '"' + (ble.note ? '' : ' hidden') + '>' + esc(ble.note) + '</div>'; }
  function bleStep(run, t) { if (run === ble.run) { ble.step = t; bleNote(t + '…'); dayShow(); } }
  function bleName() { return (ble.dev && ble.dev.name) || 'เครื่องไม่มีชื่อ'; }
  function bleForget() {
    try { if (ble.dev) ble.dev.gatt.disconnect(); } catch (x) {}
    ble.dev = ble.ch = null; kvSet('bleId', null);
  }
  /** บลูทูธบางเบราว์เซอร์เงียบไปเลยเมื่อต่อไม่ได้ → ต้องมีเวลาหมดทุกขั้น */
  function bleWait(p, ms) {
    return new Promise(function (ok, no) {
      var t = setTimeout(function () { no(new Error('ไม่ตอบใน ' + ms / 1000 + ' วินาที')); }, ms);
      p.then(function (v) { clearTimeout(t); ok(v); }, function (e) { clearTimeout(t); no(e); });
    });
  }
  function bleInit() {   // เครื่องที่เคยเลือกไว้ (ถ้าเบราว์เซอร์จำให้)
    if (prMode() !== 'ble' || !navigator.bluetooth.getDevices) return;
    kvGet('bleId').then(function (id) {
      return id && navigator.bluetooth.getDevices().then(function (l) { if (!ble.dev) ble.dev = l.filter(function (d) { return d.id === id; })[0] || null; });
    }).catch(function () {});
  }
  function bleServices(g) {   // ถ้าขอทั้งหมดทีเดียวไม่ได้ ให้ถามทีละตัว
    return bleWait(g.getPrimaryServices(), 8000).catch(function () { return []; }).then(function (all) {
      if (all.length) return all;
      return BLE_SV.reduce(function (p, u) {
        return p.then(function (got) { return got.length ? got : bleWait(g.getPrimaryService(u), 3000).then(function (one) { return [one]; }, function () { return got; }); });
      }, Promise.resolve([]));
    });
  }
  function bleOpen(run, all) {
    if (ble.ch && ble.dev.gatt.connected) return Promise.resolve(ble.ch);
    ble.ch = null;
    var seen = [];
    function mine(v) { if (run !== ble.run) throw new Error('stale'); return v; }
    bleStep(run, ble.dev ? 'กำลังต่อ ' + bleName() : 'รอเลือกปริ้นเตอร์จากรายการ');
    ble.busy = !!ble.dev;
    var fresh = !ble.dev;
    return (ble.dev ? Promise.resolve(ble.dev) : bleAsk(all)).then(function (d) {
      mine(); ble.dev = d; ble.busy = true; kvSet('bleId', d.id);
      if (fresh) prPicked(d);
      bleStep(run, 'กำลังต่อ ' + bleName());
      return bleWait(d.gatt.connect(), 15000);
    }).then(function (g) {
      mine(); bleStep(run, 'ต่อ ' + bleName() + ' แล้ว กำลังหาช่องส่งข้อมูล');
      return bleServices(g && g.getPrimaryServices ? g : ble.dev.gatt);
    }).then(function (sv) {
      mine();
      function rank(x) { var i = BLE_SV.indexOf(String(x.uuid).toLowerCase()); return i < 0 ? 99 : i; }
      sv.sort(function (a, b) { return rank(a) - rank(b); });
      return sv.reduce(function (p, one) {
        return p.then(function (ch) {
          seen.push(String(one.uuid).slice(0, 8));
          if (ch || rank(one) === 99) return ch;   // บริการที่ไม่รู้จัก = อาจเป็นเครื่องของคนอื่น ห้ามส่งใบเข้าไป
          return bleWait(one.getCharacteristics(), 5000).then(function (cs) { return cs.filter(function (c) { return c.properties.write || c.properties.writeWithoutResponse; })[0] || null; }, function () { return null; });
        });
      }, Promise.resolve(null));
    }).then(function (ch) {
      mine();
      if (!ch) throw new Error('ไม่พบช่องส่งข้อมูล [' + (seen.join(' ') || 'ว่าง') + ']');
      return (ble.ch = ch);
    });
  }
  /** เลือกปริ้นเตอร์ใหม่: ลืมเครื่องเดิม เปิดรายการ แล้วลองต่ออย่างเดียว ไม่พิมพ์ */
  function blePick(all) {
    var run = ++ble.run;
    bleForget();
    bleOpen(run, all).then(function () { if (run === ble.run) { ble.busy = false; bleNote('ต่อ ' + bleName() + ' ได้แล้ว กดพิมพ์ได้เลย'); } }, function (e) { bleFail(run, e); });
  }
  /** ทดลองเปิดลิ้นชัก: ส่งแค่คำสั่งเปิด ไม่พิมพ์ */
  function drawerTest() {
    function bytes() { return [27, 64].concat(KICK()); }
    if (prMode() === 'rawbt') { location.href = rawUrl(bytes()); return; }
    if (ble.busy) { toast('กำลังพิมพ์อยู่ รอสักครู่แล้วกดอีกครั้ง', true); return; }
    var run = ++ble.run;
    bleOpen(run).then(function (ch) {
      ble.busy = true; bleStep(run, 'กำลังส่งคำสั่งเปิดลิ้นชัก');
      return bleWrite(ch, bytes());
    }).then(function () {
      ble.busy = false; bleNote('ส่งคำสั่งเปิดลิ้นชักแบบ ' + (S.pr.dp + 1) + ' แล้ว ' + hhmm(nowStr()) + ' · ' + (S.pr.dp < KICKS.length - 1 ? 'ถ้าเปิด ใช้แบบนี้ได้เลย ถ้าไม่เปิด กดลองแบบถัดไป' : 'ครบทุกแบบแล้ว ถ้าไม่เปิดเลย ให้ดูสายและแรงดันไฟของลิ้นชัก'));
    }, function (e) { bleFail(run, e); });
  }
  /** คืนข้อความให้คนขายอ่าน · null = รอบเก่าที่ถูกทิ้งแล้ว */
  function bleFail(run, e) {
    if (run !== ble.run) return null;
    var why = (e && (e.message || e.name)) || String(e), msg = 'ติดที่: ' + ble.step + ' (' + why + ')', picked = !!ble.dev;
    ble.busy = false; bleForget();
    bleNote(msg + (picked ? ' · กดเลือกปริ้นเตอร์ใหม่' : ' · ถ้ารายการว่าง ให้ปิดแอปพิมพ์อื่น ปิดเปิดปริ้นเตอร์ แล้วลองใหม่ หรือกดดูบลูทูธทั้งหมด'), true);
    return msg;
  }
  /** ส่งทีละ 180 ไบต์ · S.pr.fast: 3 เทอร์โบ = ส่งซ้อนกันทีละ 4 ก้อน · 1 เร็ว = ทีละก้อน (ทั้งสองแบบรอตอบรับทุก 16 ก้อน) · 2 ปานกลาง = รอทุก 4 ก้อน · 0 ชัวร์ = รอทุกก้อน */
  function bleWrite(ch, bytes) {
    var ack = ch.properties.write, free = ch.properties.writeWithoutResponse && ch.writeValueWithoutResponse, i = 0, n = 0, every = [1, 16, 4, 16][S.pr.fast];
    var par = S.pr.fast === 3 && free ? 4 : 1;
    function send(v) {
      n++;
      if (ack && !(free && n % every)) return ch.writeValueWithResponse ? ch.writeValueWithResponse(v) : ch.writeValue(v);
      var p = free ? ch.writeValueWithoutResponse(v) : ch.writeValue(v);
      return ack ? p : p.then(function () { return new Promise(function (ok) { setTimeout(ok, [25, 6, 12, 2][S.pr.fast]); }); });
    }
    return (function next() {
      if (i >= bytes.length) return Promise.resolve();
      var ps = [];
      for (var j = 0; j < par && i < bytes.length; j++, i += 180) ps.push(send(new Uint8Array(bytes.slice(i, i + 180))));
      return bleWait(Promise.all(ps), 8000).then(next);
    })();
  }
  /** ส่งไม่ขาดช่วง: ขอตอบรับทุก 8 ก้อน แต่ส่งก้อนถัดไปต่อได้เลย ค้างตอบรับได้ไม่เกิน 2 ครั้ง (ข้อมูลค้างไม่เกิน 16 ก้อนเท่าแบบเร็วเดิม) */
  function blePipe(ch, bytes) {
    if (!(ch.properties.write && ch.properties.writeWithoutResponse && ch.writeValueWithResponse && ch.writeValueWithoutResponse)) return bleWrite(ch, bytes);
    var i = 0, n = 0, acks = [];
    return (function next() {
      if (i >= bytes.length) return Promise.all(acks);
      var v = new Uint8Array(bytes.slice(i, i + 180)), p;
      i += 180;
      if (++n % 8 && i < bytes.length) return bleWait(ch.writeValueWithoutResponse(v), 8000).then(next);
      p = bleWait(ch.writeValueWithResponse(v), 8000);
      p.catch(function () {});   // อ่านผลตอนรอคิวด้านล่าง
      acks.push(p);
      return acks.length < 2 ? next() : acks.shift().then(next);
    })();
  }
  function bleSend(ch, bytes) { return S.pr.lang === 0 && S.pr.sm ? blePipe(ch, bytes) : bleWrite(ch, bytes); }
  // ---------- ค่าของเครื่องพิมพ์แต่ละเครื่อง (25/12/2026): จำแยกตามเครื่องที่เลือก สลับเครื่องแล้วค่าเดิมของเครื่องนั้นกลับมาเอง
  var PROF = ['w', 'lang', 'fast', 'tr', 'tk', 'hk', 'dr', 'dp', 'sm'], prof = {};
  // prLast = เครื่องที่เลือกล่าสุด · เปิดแอปใหม่ยังไม่ต่อเครื่อง ค่าที่แก้ตอนนี้ต้องลงของเครื่องนั้นด้วย ไม่งั้นพอต่อแล้วค่าเก่ากลับมาทับ (26/12/2026)
  var prLast = null, prUpT = 0;
  function prSave(key) {
    var id = ble.dev ? ble.dev.id : prLast;
    if (id) { var o = prof[id] = {}; PROF.forEach(function (k) { o[k] = S.pr[k]; }); }
    else if (key) Object.keys(prof).forEach(function (x) { if (PROF.indexOf(key) >= 0) prof[x][key] = S.pr[key]; });   // ข้อมูลจากรุ่นก่อน ไม่รู้ว่าเครื่องไหน
    kvSet('prof', prof); kvSet('printer', S.pr); kvSet('prUp', 0);
    prPush();
  }
  /** สำรองค่าไว้ใน ERP ตามชื่อเครื่อง → ที่อยู่เว็บเปลี่ยนหรือล้างข้อมูลเว็บ ใส่ PIN แล้วค่ากลับมา · ไม่มีเน็ตไม่เป็นไร เปิดแอปครั้งหน้าส่งใหม่ */
  function prKind() { var u = navigator.userAgent; return /iPhone/.test(u) ? 'iphone' : /iPad/.test(u) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ? 'ipad' : /Android/.test(u) ? 'android' : 'pc'; }
  function prPush() {
    clearTimeout(prUpT);
    prUpT = setTimeout(function () {
      if (!S.token) return;
      var j = JSON.stringify(S.pr);
      api('POST', '/printer', { kind: prKind(), printer: S.pr }).then(function (r) { if (r.ok && j === JSON.stringify(S.pr)) return kvSet('prUp', 1); }).catch(function () {});
    }, 1200);
  }
  function prRestore() {
    return kvGet('printer').then(function (p) {
      if (p) return null;
      return api('GET', '/printer?kind=' + prKind()).then(function (r) {
        var o = r.ok && r.data && r.data.printer; if (!o) return null;
        for (var k in S.pr) if (typeof o[k] === 'number') S.pr[k] = o[k];
        return Promise.all([kvSet('printer', S.pr), kvSet('prUp', 1)]).then(function () { if (S.view === 'day') render(); });
      });
    }).catch(function () {});
  }
  function prPicked(d) {
    var o = prof[d.id];
    prLast = d.id; kvSet('prLast', d.id);
    if (o) PROF.forEach(function (k) { if (o[k] != null) S.pr[k] = o[k]; });
    prSave();
    (function show() { if (S.view !== 'day') return; if (touching) setTimeout(show, 80); else render(); })();
  }
  // วาดจอใหม่ระหว่างนิ้วแตะปุ่มอยู่ = การกดหาย → รอให้ยกนิ้วก่อน
  var touching = false;
  document.addEventListener('pointerdown', function () { touching = true; }, true);
  ['pointerup', 'pointercancel'].forEach(function (n) { document.addEventListener(n, function () { setTimeout(function () { touching = false; }, 60); }, true); });
  function prRender() {
    dayShow();
    if (S.view !== 'done') return;
    if (touching) { setTimeout(prRender, 80); return; }
    render();
  }
  function prBle(job, b) {
    var ks = job.parts[job.i];
    function key(k) { return job.uuid + k; }
    function clear(v) { ks.forEach(function (k) { if (ble.going[key(k)] === v) delete ble.going[key(k)]; }); }
    if (ble.busy) {   // ใบก่อนหน้ายังส่งไม่เสร็จ → ต่อคิวไว้ พิมพ์ต่อเอง
      if (ks.some(function (k) { return ble.going[key(k)]; }) || ble.wait.length > 3) { toast('ใบนี้กำลังพิมพ์อยู่ รอสักครู่', true); return; }
      ks.forEach(function (k) { ble.going[key(k)] = 'wait'; });
      ble.wait.push([job, b]);
      prRender();
      return;
    }
    var bytes, run = ++ble.run, t0 = 0;
    S.prHint = false;
    if (!ble.wait.length) ble.going = {};
    ks.forEach(function (k) { ble.going[key(k)] = run; });
    prRender();
    bleOpen(run).then(function (ch) {
      ble.busy = true; bleStep(run, 'กำลังส่งใบไป ' + bleName());
      t0 = Date.now();
      bytes = prBytes(ks, b, job.copies);   // หลังเลือกเครื่องแล้ว จึงใช้ค่าของเครื่องนั้น
      return bleSend(ch, bytes);
    }).then(function () {
      ble.busy = false; bleNote('ส่งไป ' + bleName() + ' ครบแล้ว ' + hhmm(nowStr()) + ' (' + Math.round(bytes.length / 1024) + ' KB ใน ' + ((Date.now() - t0) / 1000).toFixed(1) + ' วินาที)');
      return prMark(job, ks, 'sent');
    }, function (e) {
      var picked = !!ble.dev, msg = bleFail(run, e);
      if (msg && !picked && ks[0] === 'd') toast(/cancel|NotFound/i.test(msg) ? 'ยังไม่ได้เลือกปริ้นเตอร์ จึงยังไม่ได้พิมพ์' : msg, true);
      return msg && picked ? prMark(job, ks, 'err', msg).then(function () { if (ks[0] === 'd' && !popupOpen()) toast('พิมพ์ใบสรุปไม่สำเร็จ · ' + msg, true); }) : null;   // ยังไม่ได้เลือกเครื่อง = ยังไม่ได้พิมพ์
    }).then(function () {
      clear(run);
      if (run === ble.run && ble.bad) { ble.wait = []; ble.going = {}; }   // ต่อไม่ได้ → ไม่ฝืนพิมพ์ใบที่รอ
      var nx = run === ble.run && !ble.busy ? ble.wait.shift() : null;
      if (nx) prBle(nx[0], nx[1]);
      else prRender();
    });
  }
  /** Safari: แชร์ภาพใบ (ใบเสร็จ + ใบครัวต่อกัน) ให้แอปของปริ้นเตอร์ */
  function prShare(job, b) {
    var ks = job.parts[job.i], cvs = ks.map(function (k) { return slipCanvas(slip(k, b, job.copies[k])); }), all = document.createElement('canvas'), y = 0;
    all.width = cvs[0].width; all.height = cvs.reduce(function (t, c) { return t + c.height + 60; }, 0);
    var c2 = all.getContext('2d'); c2.fillStyle = '#fff'; c2.fillRect(0, 0, all.width, all.height);
    cvs.forEach(function (c) { c2.drawImage(c, 0, y); y += c.height + 60; });
    var bin = atob(all.toDataURL('image/png').split(',')[1]), u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    var data = { files: [new File([u8], (ks[0] === 'd' ? 'summary-' + b.sale_date : 'queue-' + b.queue_no) + '.png', { type: 'image/png' })] };
    if (!navigator.canShare(data)) { toast('เบราว์เซอร์นี้แชร์ภาพใบไม่ได้', true); return; }
    navigator.share(data).then(function () { return prMark(job, ks, 'sent'); }).then(function () { dayShow(); if (S.view === 'done') render(); }, function (e) {
      if (!e || e.name !== 'AbortError') toast('แชร์ภาพใบไม่สำเร็จ ลองกดอีกครั้ง', true);
    });
  }
  function prSend(job, b) {
    var mode = prMode();
    if (mode === 'ble') { S.prNext = null; prBle(job, b); return; }
    if (mode === 'share') { S.prNext = null; prShare(job, b); return; }
    if (mode === 'none') { toast('ลิงก์นี้พิมพ์ไม่ได้ ให้เปิด POS ผ่านลิงก์ที่ขึ้นต้นด้วย https', true); return; }
    S.prNext = null; S.prHint = false; S.prWait = job; S.prAt = Date.now();
    kvSet('prjob', job);
    clearTimeout(S.prTimer);
    S.prTimer = setTimeout(function () {   // แอปพิมพ์ไม่เปิดขึ้นมา (ยังไม่ได้ลง / กดยกเลิก)
      if (S.prWait !== job) return;
      S.prHint = true;
      if (S.view === 'done') render(); else toast('ถ้าแอป ' + prApp() + ' ไม่เปิดขึ้นมา ให้ลงแอปจาก ' + STORE + ' ก่อน', true);
    }, 5000);
    location.href = (mode === 'rawbt' ? prRawUrl : prUrl)(job.parts[job.i], b, job.copies);
  }
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') prLeft(); else rdRemind(); });
  window.addEventListener('blur', function () { if (prMode() === 'rawbt') prLeft(); });   // RawBT อาจเปิดเป็นหน้าต่างซ้อน หน้านี้ไม่ถูกซ่อน
  function prLeft() {
    var job = S.prWait;
    if (!job) return;
    S.prWait = null; clearTimeout(S.prTimer);
    if (Date.now() - S.prAt > 60000) return;   // พับจอเองทีหลัง ไม่ใช่การเปิดแอปพิมพ์
    // เปิดจากไอคอนหน้าจอ ผลพิมพ์อาจกลับไปเปิดใน Safari แทน → หน้านี้รู้แค่ "ส่งไปพิมพ์แล้ว" และให้กดใบถัดไปเอง
    if (job.i + 1 < job.parts.length) S.prNext = { id: job.id, uuid: job.uuid, date: job.date, test: job.test, from: job.from, copies: job.copies, parts: job.parts, i: job.i + 1 };
    prMark(job, job.parts[job.i], 'sent').then(function () { dayShow(); if (S.view === 'done') render(); });
  }
  function prErr(code, msg) {
    var t = { 4: 'ต่อปริ้นเตอร์ไม่ได้ ดูว่าเปิดเครื่องและบลูทูธอยู่', 5: 'ปริ้นเตอร์ไม่พร้อม ดูว่าเปิดอยู่ ฝาปิดสนิท และมีกระดาษ', 6: 'ปริ้นเตอร์ไม่ตอบ ลองพิมพ์อีกครั้ง', 7: 'ปริ้นเตอร์หยุดกลางคัน ดูกระดาษแล้วพิมพ์อีกครั้ง',
      3: 'ใบยาวเกิน 1 เมตร ให้พิมพ์แยกใบ', 15: 'ยังไม่ได้เลือกปริ้นเตอร์ในแอป PassPRNT', 1000: 'ยังไม่ได้อนุญาตบลูทูธให้แอป PassPRNT' };
    return t[code] || 'พิมพ์ไม่สำเร็จ (' + code + (msg ? ' ' + msg : '') + ')';
  }
  /** อ่านผลจาก PassPRNT ใน URL แล้วล้างออก (กันอ่านซ้ำตอนโหลดหน้าใหม่) */
  function prReturn() {
    var m = /[?&]\$?passprnt_code=(-?\d+)/.exec(location.search), t = /[?&]\$?passprnt_message=([^&]*)/.exec(location.search), msg = '';
    if (!m) return null;
    try { msg = decodeURIComponent(t ? t[1].replace(/\+/g, ' ') : ''); } catch (e) {}
    history.replaceState(null, '', location.pathname);
    return { code: +m[1], msg: msg };
  }
  /** กลับมาจาก PassPRNT → บันทึกผล เปิดหน้าคิวของบิลเดิม แล้วส่งใบถัดไป · คืน false = ไม่ใช่งานพิมพ์ของหน้านี้ */
  function prResume(ret) {
    return kvGet('prjob').then(function (job) {
      if (!job || !S.pack) return false;
      var ok = ret.code === 0, more = ok && job.i + 1 < job.parts.length;
      if (tabs) tabs.postMessage('moved');
      return kvSet('prjob', null).then(function () {
        return prMark(job, job.parts[job.i], ok ? 'ok' : 'err', ok ? '' : prErr(ret.code, ret.msg));
      }).then(function () { return job.test ? prSample() : isClose(job.uuid) ? kvGet(job.uuid.split('#')[0]) : getOne('bills', job.uuid).then(function (x) { return x || S.held.filter(function (y) { return y.uuid === job.uuid; })[0]; }); }).then(function (b) {
        if (!b || (!job.test && b.event_id !== S.eventId)) return false;
        var dv = job.test || isClose(job.uuid);   // ใบทดลองและใบสรุป กลับไปหน้าสรุปยอดขาย
        if (dv) { S.dayDate = job.test ? today() : b.sale_date; S.dayFilter = 'all'; }
        S.done = dv ? null : b; S.doneFrom = job.from;
        return (dv ? loadDay() : Promise.resolve()).then(function () {
          go(dv ? 'day' : 'done');
          if (!ok) { if (dv) toast(prErr(ret.code, ret.msg), true); }   // บิลจริง: ข้อความอยู่ในการ์ดพิมพ์แล้ว
          else if (!more) toast('พิมพ์' + prNames(job.parts[job.i]) + 'แล้ว');
          else {
            job.i++; S.prNext = job;   // ถ้า Safari ไม่ยอมให้เปิดแอปเอง ปุ่ม "พิมพ์...ต่อ" ยังอยู่บนจอ
            setTimeout(function () { if (S.prNext === job && S.view === (dv ? 'day' : 'done')) prSend(job, b); }, 500);
          }
          return true;
        });
      });
    });
  }
  // PassPRNT เปิด POS กลับมาเป็นแท็บใหม่ → แท็บเก่าหยุดทำงาน กันขายสองแท็บพร้อมกัน
  var tabs = window.BroadcastChannel ? new BroadcastChannel('gdpos-tab') : null;
  if (tabs) tabs.onmessage = function (e) {
    if (e.data !== 'moved' || navigator.standalone) return;
    clearTimeout(S.prTimer); clearInterval(syncTimer); S.prWait = S.prNext = null;
    if (popupOpen()) Swal.close();
    go('moved'); window.close();
  };
  function viewPrNote() {
    var moved = S.view === 'moved';
    return '<div class="done"><h2>' + (moved ? 'POS เปิดอยู่ในแท็บใหม่แล้ว' : 'กลับไปที่แอป POS') + '</h2><div class="muted" style="font-size:20px">' +
      (moved ? 'ปิดแท็บนี้ได้ บิลอยู่ครบ' : (S.prRet.code === 0 ? 'พิมพ์แล้ว' : esc(prErr(S.prRet.code, S.prRet.msg))) + ' · ปิดหน้านี้ แล้วเปิด POS จากไอคอนเดิมเพื่อขายต่อ') + '</div>' +
      '<button class="btn lg" data-act="prReload">' + (moved ? 'ใช้แท็บนี้แทน' : 'เปิด POS ในหน้านี้') + '</button></div>';
  }
  function prPanel(b) {
    var ks = prKindsOf(b), miss = ks.filter(function (k) { return !prDone(b, k); }), focus = miss.filter(function (k) { return !ble.going[b.uuid + k]; })[0], bad = null;
    var next = S.prNext && S.prNext.uuid === b.uuid ? S.prNext : null;
    var rows = ks.map(function (k) {
      var x = prStat(b, k), c = !x ? 'no' : x.s === 'err' ? 'bad' : 'ok';
      if (c === 'bad') bad = bad || { k: k, msg: x.msg };
      return '<div class="pr-st"><span>' + PR_NAME[k] + '</span><b class="' + c + '">' + (!x ? 'ยังไม่ได้พิมพ์' : x.s === 'err' ? 'พิมพ์ไม่ออก' : (x.s === 'ok' ? 'พิมพ์แล้ว ' : 'ส่งไปพิมพ์แล้ว ') + hhmm(x.at)) + '</b></div>';
    }).join('');
    return '<section class="card pr-card"><h2>พิมพ์ใบของคิว ' + b.queue_no + '</h2>' +
      (next ? '<button class="btn pri pr-main" data-act="prNext">พิมพ์' + prNames(next.parts[next.i]) + 'ต่อ</button>' : '') +
      // 23/12/2026: แยกปุ่มต่อใบ · ปุ่มแดงทึบ = ใบที่ควรกดต่อไป กดแล้วเปลี่ยนเป็นเขียวและย้ายไปใบถัดไป
      '<div class="pr-two pr-big">' + ks.map(function (k) {
        var going = ble.going[b.uuid + k], done = prDone(b, k);
        return '<button class="btn ' + (going || done ? 'pr-ok' : k === focus && !next ? 'pri' : 'out') + '" data-act="prGo" data-v="' + k + '">' +
          (going ? 'กำลังพิมพ์' + PR_NAME[k] + '…' : done ? '✓ ' + PR_NAME[k] + '<small>กดเพื่อพิมพ์ซ้ำ</small>' : 'พิมพ์' + PR_NAME[k]) + '</button>'; }).join('') + '</div>' +
      '<div class="pr-sts">' + rows + '</div>' +
      (b.hold && b.hold.fix && miss.indexOf('k') >= 0 ? '<div class="note">รายการเปลี่ยนหลังพิมพ์ใบครัวไปแล้ว พิมพ์ใบครัวใหม่ให้ครัวด้วย (หัวใบมีคำว่า แก้ไข)</div>' : '') +
      (bad ? '<div class="note bad"><b>' + PR_NAME[bad.k] + 'พิมพ์ไม่ออก</b><br>' + esc(bad.msg) + ' · บิลบันทึกแล้ว ยอดไม่หาย</div>' : '') +
      (prMode() !== 'star' && !bad && ks.some(function (k) { var x = prStat(b, k); return x && x.s === 'sent'; }) ? '<button class="btn out lg" data-act="prFail">กระดาษไม่ออก</button>' : '') +
      (prMode() === 'ble' ? bleNoteHtml() + '<div class="pr-two"><button class="btn out lg" data-act="prPick">เลือกปริ้นเตอร์ใหม่</button><button class="btn lg" data-act="prPick" data-v="all">ดูบลูทูธทั้งหมด</button></div>' : '') +
      (S.prHint ? '<div class="note">ถ้าแอป ' + prApp() + ' ไม่เปิดขึ้นมา ให้ลงแอป ' + prApp() + ' จาก ' + STORE + ' แล้วกดพิมพ์อีกครั้ง</div>' : '') + '</section>';
  }
  function prSettings() {
    var mode = prMode(), alt = ' · ถ้าทดลองพิมพ์แล้วกระดาษไม่ออก หรือออกเป็นตัวอักษรมั่ว ให้สลับภาษาปริ้นเตอร์' + (mode === 'ble' ? ' · ถ้าใบขาดหรือมีตัวมั่วแทรก ให้เลือกการพิมพ์เป็นปรับเอง แล้วส่งช้าลงทีละขั้น · ถ้าบรรทัดท้ายติดรอยฉีก ให้เพิ่มระยะท้ายใบ' : ''), HOW = {
      rawbt: 'ลงแอป RawBT จาก Play Store แล้วเลือกปริ้นเตอร์บลูทูธในแอปนั้นก่อน' + alt,
      ble: 'ปิดแอปพิมพ์อื่นก่อน แล้วกดทดลองพิมพ์ เลือกชื่อปริ้นเตอร์จากรายการ' + alt,
      share: 'กดพิมพ์แล้วเลือกแอปของปริ้นเตอร์ในหน้าต่างแชร์ · ถ้าอยากกดครั้งเดียวออกเลย ให้เปิด POS ในแอป Bluefy',
      none: 'ลิงก์นี้พิมพ์ไม่ได้ ให้เปิด POS ผ่านลิงก์ที่ขึ้นต้นด้วย https',
      star: 'ใช้ได้เฉพาะปริ้นเตอร์ Star: ลงแอป Star PassPRNT จาก ' + STORE + ' แล้วเลือกปริ้นเตอร์ในแอปนั้นก่อน' };
    function seg(label, key, opts) {
      return '<div class="pr-set"><span>' + label + '</span><div class="dv-seg">' + opts.map(function (o) {
        return '<button class="' + (S.pr[key] === o[0] ? 'on' : '') + '" aria-pressed="' + (S.pr[key] === o[0]) + '" data-act="prSet" data-k="' + key + '" data-v="' + o[0] + '">' + o[1] + '</button>'; }).join('') + '</div></div>';
    }
    function step(label, key, pad) {   // pad = ขอบในตัวใบ (จุด) รวมไว้ให้ตัวเลขใกล้ระยะจริงบนกระดาษ
      function b(v, t) { return '<button data-act="prStep" data-k="' + key + '" data-v="' + v + '" aria-label="' + t + label + '">' + (v < 0 ? '−' : '+') + '</button>'; }
      return '<div class="pr-set"><span>' + label + '</span><div class="dv-seg pr-step">' + b(-4, 'ลด') + '<b>' + ((S.pr[key] + pad) / 8).toFixed(1) + ' มม.</b>' + b(4, 'เพิ่ม') + '</div></div>';
    }
    // ย่อเหลือบรรทัดเดียวเป็นค่าเริ่มต้น กันกดโดน (26/12/2026 Sun) · แตะแถบเพื่อเปิด ออกจากหน้านี้แล้วย่อกลับ · ทดลองพิมพ์ค้างอยู่ = เปิดไว้
    var open = S.prOpen || !!(S.prNext && S.prNext.test);
    var bar = '<button class="pr-bar" data-act="prFold" aria-expanded="' + !!open + '"><b>เครื่องพิมพ์ของเครื่องนี้</b><small>' + (S.pr.on ? (mode === 'ble' && ble.dev ? esc(bleName()) + ' · ' : '') + S.pr.w + ' มม.' : 'ปิดอยู่') + '</small>' +
      '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>';
    if (!open) return '<div class="card pr-conf fold">' + bar + '</div>';
    return '<div class="card pr-conf">' + bar + seg('พิมพ์ใบหลังรับเงิน', 'on', [[1, 'เปิด'], [0, 'ปิด']]) + (!S.pr.on ? '' :
      seg('ยี่ห้อปริ้นเตอร์', 'via', [[0, 'ทั่วไป'], [1, 'Star']]) +
      (mode === 'ble' || mode === 'rawbt' ? seg('ภาษาปริ้นเตอร์', 'lang', [[0, 'ESC/POS'], [2, 'แบบ 2'], [1, 'TSPL']]) : '') +
      (mode === 'ble' && S.pr.lang === 0 ? seg('การพิมพ์', 'sm', [[2, 'ลื่น'], [1, 'คมชัด'], [0, 'ปรับเอง']]) : '') +
      (mode === 'ble' && (S.pr.lang || !S.pr.sm) ? seg('การส่งข้อมูล', 'fast', [[3, 'เทอร์โบ'], [1, 'เร็ว'], [2, 'ปานกลาง'], [0, 'ชัวร์']]) : '') +
      (mode === 'ble' || mode === 'rawbt' ? step('ท้ายใบเสร็จ', 'tr', 23) + step('หัวใบครัว', 'hk', 14) + step('ท้ายใบครัว', 'tk', 23) : '') +
      seg('กระดาษ', 'w', [[80, '80 มม.'], [58, '58 มม.']]) + seg('ใบเสร็จลูกค้า', 'r', [[1, 'พิมพ์'], [0, 'ไม่พิมพ์']]) + seg('ใบครัว', 'k', [[1, 'พิมพ์'], [0, 'ไม่พิมพ์']]) +
      (S.pr.r && S.pr.k && mode === 'star' ? seg('พิมพ์ 2 ใบ', 'join', [[0, 'แยกใบ'], [1, 'ต่อกันใบเดียว']]) : '') +
      (prDrawer() && S.pr.r ? seg('ลิ้นชักเงิน', 'dr', [[1, 'ทุกใบเสร็จ'], [2, 'เงินสด'], [0, 'ปิด']]) + (S.pr.dr ? 
        '<div class="pr-set"><span>คำสั่งเปิดลิ้นชัก</span><b>แบบ ' + (S.pr.dp + 1) + ' จาก ' + KICKS.length + '</b></div>' +
        '<div class="pr-two"><button class="btn out lg" data-act="prDrawer">ทดลองเปิดลิ้นชัก</button><button class="btn lg" data-act="prDrawer" data-v="next">ไม่เปิด ลองแบบถัดไป</button></div><div class="muted small">เปิดเองหลังพิมพ์ใบเสร็จครั้งแรกของบิล · ใบครัวและสำเนาไม่เปิด</div>' : '') : '') +
      '<div class="muted small">' + HOW[mode] + '</div>' +
      (prMode() === 'ble' ? bleNoteHtml() + '<div class="pr-two"><button class="btn out lg" data-act="prPick">เลือกปริ้นเตอร์ใหม่</button><button class="btn lg" data-act="prPick" data-v="all">ดูบลูทูธทั้งหมด</button></div>' : '') +
      (S.prNext && S.prNext.test ? '<button class="btn pri lg" data-act="prNext">พิมพ์' + prNames(S.prNext.parts[S.prNext.i]) + 'ต่อ</button>' : '') +
      '<div class="pr-two"><button class="btn lg" data-act="prView">ดูตัวอย่าง</button><button class="btn out lg" data-act="prTest"' + (prKinds().length ? '' : ' disabled') + '>ทดลองพิมพ์</button></div>') + '</div>';
  }
  var PAY_MS = 1000;
  function confirmPay() {
    if (S.busy) return;
    var t = totals(), c = S.pay.channel, extra = null;
    if (!S.cart.length) return;
    if (c.kind === 'CASH') { if (S.pay.recv < t.total) return; extra = { cash: r2(S.pay.recv), change: r2(S.pay.recv - t.total) }; }
    if (c.kind === 'PROMPTPAY' && S.pay.qr) extra = { qr: S.pay.qr };
    S.busy = true;
    // เงินสด: บันทึกบิลลงเครื่องทันที แล้วค่อยแสดงแอนิเมชันให้ครบ 1 วินาที (ปิดแอประหว่างนี้บิลไม่หาย และตะกร้าว่างแล้วจึงไม่คิดเงินซ้ำ) · S.paying = หยุดวาดหน้าจอและรับปุ่ม
    var t0 = Date.now(), gb = c.kind === 'CASH' ? document.querySelector('.gobtn') : null;
    if (gb) { S.paying = 1; gb.classList.add('go-on'); gb.setAttribute('aria-busy', 'true'); gb.innerHTML = '<i class="go-bar"></i><span class="go-in" role="status">' + DV_ICON.reload + 'กำลังยืนยัน…</span>'; }
    saveBill(c, extra).then(function (bill) {
      S.done = bill; S.doneFrom = ''; S.prNext = null; S.prHint = false; S.cart = []; S.disc = null; S.hold = null; saveCart();
      return Promise.all([countPending(), new Promise(function (ok) { setTimeout(ok, gb ? Math.max(0, PAY_MS - (Date.now() - t0)) : 0); })]).then(function () { S.busy = false; S.paying = 0; go('done'); sync(false); });
    }).catch(function (e) { S.busy = false; if (S.paying) { S.paying = 0; render(); } toast('บันทึกบิลไม่สำเร็จ: ' + e.message, true); });
  }

  // ---------- ปิดยอดวัน (17/12/2026): ส่งให้ครบ → ถาม ERP ว่าได้รับยอดวันนั้นเท่าไร → เทียบกับในเครื่อง
  // ใช้ก่อนนับเงิน/กดยืนยันใบที่ ERP — กันยืนยันใบก่อนบิลมาครบ (บิลที่มาทีหลังจะติด "ต้องจัดการ")
  function closeDay() {
    return loadHeld().then(function () { var l = heldHere(); return l.length ? heldBlock(l) : mergeAsk(); }).catch(function (e) { toast('ปิดยอดไม่สำเร็จ: ' + e.message, true); });
  }
  // ---------- รวมบิลหลังเที่ยงคืนเข้าวันก่อน (1/1/2027 Sun): บิลที่แอปรุ่นเก่าขึ้นวันใหม่ตอน 0:00 ทั้งที่ยังไม่ปิดยอด
  // นับเฉพาะบิลที่ขายต่อเนื่องจากคืนก่อน (ห่างกันไม่เกิน 4 ชม. และก่อน 6 โมงเช้า) 
  // ปิดยอดไปแล้วก็รวมได้ ถ้าเป็นบิลของแอปรุ่นเก่า (ไม่มีเลขรอบ) หรือขายก่อนเวลาที่ปิดยอดวันก่อน · บิลที่ขายหลังปิดยอดในรุ่นใหม่ = รอบใหม่จริง ไม่ถาม
  function mergeFind(date) {
    var ev = S.eventId, nx = addDays(date, 1);
    return Promise.all([getAll('bills'), kvGet(closeKey(ev, date)), kvGet(closeKey(ev, nx))]).then(function (r) {
      function mine(b) { return !b.rd || (r[1] ? b.sold_at <= r[1].closed_at : !r[2]); }
      function of(d) { return r[0].filter(function (b) { return b.event_id === ev && b.sale_date === d && ownBill(b); }).sort(function (a, b) { return a.sold_at < b.sold_at ? -1 : a.sold_at > b.sold_at ? 1 : 0; }); }
      function ms(s) { return new Date(s.replace(' ', 'T')).getTime(); }
      var old = of(date), next = of(nx), got = [], t;
      if (!old.length || !next.length) return null;
      t = ms(old[old.length - 1].sold_at);
      next.every(function (b) { if (!mine(b) || b.sold_at >= nx + ' 06:00:00' || ms(b.sold_at) - t > 4 * 3600e3) return false; t = Math.max(t, ms(b.sold_at)); got.push(b); return true; });
      return got.length ? { ev: ev, date: date, next: nx, old: old, got: got, left: next.length - got.length } : null;
    });
  }
  function mergeAsk() {
    var date = S.dayDate || dayHome();
    if (!S.token || S.syncing || S.act || S.busy) return closeAsk();
    return mergeFind(date).then(function (m) { return m || mergeFind(addDays(date, -1)); }).then(function (m) {
      if (!m) return closeAsk();
      function paid(l) { return l.filter(function (b) { return b.status !== 'VOID'; }); }
      var g = m.got, qs = g.map(function (b) { return b.queue_no; }), n = paid(g).length, all = paid(m.old).length + n;
      var end = rdOn(S.rd) && S.rd.d === m.next && !m.left && !rdOthers(S.rd, m.ev).length;
      return SW.fire({
        icon: 'question', title: 'รวมบิลหลังเที่ยงคืนเข้าวันที่ ' + thDate(m.date) + '?', width: 620,
        html: '<div class="note" style="text-align:left">วันที่ ' + thDate(m.next) + ' มีบิลที่ขายต่อจากคืนก่อน <b>' + n + ' บิล</b> · ' + money(r2(paid(g).reduce(function (s, b) { return s + b.total; }, 0))) + ' บาท (คิว ' + Math.min.apply(null, qs) + ' – ' + Math.max.apply(null, qs) + ' · ' + hhmm(g[0].sold_at) + ' – ' + hhmm(g[g.length - 1].sold_at) + ')<br>' +
          'รวมแล้ววันที่ ' + thDate(m.date) + ' เป็น <b>' + all + ' บิล</b> และปิดยอดให้เลย' + (end ? ' บิลถัดไปเริ่มคิว 1' : '') + (m.left ? '<br>บิลอื่นของวันที่ ' + thDate(m.next) + ' อีก ' + m.left + ' บิล ไม่ถูกรวม' : '') + '</div>',
        showCancelButton: true, showDenyButton: true, confirmButtonText: 'รวม แล้วปิดยอด', denyButtonText: 'ไม่รวม แยกวัน', cancelButtonText: 'กลับ'
      }).then(function (x) { return x.isConfirmed ? mergeRun(m) : x.isDenied ? closeAsk() : null; });
    });
  }
  function mergeRun(m) {
    var ids = {}; m.got.forEach(function (b) { ids[b.uuid] = 1; });
    function bad(html) { S.busy = false; return SW.fire({ icon: 'error', title: 'ยังรวมบิลไม่ได้', html: html + '<br>ยอดของทั้งสองวันยังเหมือนเดิม', confirmButtonText: 'ตกลง' }); }
    S.busy = true; toast('กำลังรวมบิล…');
    return sync(false).then(function () { return Promise.all([getAll('bills'), getAll('voids')]); }).then(function (r) {
      if (r[0].some(function (b) { return ids[b.uuid] && !b.synced; }) || r[1].some(function (v) { return ids[v.bill_uuid] && !v.synced; })) return bad('บิลยังส่งเข้า ERP ไม่ครบ เช็กเน็ตแล้วลองใหม่');
      return api('POST', '/day/merge', { event_id: m.ev, date: m.date, uuids: Object.keys(ids) }).then(function (res) {
        if (!res.ok) return bad(res.status === 404 ? 'ERP ยังเป็นรุ่นเก่า ต้องอัปเดต ERP ก่อน' : esc(res.error || 'เชื่อม ERP ไม่ได้'));
        return mergeLocal(m, ids).then(function () {
          (res.data.days || []).forEach(function (d) { setAttn(d.event_id, d.date, d.status === 'OK' ? null : d.message); });
          S.busy = false; S.dayDate = m.date; S.dayFilter = 'all'; stPush();
          return loadDay();
        }).then(function () { render(); return closeDayRun(); });
      });
    }).catch(function (e) { S.busy = false; throw e; });
  }
  /** ERP ย้ายแล้ว → ย้ายในเครื่องพร้อมกันทีเดียว: วันที่ของบิล สถานะพิมพ์ และรอบขาย */
  function mergeLocal(m, ids) {
    var base = m.old.reduce(function (n, b) { return Math.max(n, b.rd || 1); }, 1), others = rdOthers(S.rd || {}, m.ev), rd = null;
    return tx2(function (bs, kv) {
      Object.keys(ids).forEach(function (u) {
        var g = bs.get(u);
        g.onsuccess = function () { var b = g.result; if (b && b.sale_date === m.next) { b.sale_date = m.date; b.rd = base + (b.rd || 1); bs.put(b); } };
      });
      var a = kv.get('pr:' + m.next), c = kv.get('pr:' + m.date), o = kv.get('round');
      o.onsuccess = function () {
        var from = (a.result && a.result.v) || {}, to = (c.result && c.result.v) || {};
        Object.keys(ids).forEach(function (u) { if (from[u]) { to[u] = from[u]; delete from[u]; } });
        kv.put({ k: 'pr:' + m.next, v: from }); kv.put({ k: 'pr:' + m.date, v: to });
        rd = o.result ? o.result.v : null;
        if (!rdOn(rd) || rd.d !== m.next || m.left) return;
        rd = rdFor(rd); rd.u = Date.now();
        if (others.length) delete rd.evs[m.ev];   // งานอื่นยังขายในรอบนี้ คิวนับต่อ
        else { rd.d = m.date; for (var i = 0; i < base; i++) rd.st.unshift(m.date + ' 00:00:00'); }
        kv.put({ k: 'round', v: rd });
      };
    }).then(function () { if (rd) S.rd = rd; return Promise.all([prLoad(m.date), prLoad(m.next)]); });
  }
  function tx2(fn) {
    return new Promise(function (resolve, reject) {
      var x = DB.transaction(['bills', 'kv'], 'readwrite');
      fn(x.objectStore('bills'), x.objectStore('kv'));
      x.oncomplete = function () { resolve(); };
      x.onerror = x.onabort = function () { reject(x.error || new Error('บันทึกในเครื่องไม่สำเร็จ')); };
    });
  }
  /** ปิดยอดของรอบที่กำลังขาย = คิวเริ่ม 1 ใหม่ → ถามก่อน กันกดพลาดระหว่างวัน */
  function closeAsk() {
    var r = S.rd, date = S.dayDate || dayHome();
    if (!S.token || !rdOn(r) || r.d !== date || S.syncing || S.act) return closeDayRun();
    var o = rdOthers(r, S.eventId);
    return ask('ปิดยอดวันที่ ' + thDate(date) + '?', 'ขายถึงคิว <b>' + r.n + '</b><br>' + (o.length ? 'คิวจะเริ่ม 1 ใหม่เมื่อปิดยอดงานนี้ด้วย: ' + esc(evNames(o)) : 'ปิดแล้ว บิลถัดไปจะเริ่มคิว <b>1</b>'), 'ปิดยอด').then(function (yes) { return yes ? closeDayRun() : null; });
  }
  /** ข้ามวันแล้วแต่เทียบกับ ERP ไม่ได้ (ไม่มีเน็ต / ERP ไม่รับบิล) → ให้จบรอบได้ ไม่งั้นยอดวันใหม่จะลงวันเก่า */
  function closeFail(ev, date, o) {
    var can = rdOn(S.rd) && S.rd.d === date && date < today();
    if (can) { o.showDenyButton = true; o.denyButtonText = 'จบรอบนี้ ส่งยอดทีหลัง'; o.html += '<div class="note" style="text-align:left;margin-top:8px">ข้ามวันแล้ว: กด "จบรอบนี้" เพื่อเริ่มวันใหม่ บิลเก่ายังอยู่ในเครื่อง · มีเน็ตแล้วต้องกลับมากดปิดยอดวันที่ ' + thDate(date) + ' อีกครั้ง</div>'; }
    return SW.fire(o).then(function (x) {
      if (!x.isDenied) return;
      return rdClose(ev, date).then(function () { render(); toast(S.rd.c ? 'จบรอบแล้ว บิลถัดไปเริ่มคิว 1' : 'คิวยังนับต่อ จนกว่าจะปิดยอด: ' + evNames(rdOthers(S.rd, ev))); });
    });
  }
  function closeDayRun() {
    if (!S.token) { toast('ต้องใส่ PIN ก่อน จึงเทียบยอดกับ ERP ได้', true); return; }
    if (S.syncing) { toast('กำลังส่งข้อมูลอยู่ รอสักครู่แล้วกดอีกครั้ง', true); return; }
    if (S.act) return;
    var date = S.dayDate || dayHome(), evId = S.eventId, me = actStart('close');
    sync(false).then(function () { return Promise.all([getAll('bills'), getAll('voids')]); }).then(function (r) {
      var mine = r[0].filter(function (b) { return b.event_id === evId && b.sale_date === date && ownBill(b); });
      var ids = {}; mine.forEach(function (b) { ids[b.uuid] = 1; });
      var paid = mine.filter(function (b) { return b.status !== 'VOID'; });
      var loc = { bills: paid.length, voids: mine.length - paid.length, total: r2(paid.reduce(function (s, b) { return s + b.total; }, 0)) };
      var unsent = mine.filter(function (b) { return !b.synced; }).length + r[1].filter(function (v) { return !v.synced && ids[v.bill_uuid]; }).length;
      var rej = mine.filter(function (b) { return !b.synced && b.sync_error; });
      var byCh = {}; paid.forEach(function (b) { var k = b.payment_channel_id; byCh[k] = byCh[k] || { name: b.channel_name, amt: 0, n: 0 }; byCh[k].amt += b.total; byCh[k].n++; });
      var head = '<div class="cd-sum"><div>ในเครื่องนี้: <b>' + loc.bills + ' บิล · ' + money(loc.total) + ' บาท</b>' + (loc.voids ? ' (ยกเลิก ' + loc.voids + ')' : '') + '</div>';
      if (unsent) {
        actFail(me);
        return closeFail(evId, date, { icon: 'warning', title: 'ยังส่งเข้า ERP ไม่ครบ', confirmButtonText: 'รับทราบ',
          html: head + '</div><div class="note' + (rej.length ? ' bad' : '') + '" style="text-align:left;margin-top:10px">ยังไม่ได้ส่ง ' + unsent + ' รายการ' +
            (rej.length ? ' · ERP ไม่รับ ' + rej.length + ' บิล: ' + esc(rej[0].sync_error) + ' — แจ้งเจ้าของร้าน' : ' · ' + esc(S.lastSyncMsg || 'เช็กเน็ต / เครื่อง ERP เปิดอยู่ไหม')) +
            '<br><b>อย่าเพิ่งกดยืนยันใบยอดขายใน ERP</b> — ส่งให้ครบก่อน (ไม่มีเน็ต: Export ไฟล์ทั้งงาน แล้วนำเข้าที่ ERP)</div>' });
      }
      return api('GET', '/day?event_id=' + evId + '&date=' + date).then(function (res) {
        if (!res.ok) actFail(me);
        if (!res.ok) return closeFail(evId, date, { icon: 'error', title: 'เทียบยอดกับ ERP ไม่ได้', html: esc(res.error || 'เชื่อม ERP ไม่ได้') + '<br>บิลส่งครบแล้ว ลองกดอีกครั้งเมื่อเน็ตดีขึ้น', confirmButtonText: 'ตกลง' });
        var e = res.data, same = e.bills === loc.bills && Math.abs(e.total - loc.total) < 0.01;
        setAttn(evId, date, e.sheet && e.sheet.status === 'ATTENTION' ? e.sheet.message : null); if (S.view === 'day') render();
        var erpCh = {}; (e.payments || []).forEach(function (p) { erpCh[p.payment_channel_id] = p; });
        var rows = Object.keys(byCh).map(function (k) {
          var x = erpCh[k] || { amount: 0, n: 0 }, ok = Math.abs(x.amount - byCh[k].amt) < 0.01;
          return '<tr><td>' + esc(byCh[k].name) + '</td><td class="n">' + money(byCh[k].amt) + '</td><td class="n' + (ok ? '' : ' bad') + '">' + money(x.amount) + '</td></tr>';
        }).join('');
        var sh = e.sheet, sheetTxt = !sh ? 'ยังไม่มีใบยอดขายของวันนี้'
          : sh.status === 'ATTENTION' ? '<span class="bad">⚠ ต้องจัดการ: ' + esc(sh.message) + '</span>'
          : sh.document_number ? 'ใบ ' + esc(sh.document_number) + (sh.document_status === 'CONFIRMED' ? ' · ยืนยันแล้ว' : ' · รอเจ้าของร้านตรวจ/ยืนยันที่ ERP') : esc(sh.message);
        // ใบสรุปยอด: ยอดตรงและปริ้นเตอร์ต่ออยู่ = พิมพ์เอง · ไม่ตรง = ให้กดเอง จะได้ไม่เปลืองกระดาษถ้าต้องปิดยอดใหม่
        var rec = mine.length ? closeRec(evId, date, mine, e) : null, canPr = !!rec && prMode() !== 'none', lastPr = 0;
        function show() { return (rec ? closeSave(rec).then(function (x) { rec = x; return prLoad(date); }) : Promise.resolve()).then(function () { if (S.view === 'day' && S.dayDate === date && !touching) render(); return popup(); }); }
        function popup() {
          return SW.fire({ showDenyButton: canPr, denyButtonText: 'พิมพ์ใบสรุปยอด', customClass: { popup: 'gd-swal', denyButton: 'ds-btn' },
            didOpen: function (el) {
              if (!canPr) return;
              S.closed = rec;
              var pb = el.querySelector('.swal2-deny');
              pb.setAttribute('data-act', 'prDay');   // เป็นปุ่มพิมพ์: เต็มจออัตโนมัติต้องไม่แย่งสิทธิ์จากการแตะ
              pb.onclick = function () { if (Date.now() - lastPr < 800) return; lastPr = Date.now(); dayPrint(rec); };
              if (same && dayAuto(rec)) { lastPr = Date.now(); dayPrint(rec); } else dayShow();
            },
             icon: same ? 'success' : 'warning', title: same ? 'ยอดตรงกับ ERP แล้ว' : 'ยอดไม่ตรงกับ ERP', width: 620, confirmButtonText: 'ตกลง',
            html: head + '<div>ERP ได้รับ: <b>' + e.bills + ' บิล · ' + money(e.total) + ' บาท</b>' + (e.voids ? ' (ยกเลิก ' + e.voids + ')' : '') + '</div></div>' +
            '<table class="t cd-t"><thead><tr><th>ช่องทาง</th><th class="n">ในเครื่อง</th><th class="n">ERP</th></tr></thead><tbody>' + rows + '</tbody></table>' +
            '<div class="note" style="text-align:left;margin-top:10px">' + sheetTxt + '</div>' + rdMsg(evId, date) +
            (same ? '' : '<div class="note bad" style="text-align:left;margin-top:8px">ถ้าใช้ POS หลายเครื่องหรือเคยนำเข้าไฟล์ ยอด ERP จะมากกว่าเครื่องนี้ได้ · ถ้า ERP น้อยกว่า: กด "ส่งข้อมูลตอนนี้" แล้วเทียบอีกครั้ง หรือ Export ไฟล์ให้เจ้าของร้าน</div>') +
            (canPr ? '<div class="ds-stat note ok" role="status" style="margin-top:10px" hidden></div>' : '') });
        }
        return rdClose(evId, date).then(function () {
        if (!same) { actFail(me); return show(); }
        return actDone(me).then(function () { return new Promise(function (r2s) { setTimeout(r2s, 900); }); }).then(show);   // ให้เห็นไอคอนสำเร็จบนปุ่มก่อน
        });
      });
    }).catch(function (e) { actFail(me); toast('ปิดยอดไม่สำเร็จ: ' + e.message, true); });
  }

  // ---------- ยอดวันนี้ / ส่งข้อมูล
  function loadDay() {
    return getAll('bills').then(function (all) {
      S.dayBills = all.filter(function (b) { return b.event_id === S.eventId && b.sale_date === S.dayDate && ownBill(b); })
        .sort(function (a, b) { return (b.rd || 1) - (a.rd || 1) || b.queue_no - a.queue_no; });
      S.eventBillCount = all.filter(function (b) { return b.event_id === S.eventId; }).length;
      S.errBills = all.filter(function (b) { return !b.synced && b.sync_error; });
      return Promise.all([prLoad(S.dayDate), kvGet(closeKey(S.eventId, S.dayDate)).then(function (v) { S.closed = v; })]);
    });
  }
  /* หน้า สรุปยอดขาย — แบบ A (Sun เลือก 17/12/2026): หน้าเดียว
   * ซ้าย = ยอดสุทธิ + ยอดตามช่องทาง (ใช้นับเงิน) + รายการบิล (กรอง ทั้งหมด/รอส่ง/ยกเลิก)
   * ขวา = กล่องสถานะ (สีบอกสถานะ + วิธีแก้) + การ์ด "ปิดร้านวันนี้" · ปุ่มเครื่องมืออยู่บนแถบหัว */
  var DV_ICON = {
    events: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10"/></svg>',
    reload: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5"/></svg>',
    lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>'
  };
  function dayState(dayRej) {
    var e = S.pack.event, at = S.attn[S.eventId + '|' + S.dayDate];
    if (S.syncing) return { c: 'blue', i: '⟳', t: 'กำลังส่งข้อมูลเข้า ERP…', d: 'รอสักครู่' };
    if (S.rejected) {
      var eb = (S.errBills || [])[0] || {};   // บิลที่มีปัญหาอาจอยู่คนละวันกับที่ดูอยู่ → ปุ่มพาไปวันนั้น
      return { c: 'red', i: '⚠', t: 'ERP ไม่รับ ' + S.rejected + ' บิล', d: (eb.queue_no ? 'บิลคิว ' + eb.queue_no + (eb.sale_date !== S.dayDate ? ' วันที่ ' + thDate(eb.sale_date) : '') + ': ' : '') + (eb.sync_error || '') + ' · โทรแจ้งเจ้าของร้าน (บิลยังอยู่ในเครื่อง ไม่หาย)',
        a: '<button class="btn" data-act="dayFilter" data-v="pending" data-date="' + esc(eb.sale_date || '') + '">ดูบิลที่มีปัญหา</button>' };
    }
    if (outOfRange(S.dayDate)) return { c: 'red', i: '📅', t: 'วันนี้อยู่นอกวันงาน', d: 'งาน ' + e.code + ' ตั้งไว้ ' + thDate(e.start_date) + ' – ' + thDate(e.end_date) + ' · ยอดวันนี้จะไม่เข้าใบยอดขาย เลือกงานใหม่ หรือให้เจ้าของร้านแก้วันงานแล้วกด "โหลดข้อมูล"', a: '<button class="btn" data-act="go" data-v="events">เปลี่ยนงาน</button>' };
    if (at) return { c: 'red', i: '⚠', t: 'ERP แจ้งให้จัดการ', d: at.msg + ' (' + hhmm(at.at) + ') · แจ้งเจ้าของร้าน' };
    if (!S.token) return { c: 'warn', i: '🔒', t: 'ต้องใส่ PIN ก่อนส่งข้อมูล', d: (S.pending ? 'รอส่ง ' + S.pending + ' รายการ · ' : '') + 'บิลเก็บในเครื่องแล้ว ขายต่อได้', a: '<button class="btn" data-act="go" data-v="login">ใส่ PIN</button>' };
    if (S.pending) return { c: 'warn', i: '⏳', t: 'รอส่ง ' + S.pending + ' รายการ', d: (S.online === false ? 'ไม่มีเน็ต หรือเครื่อง ERP ปิดอยู่ · ' : '') + 'บิลเก็บในเครื่องแล้ว ไม่หาย ระบบส่งเองเมื่อเชื่อมได้', a: '<button class="btn" data-act="syncNow"' + (S.syncing ? ' disabled' : '') + '>ลองส่งอีกครั้ง</button>' };
    return { c: 'ok', i: '✓', t: 'ส่งเข้า ERP ครบแล้ว', d: (S.lastSync ? 'ส่งล่าสุด ' + thDate(S.lastSync) + ' ' + hhmm(S.lastSync) + ' · ' : '') + 'ส่งเองอัตโนมัติเมื่อมีเน็ต' };
  }
  /** การ์ดยอดสุทธิ + ยอดตามช่องทาง (ใช้ทั้งหน้าสรุปยอดขายและหน้าดูงานอื่น) */
  function dayMoney(bills) {
    var paid = bills.filter(function (b) { return b.status !== 'VOID'; }), voids = bills.length - paid.length;
    var sum = paid.reduce(function (s, b) { return s + b.total; }, 0), disc = paid.reduce(function (s, b) { return s + b.promo_discount + b.bill_discount; }, 0);
    var byCh = {}, order = [];
    paid.forEach(function (b) {
      var k = b.payment_channel_id;
      if (!byCh[k]) { byCh[k] = { name: b.channel_name, kind: b.payment_kind, amt: 0, n: 0 }; order.push(k); }
      byCh[k].amt += b.total; byCh[k].n++;
    });
    order.sort(function (a, b) { var r = { CASH: 0, PROMPTPAY: 1 }; return (r[byCh[a].kind] == null ? 2 : r[byCh[a].kind]) - (r[byCh[b].kind] == null ? 2 : r[byCh[b].kind]); });
    return '<div class="dv-money"><div class="dv-m tot"><div class="k">ยอดขายสุทธิ</div><div class="v">' + money(sum) + '</div><div class="n">' + paid.length + ' บิล' +
      (voids ? ' · ยกเลิก ' + voids : '') + (disc > 0 ? ' · ส่วนลด ' + money(disc) + ' บาท' : '') + '</div></div>' +
      order.map(function (k) {
        var c = byCh[k], ic = c.kind === 'CASH' ? '💵 ' : c.kind === 'PROMPTPAY' ? '📱 ' : '';
        return '<div class="dv-m' + (c.kind === 'CASH' ? ' cash' : '') + '"><div class="k">' + ic + esc(c.name) + '</div><div class="v">' + money(c.amt) + '</div><div class="n">' + c.n + ' บิล</div></div>';
      }).join('') + '</div>';
  }

  // ---------- ดูงานอื่น (26/12/2026 Sun): อ่านบิลจาก ERP อย่างเดียว · ไม่แตะ S.eventId / บิลปัจจุบัน / บิลพัก / เลขคิวของงานที่ขายอยู่
  var LOOK_MS = 30000, lookTimer = null;
  function lookOpen(id) {
    if (!S.token) { toast('ต้องใส่ PIN ก่อน จึงดูงานอื่นได้', true); return; }
    var e = S.events.filter(function (x) { return x.id === id; })[0]; if (!e) return;
    S.look = { ev: e, date: sday(), bills: null, sig: '', at: '', err: '', f: 'all', n: 0 };
    go('look'); lookLoad();
  }
  function lookLoad(manual) {
    var k = S.look; if (!k) return;
    clearTimeout(lookTimer);
    var n = ++k.n; k.busy = true; if (manual) lookDraw();
    api('GET', '/look?event_id=' + k.ev.id + '&date=' + k.date + '&sig=' + encodeURIComponent(k.sig)).then(function (r) {
      if (S.look !== k || k.n !== n || S.view !== 'look') return;   // ออกไปแล้ว หรือเปลี่ยนวัน/งานระหว่างรอ
      k.busy = false;
      if (r.ok) { k.err = ''; k.at = r.data.at; k.sig = r.data.sig; if (!r.data.same) k.bills = r.data.bills; }
      else k.err = r.status === 401 ? 'ต้องใส่ PIN ใหม่ก่อน จึงดูงานอื่นได้' : r.error || 'ดึงข้อมูลไม่ได้';
      lookDraw();
      if (r.status !== 401) lookTimer = setTimeout(lookTick, LOOK_MS);
    });
  }
  function lookTick() { if (S.view !== 'look') return; if (document.hidden) { lookTimer = setTimeout(lookTick, LOOK_MS); return; } lookLoad(); }
  /** วาดใหม่โดยไม่ให้รายการบิลที่เลื่อนอยู่กระโดด */
  function lookDraw() {
    var l = document.querySelector('.v-look .dv-list'), t = l ? l.scrollTop : 0, y = window.scrollY;
    render();
    l = document.querySelector('.v-look .dv-list'); if (l) l.scrollTop = t;
    window.scrollTo(0, y);
  }
  function lookDate(date) { var k = S.look; k.date = date; k.bills = null; k.sig = ''; k.at = ''; k.err = ''; render(); lookLoad(); }
  function viewLook() {
    var k = S.look, isToday = k.date === today(), bills = k.bills || [];
    var voids = bills.filter(function (b) { return b.status === 'VOID'; }), shown = k.f === 'void' ? voids : bills;
    var rows = shown.map(function (b) {
      return '<button class="dv-br' + (b.status === 'VOID' ? ' void' : '') + '" data-act="lookBill" data-u="' + esc(b.uuid) + '"><span class="q">' + b.queue_no + '</span><span class="it"><span class="l1">' +
        b.items.map(function (i) { return esc(i.name + '×' + i.qty) + (i.note ? ' <span class="dnote">📝 ' + esc(i.note) + '</span>' : ''); }).join(', ') + '</span><span class="l2">' + billMeta(b, true) + '</span></span><span class="amt">' + money(b.total) + '</span><span class="go">›</span></button>';
    }).join('');
    var info = k.err ? '<span class="bad">' + esc(k.err) + '</span>' + (k.at ? '<br>แสดงข้อมูลเมื่อ ' + esc(k.at.slice(11)) : '') : k.at ? 'ข้อมูลใน ERP ณ ' + esc(k.at.slice(11)) + ' · อัปเดตเองทุก 30 วินาที' : 'กำลังดึงข้อมูลจาก ERP…';
    return '<header class="top dv-top"><button class="btn bk" data-act="go" data-v="events">' + ICON.menu + ' เลือกงานอื่น</button>' +
      '<div class="grow"><div class="sub">' + esc(k.ev.name + ' · ' + k.ev.code) + '</div><h1>' + (isToday ? 'ยอดขายวันนี้' : 'ยอดขายวันที่ ' + esc(thDate(k.date))) + '</h1></div>' +
      '<button class="btn dv-ib" data-act="lookNow"' + (k.busy ? ' disabled' : '') + '>' + DV_ICON.reload + (k.busy ? 'กำลังดึง…' : 'ดึงล่าสุด') + '</button></header>' +
      '<div class="lk-bar"><div class="grow"><b>กำลังดูงานอื่น ดูได้อย่างเดียว</b><div>' + info + '</div></div>' +
      (S.pack ? '<button class="btn pri" data-act="go" data-v="sell">' + ICON.back + ' กลับไปขาย ' + esc(S.pack.event.name) + '</button>' : '') + '</div>' +
      '<div class="dv-body"><div class="dv-left"><div class="row"><div class="dv-days"><button data-act="lookShift" data-d="-1" aria-label="วันก่อน">‹</button>' +
      '<div data-act="lookShift" data-d="0">' + (isToday ? 'วันนี้ · ' : '') + esc(thDate(k.date)) + '</div><button data-act="lookShift" data-d="1" aria-label="วันถัดไป">›</button></div>' +
      (isToday ? '' : '<button class="btn" data-act="lookShift" data-d="0">กลับวันนี้</button>') + '</div>' +
      (k.bills ? dayMoney(bills) + '<div class="card dv-bills"><div class="dv-bh"><b class="grow">บิล' + (isToday ? 'วันนี้' : 'วันที่ ' + esc(thDate(k.date))) + '</b><div class="dv-seg">' +
        [['all', 'ทั้งหมด ' + bills.length], ['void', 'ยกเลิก ' + voids.length]].map(function (x) { return '<button class="' + (k.f === x[0] ? 'on' : '') + '" data-act="lookFilter" data-v="' + x[0] + '">' + x[1] + '</button>'; }).join('') + '</div></div>' +
        (rows ? '<div class="dv-list' + (shown.length > 10 ? ' scroll' : '') + '">' + rows + '</div>' : '<div class="empty">' + (k.f === 'void' ? 'ไม่มีบิลในกลุ่มนี้' : 'ERP ยังไม่ได้รับบิลของวันนี้') + '</div>') + '</div>'
        : '<div class="card empty">' + (k.err ? 'ยังไม่มีข้อมูล กด "ดึงล่าสุด" เพื่อลองใหม่' : 'กำลังดึงข้อมูล…') + '</div>') + '</div></div>';
  }
  /** บรรทัดที่ 2 ของแถวบิล: เวลา · ช่องทาง · สถานะ (เรื่องที่ต้องจัดการมาก่อนส่วนลด) */
  function billMeta(b, ro) {
    var v = b.status === 'VOID', o = [(b.rd > 1 ? 'รอบ ' + b.rd + ' · ' : '') + hhmm(b.sold_at), '<span class="' + (b.payment_kind === 'CASH' ? 'c' : 'p') + '">' + esc(b.channel_name) + '</span>'];
    if (v) o.push('<span class="x">ยกเลิก' + (b.void_reason ? ': ' + esc(b.void_reason) : '') + '</span>');
    if (b.sync_error) o.push('<span class="x">ERP ไม่รับ: ' + esc(b.sync_error) + '</span>');
    else if (!ro && !b.synced) o.push('<span class="n">รอส่ง</span>');
    else if (!v) o.push('<span class="s">ส่งแล้ว</span>');
    if (!v && !ro && prMiss(b).length) o.push('<span class="n pr-miss">ยังไม่ได้พิมพ์' + prNames(prMiss(b)) + '</span>');
    if (b.discounts.length) o.push('<span class="s">' + esc(b.discounts.map(function (d) { return d.label + ' −' + money(d.amount); }).join(' · ')) + '</span>');
    return o.join(' · ');
  }
  function openPrint(b) { S.done = b; S.doneFrom = 'day'; S.prNext = null; S.prHint = false; go('done'); }
  /** ดูบิลเต็ม + ปุ่มทั้งหมดของบิล */
  function billInfo(b, ro) {
    var v = b.status === 'VOID', run = { print: openPrint, qr: qrHistory, 'void': voidPopup };
    SW.fire({
      title: 'คิว ' + b.queue_no + ' · ' + money(b.total) + ' บาท', showConfirmButton: false, showCloseButton: true, width: 480, customClass: { popup: 'gd-swal binfo' },
      html: '<div class="l2">' + billMeta(b, ro) + '</div><div class="bi-l">' + b.items.map(function (i) {
        return '<div><span>' + esc(i.name) + ' ×' + i.qty + (i.toppings && i.toppings.length ? '<small>+ ' + esc(i.toppings.map(function (t) { return t.name; }).join(', ')) + '</small>' : '') + (i.note ? '<small class="dnote">📝 ' + esc(i.note) + '</small>' : '') + '</span><b>' + money(i.line_total) + '</b></div>';
      }).join('') + '</div>' + (v || ro ? '' : (prKinds().length ? '<button class="btn pri" data-bi="print">พิมพ์</button>' : '') + (b.qr ? '<button class="btn out" data-bi="qr">ดู QR</button>' : '') + '<button class="btn danger" data-bi="void">ยกเลิกบิล</button>'),
      didOpen: function (el) {
        el.addEventListener('click', function (ev) {
          var x = ev.target.closest('[data-bi]'); if (!x || x.disabled) return;
          el.querySelectorAll('[data-bi]').forEach(function (y) { y.disabled = true; });
          var f = run[x.getAttribute('data-bi')];
          Swal.close(); setTimeout(function () { f(b); }, 0);
        });
      }
    });
  }
  function viewDay() {
    var bills = S.dayBills, home = dayHome(), isHome = S.dayDate === home, isToday = isHome && home === today();   // เลยเที่ยงคืนแล้วยังไม่ปิดยอด: หน้าหลักคือวันที่เปิดขาย
    var unsent = bills.filter(function (b) { return !b.synced; }), voids = bills.filter(function (b) { return b.status === 'VOID'; });
    var dayRej = bills.filter(function (b) { return !b.synced && b.sync_error; });
    var f = S.dayFilter || 'all', shown = f === 'pending' ? unsent : f === 'void' ? voids : bills;
    // ---- หัว: กลับ · ชื่อ · เครื่องมือ
    var head = '<header class="top dv-top"><button class="btn bk" data-act="go" data-v="sell">' + ICON.back + ' กลับหน้าขาย</button>' +
      '<div class="grow"><div class="sub">' + esc(S.pack.event.name + ' · ' + S.pack.event.code) + '</div><h1>' + (isToday ? 'ยอดขายวันนี้' : 'ยอดขายวันที่ ' + esc(thDate(S.dayDate))) + '</h1></div>' +
      '<button class="btn dv-ib" data-act="go" data-v="events">' + ICON.eye + 'ดูงานอื่น</button>' +
      loadBtn('btn dv-ib', DV_ICON.reload, 'โหลดข้อมูล', 'กำลังโหลด…') +
      '<button class="btn dv-ib" data-act="go" data-v="login">' + DV_ICON.lock + 'PIN / เครื่อง</button></header>';
    // ---- ซ้าย
    var daysw = '<div class="row"><div class="dv-days"><button data-act="dayShift" data-d="-1" aria-label="วันก่อน">‹</button>' +
      '<div data-act="dayShift" data-d="0">' + (isToday ? 'วันนี้ · ' : '') + esc(thDate(S.dayDate)) + '</div><button data-act="dayShift" data-d="1" aria-label="วันถัดไป">›</button></div>' +
      (isHome ? '<span class="muted small">กด ‹ › ดูวันอื่น</span>' : '<button class="btn" data-act="dayShift" data-d="0">' + (home === today() ? 'กลับวันนี้' : 'กลับรอบล่าสุด') + '</button>') + '</div>';
    var moneyHtml = dayMoney(bills);
    // แถวบิล 2 บรรทัดทุกแถว (26/12/2026 Sun: วันละ 300 บิล) · แตะที่รายการหรือ ⋯ = ดูบิลเต็ม
    var rows = shown.map(function (b) {
      var v = b.status === 'VOID', q = b.queue_no, u = ' data-u="' + b.uuid + '"';
      return '<div class="dv-br' + (v ? ' void' : '') + '"><span class="q">' + q + '</span>' +
        '<div class="it" data-act="billInfo"' + u + '><div class="l1">' + b.items.map(function (i) { return esc(i.name + '×' + i.qty) + (i.note ? ' <span class="dnote">📝 ' + esc(i.note) + '</span>' : ''); }).join(', ') + '</div>' +
        '<div class="l2">' + billMeta(b) + '</div></div><span class="amt">' + money(b.total) + '</span>' +
        '<span class="dv-ba">' + (v ? '' : (b.qr ? '<button class="btn out sm" data-act="qrBill"' + u + ' aria-label="ดู QR ของคิว ' + q + '">QR</button>' : '') + (prKinds().length ? '<button class="btn out sm" data-act="prBill"' + u + ' aria-label="พิมพ์บิลคิว ' + q + '">พิมพ์</button>' : '') + '<button class="btn danger sm" data-act="void"' + u + ' aria-label="ยกเลิกบิลคิว ' + q + '">ยกเลิก</button>') + '</span>' +
        '<button class="mo" data-act="billInfo"' + u + ' aria-label="ดูบิลคิว ' + q + '">⋯</button></div>';
    }).join('');
    var seg = [['all', 'ทั้งหมด ' + bills.length], ['pending', 'รอส่ง ' + unsent.length], ['void', 'ยกเลิก ' + voids.length]].map(function (x) {
      return '<button class="' + (f === x[0] ? 'on' : '') + (x[0] === 'pending' && dayRej.length ? ' bad' : '') + '" data-act="dayFilter" data-v="' + x[0] + '">' + x[1] + '</button>';
    }).join('');
    var billCard = '<div class="card dv-bills"><div class="dv-bh"><b class="grow">บิล' + (isToday ? 'วันนี้' : 'วันที่ ' + esc(thDate(S.dayDate))) + '</b><div class="dv-seg">' + seg + '</div></div>' +
      (rows ? '<div class="dv-list' + (shown.length > 10 ? ' scroll' : '') + '">' + rows + '</div>' : '<div class="empty">' + (f === 'all' ? 'ยังไม่มีบิลในวันนี้' : 'ไม่มีบิลในกลุ่มนี้') + '</div>') + '</div>';
    // ---- ขวา
    var st = dayState(dayRej);
    var stBox = '<section class="dv-st ' + st.c + '"><div class="t"><span class="ic">' + st.i + '</span><span>' + esc(st.t) + '</span></div><div class="d">' + esc(st.d) + '</div>' +
      (st.c === 'ok' ? '<div class="dv-chips"><div>รอส่ง<b>' + S.pending + '</b></div><div>ERP ไม่รับ<b>' + (S.rejected || 0) + '</b></div></div>' : '') +
      (st.a ? '<div class="dv-sa">' + st.a + '</div>' : '') + '</section>';
    var close = '<div class="card dv-close"><h3>' + (isToday ? 'ปิดร้านวันนี้' : 'ปิดยอดวันที่ ' + esc(thDate(S.dayDate))) + '</h3>' +
      (heldHere().length ? '<div class="note bad"><b>มีบิลพักรอรับเงิน ' + heldHere().length + ' ใบ · ' + money(heldSum(heldHere())) + ' บาท</b><br>รับเงินหรือยกเลิกให้หมดก่อน จึงปิดยอดได้</div><button class="btn out lg" data-act="go" data-v="held">ดูบิลพัก</button>' : '') +
      (S.token ? actBtn('close', 'btn pri dv-big', 'closeDay', isToday ? 'ปิดยอดวันนี้' : 'ปิดยอดวันที่ ' + esc(thDate(S.dayDate)), 'กดปุ่มเดียวตอนเลิกขาย ส่งบิลให้ด้วย', 'กำลังส่งบิลและเทียบยอด…', 'ซิงก์สำเร็จ ยอดตรงกัน') +
        actBtn('sync', 'btn out lg', 'syncNow', S.syncing ? 'กำลังส่ง…' : 'ส่งข้อมูลตอนนี้', 'ใช้ระหว่างวัน ไม่ใช่การปิดยอด', 'กำลังส่งข้อมูล…', 'ซิงก์สำเร็จ') +
        (S.closed && prMode() !== 'none' ? '<button class="btn out lg act" data-act="prDay">' + dayBtn(S.closed) + '</button>' : '')
        : '<button class="btn pri dv-big" data-act="go" data-v="login">ใส่ PIN เพื่อส่งข้อมูล</button>') + '</div>';
    var foot = '<div class="dv-foot"><span>ไม่มีเน็ตทั้งวัน?</span><a href="#" data-act="export">Export ไฟล์ส่งเจ้าของร้าน (' + (S.eventBillCount || 0) + ' บิล) ›</a></div>' +
      '<div class="dv-foot"><span>เครื่อง: ' + esc(S.device || '-') + '</span></div>';
    return head + '<div class="dv-body"><div class="dv-left">' + updateBanner() + daysw + moneyHtml + billCard + '</div><aside class="dv-right">' + stBox + close + prSettings() + foot + '</aside></div>';
  }
  function addDays(ymd, n) { var d = new Date(ymd + 'T00:00:00'); d.setDate(d.getDate() + n); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }

  // ================================================================== การกด
  // กันกดซ้ำรัวๆ (10/12/2026): ปุ่มเดิมกดซ้ำเร็วเกินไปจะไม่ทำงาน — ปุ่มงานหนัก (จ่ายเงิน/ส่งข้อมูล/เปลี่ยนหน้า) เว้น 0.8 วิ
  var SLOW = { hold: 1, holdOpen: 1, holdPrint: 1, holdCancel: 1, prGo: 1, prNext: 1, prTest: 1, prDrawer: 1, prBill: 1, prDay: 1, prBack: 1, closeDay: 1, note: 1, payOk: 1, pay: 1, pickEvent: 1, look: 1, lookNow: 1, reloadPack: 1, reloadEvents: 1, syncNow: 1, export: 1, appUpdate: 1, nextBill: 1, go: 1, clear: 1, disc: 1, 'void': 1, editTop: 1, qrZoom: 1, guide: 1 };
  var FAST = { cashKey: 1, pin: 1 };   // ตัวเลข ตั้งใจกดซ้ำได้ (แต่กันเด้งซ้ำจากนิ้วเดียว)
  var lastTap = { k: '', t: 0 };
  // ---------- เต็มจออัตโนมัติ (25/12/2026)
  // เบราว์เซอร์ยอมให้เต็มจอเฉพาะตอนมีการแตะ → เข้าเต็มจอที่การแตะครั้งแรก และกลับเข้าเองเมื่อหลุด (iPad หลุดทุกครั้งที่แป้นพิมพ์ขึ้น)
  // S.full: 1 = อัตโนมัติ (ค่าเริ่มต้นของจอสัมผัส) · 0 = ปิด · จำใน kv 'full'
  var TOUCH = !!(window.matchMedia && matchMedia('(pointer: coarse)').matches), fullBad = 0;
  // window.chrome = Chrome บนคอมที่จำลองจอโทรศัพท์ (DevTools) ไม่ใช่ Bluefy
  // Bluefy (เบราว์เซอร์บน iPad/iPhone ที่มี Web Bluetooth): สั่งเต็มจอจากหน้าเว็บไม่ได้ผล ต้องใช้เมนู Enter Fullscreen ของแอปเอง → ไม่สั่ง แสดงวิธีแทน
  function bluefy() { return !!navigator.bluetooth && !window.chrome && (/iPad|iPhone/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)); }
  function fullAsk() { var h = document.documentElement; return bluefy() ? null : h.requestFullscreen || h.webkitRequestFullscreen; }
  function fullOn() { return !!(document.fullscreenElement || document.webkitFullscreenElement); }
  function fullApp() { return navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches); }   // เปิดจากไอคอน = ไม่มีแถบเบราว์เซอร์อยู่แล้ว
  function fullEnter() {
    function no() { fullBad++; }
    try { var p = fullAsk().call(document.documentElement); if (p && p.then) p.then(function () { fullBad = 0; }, no); } catch (e) { no(); }
  }
  function fullBtn() {
    if (fullApp()) return '';
    var ask = !!fullAsk(), t = !ask ? 'วิธีเปิดเต็มจอ' : 'เต็มจอ: ' + (S.full ? 'เปิด' : 'ปิด');
    return '<button class="btn' + (ask ? (S.full ? ' fs-on' : ' fs-off') : '') + '" data-act="full"' + (ask ? ' aria-pressed="' + !!S.full + '"' : '') + ' aria-label="' + t + '" title="' + t + '">' + ICON.full + '<span class="lb">' + t + '</span></button>';
  }
  function fullToggle() {
    if (!fullAsk()) { SW.fire({ title: 'วิธีเปิดเต็มจอ', confirmButtonText: 'รับทราบ', html: bluefy() ? '<p>เปิดหน้าตั้งค่าของแอป Bluefy แล้วกด <b>Enter Fullscreen</b></p>' : '<p>กดแชร์ แล้วเลือกเพิ่มไปยังหน้าจอโฮม จากนั้นเปิด POS จากไอคอน</p>' }); return; }
    S.full = S.full ? 0 : 1; fullBad = 0; kvSet('full', S.full);
    if (S.full && !fullOn()) fullEnter();
    if (!S.full && fullOn()) (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    render();
  }
  document.addEventListener('click', function (ev) {
    if (!S.full || fullOn() || fullApp() || !fullAsk() || fullBad > 2) return;
    var t = ev.target, el = t.closest && t.closest('[data-act]'), a = el ? el.getAttribute('data-act') : '';
    if (a === 'full' || a === 'export' || /^pr[A-Z]/.test(a)) return;   // ปุ่มพิมพ์ใช้สิทธิ์จากการแตะเปิดรายการบลูทูธ ห้ามแย่ง
    if ((t.closest && t.closest('input, textarea, select, label')) || /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName)) return;   // แป้นพิมพ์เปิดอยู่
    fullEnter();
  }, true);
  // iPhone เต็มจอแต่เบราว์เซอร์ไม่บอกขอบบน (safe-area = 0) → หัวจอไปอยู่ใต้แถบนาฬิกา แตะไม่ติด (26/12/2026) · เว้นขอบบนเอง · ไม่ใช้กับ Chrome จำลองจอบนคอม
  function topGap() {
    var h = document.documentElement, g = 0;
    if (/iPhone/.test(navigator.userAgent) && !window.chrome && innerHeight > innerWidth && innerHeight >= screen.height - 2) {
      var p = document.createElement('div'); p.style.cssText = 'position:fixed;top:0;height:env(safe-area-inset-top,0px);visibility:hidden'; h.appendChild(p);
      if (p.offsetHeight < 20) g = screen.height >= 812 ? 59 : 20;   // มีรอยบาก/เกาะ : จอปุ่มโฮม
      h.removeChild(p);
    }
    if (g) h.style.setProperty('--safe-t', g + 'px'); else h.style.removeProperty('--safe-t');
  }
  ['resize', 'orientationchange', 'pageshow', 'fullscreenchange', 'webkitfullscreenchange'].forEach(function (n) { window.addEventListener(n, function () { setTimeout(topGap, 60); }); });
  topGap();
  ['fullscreenchange', 'webkitfullscreenchange'].forEach(function (n) {
    document.addEventListener(n, function () {
      document.documentElement.classList.toggle('fs-touch', fullOn() && TOUCH);
      document.documentElement.classList.toggle('fs-ios', fullOn() && /iPhone/.test(navigator.userAgent) && !window.chrome);
      if (!fullOn() && !TOUCH && S.full) { S.full = 0; kvSet('full', 0); if (S.view === 'day') render(); }   // คอม: กด Esc = เลิกเต็มจอ
    });
  });
  document.addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-act]');
    if (!el) return;
    var a = el.getAttribute('data-act');
    if (el.tagName === 'A') ev.preventDefault();
    if (el.disabled || S.paying || popupOpen()) return;
    var d = el.dataset, now = Date.now(), key = a + '|' + (d.id || d.i || d.v || d.k || d.d || d.u || d.doc || '');
    var gap = SLOW[a] ? 800 : (FAST[a] ? 90 : 250);
    if (lastTap.k === key && now - lastTap.t < gap) return;
    if (SLOW[a] && lastTap.slow && now - lastTap.t < 400 && !(a === 'prGo' && lastTap.k.indexOf('prGo|') === 0)) return;   // กดปุ่มหนักคนละปุ่มติดกันเร็วๆ
    lastTap = { k: key, t: now, slow: !!SLOW[a] };
    switch (a) {
      case 'full': fullToggle(); return;
      case 'go':
        if (d.v === 'day') { S.dayDate = dayHome(); S.dayFilter = 'all'; loadDay().then(function () { go('day'); }); return; }
        if (d.v === 'events') { go('events'); loadEvents().then(render); return; }
        if (d.v === 'held') { loadHeld().then(function () { go('held'); }); return; }
        if (d.v === 'login') { S.pin = ''; S.pinMsg = ''; }
        go(d.v);
        if (d.v === 'sell' || d.v === 'open') afterRenderSell();
        return;
      case 'pin': pinKey(d.k); return;
      case 'guide':
        if (S.view !== 'guide') S.guideBack = S.view;
        S.guideDoc = d.doc; go('guide');
        if (!S.guide) loadGuide().then(function () { if (S.view === 'guide') render(); });
        return;
      case 'guideBack': go(S.guideBack || (S.pack ? 'open' : 'login')); if (S.view === 'look') lookLoad(); return;
      case 'guideJump': var gs = document.getElementById('g' + d.i); if (gs) gs.scrollIntoView({ behavior: 'smooth', block: 'start' }); return;
      case 'reloadEvents': loadEvents().then(render); return;
      case 'look': lookOpen(+d.id); return;
      case 'lookNow': lookLoad(true); return;
      case 'lookShift': lookDate(+d.d === 0 ? sday() : addDays(S.look.date, +d.d)); return;
      case 'lookFilter': S.look.f = d.v; render(); return;
      case 'lookBill': var lb = (S.look.bills || []).filter(function (x) { return x.uuid === d.u; })[0]; if (lb) billInfo(lb, true); return;
      case 'pickEvent':
        var id = +d.id;
        var hn = heldHere().length, evn = S.events.filter(function (x) { return x.id === id; })[0] || {}, why = [];
        if (S.pack) why.push('บิลที่ขายต่อจากนี้จะเข้ายอดของงานนี้ · ถ้าจะดูยอดอย่างเดียว ให้กด "ดูยอด"');
        if (S.cart.length && !S.hold) why.push('รายการที่กดค้างไว้ยังไม่จ่ายของงานเดิม เก็บไว้ให้ กลับไปงานเดิมแล้วขายต่อได้');
        if (hn) why.push('งานเดิมมีบิลพักรอรับเงิน ' + hn + ' ใบ ยังเก็บไว้ให้ ต้องกลับไปที่งานเดิมเพื่อรับเงิน');
        (S.pack && id !== S.eventId ? ask('ย้ายเครื่องนี้ไปขายงาน ' + esc(evn.name || '') + '?', why.join('<br>'), 'ย้ายมาขาย') : Promise.resolve(true)).then(function (yes) {
        if (!yes) return;
        // บิลพักที่เปิดอยู่: เก็บกลับเข้ารายการก่อนเปลี่ยนงาน
        return (id !== S.eventId && S.hold && S.cart.length ? holdSave(S.hold.name) : Promise.resolve()).then(function () {
        var was = S.eventId;   // loadPack เปลี่ยน S.eventId ให้แล้วตอนโหลดเสร็จ จึงต้องจำงานเดิมไว้ก่อน
        toast('กำลังโหลดเมนูของงาน…');
        // เก็บรายการที่กดค้างของงานเดิมลงเครื่องก่อน แล้วค่อยเปลี่ยนงาน (แอปปิดกลางทางก็ไม่หาย)
        return (id !== was ? cartKeep(was) : Promise.resolve()).then(function () { return loadPack(id, true); }).catch(function (e) {
          return loadPack(id, false).then(function () { toast('ใช้เมนูที่เก็บไว้ในเครื่อง (' + e.message + ')', true); });
        }).then(function () {
          if (id !== was) return cartKeep(was).then(function () { return cartTake(id); });
        }).then(function () {
          if (!S.hold) S.cart = S.cart.filter(function (l) { return S.menuById[l.menu_id]; });
          saveCart(); S.cat = 'ALL'; go('open'); afterRenderSell();
        });
        }).catch(function (e) { toast(e.message, true); });
        });
        return;
      case 'reloadPack':
        reloadPack();
        return;
      case 'soldout': soPopup(); return;
      case 'devPick': devPick(S.devs[+d.i]); return;
      case 'devAdd': devAdd(); return;
      case 'devList': devList().then(function () { go('dev'); }, devFail); return;
      case 'devBack': devList().then(function () {
        var me = S.devs.filter(function (x) { return x.name === S.device; })[0];
        if (me) devPick(me); else go('dev');
      }, devFail); return;
      case 'cat': S.cat = d.id === 'ALL' ? 'ALL' : +d.id; render(); afterRenderSell(); return;
      case 'add': addMenu(+d.id); afterRenderSell(); return;
      case 'qty':
        var l = S.cart[+d.i]; if (!l) return;
        if (+d.d > 0 && soLine(l)) { toast(soLine(l) + ' หมดชั่วคราว เพิ่มจำนวนไม่ได้', true); return; }
        l.qty += +d.d; if (l.qty <= 0) S.cart.splice(+d.i, 1);
        saveCart(); render(); afterRenderSell(); return;
      case 'clear':
        ask('ล้างบิลนี้?', 'รายการในบิลปัจจุบันจะถูกลบทั้งหมด', 'ล้างบิล', true).then(function (yes) { if (yes) { S.cart = []; S.disc = null; saveCart(); render(); } });
        return;
      case 'hold': if (rdLate()) { rdRemind(); return; } holdPopup(); return;
      case 'holdOpen': holdOpen(d.u); return;
      case 'holdCancel': holdCancel(d.u); return;
      case 'holdPrint':
        var hb = S.held.filter(function (x) { return x.uuid === d.u; })[0]; if (!hb) return;
        S.done = hb; S.doneFrom = 'held'; S.prNext = null; S.prHint = false; go('done'); return;
      case 'note': notePopup(+d.i); return;
      case 'editTop':
        var ln = S.cart[+d.i], sel = {}; if (!ln) return; ln.toppings.forEach(function (t) { sel[t.id] = 1; });
        toppingPopup(ln.menu_id, sel, ln.qty, +d.i); return;
      case 'disc': discountPopup(); return;
      case 'pay':
        if (rdLate()) { rdRemind(); return; }
        var ch = S.pack.channels.filter(function (c) { return c.id === +d.id; })[0];
        if (!ch || !S.cart.length) return;
        S.pay = { channel: ch, recv: 0, mode: 'zero' };   // เริ่ม 0 ทุกครั้ง (11/12/2026)
        go(ch.kind === 'CASH' ? 'cash' : ch.kind === 'PROMPTPAY' ? 'qr' : 'other'); return;
      case 'cashQuick': S.pay.recv = +d.v; S.pay.mode = 'quick'; render(); return;
      case 'cashKey':
        if (d.k === 'ล้าง') { S.pay.recv = 0; S.pay.mode = 'zero'; }
        else if (d.k === '⌫') { S.pay.recv = S.pay.mode === 'key' ? Math.floor(S.pay.recv / 10) : 0; S.pay.mode = 'key'; }
        else {
          if (S.pay.mode !== 'key') S.pay.recv = 0;
          var nv = Math.floor(S.pay.recv) * 10 + (+d.k);
          S.pay.recv = Math.min(999999, nv); S.pay.mode = 'key';
        }
        render(); return;
      case 'payOk': confirmPay(); return;
      case 'appUpdate':
        // ล้างไฟล์แอปที่เก็บไว้ (ไม่แตะบิลใน IndexedDB) แล้วโหลดใหม่จากเน็ต — กดตอนมีเน็ตเท่านั้น
        if (navigator.onLine === false) { toast('ต้องมีเน็ตก่อนอัปเดต', true); return; }
        ask('อัปเดตแอปเลย?', S.cart.length ? 'บิลที่ยังไม่จ่ายเก็บไว้ให้หลังอัปเดต' : 'บิลในเครื่องไม่หาย', 'อัปเดต').then(function (yes) {
        if (!yes) return;
        try { sessionStorage.setItem('gd_pos_upd', S.serverApp); } catch (e) {}
        toast('กำลังอัปเดตแอป…');
        Promise.resolve(window.caches ? caches.keys().then(function (ks) { return Promise.all(ks.filter(function (k) { return k.indexOf('gdpos-') === 0; }).map(function (k) { return caches.delete(k); })); }) : null)
          .then(function () { return navigator.serviceWorker ? navigator.serviceWorker.getRegistration().then(function (r) { return r && r.update(); }) : null; })
          .catch(function () {}).then(function () { location.reload(); });
        });
        return;
      case 'billInfo':
        var bi = S.dayBills.filter(function (x) { return x.uuid === d.u; })[0]; if (bi) billInfo(bi); return;
      case 'qrBill':
        var qb = S.dayBills.filter(function (x) { return x.uuid === d.u; })[0]; if (qb && qb.qr) qrHistory(qb); return;
      case 'qrZoom':
        SW.fire({ imageUrl: S.pack.promptpay.image || '', imageAlt: 'QR ของร้าน', showConfirmButton: false, showCloseButton: true, width: 'auto', padding: '10px', customClass: { popup: 'gd-swal qrpop' } });
        return;
      case 'nextBill': S.prNext = null; S.prHint = false; go('sell'); afterRenderSell(); return;
      case 'prGo': prStart(d.v.split(''), S.done); return;
      case 'prNext': var nj = S.prNext; if (nj) prSend(nj, nj.test ? prSample() : S.done); return;
      case 'prPick': blePick(d.v === 'all'); return;
      case 'prFail':   // RawBT ไม่บอกผล → ให้คนขายบอกเอง ใบที่พิมพ์ใหม่จะได้ไม่ขึ้นว่าสำเนา
        var fb = S.done, fk = prKindsOf(fb).filter(function (k) { return (prStat(fb, k) || {}).s === 'sent'; });
        prMark({ id: Date.now(), uuid: fb.uuid, date: fb.sale_date }, fk, 'err', 'ดูว่าปริ้นเตอร์เปิดอยู่ มีกระดาษ และเลือกเครื่องถูกตัว').then(render);
        return;
      case 'prTest': S.doneFrom = ''; prStart(prKinds(), prSample(), true); return;
      case 'prBill':
        var pb = S.dayBills.filter(function (x) { return x.uuid === d.u; })[0]; if (pb) openPrint(pb); return;
      case 'prDay': if (S.closed) dayPrint(S.closed); return;
      case 'prBack': S.prNext = null; if (S.doneFrom === 'held') { loadHeld().then(function () { go('held'); }); return; } S.dayDate = S.done.sale_date; loadDay().then(function () { go('day'); }); return;
      case 'prReload': location.reload(); return;
      case 'prDrawer':
        if (d.v === 'next') {
          if (ble.busy) { toast('กำลังส่งอยู่ รอสักครู่แล้วกดอีกครั้ง', true); return; }
          S.pr.dp = (S.pr.dp + 1) % KICKS.length; prSave('dp'); render();
        }
        drawerTest(); return;
      case 'prFold': S.prOpen = el.getAttribute('aria-expanded') === 'true' ? 0 : 1; if (!S.prOpen && S.prNext && S.prNext.test) S.prNext = null; render(); return;
      case 'prStep': S.pr[d.k] = Math.max(0, Math.min(240, S.pr[d.k] + +d.v)); prSave(d.k); render(); return;
      case 'prSet': S.pr[d.k] = +d.v; S.prNext = null; prSave(d.k); render(); return;
      case 'prView':
        SW.fire({ title: 'ตัวอย่างใบ ' + S.pr.w + ' มม.', width: 760, confirmButtonText: 'ปิด', customClass: { popup: 'gd-swal' },
          html: '<div class="pr-prev">' + prKinds().map(function (k) { return '<div>' + slip(k, prSample()) + '</div>'; }).join('') + '</div>' });
        return;
      case 'syncNow': syncNow(); return;
      case 'export': exportFile(); return;
      case 'closeDay': closeDay(); return;
      case 'dayFilter':
        S.dayFilter = d.v;
        if (d.date && d.date !== S.dayDate) { S.dayDate = d.date; loadDay().then(render); return; }
        render(); return;
      case 'dayShift': S.dayDate = +d.d === 0 ? dayHome() : addDays(S.dayDate, +d.d); loadDay().then(render); return;
      case 'void':
        var vb = S.dayBills.filter(function (x) { return x.uuid === d.u; })[0]; if (vb) voidPopup(vb); return;
    }
  });

  function loadGuide() {
    return fetch('guide.json?v=' + APP_VERSION).then(function (r) { return r.json(); }).then(function (j) { S.guide = j; }).catch(function () {});
  }

  /** เอารายการที่กดค้างกลับขึ้นหน้าขาย หลังโหลดเมนูของงานแล้ว */
  function cartBoot(evId, cart) {
    if (!cart || cart.event_id !== evId) return S.carts[evId] ? cartTake(evId) : null;   // แอปปิดระหว่างย้ายงาน
    if (cart.hold) {   // บิลพักที่เปิดค้างไว้ · ไม่อยู่ในรายการพักแล้ว = รับเงิน/ยกเลิกไปแล้ว ไม่เอากลับมา
      if (!S.held.some(function (b) { return b.uuid === cart.hold.uuid; })) return;
      S.hold = cart.hold; S.cart = cart.cart || [];
    } else S.cart = (cart.cart || []).filter(function (l) { return S.menuById[l.menu_id]; });
    S.disc = cart.disc || null;
  }

  // ================================================================== เริ่มต้น
  function start() {
    S.prRet = prReturn();
    if ('serviceWorker' in navigator) { navigator.serviceWorker.register('sw.js').catch(function () {}); }
    if (navigator.storage && navigator.storage.persist) { navigator.storage.persist().catch(function () {}); }
    loadGuide();
    if (document.fonts) [400, 600, 700].forEach(function (w) { document.fonts.load(w + " 20px 'Noto Sans Thai'", 'กA1฿').catch(function () {}); });
    openDB().then(function () {
      return Promise.all([kvGet('token'), kvGet('device'), kvGet('base'), kvGet('eventId'), kvGet('events'), kvGet('cart'), kvGet('lastSync'), kvGet('attn'), kvGet('printer'), kvGet('prof'), kvGet('full'), kvGet('carts'), kvGet('prLast'), kvGet('prUp'), kvGet('taken'), kvGet('since')]);
    }).then(function (r) {
      prLast = r[12] || null;
      S.token = r[0] || ''; S.device = r[1] || ''; S.base = r[2] || ''; S.events = r[4] || [];
      if (r[6]) { S.lastSync = r[6].at; S.lastSyncMsg = r[6].msg; }
      S.attn = r[7] || {};
      prof = r[9] || {}; S.full = r[10] == null ? (TOUCH ? 1 : 0) : r[10];
      if (r[8] && r[8].v !== 2) { r[8].v = 2; r[8].dr = 0; if (r[8].sm !== 1) r[8].sm = 2; }   // รุ่นก่อน 20261225d: ใช้แบบลื่นและปิดลิ้นชักไว้ก่อน
      if (!r[8] && prMode() === 'ble') S.pr.on = 1;   // เครื่องใหม่ที่พิมพ์ตรงได้ → เปิดไว้เลย
      if (r[8]) for (var pk in S.pr) if (r[8][pk] != null) S.pr[pk] = r[8][pk];
      if (r[8] && r[8].tail === 1 && r[8].tr == null) S.pr.tr = 64;   // เคยเลือก "สั้นลง 7 มม." ในรุ่น f
      if (!r[8] || r[8].lang == null) S.pr.w = 58;   // ยังไม่เคยตั้งในรุ่นที่รองรับยี่ห้อทั่วไป → ส่วนมาก 58 มม.
      bleInit();
      if (S.token) { if (!r[8]) prRestore(); else if (!r[13]) prPush(); }
      cartsLoad(r[11]); S.taken = r[14] || ''; S.since = r[15] || '';
      var evId = r[3] || 0, cart = r[5];
      return countPending().then(rdLoad).then(loadHeld).then(function () {
        if (!evId) return null;
        return loadPack(evId, false).then(function () { return cartBoot(evId, cart);
        }, function () { return null; });
      });
    }).then(function () {
      scheduleSync(); stPush(1);
      return S.prRet ? prResume(S.prRet) : false;
    }).then(function (resumed) {
      if (resumed) { if (S.pending && S.token) sync(false); return; }
      if (S.prRet && !S.token && !S.pack) { go('prret'); return; }   // เปิด POS จากไอคอน แต่ผลพิมพ์กลับมาเปิดใน Safari (ที่เก็บข้อมูลแยกกัน)
      if (S.taken) { go('taken'); if (S.pending && S.token) sync(false); return; }
      if (!S.token && !S.pack) { go('login'); return; }
      if (!S.pack) { go('events'); loadEvents().then(render); return; }
      go(S.cart.length ? 'sell' : 'open'); afterRenderSell();
      if (S.pending && S.token) sync(false);
      else api('GET', '/ping').then(function (r) { if (r.ok && r.data && r.data.app_version) { S.serverApp = r.data.app_version; if (S.view === 'open' || S.view === 'day') render(); } });   // เช็กออนไลน์ + เวอร์ชันแอป
    }).catch(function (e) { S.fatal = e.message; go('fatal'); });
  }
  start();
})();
