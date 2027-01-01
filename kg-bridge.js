/* kugou-bridge.js  （world: MAIN）
 *
 * 1.7.2 起客户端默认不再开放 127.0.0.1:本地端口，改用主世界全局的 kugouapi。
 * 隔离世界的 content script 看不到 window.kugouapi，所以这里在主世界装一个
 * 监听，content script 用 window.postMessage 请求，由这里代为调用。
 *
 * 只通过 postMessage 传可结构化克隆的数据（status + body），
 * 需要「类 fetch 响应」由隔离世界那边自己包一层。
 */
(function () {
  'use strict';
  if (window.__kgApiBridgeReady) return;
  window.__kgApiBridgeReady = true;

  function reply(id, ok, data) {
    try { window.postMessage(Object.assign({ __kgApiRes: id, ok: ok }, data), '*'); } catch (e) {}
  }

  // Kugou's /song/url rejects anonymous callers with 502 error_code 20028
  // ("本次请求需要验证"). MoeKoe's own API wrapper injects the logged-in
  // cookie from localStorage; mirror that here so every bridged request is
  // authenticated and returns in milliseconds instead of failing and retrying.
  function authHeader() {
    try {
      var moe = JSON.parse(localStorage.getItem('MoeData') || '{}');
      var user = moe.UserInfo || {};
      var device = moe.Device || {};
      var parts = [];
      if (user.token) parts.push('token=' + user.token);
      if (user.userid) parts.push('userid=' + user.userid);
      if (device.dfid) parts.push('dfid=' + device.dfid);
      if (user.t1) parts.push('t1=' + user.t1);
      if (device.mid) parts.push('KUGOU_API_MID=' + device.mid);
      if (device.guid) parts.push('KUGOU_API_GUID=' + device.guid);
      if (device.serverDev) parts.push('KUGOU_API_DEV=' + device.serverDev);
      if (device.mac) parts.push('KUGOU_API_MAC=' + device.mac);
      return parts.length ? parts.join(';') : '';
    } catch (e) { return ''; }
  }

  function withAuth(payload) {
    var auth = authHeader();
    if (!auth) return payload;
    var p = payload && typeof payload === 'object' ? Object.assign({}, payload) : {};
    var headers = p.headers && typeof p.headers === 'object' ? Object.assign({}, p.headers) : {};
    if (!headers.Authorization && !headers.authorization) headers.Authorization = auth;
    p.headers = headers;
    return p;
  }

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || d.__kgApi !== 'req') return;
    var id = d.id;
    var done = function (ok, obj) { reply(id, ok, obj || {}); };

    if (window.kugouapi && typeof window.kugouapi.request === 'function') {
      try {
        window.kugouapi.request(d.path, withAuth(d.payload)).then(function (r) {
          var body = (r && r.body !== undefined) ? r.body : r;
          var status = (r && typeof r.status === 'number') ? r.status : 200;
          done(true, { status: status, body: body });
        }, function (e) {
          done(false, { error: (e && e.message) || String(e) });
        });
      } catch (e) {
        done(false, { error: (e && e.message) || String(e) });
      }
      return;
    }

    // 退路：本地 API 端口（用户自己开了 API 模式时）
    try {
      fetch('about:blank' + d.path, {
        method: d.payload ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json' },
        body: d.payload ? JSON.stringify(d.payload) : undefined,
        credentials: 'include'
      }).then(function (r) { return r.json(); }).then(function (j) {
        done(true, { status: 200, body: j });
      }).catch(function (e) { done(false, { error: (e && e.message) || String(e) }); });
    } catch (e) {
      done(false, { error: (e && e.message) || String(e) });
    }
  }, false);
})();
