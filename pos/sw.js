/*
 * POS ออกงาน — Service Worker (10/12/2026)
 * เก็บไฟล์แอปไว้ในเครื่อง → เปิดแอปได้แม้ไม่มีเน็ต · ไม่ยุ่งกับ API (/api/pos/*) และไฟล์นอกโฟลเดอร์นี้
 * อัปเดต: เปลี่ยน VERSION ทุกครั้งที่แก้ไฟล์แอป — มีเน็ตเมื่อไรเครื่องจะโหลดชุดใหม่ (ข้อมูลบิลอยู่ใน IndexedDB ไม่หาย)
 */
'use strict';
var VERSION = 'gdpos-20261226f';
var FILES = ['./', './index.html', './app.css?v=20261226f', './app.js?v=20261226f', './qrcode.js?v=1.4.4', './sweetalert2.min.js?v=11.10.5', './nst-thai-400.woff2', './nst-latin-400.woff2', './nst-thai-600.woff2', './nst-latin-600.woff2', './nst-thai-700.woff2', './nst-latin-700.woff2',
  './manifest.webmanifest?v=gd2', './guide.json?v=20261226f', './icon-192.png?v=gd2', './icon-512.png?v=gd2', './apple-touch-icon.png?v=gd2'];

self.addEventListener('install', function (event) {
  event.waitUntil(caches.open(VERSION).then(function (c) { return c.addAll(FILES); }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (event) {
  event.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('gdpos-') === 0 && k !== VERSION; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') { return; }
  var url = new URL(req.url);
  var scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin || url.pathname.indexOf(scope.pathname) !== 0 || url.pathname.indexOf('/api/') !== -1) { return; }
  // หน้าแอป: ลองเน็ตก่อน (ได้ตัวล่าสุด) ไม่ได้ภายใน 3 วิ ใช้ตัวในเครื่อง · ไฟล์อื่น: ใช้ตัวในเครื่องก่อน
  if (req.mode === 'navigate') {
    event.respondWith(new Promise(function (resolve) {
      var done = false;
      var fallback = function () { if (!done) { done = true; caches.match('./index.html').then(function (r) { resolve(r || caches.match('./')); }); } };
      var t = setTimeout(fallback, 3000);
      fetch(req).then(function (res) {
        clearTimeout(t);
        if (done) { return; }
        if (res && res.ok) { done = true; var copy = res.clone(); caches.open(VERSION).then(function (c) { c.put('./index.html', copy); }); resolve(res); }
        else { fallback(); }
      }).catch(function () { clearTimeout(t); fallback(); });
    }));
    return;
  }
  event.respondWith(caches.match(req).then(function (hit) {
    return hit || fetch(req).then(function (res) {
      if (res && res.ok) { var copy = res.clone(); caches.open(VERSION).then(function (c) { c.put(req, copy); }); }
      return res;
    });
  }));
});
