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

  var APP_VERSION = '20261222a';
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
  function kvSet(k, v) { return tx('kv', 'readwrite', function (s) { return s.put({ k: k, v: v }); }); }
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
          .then(function (j) { setOnline(true); return { ok: !!j.success, status: res.status, data: j.data, error: j.error, code: j.code }; });
      });
    }).catch(function () {
      if (ON_GH && !retried) { return discoverBase().then(function () { return api(method, path, body, true); }, function () { setOnline(false); return { ok: false, status: 0, code: 'NETWORK', error: 'ไม่มีเน็ต หรือเครื่อง ERP ปิดอยู่' }; }); }
      setOnline(false);
      return { ok: false, status: 0, code: 'NETWORK', error: 'ไม่มีเน็ต หรือเครื่อง ERP ปิดอยู่' };
    }).then(function (r) {
      if (r.status === 401 && path !== '/login') { S.token = ''; kvSet('token', ''); S.needPin = true; }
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
    pr: { on: 0, w: 80, r: 1, k: 1, join: 0 },   // ตั้งค่าเครื่องพิมพ์ของเครื่องนี้ · join 1 = พิมพ์ต่อกันเป็นใบยาวใบเดียว (ฉีกเอง)
    prStat: {}, prWait: null, prNext: null, prHint: false, prRet: null, doneFrom: ''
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
  function saveCart() { kvSet('cart', { event_id: S.eventId, cart: S.cart, disc: S.disc }); }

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
    var promos = S.pack ? computePromos(S.cart, S.pack, today()) : [];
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
  function nextQueue() { return kvGet('q:' + today()).then(function (v) { return (v || 0) + 1; }); }

  function saveBill(channel, extra) {
    var t = totals(), date = today();
    return kvGet('q:' + date).then(function (q) {
      q = (q || 0) + 1;
      var bill = {
        uuid: uuid(), event_id: S.eventId, sale_date: date, sold_at: nowStr(), queue_no: q, device_name: S.device,
        items: S.cart.map(function (l) {
          return { menu_id: l.menu_id, category_id: l.category_id, name: l.name, unit_price: l.unit_price, qty: l.qty,
            toppings: l.toppings.map(function (x) { return { id: x.id, name: x.name, price: x.price }; }), line_total: r2(lineUnit(l) * l.qty),
            note: l.note || '' };
        }),
        discounts: t.discounts, subtotal: t.sub, promo_discount: t.promoAmt, bill_discount: t.billAmt,
        bill_discount_reason: S.disc && t.billAmt > 0 ? (S.disc.reason || '') : '', total: t.total,
        payment_channel_id: channel.id, payment_kind: channel.kind, channel_name: channel.name,
        cash_received: extra && extra.cash != null ? extra.cash : null, change: extra && extra.change != null ? extra.change : null,
        status: 'PAID', synced: 0, pack_version: S.pack.version
      };
      return put('bills', bill).then(function () { return kvSet('q:' + date, q); }).then(function () { return bill; });
    });
  }

  function countPending() {
    return Promise.all([getAll('bills'), getAll('voids')]).then(function (r) {
      S.pending = r[0].filter(function (b) { return !b.synced; }).length + r[1].filter(function (v) { return !v.synced; }).length;
      S.rejected = r[0].filter(function (b) { return !b.synced && b.sync_error; }).length;   // บิลที่ ERP ไม่รับ (17/12/2026) — แสดงแดงที่แถบบน
      return S.pending;
    });
  }

  function billPayload(b) {
    var o = {}; for (var k in b) if (k !== 'synced' && k !== 'sync_error' && k !== 'payment_kind' && k !== 'channel_name' && k !== 'pack_version') o[k] = b[k];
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
      'บิลยังเก็บและส่งได้ แต่ยอดจะไม่เข้าใบยอดขาย — เลือกงานให้ถูก (ปุ่ม "เปลี่ยนงาน") หรือให้เจ้าของร้านแก้วันงานใน ERP แล้วกด "โหลดเมนู/ราคาใหม่"</div>';
  }
  var syncTimer = null;
  function sync(manual) {
    if (S.syncing) return Promise.resolve();
    if (!S.token) { if (manual) toast('ต้องใส่ PIN ก่อนส่งข้อมูล', true); return Promise.resolve(); }
    S.syncing = true; refreshTopOnly();
    return Promise.all([getAll('bills'), getAll('voids')]).then(function (r) {
      var bills = r[0].filter(function (b) { return !b.synced; }), voids = r[1].filter(function (v) { return !v.synced; });
      if (!bills.length && !voids.length) { S.lastSyncMsg = 'ไม่มีบิลค้างส่ง'; return null; }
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
    }).then(function () { if (S.view === 'day') loadDay().then(render); else refreshTopOnly(); });
  }
  function scheduleSync() {
    clearInterval(syncTimer);
    syncTimer = setInterval(function () { if (S.pending > 0 && S.token && navigator.onLine !== false) sync(false); }, 45000);
  }
  window.addEventListener('online', function () { if (S.pending > 0) sync(false); });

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
      return kvSet('pack:' + eventId, r.data).then(function () { return r.data; });
    }) : kvGet('pack:' + eventId);
    return p.then(function (pack) {
      if (!pack) throw new Error('ยังไม่มีเมนูของงานนี้ในเครื่อง — ต่อเน็ตแล้วกด "โหลดเมนู/ราคาใหม่"');
      S.pack = pack; S.eventId = eventId; indexPack();
      if (pack.app_version) S.serverApp = pack.app_version;
      return kvSet('eventId', eventId);
    });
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
    x: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>'
  };

  function statusPill() {
    if (S.syncing) return '<span class="pill blue">กำลังส่งข้อมูล…</span>';
    // บิลที่ ERP ไม่รับ ส่งซ้ำกี่ครั้งก็ไม่ผ่าน — ต้องให้เจ้าของร้านดู (เดิมขึ้นแค่ "รอส่ง" เหมือนรอเน็ต)
    if (S.rejected) return '<span class="pill red">⚠ ERP ไม่รับ ' + S.rejected + ' บิล' + (S.pending > S.rejected ? ' · รอส่ง ' + (S.pending - S.rejected) : '') + ' — ดูที่ ยอด/ส่งข้อมูล</span>';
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
    var v = S.view, h = '';
    if (v === 'boot') h = '<div class="boot">กำลังเปิด POS…</div>';
    else if (v === 'login') h = viewLogin();
    else if (v === 'events') h = viewEvents();
    else if (v === 'open') h = viewOpen();
    else if (v === 'sell') h = viewSell();
    else if (v === 'cash') h = viewCash();
    else if (v === 'qr') h = viewQr();
    else if (v === 'other') h = viewOther();
    else if (v === 'done') h = viewDone();
    else if (v === 'day') h = viewDay();
    else if (v === 'guide') h = viewGuide();
    else if (v === 'moved' || v === 'prret') h = viewPrNote();
    else if (v === 'fatal') h = '<div class="page"><h2>เปิด POS ไม่ได้</h2><div class="note">' + esc(S.fatal) + '</div></div>';
    if (v === 'login' || v === 'events' || v === 'open' || v === 'day' || v === 'guide') h += footBar();
    app.innerHTML = '<div class="screen">' + h + '</div>';
    renderSheet();
    if (v === 'sell' || v === 'open') afterRenderSell();
  }
  function go(v) { S.view = v; render(); window.scrollTo(0, 0); }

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
      '<button class="btn' + (S.view === 'guide' && S.guideDoc === 'setup' ? ' pri' : '') + '" data-act="guide" data-doc="setup">คู่มือการตั้งค่า</button>' +
      '<button class="btn' + (S.view === 'guide' && S.guideDoc === 'use' ? ' pri' : '') + '" data-act="guide" data-doc="use">คู่มือการใช้งาน</button>' +
      '<span class="grow"></span><span class="small muted">v' + APP_VERSION + '</span></footer>';
  }
  function viewGuide() {
    var g = S.guide && S.guide[S.guideDoc];
    var back = '<button class="btn" data-act="guideBack">' + ICON.back + ' กลับ</button>';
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
      '<div class="center"><h2>POS ออกงาน · แกะดำ</h2><p class="muted">ใส่ PIN ของ POS (ตั้งที่ ERP › อีเวนต์ › POS ออกงาน › ตั้งค่า) — ต้องมีเน็ตครั้งแรก หลังจากนั้นขายออฟไลน์ได้</p></div>' +
      '<label class="field"><span class="small muted">ชื่อเครื่องนี้</span><input id="dev" value="' + esc(S.device || 'iPad-POS') + '" maxlength="40"></label>' +
      '<div class="dots">' + dots + '</div>' + (S.pinMsg ? '<div class="note center">' + esc(S.pinMsg) + '</div>' : '') +
      '<div class="pinpad">' + keys + '</div>' +
      (S.pack ? '<button class="btn block" data-act="go" data-v="sell">ขายต่อโดยยังไม่ใส่ PIN (ส่งข้อมูลทีหลัง)</button>' : '') +
      '<div class="small muted center">' + (ON_GH ? 'เชื่อมต่อ ERP ผ่านลิงก์ล่าสุดอัตโนมัติ' : 'เชื่อมต่อ ' + esc(location.host)) + '</div></div>';
  }
  function pinKey(k) {
    if (S.busy) return;
    if (k === 'C') S.pin = ''; else if (k === '⌫') S.pin = S.pin.slice(0, -1); else if (S.pin.length < 6) S.pin += k;
    var dev = document.getElementById('dev'); if (dev) S.device = dev.value.trim() || 'iPad-POS';
    if (S.pin.length === 6) {
      S.busy = true; S.pinMsg = 'กำลังตรวจ PIN…'; render();
      api('POST', '/login', { pin: S.pin, device_name: S.device }).then(function (r) {
        S.busy = false; S.pin = '';
        if (!r.ok) { S.pinMsg = r.error || 'เข้าระบบไม่สำเร็จ'; render(); return; }
        S.token = r.data.token; S.device = r.data.device_name; S.needPin = false; S.pinMsg = '';
        return Promise.all([kvSet('token', S.token), kvSet('device', S.device)]).then(function () {
          if (S.pending) sync(false);
          return loadEvents().then(function () { go(S.pack ? 'open' : 'events'); });
        });
      });
      return;
    }
    render();
  }

  // ---------- เลือกงาน
  function viewEvents() {
    var list = S.events.map(function (e) {
      var st = { ACTIVE: 'กำลังขาย', PLANNED: 'วางแผน', DRAFT: 'ร่าง', PAUSED: 'พักงาน', CLOSING: 'กำลังปิดงาน' }[e.status] || e.status;
      return '<button class="ev' + (e.id === S.eventId ? ' on' : '') + '" data-act="pickEvent" data-id="' + e.id + '"><span><span class="t">' + esc(e.name) + '</span><span class="muted">' +
        esc(e.code) + ' · ' + thDate(e.start_date) + ' – ' + thDate(e.end_date) + (e.location ? ' · ' + esc(e.location) : '') + '</span></span><span class="pill blue">' + esc(st) + '</span></button>';
    }).join('');
    return topBar('เลือกงาน Event ที่จะขาย', 'งานที่ยังไม่ปิดจาก ERP', S.pack ? '<button class="btn" data-act="go" data-v="sell">กลับหน้าขาย</button>' : '') +
      '<div class="page"><div class="row"><div class="grow muted">แตะงานเพื่อโหลดเมนู/ราคาของงานนั้นเก็บในเครื่อง</div><button class="btn" data-act="reloadEvents">โหลดรายชื่องานใหม่</button></div>' +
      '<div class="list">' + (list || '<div class="empty">ไม่มีงานที่ยังไม่ปิด (หรือยังไม่มีเน็ต)</div>') + '</div></div>';
  }

  // ---------- เปิดร้าน
  function viewOpen() {
    var p = S.pack, e = p.event;
    var ch = p.channels.map(function (c) { return c.name; }).join(', ');
    var noPP = p.channels.some(function (c) { return c.kind === 'PROMPTPAY'; }) && ppMode(p.promptpay) === 'NONE';
    return topBar(e.name, e.code + ' · ' + thDate(e.start_date) + ' – ' + thDate(e.end_date), '<button class="btn" data-act="go" data-v="events">เปลี่ยนงาน</button>') +
      '<div class="page">' + updateBanner() + rangeNote(today()) + '<div class="cols"><div class="card"><h2 style="font-size:20px;margin-bottom:10px">เตรียมเปิดร้าน</h2>' +
      '<table class="t"><tr><td class="muted">เมนูที่เปิดขาย</td><td class="n b">' + p.menus.length + ' เมนู · ' + p.categories.length + ' หมวด</td></tr>' +
      '<tr><td class="muted">ท็อปปิ้ง</td><td class="n b">' + p.topping_groups.reduce(function (s, g) { return s + g.toppings.length; }, 0) + ' รายการ</td></tr>' +
      '<tr><td class="muted">โปรโมชั่นของงานนี้</td><td class="n b">' + p.promotions.length + ' โปร</td></tr>' +
      '<tr><td class="muted">ช่องทางชำระ</td><td class="n b">' + esc(ch) + '</td></tr>' +
      '<tr><td class="muted">PromptPay</td><td class="n b">' + esc(ppMode(p.promptpay) === 'NUMBER' ? 'เลข ' + p.promptpay.id + ' (' + p.promptpay.name + ') · QR มียอดในตัว'
        : ppMode(p.promptpay) === 'IMAGE' ? 'รูป QR ของร้าน · ลูกค้าพิมพ์ยอดเอง' : '— ยังไม่ตั้ง —') + '</td></tr>' +
      '<tr><td class="muted">เมนู/ราคาล่าสุด</td><td class="n b">' + esc(thDate(p.generated_at) + ' ' + hhmm(p.generated_at)) + '</td></tr></table></div>' +
      '<div class="card" style="display:flex;flex-direction:column;gap:12px">' +
      (noPP ? '<div class="note">ยังไม่ได้ตั้งเลขพร้อมเพย์หรือรูป QR ใน ERP — ปุ่ม PromptPay จะแสดง QR ไม่ได้</div>' : '') +
      '<div class="note">เมนูและราคาเก็บไว้ในเครื่องแล้ว ขายต่อได้แม้เน็ตหลุด · ถ้าเจ้าของร้านแก้ราคาใน ERP ให้กด "โหลดเมนู/ราคาใหม่" ตอนมีเน็ตก่อนเปิดร้าน</div>' +
      '<button class="btn" data-act="reloadPack">โหลดเมนู/ราคาใหม่จาก ERP</button>' +
      '<div class="muted" id="qnext">คิวถัดไปของวันนี้: …</div>' +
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
    var withImg = p.menus.some(function (m) { return m.image; });
    var menus = p.menus.filter(function (m) { return S.cat === 'ALL' || String(m.category_id) === String(S.cat); })
      .sort(function (a, b) { return (a.sort - b.sort) || a.name.localeCompare(b.name, 'th'); })
      .map(function (m) {
        var pic = !withImg ? '' : '<span class="mimg">' + (m.image ? fitImg(m.image) : '<span class="ph">' + esc(Array.from(m.name)[0] || '') + '</span>') + '</span>';
        return '<button class="mcard' + (withImg ? ' has-img' : '') + '" data-act="add" data-id="' + m.id + '">' + pic + '<span class="mbody"><span class="n">' + esc(m.name) + '</span><span class="p"><b>฿' + money(m.price) + '</b><span>' + (menuGroups(m).length ? 'มีท็อปปิ้ง' : '') + '</span></span></span></button>';
      }).join('');
    var lines = S.cart.map(function (l, i) {
      var m = S.menuById[l.menu_id], hasTop = menuGroups(m).length > 0;
      return '<div class="line">' + (m && m.image ? '<img class="lthumb" src="' + esc(m.image) + '" alt="">' : '<span class="lthumb ph">' + esc(Array.from(l.name)[0] || '') + '</span>') + '<div class="grow"><div class="nm">' + esc(l.name) + '</div><div class="tp">฿' + money(l.unit_price) +
        (l.toppings.length ? ' + ' + esc(l.toppings.map(function (x) { return x.name + ' ' + money(x.price); }).join(', ')) : '') + '</div>' +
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
    return topBar(p.event.name, p.event.code + ' · วันที่ ' + thDate(today()) + (outOfRange(today()) ? ' · ⚠ นอกช่วงวันงาน' : ''),
      '<div class="q-next"><div class="sub">คิวถัดไป</div><b id="qn">…</b></div><button class="btn" data-act="go" data-v="day">' + ICON.menu + ' ยอด/ส่งข้อมูล</button>') +
      '<div class="sell"><main class="menu-side"><div class="cats">' + cats + '</div><div class="grid">' + (menus || '<div class="empty">ไม่มีเมนูในหมวดนี้</div>') + '</div></main>' +
      '<aside class="cart"><div class="cart-head"><h2>บิลปัจจุบัน</h2><button class="btn danger" style="height:40px" data-act="clear"' + (S.cart.length ? '' : ' disabled') + '>ล้างบิล</button></div>' +
      '<div class="lines">' + (lines || '<div class="empty">แตะเมนูเพื่อเพิ่มลงบิล</div>') + '</div>' +
      '<div class="foot"><div class="r"><span class="muted">รวมรายการ</span><span>' + money(t.sub) + '</span></div>' + promos +
      '<div class="r" style="align-items:center"><button class="btn" style="height:40px;border-style:dashed" data-act="disc"' + (S.cart.length ? '' : ' disabled') + '>' +
      (t.billAmt > 0 ? esc(t.billLabel) : '+ ส่วนลดท้ายบิล') + '</button><span class="promo">' + (t.billAmt > 0 ? '−' + money(t.billAmt) : '') + '</span></div>' +
      '<div class="grand"><span class="b">ยอดชำระ</span><b>฿' + money(t.total) + '</b></div><div class="paybtns">' + (pay || '<div class="small muted">ยังไม่ได้เลือกช่องทางชำระใน ERP (ตั้งค่า POS)</div>') + '</div></div></aside></div>';
  }
  function afterRenderSell() { nextQueue().then(function (q) { var el = document.getElementById('qn') || document.getElementById('qnext'); if (el) el.textContent = el.id === 'qn' ? q : 'คิวถัดไปของวันนี้: ' + q + ' (เริ่ม 1 ทุกวัน)'; }); }

  function addMenu(id) {
    var m = S.menuById[id]; if (!m) return;
    if (menuGroups(m).length) { toppingPopup(id, {}, 1, -1); return; }
    addLine(m, [], 1);
  }
  /** เลือกท็อปปิ้ง (SweetAlert2) — editIdx >= 0 = แก้รายการเดิมในบิล */
  function toppingPopup(menuId, sel, qty, editIdx) {
    var m = S.menuById[menuId], gs = menuGroups(m), all = [];
    gs.forEach(function (g) { all = all.concat(g.toppings); });
    var st = { sel: Object.assign({}, sel), qty: qty };
    function total() { var add = 0; all.forEach(function (t) { if (st.sel[t.id]) add += t.price; }); return { add: add, sum: r2((m.price + add) * st.qty) }; }
    function optBtn(t) {
      return '<button type="button" class="opt' + (st.sel[t.id] ? ' on' : '') + '" data-tp="sel" data-id="' + t.id + '">' +
        (t.image ? '<img class="othumb" src="' + esc(t.image) + '" alt="">' : '<span class="othumb ph">' + esc(Array.from(t.name)[0] || '') + '</span>') + '<span class="grow">' + esc(t.name) + '</span><b>+฿' + money(t.price) + '</b></button>';
    }
    function draw() {
      var tt = total(), box = document.getElementById('tp-body');
      if (!box) return;
      box.innerHTML = '<div class="tp-sub">ราคา ฿' + money(m.price) + (gs.length === 1 ? ' · ' + esc(gs[0].name) : '') + ' (เลือกได้หลายอย่าง)</div>' +
        gs.map(function (g) {
          return (gs.length > 1 ? '<div class="tp-gh">' + esc(g.name) + '</div>' : '') + '<div class="opts">' + g.toppings.map(optBtn).join('') + '</div>';
        }).join('') +
        '<div class="tp-qty"><span class="b">จำนวน</span><div class="qty"><button type="button" data-tp="qty" data-d="-1" aria-label="ลด">−</button><span>' + st.qty +
        '</span><button type="button" data-tp="qty" data-d="1" aria-label="เพิ่ม">+</button></div></div>' +
        '<div class="note ok">(' + money(m.price) + ' + ท็อปปิ้ง ' + money(tt.add) + ') × ' + st.qty + ' = ฿' + money(tt.sum) + '</div>';
      var b = Swal.getConfirmButton(); if (b) b.textContent = (editIdx >= 0 ? 'บันทึก' : 'ใส่บิล') + ' ฿' + money(tt.sum);
    }
    SW.fire({
      title: esc(m.name), html: (m.image ? fitImg(m.image, 'tp-img') : '') + '<div id="tp-body"></div>',
      width: 640, showCancelButton: true, confirmButtonText: 'ใส่บิล',
      didOpen: function (popup) {
        draw();
        popup.addEventListener('click', function (e) {
          var b = e.target.closest('[data-tp]'); if (!b) return;
          if (b.dataset.tp === 'sel') st.sel[b.dataset.id] = !st.sel[b.dataset.id];
          else st.qty = Math.max(1, Math.min(99, st.qty + (+b.dataset.d)));
          draw();
        });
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
      html: '<div class="tp-sub">ยอดหลังโปรโมชั่น ฿' + money(base) + '</div>' +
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
        if (mode === 'AMOUNT' && val > base) { Swal.showValidationMessage('ส่วนลดมากกว่ายอด (฿' + money(base) + ')'); return false; }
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
      icon: 'warning', title: 'ยกเลิกบิลคิว ' + b.queue_no + ' (฿' + money(b.total) + ')', width: 560,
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
  // ---------- รับเงินสด (10/12/2026 ปรับให้ทอนง่าย): กดแบงก์ที่ลูกค้าให้ (บวกต่อกันได้) · ยอดที่รับบ่อย · แป้นตัวเลข · เงินทอนตัวใหญ่ + แยกแบงก์/เหรียญ
  var NOTES = [1000, 500, 100, 50, 20], COINS = [10, 5, 2, 1];
  function changeParts(n) {
    var baht = Math.floor(n + 1e-9), out = [];
    NOTES.concat(COINS).forEach(function (v) { var c = Math.floor(baht / v); if (c) { out.push([v, c]); baht -= c * v; } });
    return { list: out, satang: Math.round((n - Math.floor(n + 1e-9)) * 100) };
  }
  // ---------- รับเงินสด (11/12/2026 ออกแบบใหม่เพื่อลดความผิดพลาด)
  // หลัก: ① รับเงิน → ② ตรวจยอด → ③ ยืนยัน · ปุ่มกรอกเงินเป็นสีกลาง (ไม่แย่งสายตา) · สีมีความหมาย: เขียว = ครบ/ทอนได้, เหลืองอำพัน = ยังขาด
  // เริ่มที่ 0 ทุกครั้ง (ไม่ใส่ยอดพอดีให้เอง กันกดยืนยันทั้งที่ยังไม่ได้รับเงิน) · บอกว่ากดแบงก์อะไรไปกี่ใบ · ปุ่มยืนยันกดได้เมื่อเงินครบเท่านั้น
  function viewCash() {
    var t = totals(), recv = S.pay.recv, ok = recv >= t.total - 0.001 && recv > 0, change = r2(recv - t.total), adds = S.pay.adds || {};
    var opts = [t.total];
    [20, 50, 100, 500, 1000].forEach(function (v) { var x = Math.ceil(t.total / v) * v; if (x > t.total && opts.indexOf(x) < 0) opts.push(x); });
    opts = opts.slice(0, 4);
    var quick = opts.map(function (v, i) { return '<button class="qk' + (i === 0 ? ' exact' : '') + (S.pay.mode === 'quick' && recv === v ? ' on' : '') + '" data-act="cashQuick" data-v="' + v + '">' + (i === 0 ? '<small>พอดี</small>' : '') + money(v) + '</button>'; }).join('');
    var badge = function (v) { return adds[v] ? '<span class="cnt">×' + adds[v] + '</span>' : ''; };
    var notes = NOTES.map(function (v) { return '<button class="bank d' + v + (adds[v] ? ' used' : '') + '" data-act="cashAdd" data-v="' + v + '">' + badge(v) + money(v) + '</button>'; }).join('');
    var coins = COINS.map(function (v) { return '<button class="coin c' + v + (adds[v] ? ' used' : '') + '" data-act="cashAdd" data-v="' + v + '">' + badge(v) + v + '</button>'; }).join('');
    var keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '00', '0', '⌫'].map(function (k) { return '<button data-act="cashKey" data-k="' + k + '"' + (k === '⌫' ? ' aria-label="ลบ"' : '') + '>' + k + '</button>'; }).join('');
    var how = S.pay.mode === 'add' ? Object.keys(adds).map(Number).sort(function (a, b) { return b - a; }).map(function (v) { return money(v) + (adds[v] > 1 ? '×' + adds[v] : ''); }).join(' + ')
      : S.pay.mode === 'quick' ? 'แตะยอด' : S.pay.mode === 'key' ? 'พิมพ์ยอด' : '';
    var step1 = !ok;
    return topBar('รับเงินสด', S.pack.event.name, '<button class="btn" data-act="go" data-v="sell">' + ICON.back + ' กลับไปแก้บิล</button>') +
      '<div class="pay cashpay v2"><section class="cash-left step' + (step1 ? ' active' : '') + '">' +
        '<div class="sh"><span class="no">1</span><b>รับเงินจากลูกค้า</b><span class="muted">กดแบงก์/เหรียญตามที่ได้รับ (กดซ้ำ = เพิ่มอีกใบ)</span></div>' +
        '<div class="banks">' + notes + '</div><div class="coins">' + coins + '</div>' +
        '<div class="sub2"><span>หรือแตะยอดที่รับมา</span></div><div class="quick">' + quick + '</div>' +
        '<div class="sub2"><span>หรือพิมพ์ยอด</span></div><div class="keypad">' + keys + '</div>' +
      '</section><aside class="cash-right">' +
        '<div class="sh"><span class="no">2</span><b>ตรวจยอด</b></div>' +
        '<div class="sumcard"><div class="r due"><span>ยอดชำระ</span><b>฿' + money(t.total) + '</b></div>' +
          '<div class="r recv' + (recv > 0 ? '' : ' empty') + '"><span>รับมา<small>' + esc(how) + '</small></span><b>฿' + money(recv) + '</b>' +
          (recv > 0 ? '<button class="clr" data-act="cashKey" data-k="ล้าง">ล้าง</button>' : '') + '</div></div>' +
        (recv <= 0 ? '<div class="resbox wait"><div class="t">รอรับเงิน</div><div class="h">กดเงินที่ได้รับในขั้นที่ 1</div></div>'
          : ok ? '<div class="resbox ok"><div class="t">' + (change > 0 ? 'ทอนลูกค้า' : 'รับพอดี ไม่ต้องทอน') + '</div><div class="v">฿' + money(change) + '</div></div>'
          : '<div class="resbox short"><div class="t">⚠ เงินยังไม่ครบ ขาดอีก</div><div class="v">฿' + money(t.total - recv) + '</div></div>') +
        discNotes(t.discounts) + '<div class="grow"></div>' +
        '<div class="sh"><span class="no">3</span><b>ยืนยัน</b></div>' +
        '<button class="btn xl gobtn' + (ok ? ' ready' : '') + '" data-act="payOk"' + (ok ? '' : ' disabled') + '>' +
          (ok ? (change > 0 ? 'ทอน ฿' + money(change) + ' แล้ว · ยืนยัน' : 'ยืนยันรับเงิน') : 'รับเงินให้ครบก่อน') + '</button>' +
      '</aside></div>';
  }
  function viewQr() {
    var t = totals(), pp = S.pack.promptpay, mode = ppMode(pp);
    if (mode === 'NONE') return topBar('PromptPay', S.pack.event.name, '<button class="btn" data-act="go" data-v="sell">' + ICON.back + ' กลับ</button>') +
      '<div class="page"><div class="note">ยังไม่ได้ตั้งเลขพร้อมเพย์หรือรูป QR — เจ้าของร้านตั้งที่ ERP › อีเวนต์ › POS ออกงาน › ตั้งค่า แล้วกด "โหลดเมนู/ราคาใหม่"</div></div>';
    if (mode === 'IMAGE') {
      // รูป QR ร้าน (Thai QR ของธนาคาร) ไม่มียอดในตัว — แสดงยอดตัวใหญ่ให้ลูกค้าพิมพ์เอง
      return '<div class="pay-qr"><div class="pp-brand"><span>PromptPay</span> สแกนแล้วพิมพ์ยอด</div>' +
        '<button class="qrimg" data-act="qrZoom" aria-label="ขยาย QR"><img src="' + esc(pp.image || '') + '" alt="QR ของร้าน"></button><div class="small muted">แตะรูปเพื่อขยาย</div>' +
        '<div class="amt-ask">ลูกค้ากรุณาพิมพ์ยอด</div><div class="big-amt">฿' + money(t.total) + '</div>' + discNotes(t.discounts) +
        '<div class="grow"></div><div class="row" style="width:100%;max-width:760px"><button class="btn lg" style="width:200px" data-act="go" data-v="sell">กลับไปแก้บิล</button>' +
        '<button class="btn pri lg grow" data-act="payOk">เห็น SMS เงินเข้า ยอดตรงแล้ว · ยืนยันรับเงิน</button></div>' +
        '<div class="small muted">ปุ่มสำหรับพนักงาน — QR นี้ลูกค้าพิมพ์ยอดเอง ตรวจยอดใน SMS ให้ตรง ฿' + money(t.total) + ' ก่อนกด</div></div>';
    }
    var svg = '';
    try { svg = qrSvg(promptPayPayload(pp.type, pp.id, t.total)); } catch (e) { svg = '<div class="note">สร้าง QR ไม่ได้: ' + esc(e.message) + '</div>'; }
    return '<div class="pay-qr"><div class="pp-brand"><span>PromptPay</span> สแกนเพื่อจ่าย</div><div class="qrbox">' + svg + '</div>' +
      '<div class="big-amt">฿' + money(t.total) + '</div><div class="muted" style="font-size:18px">' + esc(pp.name) + ' · พร้อมเพย์ ' + esc(maskPP(pp.id)) + '</div>' + discNotes(t.discounts) +
      '<div class="grow"></div><div class="row" style="width:100%;max-width:760px"><button class="btn lg" style="width:200px" data-act="go" data-v="sell">กลับไปแก้บิล</button>' +
      '<button class="btn pri lg grow" data-act="payOk">เห็น SMS เงินเข้าแล้ว · ยืนยันรับเงิน</button></div>' +
      '<div class="small muted">ปุ่มสำหรับพนักงาน — ตรวจยอดจาก SMS เงินเข้าก่อนกด</div></div>';
  }
  /** วิธี PromptPay ของแพ็ก: NUMBER / IMAGE / NONE (แพ็กเก่าไม่มี mode → ดูจากเลข) */
  function ppMode(pp) { return pp ? (pp.mode || (pp.id ? 'NUMBER' : 'NONE')) : 'NONE'; }
  function maskPP(id) { id = String(id); return id.length === 10 ? id.slice(0, 3) + '-xxx-' + id.slice(6) : id.slice(0, 1) + '-xxxx-xxxxx-' + id.slice(-3); }
  function viewOther() {
    var t = totals(), c = S.pay.channel;
    return topBar('รับชำระ: ' + c.name, S.pack.event.name, '<button class="btn" data-act="go" data-v="sell">' + ICON.back + ' กลับไปแก้บิล</button>') +
      '<div class="done"><div class="muted" style="font-size:22px">ยอดชำระ</div><div class="big-amt">฿' + money(t.total) + '</div>' + discNotes(t.discounts) +
      '<button class="btn pri xl" style="min-width:360px;margin-top:16px" data-act="payOk">ได้รับเงินแล้ว · ยืนยัน</button></div>';
  }
  function viewDone() {
    var b = S.done, pr = prKinds().length > 0, back = S.doneFrom === 'day';
    var h = '<div class="done"><div style="font-size:22px;color:var(--teal);font-weight:600">ชำระแล้ว ฿' + money(b.total) + ' · ' + esc(b.channel_name) +
      (b.change ? ' · ทอน ฿' + money(b.change) : '') + '</div><div class="muted" style="font-size:28px">หมายเลขคิวของคุณ</div><div class="qnum">' + b.queue_no + '</div>' +
      (b.discounts.length ? discNotes(b.discounts) : '') +
      (b.items.some(function (i) { return i.note; }) ? '<div class="done-notes"><div class="b">หมายเหตุในบิลนี้</div>' + b.items.filter(function (i) { return i.note; }).map(function (i) {
        return '<div><b>' + esc(i.name) + ' ×' + i.qty + '</b> <span class="dnote">📝 ' + esc(i.note) + '</span></div>'; }).join('') + '</div>' : '') +
      '<div class="muted" style="font-size:18px">กรุณารอเรียกคิว · ขอบคุณค่ะ</div>' +
      (pr ? '' : '<button class="btn pri xl" style="min-width:320px;margin-top:18px" data-act="nextBill">บิลถัดไป</button>') + '</div>';
    if (!pr) return h;
    return '<div class="done-pr">' + h + '<aside>' + prPanel(b) + (back ? '<button class="btn xl" data-act="prBack">กลับไปหน้ายอดขาย</button>' : '<button class="btn xl" data-act="nextBill">บิลถัดไป</button>') + '</aside></div>';
  }
  // ================================================================== พิมพ์ใบเสร็จ + ใบครัว (22/12/2026)
  // Safari บน iPad ต่อบลูทูธเองไม่ได้ → ส่งใบ (HTML) ให้แอป Star PassPRNT ผ่าน starpassprnt:// แล้วแอปเปิดหน้านี้กลับมาพร้อม ?passprnt_code=
  // ตั้งค่าต่อเครื่อง: kv 'printer' (ปิดไว้จนกว่าจะเปิดเอง) · งานที่กำลังพิมพ์: kv 'prjob' · สถานะพิมพ์: kv 'pr:วันที่' = { uuid: { r, k } }
  // สถานะไม่เก็บในตัวบิล เพราะ billPayload ส่งทุกฟิลด์ของบิลเข้า ERP และ sync() เขียนบิลทับ
  var PR_NAME = { r: 'ใบเสร็จ', k: 'ใบครัว' };
  function prKinds() { return S.pr.on ? ['r', 'k'].filter(function (k) { return S.pr[k]; }) : []; }
  function prNames(ks) { return ks.map(function (k) { return PR_NAME[k]; }).join(' + '); }
  function prStat(b, k) { return ((S.prStat[b.sale_date] || {})[b.uuid] || {})[k] || null; }
  function prDone(b, k) { var x = prStat(b, k); return !!x && x.s !== 'err'; }
  function prMiss(b) { return prKinds().filter(function (k) { return !prDone(b, k); }); }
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
    return S.pack.event.code + '-' + d.slice(8, 10) + d.slice(5, 7) + d.slice(2, 4) + '-' + (b.queue_no < 100 ? ('00' + b.queue_no).slice(-3) : b.queue_no);
  }
  /** ใบเดียว (r = ใบเสร็จ, k = ใบครัว) — ใช้ style ในตัวทั้งหมด เพราะไปแสดงในแอปอื่น · w = ความกว้างกระดาษเป็นจุด */
  function slip(kind, b, copy) {
    var wide = S.pr.w === 80, w = wide ? 576 : 384, f = w / (wide ? 440 : 330);
    function u(n) { return Math.round(n * f) + 'px'; }
    function fs(n, more) { return 'font-size:' + u(n) + ';' + (more || ''); }
    function row(a, c, st) { return '<div style="display:flex;justify-content:space-between;' + (st || '') + '"><span style="padding-right:' + u(12) + '">' + esc(a) + '</span><span style="white-space:nowrap">' + esc(c) + '</span></div>'; }
    var hr = '<div style="border-top:' + u(2) + ' dashed #000;margin:' + u(12) + ' 0"></div>';
    var n = wide ? 18 : 16, shop = S.pack.receipt || {}, pcs = b.items.reduce(function (t, i) { return t + i.qty; }, 0), h;
    if (kind === 'k') {
      n = wide ? 20 : 18;
      h = '<div style="display:flex;justify-content:space-between;align-items:center;background:#000;color:#fff;border-radius:' + u(10) + ';padding:' + u(8) + ' ' + u(16) + '">' +
          '<span style="' + fs(n + 4, 'font-weight:700') + '">ใบครัว' + (copy ? '<br>(พิมพ์ซ้ำ)' : '') + '</span><span style="' + fs(wide ? 96 : 84, 'font-weight:700;line-height:1.1') + '">' + b.queue_no + '</span></div>' +
        row('สั่งเวลา ' + hhmm(b.sold_at), b.items.length + ' รายการ · ' + pcs + ' ชิ้น', fs(n - 4, 'font-weight:600;margin-top:' + u(10))) +
        b.items.map(function (i) {
          return hr + '<div style="display:flex"><div style="' + fs(n + 14, 'font-weight:700;line-height:1.25;flex:none;min-width:' + u(wide ? 58 : 50)) + '">' + i.qty + '×</div><div style="flex:1;min-width:0">' +
            '<div style="' + fs(n + 8, 'font-weight:700;line-height:1.35') + '">' + esc(i.name) + '</div>' +
            i.toppings.map(function (t) { return '<div style="display:flex;align-items:center;' + fs(n + 2, 'font-weight:600;margin-top:' + u(4)) + '"><span style="flex:none;box-sizing:border-box;width:' + u(18) + ';height:' + u(18) + ';border:' + u(2) + ' solid #000;margin-right:' + u(10) + '"></span><span>' + esc(t.name) + '</span></div>'; }).join('') +
            (i.note ? '<div style="background:#000;color:#fff;border-radius:' + u(6) + ';padding:' + u(4) + ' ' + u(12) + ';margin-top:' + u(8) + ';' + fs(n, 'font-weight:700') + '">หมายเหตุ: ' + esc(i.note) + '</div>' : '') + '</div></div>';
        }).join('') + hr + '<div style="text-align:center;' + fs(n - 4) + '">' + esc(S.pack.event.name) + ' · ' + esc(thDate(b.sale_date)) + '</div>';
    } else {
      h = '<div style="text-align:center"><div style="' + fs(n + 8, 'font-weight:700') + '">' + esc(shop.shop || 'แกะดำ') + '</div>' +
          (shop.address ? '<div style="' + fs(n - 3) + '">' + esc(shop.address).replace(/\r?\n/g, '<br>') + '</div>' : '') +
          (shop.tax_id ? '<div style="' + fs(n - 3) + '">เลขประจำตัวผู้เสียภาษี ' + esc(shop.tax_id) + '</div>' : '') +
          '<div style="' + fs(n - 3) + '">' + esc(S.pack.event.name) + ' · ' + esc(S.pack.event.code) + '</div></div>' +
        '<div style="text-align:center;border:' + u(3) + ' solid #000;border-radius:' + u(10) + ';padding:' + u(6) + ' 0;margin:' + u(12) + ' 0"><div style="' + fs(n + 2, 'font-weight:600') + '">หมายเลขคิว</div><div style="' + fs(wide ? 110 : 92, 'font-weight:700;line-height:1.1') + '">' + b.queue_no + '</div></div>' +
        '<div style="text-align:center;margin-bottom:' + u(8) + ';' + fs(n + 4, 'font-weight:700') + '">ใบเสร็จรับเงิน' + (copy ? ' (สำเนา)' : '') + '</div>' +
        '<div style="' + fs(n - 2) + '">' + row('เลขที่', billNo(b)) + row('วันที่', thDate(b.sale_date) + ' ' + hhmm(b.sold_at)) + '</div>' + hr +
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
    return '<div style="box-sizing:border-box;width:' + w + 'px;padding:' + u(12) + ' ' + u(wide ? 14 : 8) + ' ' + u(20) + ';background:#fff;color:#000;line-height:1.45;text-align:left;font-family:\'Noto Sans Thai\',Thonburi,\'Sukhumvit Set\',sans-serif;overflow-wrap:anywhere">' + h + '</div>';
  }
  function prEnc(s) { return encodeURIComponent(s).replace(/[!'()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); }); }
  function prUrl(kinds, b, copies) {
    var w = S.pr.w === 80 ? 576 : 384;
    var cutLine = '<div style="border-top:4px dashed #000;margin:36px 0"></div>';
    var html = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=' + w + '"><meta name="format-detection" content="telephone=no"><style>body{margin:0;background:#fff}</style></head><body>' +
      kinds.map(function (k) { return slip(k, b, copies[k]); }).join(cutLine) + '</body></html>';
    return 'starpassprnt://v1/print/nopreview?back=' + prEnc(location.origin + location.pathname) + '&size=' + w + '&cut=partial&popup=enable&html=' + prEnc(html);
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
      parts: S.pr.join ? [kinds] : kinds.map(function (k) { return [k]; }) }, b);
  }
  function prSend(job, b) {
    S.prNext = null; S.prHint = false; S.prWait = job; S.prAt = Date.now();
    kvSet('prjob', job);
    clearTimeout(S.prTimer);
    S.prTimer = setTimeout(function () {   // แอปพิมพ์ไม่เปิดขึ้นมา (ยังไม่ได้ลง / กดยกเลิก)
      if (S.prWait !== job) return;
      S.prHint = true;
      if (S.view === 'done') render(); else toast('ถ้าแอป PassPRNT ไม่เปิดขึ้นมา ให้ลงแอปจาก App Store ก่อน', true);
    }, 5000);
    location.href = prUrl(job.parts[job.i], b, job.copies);
  }
  document.addEventListener('visibilitychange', function () {
    var job = S.prWait;
    if (document.visibilityState !== 'hidden' || !job) return;
    S.prWait = null; clearTimeout(S.prTimer);
    if (Date.now() - S.prAt > 60000) return;   // พับจอเองทีหลัง ไม่ใช่การเปิดแอปพิมพ์
    // เปิดจากไอคอนหน้าจอ ผลพิมพ์อาจกลับไปเปิดใน Safari แทน → หน้านี้รู้แค่ "ส่งไปพิมพ์แล้ว" และให้กดใบถัดไปเอง
    if (job.i + 1 < job.parts.length) S.prNext = { id: job.id, uuid: job.uuid, date: job.date, test: job.test, from: job.from, copies: job.copies, parts: job.parts, i: job.i + 1 };
    prMark(job, job.parts[job.i], 'sent').then(function () { if (S.view === 'done') render(); });
  });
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
      }).then(function () { return job.test ? prSample() : getOne('bills', job.uuid); }).then(function (b) {
        if (!b || (!job.test && b.event_id !== S.eventId)) return false;
        if (job.test) { S.dayDate = today(); S.dayFilter = 'all'; }
        S.done = job.test ? null : b; S.doneFrom = job.from;
        return (job.test ? loadDay() : Promise.resolve()).then(function () {
          go(job.test ? 'day' : 'done');
          if (!ok) { if (job.test) toast(prErr(ret.code, ret.msg), true); }   // บิลจริง: ข้อความอยู่ในการ์ดพิมพ์แล้ว
          else if (!more) toast('พิมพ์' + prNames(job.parts[job.i]) + 'แล้ว');
          else {
            job.i++; S.prNext = job;   // ถ้า Safari ไม่ยอมให้เปิดแอปเอง ปุ่ม "พิมพ์...ต่อ" ยังอยู่บนจอ
            setTimeout(function () { if (S.prNext === job && S.view === (job.test ? 'day' : 'done')) prSend(job, b); }, 500);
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
    var ks = prKinds(), miss = ks.filter(function (k) { return !prDone(b, k); }), target = miss.length ? miss : ks, bad = null;
    var next = S.prNext && S.prNext.uuid === b.uuid ? S.prNext : null;
    var rows = ks.map(function (k) {
      var x = prStat(b, k), c = !x ? 'no' : x.s === 'err' ? 'bad' : 'ok';
      if (c === 'bad') bad = bad || { k: k, msg: x.msg };
      return '<div class="pr-st"><span>' + PR_NAME[k] + '</span><b class="' + c + '">' + (!x ? 'ยังไม่ได้พิมพ์' : x.s === 'err' ? 'พิมพ์ไม่ออก' : (x.s === 'ok' ? 'พิมพ์แล้ว ' : 'ส่งไปพิมพ์แล้ว ') + hhmm(x.at)) + '</b></div>';
    }).join('');
    return '<section class="card pr-card"><h2>พิมพ์ใบของคิว ' + b.queue_no + '</h2>' +
      (next ? '<button class="btn pri pr-main" data-act="prNext">พิมพ์' + prNames(next.parts[next.i]) + 'ต่อ</button>'
        : '<button class="btn ' + (miss.length ? 'pri' : 'out') + ' pr-main" data-act="prGo" data-v="' + target.join('') + '">' + (miss.length ? 'พิมพ์' : 'พิมพ์ซ้ำ ') + prNames(target) + '</button>') +
      (ks.length > 1 ? '<div class="pr-two">' + ks.map(function (k) { return '<button class="btn out lg" data-act="prGo" data-v="' + k + '">เฉพาะ' + PR_NAME[k] + '</button>'; }).join('') + '</div>' : '') +
      '<div class="pr-sts">' + rows + '</div>' +
      (bad ? '<div class="note bad"><b>' + PR_NAME[bad.k] + 'พิมพ์ไม่ออก</b><br>' + esc(bad.msg) + ' · บิลบันทึกแล้ว ยอดไม่หาย</div>' : '') +
      (S.prHint ? '<div class="note">ถ้าแอป PassPRNT ไม่เปิดขึ้นมา ให้ลงแอป Star PassPRNT จาก App Store แล้วกดพิมพ์อีกครั้ง</div>' : '') + '</section>';
  }
  function prSettings() {
    function seg(label, key, opts) {
      return '<div class="pr-set"><span>' + label + '</span><div class="dv-seg">' + opts.map(function (o) {
        return '<button class="' + (S.pr[key] === o[0] ? 'on' : '') + '" aria-pressed="' + (S.pr[key] === o[0]) + '" data-act="prSet" data-k="' + key + '" data-v="' + o[0] + '">' + o[1] + '</button>'; }).join('') + '</div></div>';
    }
    return '<div class="card pr-conf"><h3>เครื่องพิมพ์ของ iPad เครื่องนี้</h3>' + seg('พิมพ์ใบหลังรับเงิน', 'on', [[1, 'เปิด'], [0, 'ปิด']]) + (!S.pr.on ? '' :
      seg('กระดาษ', 'w', [[80, '80 มม.'], [58, '58 มม.']]) + seg('ใบเสร็จลูกค้า', 'r', [[1, 'พิมพ์'], [0, 'ไม่พิมพ์']]) + seg('ใบครัว', 'k', [[1, 'พิมพ์'], [0, 'ไม่พิมพ์']]) +
      (S.pr.r && S.pr.k ? seg('พิมพ์ 2 ใบ', 'join', [[0, 'แยกใบ'], [1, 'ต่อกันใบเดียว']]) : '') +
      '<div class="muted small">ใช้กับปริ้นเตอร์ Star: ลงแอป Star PassPRNT จาก App Store แล้วเลือกปริ้นเตอร์ในแอปนั้นก่อน</div>' +
      (S.prNext && S.prNext.test ? '<button class="btn pri lg" data-act="prNext">พิมพ์' + prNames(S.prNext.parts[S.prNext.i]) + 'ต่อ</button>' : '') +
      '<div class="pr-two"><button class="btn lg" data-act="prView">ดูตัวอย่าง</button><button class="btn out lg" data-act="prTest"' + (prKinds().length ? '' : ' disabled') + '>ทดลองพิมพ์</button></div>') + '</div>';
  }
  function confirmPay() {
    if (S.busy) return;
    var t = totals(), c = S.pay.channel, extra = null;
    if (!S.cart.length) return;
    if (c.kind === 'CASH') { if (S.pay.recv < t.total) return; extra = { cash: r2(S.pay.recv), change: r2(S.pay.recv - t.total) }; }
    S.busy = true;
    saveBill(c, extra).then(function (bill) {
      S.busy = false; S.done = bill; S.doneFrom = ''; S.prNext = null; S.prHint = false; S.cart = []; S.disc = null; saveCart();
      return countPending().then(function () { go('done'); sync(false); });
    }).catch(function (e) { S.busy = false; toast('บันทึกบิลไม่สำเร็จ: ' + e.message, true); });
  }

  // ---------- ปิดยอดวัน (17/12/2026): ส่งให้ครบ → ถาม ERP ว่าได้รับยอดวันนั้นเท่าไร → เทียบกับในเครื่อง
  // ใช้ก่อนนับเงิน/กดยืนยันใบที่ ERP — กันยืนยันใบก่อนบิลมาครบ (บิลที่มาทีหลังจะติด "ต้องจัดการ")
  function closeDay() {
    if (!S.token) { toast('ต้องใส่ PIN ก่อน จึงเทียบยอดกับ ERP ได้', true); return; }
    if (S.syncing) { toast('กำลังส่งข้อมูลอยู่ รอสักครู่แล้วกดอีกครั้ง', true); return; }
    var date = S.dayDate || today(), evId = S.eventId;
    toast('กำลังส่งข้อมูลและเทียบยอดกับ ERP…');
    sync(false).then(function () { return Promise.all([getAll('bills'), getAll('voids')]); }).then(function (r) {
      var mine = r[0].filter(function (b) { return b.event_id === evId && b.sale_date === date; });
      var ids = {}; mine.forEach(function (b) { ids[b.uuid] = 1; });
      var paid = mine.filter(function (b) { return b.status !== 'VOID'; });
      var loc = { bills: paid.length, voids: mine.length - paid.length, total: r2(paid.reduce(function (s, b) { return s + b.total; }, 0)) };
      var unsent = mine.filter(function (b) { return !b.synced; }).length + r[1].filter(function (v) { return !v.synced && ids[v.bill_uuid]; }).length;
      var rej = mine.filter(function (b) { return !b.synced && b.sync_error; });
      var byCh = {}; paid.forEach(function (b) { var k = b.payment_channel_id; byCh[k] = byCh[k] || { name: b.channel_name, amt: 0, n: 0 }; byCh[k].amt += b.total; byCh[k].n++; });
      var head = '<div class="cd-sum"><div>ในเครื่องนี้: <b>' + loc.bills + ' บิล · ฿' + money(loc.total) + '</b>' + (loc.voids ? ' (ยกเลิก ' + loc.voids + ')' : '') + '</div>';
      if (unsent) {
        return SW.fire({ icon: 'warning', title: 'ยังส่งเข้า ERP ไม่ครบ', confirmButtonText: 'รับทราบ',
          html: head + '</div><div class="note' + (rej.length ? ' bad' : '') + '" style="text-align:left;margin-top:10px">ยังไม่ได้ส่ง ' + unsent + ' รายการ' +
            (rej.length ? ' · ERP ไม่รับ ' + rej.length + ' บิล: ' + esc(rej[0].sync_error) + ' — แจ้งเจ้าของร้าน' : ' · ' + esc(S.lastSyncMsg || 'เช็กเน็ต / เครื่อง ERP เปิดอยู่ไหม')) +
            '<br><b>อย่าเพิ่งกดยืนยันใบยอดขายใน ERP</b> — ส่งให้ครบก่อน (ไม่มีเน็ต: Export ไฟล์ทั้งงาน แล้วนำเข้าที่ ERP)</div>' });
      }
      return api('GET', '/day?event_id=' + evId + '&date=' + date).then(function (res) {
        if (!res.ok) return SW.fire({ icon: 'error', title: 'เทียบยอดกับ ERP ไม่ได้', html: esc(res.error || 'เชื่อม ERP ไม่ได้') + '<br>บิลส่งครบแล้ว ลองกดอีกครั้งเมื่อเน็ตดีขึ้น', confirmButtonText: 'ตกลง' });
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
        return SW.fire({ icon: same ? 'success' : 'warning', title: same ? 'ยอดตรงกับ ERP แล้ว' : 'ยอดไม่ตรงกับ ERP', width: 620, confirmButtonText: 'ตกลง',
          html: head + '<div>ERP ได้รับ: <b>' + e.bills + ' บิล · ฿' + money(e.total) + '</b>' + (e.voids ? ' (ยกเลิก ' + e.voids + ')' : '') + '</div></div>' +
            '<table class="t cd-t"><thead><tr><th>ช่องทาง</th><th class="n">ในเครื่อง</th><th class="n">ERP</th></tr></thead><tbody>' + rows + '</tbody></table>' +
            '<div class="note" style="text-align:left;margin-top:10px">' + sheetTxt + '</div>' +
            (same ? '' : '<div class="note bad" style="text-align:left;margin-top:8px">ถ้าใช้ POS หลายเครื่องหรือเคยนำเข้าไฟล์ ยอด ERP จะมากกว่าเครื่องนี้ได้ · ถ้า ERP น้อยกว่า: กด "ส่งข้อมูลตอนนี้" แล้วเทียบอีกครั้ง หรือ Export ไฟล์ให้เจ้าของร้าน</div>') });
      });
    }).catch(function (e) { toast('ปิดยอดไม่สำเร็จ: ' + e.message, true); });
  }

  // ---------- ยอดวันนี้ / ส่งข้อมูล
  function loadDay() {
    return getAll('bills').then(function (all) {
      S.dayBills = all.filter(function (b) { return b.event_id === S.eventId && b.sale_date === S.dayDate; })
        .sort(function (a, b) { return b.queue_no - a.queue_no; });
      S.eventBillCount = all.filter(function (b) { return b.event_id === S.eventId; }).length;
      S.errBills = all.filter(function (b) { return !b.synced && b.sync_error; });
      return prLoad(S.dayDate);
    });
  }
  /* หน้า ยอด/ส่งข้อมูล — แบบ A (Sun เลือก 17/12/2026): หน้าเดียว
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
    if (outOfRange(S.dayDate)) return { c: 'red', i: '📅', t: 'วันนี้อยู่นอกวันงาน', d: 'งาน ' + e.code + ' ตั้งไว้ ' + thDate(e.start_date) + ' – ' + thDate(e.end_date) + ' · ยอดวันนี้จะไม่เข้าใบยอดขาย เลือกงานใหม่ หรือให้เจ้าของร้านแก้วันงานแล้วกด "โหลดเมนู/ราคา"', a: '<button class="btn" data-act="go" data-v="events">เปลี่ยนงาน</button>' };
    if (at) return { c: 'red', i: '⚠', t: 'ERP แจ้งให้จัดการ', d: at.msg + ' (' + hhmm(at.at) + ') · แจ้งเจ้าของร้าน' };
    if (!S.token) return { c: 'warn', i: '🔒', t: 'ต้องใส่ PIN ก่อนส่งข้อมูล', d: (S.pending ? 'รอส่ง ' + S.pending + ' รายการ · ' : '') + 'บิลเก็บในเครื่องแล้ว ขายต่อได้', a: '<button class="btn" data-act="go" data-v="login">ใส่ PIN</button>' };
    if (S.pending) return { c: 'warn', i: '⏳', t: 'รอส่ง ' + S.pending + ' รายการ', d: (S.online === false ? 'ไม่มีเน็ต หรือเครื่อง ERP ปิดอยู่ · ' : '') + 'บิลเก็บในเครื่องแล้ว ไม่หาย ระบบส่งเองเมื่อเชื่อมได้', a: '<button class="btn" data-act="syncNow"' + (S.syncing ? ' disabled' : '') + '>ลองส่งอีกครั้ง</button>' };
    return { c: 'ok', i: '✓', t: 'ส่งเข้า ERP ครบแล้ว', d: (S.lastSync ? 'ส่งล่าสุด ' + thDate(S.lastSync) + ' ' + hhmm(S.lastSync) + ' · ' : '') + 'ส่งเองอัตโนมัติเมื่อมีเน็ต' };
  }
  function viewDay() {
    var bills = S.dayBills, paid = bills.filter(function (b) { return b.status !== 'VOID'; }), isToday = S.dayDate === today();
    var sum = paid.reduce(function (s, b) { return s + b.total; }, 0), disc = paid.reduce(function (s, b) { return s + b.promo_discount + b.bill_discount; }, 0);
    var byCh = {}, order = [];
    paid.forEach(function (b) {
      var k = b.payment_channel_id;
      if (!byCh[k]) { byCh[k] = { name: b.channel_name, kind: b.payment_kind, amt: 0, n: 0 }; order.push(k); }
      byCh[k].amt += b.total; byCh[k].n++;
    });
    order.sort(function (a, b) { var r = { CASH: 0, PROMPTPAY: 1 }; return (r[byCh[a].kind] == null ? 2 : r[byCh[a].kind]) - (r[byCh[b].kind] == null ? 2 : r[byCh[b].kind]); });
    var unsent = bills.filter(function (b) { return !b.synced; }), voids = bills.filter(function (b) { return b.status === 'VOID'; });
    var dayRej = bills.filter(function (b) { return !b.synced && b.sync_error; });
    var f = S.dayFilter || 'all', shown = f === 'pending' ? unsent : f === 'void' ? voids : bills;
    // ---- หัว: กลับ · ชื่อ · เครื่องมือ
    var head = '<header class="top dv-top"><button class="btn" data-act="go" data-v="sell">' + ICON.back + ' กลับหน้าขาย</button>' +
      '<div class="grow"><div class="sub">' + esc(S.pack.event.name + ' · ' + S.pack.event.code) + '</div><h1>' + (isToday ? 'ยอดขายวันนี้' : 'ยอดขายวันที่ ' + esc(thDate(S.dayDate))) + '</h1></div>' +
      '<button class="btn dv-ib" data-act="go" data-v="events">' + DV_ICON.events + 'เปลี่ยนงาน</button>' +
      '<button class="btn dv-ib" data-act="reloadPack">' + DV_ICON.reload + 'โหลดเมนู/ราคา</button>' +
      '<button class="btn dv-ib" data-act="go" data-v="login">' + DV_ICON.lock + 'PIN / เครื่อง</button></header>';
    // ---- ซ้าย
    var daysw = '<div class="row"><div class="dv-days"><button data-act="dayShift" data-d="-1" aria-label="วันก่อน">‹</button>' +
      '<div data-act="dayShift" data-d="0">' + (isToday ? 'วันนี้ · ' : '') + esc(thDate(S.dayDate)) + '</div><button data-act="dayShift" data-d="1" aria-label="วันถัดไป">›</button></div>' +
      (isToday ? '<span class="muted small">กด ‹ › ดูวันอื่น</span>' : '<button class="btn" data-act="dayShift" data-d="0">กลับวันนี้</button>') + '</div>';
    var moneyHtml = '<div class="dv-money"><div class="dv-m tot"><div class="k">ยอดขายสุทธิ</div><div class="v">฿' + money(sum) + '</div><div class="n">' + paid.length + ' บิล' +
      (voids.length ? ' · ยกเลิก ' + voids.length : '') + (disc > 0 ? ' · ส่วนลด ฿' + money(disc) : '') + '</div></div>' +
      order.map(function (k) {
        var c = byCh[k], ic = c.kind === 'CASH' ? '💵 ' : c.kind === 'PROMPTPAY' ? '📱 ' : '';
        return '<div class="dv-m' + (c.kind === 'CASH' ? ' cash' : '') + '"><div class="k">' + ic + esc(c.name) + '</div><div class="v">฿' + money(c.amt) + '</div><div class="n">' + c.n + ' บิล</div></div>';
      }).join('') + '</div>';
    var rows = shown.map(function (b) {
      var v = b.status === 'VOID';
      var tag = v ? '<span class="tag">ยกเลิก</span>' : b.sync_error ? '<span class="tag red">ERP ไม่รับ</span>' : b.synced ? '<span class="tag ok">ส่งแล้ว</span>' : '<span class="tag warn">รอส่ง</span>';
      return '<div class="dv-br' + (v ? ' void' : '') + '"><span class="q">' + b.queue_no + '</span><span class="tm">' + hhmm(b.sold_at) + '</span>' +
        '<span class="it">' + b.items.map(function (i) { return esc(i.name + '×' + i.qty) + (i.note ? ' <span class="dnote">📝 ' + esc(i.note) + '</span>' : ''); }).join(', ') +
        (b.discounts.length ? '<span class="sm promo">' + esc(b.discounts.map(function (d) { return d.label + ' −' + money(d.amount); }).join(' · ')) + '</span>' : '') +
        (v && b.void_reason ? '<span class="sm">ยกเลิก: ' + esc(b.void_reason) + '</span>' : '') + (b.sync_error ? '<span class="sm bad">' + esc(b.sync_error) + '</span>' : '') +
        (!v && prMiss(b).length ? '<span class="sm pr-miss">ยังไม่ได้พิมพ์' + prNames(prMiss(b)) + '</span>' : '') + '</span>' +
        '<span class="ch">' + esc(b.channel_name) + '</span><span class="amt">' + money(b.total) + '</span><span>' + tag + '</span>' +
        '<span class="dv-ba">' + (v ? '' : (prKinds().length ? '<button class="btn out sm" data-act="prBill" data-u="' + b.uuid + '">พิมพ์</button>' : '') + '<button class="btn danger sm" data-act="void" data-u="' + b.uuid + '">ยกเลิก</button>') + '</span></div>';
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
    var close = '<div class="card dv-close"><h3>' + (isToday ? 'ปิดร้านวันนี้' : 'ปิดยอดวันที่ ' + esc(thDate(S.dayDate))) + '</h3><div class="muted">กดตอนเลิกขาย ก่อนนับเงิน</div>' +
      '<ol class="dv-steps"><li class="' + (S.pending ? '' : 'done') + '"><span class="no">' + (S.pending ? '1' : '✓') + '</span>ส่งบิลเข้า ERP ให้ครบ</li>' +
      '<li><span class="no">2</span>เทียบยอดเครื่องนี้กับ ERP</li><li><span class="no">3</span>นับเงินสดในแอป Event แล้วให้เจ้าของร้านยืนยัน</li></ol>' +
      (S.token ? '<button class="btn pri dv-big" data-act="closeDay">' + (isToday ? 'ปิดยอดวันนี้' : 'ปิดยอดวันนี้ (' + esc(thDate(S.dayDate)) + ')') + '</button>' +
        '<button class="btn out lg" data-act="syncNow"' + (S.syncing ? ' disabled' : '') + '>' + (S.syncing ? 'กำลังส่ง…' : 'ส่งข้อมูลตอนนี้') + '</button>'
        : '<button class="btn pri dv-big" data-act="go" data-v="login">ใส่ PIN เพื่อส่งข้อมูล</button>') + '</div>';
    var foot = '<div class="dv-foot"><span>ไม่มีเน็ตทั้งวัน?</span><a href="#" data-act="export">Export ไฟล์ส่งเจ้าของร้าน (' + (S.eventBillCount || 0) + ' บิล) ›</a></div>' +
      '<div class="dv-foot"><span>เครื่อง: ' + esc(S.device || '-') + '</span></div>';
    return head + '<div class="dv-body"><div class="dv-left">' + updateBanner() + daysw + moneyHtml + billCard + '</div><aside class="dv-right">' + stBox + close + prSettings() + foot + '</aside></div>';
  }
  function addDays(ymd, n) { var d = new Date(ymd + 'T00:00:00'); d.setDate(d.getDate() + n); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }

  // ================================================================== การกด
  // กันกดซ้ำรัวๆ (10/12/2026): ปุ่มเดิมกดซ้ำเร็วเกินไปจะไม่ทำงาน — ปุ่มงานหนัก (จ่ายเงิน/ส่งข้อมูล/เปลี่ยนหน้า) เว้น 0.8 วิ
  var SLOW = { prGo: 1, prNext: 1, prTest: 1, prBill: 1, prBack: 1, closeDay: 1, note: 1, payOk: 1, pay: 1, pickEvent: 1, reloadPack: 1, reloadEvents: 1, syncNow: 1, export: 1, appUpdate: 1, nextBill: 1, go: 1, clear: 1, disc: 1, 'void': 1, editTop: 1, qrZoom: 1, guide: 1 };
  var FAST = { cashKey: 1, pin: 1, cashAdd: 1 };   // ตัวเลข/แบงก์ ตั้งใจกดซ้ำได้ (แต่กันเด้งซ้ำจากนิ้วเดียว)
  var lastTap = { k: '', t: 0 };
  document.addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-act]');
    if (!el) return;
    var a = el.getAttribute('data-act');
    if (el.tagName === 'A') ev.preventDefault();
    if (el.disabled || popupOpen()) return;
    var d = el.dataset, now = Date.now(), key = a + '|' + (d.id || d.i || d.v || d.k || d.d || d.u || d.doc || '');
    var gap = SLOW[a] ? 800 : (FAST[a] ? 90 : 250);
    if (lastTap.k === key && now - lastTap.t < gap) return;
    if (SLOW[a] && lastTap.slow && now - lastTap.t < 400) return;   // กดปุ่มหนักคนละปุ่มติดกันเร็วๆ
    lastTap = { k: key, t: now, slow: !!SLOW[a] };
    switch (a) {
      case 'go':
        if (d.v === 'day') { S.dayDate = today(); S.dayFilter = 'all'; loadDay().then(function () { go('day'); }); return; }
        if (d.v === 'events') { go('events'); loadEvents().then(render); return; }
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
      case 'guideBack': go(S.guideBack || (S.pack ? 'open' : 'login')); return;
      case 'guideJump': var gs = document.getElementById('g' + d.i); if (gs) gs.scrollIntoView({ behavior: 'smooth', block: 'start' }); return;
      case 'reloadEvents': loadEvents().then(render); return;
      case 'pickEvent':
        var id = +d.id;
        (S.cart.length && id !== S.eventId ? ask('เปลี่ยนงาน?', 'มีบิลที่ยังไม่จ่ายค้างอยู่ — เปลี่ยนงานจะล้างบิลนี้', 'เปลี่ยนงาน', true) : Promise.resolve(true)).then(function (yes) {
        if (!yes) return;
        toast('กำลังโหลดเมนูของงาน…');
        loadPack(id, true).catch(function (e) {
          return loadPack(id, false).then(function () { toast('ใช้เมนูที่เก็บไว้ในเครื่อง (' + e.message + ')', true); });
        }).then(function () {
          if (id !== S.eventId) { S.cart = []; S.disc = null; }
          S.cart = S.cart.filter(function (l) { return S.menuById[l.menu_id]; }); saveCart(); S.cat = 'ALL'; go('open'); afterRenderSell();
        }).catch(function (e) { toast(e.message, true); });
        });
        return;
      case 'reloadPack':
        toast('กำลังโหลดเมนู/ราคาใหม่…');
        loadPack(S.eventId, true).then(function () { toast('โหลดเมนู/ราคาใหม่แล้ว'); render(); if (S.view === 'open') afterRenderSell(); }, function (e) { toast(e.message, true); });
        return;
      case 'cat': S.cat = d.id === 'ALL' ? 'ALL' : +d.id; render(); afterRenderSell(); return;
      case 'add': addMenu(+d.id); afterRenderSell(); return;
      case 'qty':
        var l = S.cart[+d.i]; if (!l) return;
        l.qty += +d.d; if (l.qty <= 0) S.cart.splice(+d.i, 1);
        saveCart(); render(); afterRenderSell(); return;
      case 'clear':
        ask('ล้างบิลนี้?', 'รายการในบิลปัจจุบันจะถูกลบทั้งหมด', 'ล้างบิล', true).then(function (yes) { if (yes) { S.cart = []; S.disc = null; saveCart(); render(); } });
        return;
      case 'note': notePopup(+d.i); return;
      case 'editTop':
        var ln = S.cart[+d.i], sel = {}; if (!ln) return; ln.toppings.forEach(function (t) { sel[t.id] = 1; });
        toppingPopup(ln.menu_id, sel, ln.qty, +d.i); return;
      case 'disc': discountPopup(); return;
      case 'pay':
        var ch = S.pack.channels.filter(function (c) { return c.id === +d.id; })[0];
        if (!ch || !S.cart.length) return;
        S.pay = { channel: ch, recv: 0, mode: 'zero', adds: {} };   // เริ่ม 0 ทุกครั้ง (11/12/2026)
        go(ch.kind === 'CASH' ? 'cash' : ch.kind === 'PROMPTPAY' ? 'qr' : 'other'); return;
      case 'cashQuick': S.pay.recv = +d.v; S.pay.mode = 'quick'; S.pay.adds = {}; render(); return;
      case 'cashAdd':   // แบงก์/เหรียญ: บวกต่อกัน (กดครั้งแรกเริ่มนับจาก 0) + นับใบ
        if (S.pay.mode !== 'add') { S.pay.recv = 0; S.pay.adds = {}; }
        S.pay.recv = Math.min(999999, r2(S.pay.recv + (+d.v))); S.pay.adds[d.v] = (S.pay.adds[d.v] || 0) + 1; S.pay.mode = 'add'; render(); return;
      case 'cashKey':
        if (d.k === 'ล้าง') { S.pay.recv = 0; S.pay.mode = 'zero'; S.pay.adds = {}; }
        else if (d.k === '⌫') { S.pay.recv = S.pay.mode === 'key' ? Math.floor(S.pay.recv / 10) : 0; S.pay.mode = 'key'; S.pay.adds = {}; }
        else {
          if (S.pay.mode !== 'key') S.pay.recv = 0;
          var nv = Math.floor(S.pay.recv) * (d.k === '00' ? 100 : 10) + (d.k === '00' ? 0 : +d.k);
          S.pay.recv = Math.min(999999, nv); S.pay.mode = 'key'; S.pay.adds = {};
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
      case 'qrZoom':
        SW.fire({ imageUrl: S.pack.promptpay.image || '', imageAlt: 'QR ของร้าน', showConfirmButton: false, showCloseButton: true, width: 'auto', padding: '10px', customClass: { popup: 'gd-swal qrpop' } });
        return;
      case 'nextBill': S.prNext = null; S.prHint = false; go('sell'); afterRenderSell(); return;
      case 'prGo': prStart(d.v.split(''), S.done); return;
      case 'prNext': var nj = S.prNext; if (nj) prSend(nj, nj.test ? prSample() : S.done); return;
      case 'prTest': S.doneFrom = ''; prStart(prKinds(), prSample(), true); return;
      case 'prBill':
        var pb = S.dayBills.filter(function (x) { return x.uuid === d.u; })[0]; if (!pb) return;
        S.done = pb; S.doneFrom = 'day'; S.prNext = null; S.prHint = false; go('done'); return;
      case 'prBack': S.prNext = null; S.dayDate = S.done.sale_date; loadDay().then(function () { go('day'); }); return;
      case 'prReload': location.reload(); return;
      case 'prSet': S.pr[d.k] = +d.v; S.prNext = null; kvSet('printer', S.pr); render(); return;
      case 'prView':
        SW.fire({ title: 'ตัวอย่างใบ ' + S.pr.w + ' มม.', width: 760, confirmButtonText: 'ปิด', customClass: { popup: 'gd-swal' },
          html: '<div class="pr-prev">' + prKinds().map(function (k) { return '<div>' + slip(k, prSample()) + '</div>'; }).join('') + '</div>' });
        return;
      case 'syncNow': sync(true).then(render); render(); return;
      case 'export': exportFile(); return;
      case 'closeDay': closeDay(); return;
      case 'dayFilter':
        S.dayFilter = d.v;
        if (d.date && d.date !== S.dayDate) { S.dayDate = d.date; loadDay().then(render); return; }
        render(); return;
      case 'dayShift': S.dayDate = +d.d === 0 ? today() : addDays(S.dayDate, +d.d); loadDay().then(render); return;
      case 'void':
        var vb = S.dayBills.filter(function (x) { return x.uuid === d.u; })[0]; if (vb) voidPopup(vb); return;
    }
  });

  function loadGuide() {
    return fetch('guide.json?v=' + APP_VERSION).then(function (r) { return r.json(); }).then(function (j) { S.guide = j; }).catch(function () {});
  }

  // ================================================================== เริ่มต้น
  function start() {
    S.prRet = prReturn();
    if ('serviceWorker' in navigator) { navigator.serviceWorker.register('sw.js').catch(function () {}); }
    if (navigator.storage && navigator.storage.persist) { navigator.storage.persist().catch(function () {}); }
    loadGuide();
    openDB().then(function () {
      return Promise.all([kvGet('token'), kvGet('device'), kvGet('base'), kvGet('eventId'), kvGet('events'), kvGet('cart'), kvGet('lastSync'), kvGet('attn'), kvGet('printer')]);
    }).then(function (r) {
      S.token = r[0] || ''; S.device = r[1] || ''; S.base = r[2] || ''; S.events = r[4] || [];
      if (r[6]) { S.lastSync = r[6].at; S.lastSyncMsg = r[6].msg; }
      S.attn = r[7] || {};
      if (r[8]) for (var pk in S.pr) if (r[8][pk] != null) S.pr[pk] = r[8][pk];
      var evId = r[3] || 0, cart = r[5];
      return countPending().then(function () {
        if (!evId) return null;
        return loadPack(evId, false).then(function () {
          if (cart && cart.event_id === evId) { S.cart = (cart.cart || []).filter(function (l) { return S.menuById[l.menu_id]; }); S.disc = cart.disc || null; }
        }, function () { return null; });
      });
    }).then(function () {
      scheduleSync();
      return S.prRet ? prResume(S.prRet) : false;
    }).then(function (resumed) {
      if (resumed) { if (S.pending && S.token) sync(false); return; }
      if (S.prRet && !S.token && !S.pack) { go('prret'); return; }   // เปิด POS จากไอคอน แต่ผลพิมพ์กลับมาเปิดใน Safari (ที่เก็บข้อมูลแยกกัน)
      if (!S.token && !S.pack) { go('login'); return; }
      if (!S.pack) { go('events'); loadEvents().then(render); return; }
      go(S.cart.length ? 'sell' : 'open'); afterRenderSell();
      if (S.pending && S.token) sync(false);
      else api('GET', '/ping').then(function (r) { if (r.ok && r.data && r.data.app_version) { S.serverApp = r.data.app_version; if (S.view === 'open' || S.view === 'day') render(); } });   // เช็กออนไลน์ + เวอร์ชันแอป
    }).catch(function (e) { S.fatal = e.message; go('fatal'); });
  }
  start();
})();
