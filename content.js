(function () {
  'use strict';

  var P = '[OfflineDL]';
  var API_BASE = '';
  var STORE_KEY = 'offline_dl_state';

  // Order matters and so do the tags. matchVariant returns the FIRST tag hit,
  // scanning variants in order, so "high" has to stay on the 320 row. The
  // API reports 320kbps mp3 as quality "high" -- putting that tag on Hi-Res
  // made Hi-Res resolve to a plain mp3 whenever a 320 variant was present.
  var QUALITIES = [
    { id: '128', label: '标准', tags: ['128', 'standard', 'mp3-128', 'sq'] },
    { id: '320', label: '高品', tags: ['320', 'mp3-320', 'hq'] },
    { id: 'flac', label: '无损', tags: ['flac', 'lossless', 'alac'] },
    { id: 'hires', label: 'Hi-Res', tags: ['high', 'hires', 'hi-res', 'highres', 'viper_tape', 'viper_clear', '24bit'] }
  ];

  function log() { console.log.apply(console, [P].concat([].slice.call(arguments))); }
  function warn() { console.warn.apply(console, [P].concat([].slice.call(arguments))); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  var ui = { mode: 'single', quality: 'flac' };
  var batch = {
    listid: '',
    gcid: '',
    listName: '',
    playlistMap: {},
    songs: [],
    selected: {},
    saved: {},
    marking: false,
    shielded: 0,
    running: false,
    stopFlag: false,
    total: 0,
    done: 0,
    bytes: 0,
    fails: [],
    failHashes: [],
    blockedCount: 0,
    skipped: 0,
    loadedKey: ''
  };
  var pullSeq = 0;
  var markSeq = 0;
  var diskSeq = 0;

  function loadState() {
    try {
      // Failures survive a restart; without this the retry button would come
      // back empty every time the app relaunched.
      var fh = JSON.parse(localStorage.getItem('__odl_fail_hashes') || '[]');
      if (Array.isArray(fh) && fh.length) batch.failHashes = fh;
    } catch (e) {}
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        var o = JSON.parse(raw);
        if (o && o.quality) ui.quality = o.quality;
        if (o && o.mode) ui.mode = o.mode;
      }
    } catch (e) {}
  }

  function saveState() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ quality: ui.quality, mode: ui.mode })); } catch (e) {}
  }

  function getApiBase() {
    try {
      var s = JSON.parse(localStorage.getItem('settings') || '{}');
      var custom = (s.apiBaseUrl || '').toString().trim().replace(/\/+$/, '');
      if (custom && /^https?:\/\//.test(custom)) return custom;
    } catch (e) {}
    return API_BASE;
  }

  function getAuthHeaders() {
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
      return parts.length ? { Authorization: parts.join(';') } : {};
    } catch (e) { return {}; }
  }

  async function apiGet(path, params) {
    params = params || {};
    var qs = Object.keys(params).filter(function (k) {
      return params[k] !== undefined && params[k] !== null && params[k] !== '';
    }).map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
    var full = path + (qs ? (path.indexOf('?') >= 0 ? '&' : '?') + qs : '');
    var resp;
    if (window.__kgFetch) {
      var auth = getAuthHeaders();
      resp = await window.__kgFetch(full, auth.Authorization ? { headers: auth } : undefined);
    } else {
      var url = new URL(path, getApiBase());
      Object.keys(params).forEach(function (k) {
        if (params[k] !== undefined && params[k] !== null && params[k] !== '') url.searchParams.set(k, params[k]);
      });
      resp = await fetch(url.toString(), {
        method: 'GET',
        headers: Object.assign({ 'Content-Type': 'application/json' }, getAuthHeaders()),
        credentials: 'include'
      });
    }
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    return resp.json();
  }

  function getCurrentSong() {
    try {
      var raw = localStorage.getItem('current_song');
      if (raw) {
        var s = JSON.parse(raw);
        if (s && (s.hash || s.playHash)) return s;
      }
    } catch (e) {}
    try {
      var mq = localStorage.getItem('MusicQueue');
      if (mq) {
        var d = JSON.parse(mq);
        if (d && d.queue && d.queue.length && (d.queue[0].hash || d.queue[0].playHash)) return d.queue[0];
      }
    } catch (e) {}
    return null;
  }

  function pick(obj, names) {
    if (!obj) return null;
    for (var i = 0; i < names.length; i++) {
      var v = obj[names[i]];
      if (v !== undefined && v !== null && v !== '' && typeof v !== 'object') return v;
    }
    return null;
  }

  function songInfo(song) {
    if (!song) return null;

    var artist = pick(song, ['author', 'artist', 'singer', 'authors', 'AuthorName']);
    if (!artist && Array.isArray(song.singerinfo)) {
      var names = song.singerinfo
        .map(function (x) { return x && (x.name || x.singer_name); })
        .filter(Boolean);
      if (names.length) artist = names.join('/');
    }
    if (!artist && song.singerinfo && song.singerinfo.name) artist = song.singerinfo.name;

    var album = pick(song, ['albumname', 'album', 'album_name', 'AlbumName']);
    if (!album && song.albuminfo && song.albuminfo.name) album = song.albuminfo.name;

    var goods = [];
    var src = Array.isArray(song.relate_goods) ? song.relate_goods
      : (song.relate_goods ? Object.values(song.relate_goods) : []);
    src.forEach(function (g) {
      if (!g || !g.hash) return;
      var br = Number(g.bitrate || g.bit_rate || 0);
      var qid = '128';
      if (br >= 1500) qid = 'hires';
      else if (br >= 800) qid = 'flac';
      else if (br >= 256) qid = '320';
      goods.push({ hash: g.hash, quality: qid, bitrate: br });
    });

    return {
      hash: pick(song, ['hash', 'playHash', 'FileHash', 'file_hash', '270hash', 'orig_hash']),
      title: pick(song, ['name', 'title', 'songname', 'filename', 'SongName', 'song_name']) || '未知歌曲',
      artist: artist || '未知歌手',
      album: album || '',
      img: pick(song, ['img', 'pic', 'cover', 'album_img', 'picture']),
      goods: goods
    };
  }

  // Windows 保留设备名：CON / PRN / AUX / NUL / COM1-9 / LPT1-9。判的是第一个点
  // 之前的基名 —— "CON.mp3" 里的 CON 照样会被系统当成控制台设备，落盘直接失败。
  var WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

  /* 文件名是不可信输入：它由歌名和歌手名拼成，而那些是从网络接口拿回来的。
     这里先清一遍，本地程序那边（Host.cs 的 CleanName）还会再清一遍 —— 两层都做
     是因为这条路上任何一层的疏漏，代价都是写到不该写的地方去。 */
  function sanitize(s) {
    var out = String(s == null ? '' : s)
      // 控制符 + 零宽 + Unicode 双向覆盖/隔离符。U+202E 能把 evil.exe 在资源管理器里
      // 画成 evile.txt，U+2066-U+2069 会让别的工具把路径截到意料之外的位置。
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '_')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '')            // 前导点会变成隐藏文件
      .slice(0, 120)
      .trim();
    if (!out) out = '未知歌曲';
    if (WIN_RESERVED.test(out.split('.')[0])) out = '_' + out;
    return out;
  }

  function extFromUrl(url, fallback) {
    try {
      var p = new URL(url).pathname;
      var m = p.match(/\.([a-z0-9]{2,5})$/i);
      if (m) return m[1].toLowerCase();
    } catch (e) {}
    return fallback || 'mp3';
  }

  function extForQuality(q) {
    return (q === 'flac' || q === 'hires') ? 'flac' : 'mp3';
  }

  function resolveUrl(payload) {
    if (!payload) return null;
    if (typeof payload === 'string') return payload.trim() || null;
    if (Array.isArray(payload)) {
      for (var i = 0; i < payload.length; i++) {
        var r = resolveUrl(payload[i]);
        if (r) return r;
      }
      return null;
    }
    if (typeof payload === 'object') {
      var keys = ['url', 'play_url', 'playUrl', 'download_url', 'downloadUrl'];
      for (var k = 0; k < keys.length; k++) {
        if (payload[keys[k]] !== undefined) {
          var r2 = resolveUrl(payload[keys[k]]);
          if (r2) return r2;
        }
      }
      if (payload.data !== undefined) {
        var r3 = resolveUrl(payload.data);
        if (r3) return r3;
      }
      if (payload.info !== undefined) {
        var r4 = resolveUrl(payload.info);
        if (r4) return r4;
      }
    }
    return null;
  }

  function variantsFrom(priv) {
    var out = [];
    if (!priv || typeof priv !== 'object') return out;
    var src = priv.data !== undefined ? priv.data : priv;
    var list = Array.isArray(src) ? src : [];
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || typeof item !== 'object') continue;
      if (item.hash && item.quality) out.push({ hash: item.hash, quality: normQuality(item.quality) });
      var goods = item.relate_goods || item.relateGoods || [];
      if (goods && !Array.isArray(goods)) goods = Object.values(goods);
      for (var g = 0; g < goods.length; g++) {
        var gg = goods[g];
        if (gg && gg.hash && gg.quality) {
          out.push({ hash: gg.hash, quality: normQuality(gg.quality), bitrate: gg.bitrate || 0 });
        }
      }
    }
    return out;
  }

  // The API mixes bitrates ("128", 128), words ("standard", "high") and
  // product names ("viper_tape", "flac"). Fold them all to one vocabulary so
  // exact-match lookups behave predictably.
  function normQuality(q) {
    var s = String(q == null ? '' : q).trim().toLowerCase();
    if (!s) return '';
    if (s === '320' || s === 'mp3-320' || s === 'hq') return '320';
    if (s === '128' || s === 'standard' || s === 'mp3-128' || s === 'sq') return '128';
    if (s === 'flac' || s === 'lossless' || s === 'alac') return 'flac';
    if (s === 'high' || s === 'hires' || s === 'hi-res' || s === 'highres' ||
      s.indexOf('viper_tape') >= 0 || s.indexOf('viper_clear') >= 0 ||
      s.indexOf('24bit') >= 0) return 'high';
    return s;
  }

  // Pick the best available variant for a target quality.
  //
  // Variants arrive as ["128","128","320","flac","high","viper_atmos",...]
  // in no guaranteed order. LADDER runs from highest to lowest, so starting
  // at the requested tier and walking forward means asking for lossless on a
  // track that only ships 320 quietly degrades to 320 instead of failing.
  var LADDER = ['hires', 'flac', '320', '128'];

  function matchVariant(variants, qid) {
    if (!variants || !variants.length) return null;

    var start = LADDER.indexOf(qid);
    if (start < 0) start = LADDER.length - 1;

    for (var step = start; step < LADDER.length; step++) {
      var want = LADDER[step];
      var spec = null;
      for (var i = 0; i < QUALITIES.length; i++) {
        if (QUALITIES[i].id === want) spec = QUALITIES[i];
      }
      if (!spec) continue;

      for (var j = 0; j < variants.length; j++) {
        var v = variants[j];
        var q = normQuality(v.quality);
        for (var t = 0; t < spec.tags.length; t++) {
          if (q === normQuality(spec.tags[t])) return v;
        }
      }
    }
    return null;
  }

  var SAVE_DIR = 'D:\\MoeKoeMusic';

  function loadSaveDir() {
    try {
      var v = localStorage.getItem('odl_save_dir');
      if (v && v.trim()) return v.trim();
    } catch (e) {}
    return SAVE_DIR;
  }

  function saveDir() {
    return loadSaveDir();
  }

  var ODL_HOST_PORTS = [57931, 57932, 57933, 57934, 57935, 57936, 57937, 57938, 57939, 57940];
  var ODL_HOST_TOKEN = 'odl-host-8f4d2c91';
  var hostPort = 0;
  var activeDownloads = {};
  var nhDiag = [];

  chrome.runtime.onMessage.addListener(function (request) {
    if (!request) return;
    if (request.type === 'odl-nh-diag') {
      nhDiag = request.lines || [];
      renderDiag();
    }
  });

  function renderDiag() {
    var el = document.getElementById('odl-diag');
    if (!el) return;
    if (!nhDiag.length) { el.classList.add('odl-hidden'); return; }
    el.classList.remove('odl-hidden');
    el.innerHTML = nhDiag.slice(-14).map(function (l) {
      return '<div>' + escapeHtml(l) + '</div>';
    }).join('');
  }

  function hostUrl(port, path) {
    return 'http://127.0.0.1:' + port + path;
  }

  // The extension bridge page does not get Electron's preload in MoeKoe
  // 1.7.x, so window.electronAPI is missing there and chrome.runtime calls
  // never reach the native host. Talk to the host over loopback HTTP
  // instead: it is always reachable from the page and supports streaming.
  function pingHostPort(port, timeoutMs) {
    return new Promise(function (resolve) {
      var ctl = null, timer = null, done = false;
      function finish(v) {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        resolve(v);
      }
      try { ctl = new AbortController(); } catch (e) {}
      timer = setTimeout(function () {
        try { if (ctl) ctl.abort(); } catch (e) {}
        finish(null);
      }, timeoutMs || 600);
      try {
        fetch(hostUrl(port, '/ping'), {
          method: 'GET',
          headers: { 'X-ODL-Token': ODL_HOST_TOKEN },
          signal: ctl ? ctl.signal : undefined,
          cache: 'no-store'
        }).then(function (r) { return r.ok ? r.json() : null; })
          .then(function (j) { finish(j && j.ok ? j : null); })
          .catch(function () { finish(null); });
      } catch (e) { finish(null); }
    });
  }

  async function findHostPort(force) {
    if (!force && hostPort) {
      var cur = await pingHostPort(hostPort, 500);
      if (cur) return hostPort;
      hostPort = 0;
    }
    hostPort = 0;
    for (var i = 0; i < ODL_HOST_PORTS.length; i++) {
      var j = await pingHostPort(ODL_HOST_PORTS[i], 400);
      if (j) { hostPort = ODL_HOST_PORTS[i]; return hostPort; }
    }
    return 0;
  }

  function hostPost(path, body, timeoutMs) {
    return findHostPort(false).then(function (port) {
      if (!port) return { ok: false, msg: '本地程序未启动' };
      var ctl = null;
      try { ctl = new AbortController(); } catch (e) {}
      var timer = setTimeout(function () {
        try { if (ctl) ctl.abort(); } catch (e) {}
      }, timeoutMs || 15000);
      return fetch(hostUrl(port, path), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-ODL-Token': ODL_HOST_TOKEN },
        body: JSON.stringify(body || {}),
        signal: ctl ? ctl.signal : undefined,
        cache: 'no-store'
      }).then(function (r) {
        clearTimeout(timer);
        return r.json();
      }).catch(function (e) {
        clearTimeout(timer);
        hostPort = 0;
        return { ok: false, msg: '本地程序连接失败: ' + (e && e.message || e) };
      });
    });
  }

  function renderLiveProgress() {
    var keys = Object.keys(activeDownloads);
    if (!keys.length) return;
    var bar = document.getElementById('odl-bar-in');
    var txt = document.getElementById('odl-progress-txt');
    var wrap = document.getElementById('odl-progress');
    if (wrap) wrap.classList.remove('odl-hidden');

    var frac = 0, rec = 0, tot = 0;
    for (var i = 0; i < keys.length; i++) {
      var a = activeDownloads[keys[i]] || {};
      var f = a.total > 0 ? Math.min(1, a.received / a.total) : (a.percent ? a.percent / 100 : 0);
      frac += f;
      rec += a.received || 0;
      tot += a.total || 0;
    }
    var pct = batch.total ? Math.min(100, ((batch.done + frac) / batch.total) * 100) : (tot > 0 ? rec / tot * 100 : 0);
    if (bar) bar.style.width = pct.toFixed(1) + '%';
    var mb = (rec / 1048576).toFixed(2);
    var totalTxt = tot ? (' / ' + (tot / 1048576).toFixed(1) + ' MB') : ' MB';
    if (txt) {
      txt.textContent = '已完成 ' + batch.done + ' / ' + batch.total + ' 首 · 并行 ' + keys.length + ' 首 · 累计 ' + fmtBytes(batch.bytes + rec)
        + ' · 当前 ' + (rec / 1048576).toFixed(1) + totalTxt
        + (batch.skipped ? ' · 跳过 ' + batch.skipped : '')
        + (batch.fails.length ? ' · 失败 ' + batch.fails.length : '');
    }
    if (ui.mode === 'single' && !batch.running) {
      var sEl = document.getElementById('odl-status');
      if (sEl) {
        var avg = keys.length ? Math.round(frac / keys.length * 100) : 0;
        sEl.textContent = '下载中 ' + avg + '% · ' + mb + totalTxt;
        sEl.className = 'odl-status';
      }
    }
  }

  function nhCall(action, payload, totalMs) {
    if (action === 'exists') {
      return hostPost('/exists', { dir: payload && payload.dir, dest: payload && payload.dest }, totalMs || 8000);
    }
    if (action === 'check') {
      return hostPost('/check', { dir: payload && payload.dir, names: payload && payload.names }, totalMs || 20000);
    }
    return Promise.resolve({ ok: false, msg: 'unsupported action' });
  }

  async function nhStatus() {
    var port = await findHostPort(false);
    if (!port) return null;
    var j = await pingHostPort(port, 900);
    if (!j) {
      hostPort = 0;
      port = await findHostPort(true);
      if (!port) return null;
      j = await pingHostPort(port, 900);
      if (!j) return null;
    }
    return { running: true, authorized: true, raw: j };
  }

  function saveViaHost(url, filename, key) {
    var k = key || ('dl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7));
    return findHostPort(false).then(function (port) {
      if (!port) return { ok: false, msg: '本地程序未启动', path: '', bytes: 0 };
      var ctl = null;
      try { ctl = new AbortController(); } catch (e) {}
      var idleTimer = null;
      function armIdle(ms) {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(function () { try { if (ctl) ctl.abort(); } catch (e) {} }, ms);
      }
      function stopIdle() { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } }
      activeDownloads[k] = { name: filename, received: 0, total: 0, percent: 0 };
      renderLiveProgress();
      armIdle(30000);
      return fetch(hostUrl(port, '/download'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-ODL-Token': ODL_HOST_TOKEN },
        body: JSON.stringify({
          id: 'h' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7),
          url: url,
          dir: saveDir(),
          dest: filename
        }),
        signal: ctl ? ctl.signal : undefined,
        cache: 'no-store'
      }).then(function (resp) {
        if (!resp.ok || !resp.body) throw new Error('HTTP ' + resp.status);
        var reader = resp.body.getReader();
        var decoder = new TextDecoder();
        var buf = '', final = null;
        function handleLine(line) {
          if (!line) return;
          var m;
          try { m = JSON.parse(line); } catch (e) { return; }
          if (m.event === 'start') {
            activeDownloads[k] = { name: filename, received: 0, total: 0, percent: 0 };
            renderLiveProgress();
            return;
          }
          if (m.event === 'progress') {
            armIdle(30000);
            activeDownloads[k] = { name: filename, received: m.received || 0, total: m.total || 0, percent: m.percent || 0 };
            renderLiveProgress();
            return;
          }
          if (typeof m.ok === 'boolean') {
            final = { ok: m.ok, msg: m.msg || '', path: m.path || '', bytes: m.bytes || 0 };
          }
        }
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) {
              stopIdle();
              if (buf.trim()) handleLine(buf.trim());
              delete activeDownloads[k];
              renderLiveProgress();
              if (final) return final;
              return { ok: false, msg: '本地程序未返回结果', path: '', bytes: 0 };
            }
            armIdle(30000);
            buf += decoder.decode(r.value, { stream: true });
            var idx;
            while ((idx = buf.indexOf('\n')) >= 0) {
              var ln = buf.slice(0, idx).trim();
              buf = buf.slice(idx + 1);
              handleLine(ln);
            }
            return pump();
          });
        }
        return pump();
      }).catch(function (e) {
        stopIdle();
        delete activeDownloads[k];
        renderLiveProgress();
        hostPort = 0;
        return { ok: false, msg: '本地程序连接失败: ' + (e && e.message || e), path: '', bytes: 0 };
      });
    });
  }

  // Is "skip what is already on disk" ticked? Un-ticking it is the only way to
  // re-fetch a track at a different quality, so it has to be reachable.
  function skipToggle() {
    var el = document.getElementById('odl-skip');
    return el ? !!el.checked : true;
  }

  // Is this track already sitting in the download folder?
  //
  // Matched by file name, container ignored, and the host is the one doing the
  // matching. The question is "is it already downloaded", and which container
  // it got depends only on the bitrate that happened to be available -- so a
  // stem match is the right answer, and it keeps the 已下载 marks in the list
  // stable while the quality selector moves around.
  //
  // Re-fetching at a different bitrate is what the skip checkbox is for.
  async function alreadySaved(song) {
    var name = sanitize(song.author + ' - ' + nameTitle(song.name, song.author));
    try {
      var r = await nhCall('exists', { dir: saveDir(), dest: name }, 8000);
      return !!(r && r.ok && r.exists);
    } catch (e) { /* host unreachable: fall through to downloading */ return false; }
  }

  // Which of these songs are already in the download folder.
  //
  // Asking the host once per track was slow enough that a 195-track playlist
  // was still half-marked when the user looked at it. Asking for the whole
  // folder in one reply was worse: the reply is ~17 KB of CJK and never
  // arrives, so it just times out. Batches of 24 keep every message small and
  // turn the whole playlist into a handful of round trips.
  var CHECK_BATCH = 200;
  var onDisk = {};        // filename -> true, lowercase
  var onDiskBusy = null;

  function indexNames(songs) {
    var names = [];
    for (var i = 0; i < songs.length; i++) {
      names.push(sanitize(songs[i].author + ' - ' + nameTitle(songs[i].name, songs[i].author)));
    }
    return names;
  }

  function refreshOnDisk(songs) {
    var names = indexNames(songs);
    var dir = saveDir();
    var chunks = [];
    for (var off = 0; off < names.length; off += CHECK_BATCH) {
      chunks.push(names.slice(off, off + CHECK_BATCH));
    }
    var mySeq = ++diskSeq;
    onDiskBusy = (async function () {
      var set = {};
      try {
        var results = await Promise.all(chunks.map(function (part) {
          return nhCall('check', { dir: dir, names: part }, 20000);
        }));
        for (var c = 0; c < results.length; c++) {
          var r = results[c];
          if (!r || !r.ok || !r.have) continue;
          var part = chunks[c];
          for (var k = 0; k < r.have.length; k++) {
            var idx = r.have[k];
            if (typeof idx === 'number' && part[idx]) set[part[idx].toLowerCase()] = true;
          }
        }
      } catch (e) { /* host unreachable: treat everything as not present */ }
      if (mySeq === diskSeq) {
        onDisk = set;
        onDiskBusy = null;
      }
      return set;
    })();
    return onDiskBusy;
  }

  function inDirIndex(set, song) {
    if (!set) return false;
    return set[sanitize(song.author + ' - ' + nameTitle(song.name, song.author)).toLowerCase()] === true;
  }

  function detectRoute() {
    var h = location.hash || '';
    var qIdx = h.indexOf('?');
    var path = (qIdx >= 0 ? h.slice(0, qIdx) : h).toLowerCase();
    var query = qIdx >= 0 ? h.slice(qIdx + 1) : '';
    var params = {};
    query.split('&').forEach(function (kv) {
      if (!kv) return;
      var i = kv.indexOf('=');
      var k = i >= 0 ? kv.slice(0, i) : kv;
      var v = i >= 0 ? kv.slice(i + 1) : '';
      try { params[k] = decodeURIComponent(v); } catch (e) { params[k] = v; }
    });
    return { path: path, params: params, isPlaylistDetail: path.indexOf('playlistdetail') >= 0 };
  }

  function extractSongs(payload) {
    if (!payload || typeof payload !== 'object') return [];
    var data = payload.data !== undefined ? payload.data : payload;
    if (!data) return [];
    if (Array.isArray(data)) return data;
    if (Array.isArray(data.songs)) return data.songs;
    if (Array.isArray(data.info)) return data.info;
    if (Array.isArray(data.list)) return data.list;
    if (Array.isArray(data.tracks)) return data.tracks;
    var keys = Object.keys(data);
    for (var i = 0; i < keys.length; i++) {
      var v = data[keys[i]];
      if (Array.isArray(v) && v.length && v[0] && typeof v[0] === 'object' && (v[0].hash || v[0].FileHash)) return v;
    }
    return [];
  }

  var PAGE_SIZE = 500;

  function myUid() {
    try {
      var moe = JSON.parse(localStorage.getItem('MoeData') || '{}');
      var u = moe.UserInfo || {};
      return u.userid || u.userId || u.uid || '';
    } catch (e) { return ''; }
  }

  function guessGcid(listid) {
    var uid = myUid();
    if (!uid || !listid) return '';
    return 'collection_3_' + uid + '_' + listid + '_0';
  }

  async function fetchSongsById(id) {
    var r;
    try {
      r = await apiGet('/playlist/track/all', { id: id, page: 1, pagesize: PAGE_SIZE });
    } catch (e) { throw e; }
    if (r.status !== 1) {
      throw new Error('status=' + r.status + ' code=' + r.error_code + ' ' + (r.errmsg || ''));
    }
    var data = r.data || {};
    var total = typeof data.count === 'number' ? data.count : null;
    var all = Array.isArray(data.songs) ? data.songs : extractSongs(r);
    if (!all.length) return all;

    if (total !== null && total > all.length) {
      var pages = Math.min(40, Math.ceil(total / PAGE_SIZE));
      var reqs = [];
      for (var p = 2; p <= pages; p++) {
        reqs.push(apiGet('/playlist/track/all', { id: id, page: p, pagesize: PAGE_SIZE }).catch(function (e) {
          return { status: -1, error: e };
        }));
      }
      var results = await Promise.all(reqs);
      for (var i = 0; i < results.length; i++) {
        var rr = results[i];
        if (!rr || rr.status !== 1) {
          log('补页失败', i + 2, rr && (rr.errmsg || (rr.error && rr.error.message) || rr.status));
          continue;
        }
        var dd = rr.data || {};
        var arr = Array.isArray(dd.songs) ? dd.songs : extractSongs(rr);
        if (arr.length) all = all.concat(arr);
      }
    } else if (total === null && all.length >= PAGE_SIZE) {
      // Some list shapes omit count; keep pulling until a short page.
      for (var page = 2; page <= 40; page++) {
        var nr = await apiGet('/playlist/track/all', { id: id, page: page, pagesize: PAGE_SIZE });
        if (!nr || nr.status !== 1) break;
        var nd = nr.data || {};
        var na = Array.isArray(nd.songs) ? nd.songs : extractSongs(nr);
        if (!na.length) break;
        all = all.concat(na);
        if (na.length < PAGE_SIZE) break;
      }
    }
    return all;
  }

  async function fetchPlaylistSongs(listid, gcid) {
    var ids = [];
    var guess = guessGcid(listid);
    if (gcid) ids.push(String(gcid));
    if (guess && String(guess) !== String(gcid)) ids.push(String(guess));
    if (listid && String(listid) !== String(gcid) && String(listid) !== String(guess)) {
      ids.push(String(listid));
    }
    if (!ids.length) throw new Error('没有可用的歌单 id');

    var lastErr = null;
    for (var i = 0; i < ids.length; i++) {
      try {
        var songs = await fetchSongsById(ids[i]);
        if (songs.length) {
          log('歌单曲目拉取成功，id=', ids[i], '共', songs.length, '首');
          return { songs: songs, gcid: ids[i] };
        }
      } catch (e) {
        lastErr = e;
        log('id', ids[i], '拉取失败:', e.message);
      }
    }
    throw lastErr || new Error('歌单曲目为空');
  }

  async function fetchMyPlaylists() {
    var r = await apiGet('/user/playlist', { pagesize: 100, t: localStorage.getItem('t') || '' });
    if (r.status !== 1) throw new Error('歌单列表获取失败');
    var info = (r.data && r.data.info) || [];
    var mineUid = (JSON.parse(localStorage.getItem('MoeData') || '{}').UserInfo || {}).userid;
    var map = {};
    var list = (Array.isArray(info) ? info : []).map(function (p) {
      var gid = p.global_collection_id || p.list_create_gid || '';
      if (p.listid) map[String(p.listid)] = String(gid);
      return {
        listid: p.listid,
        gcid: gid,
        name: p.name || '(未命名)',
        count: p.count || p.song_count || '',
        mine: p.list_create_userid === mineUid
      };
    });
    batch.playlistMap = map;
    return list;
  }

  // What to ask /song/url for. "high" is the API's name for hi-res; the
  // returned URL then carries quhigh and a .flac container.
  function apiQuality(q) {
    var n = normQuality(q);
    if (n === 'high') return 'high';
    if (n === 'flac') return 'flac';
    if (n === '320') return '320';
    if (n === '128') return '128';
    return String(q || '');
  }

  async function resolvePlayUrl(hash, goods) {
    var variants = (goods && goods.length) ? goods : null;

    if (!variants) {
      try {
        var priv = await apiGet('/privilege/lite', { hash: hash });
        variants = variantsFrom(priv);
      } catch (e) {
        variants = [];
      }
    }

    // Build the attempt list up front, best first: whatever the requested tier
    // is, then every step below it.
    //
    // The old code picked ONE variant and gave up when /song/url came back
    // empty. That happens on tracks where the advertised quality is not
    // actually servable (rare pressings, VIP-only masters), and the whole
    // song failed even though a lower tier was sitting right there in
    // relate_goods. Six out of a 195-song batch died that way.
    var tries = [];
    var primary = matchVariant(variants, ui.quality);
    if (primary) tries.push(primary);
    // Every distinct variant, ordered by the ladder, minus the one we already
    // queued. Uses each variant's own hash: /song/url wants the hash that
    // belongs to that quality, not the base one.
    var start = LADDER.indexOf(ui.quality);
    if (start < 0) start = LADDER.length - 1;
    for (var step = start; step < LADDER.length; step++) {
      var want = LADDER[step];
      for (var i = 0; i < variants.length; i++) {
        var v = variants[i];
        if (normQuality(v.quality) === want) tries.push(v);
      }
    }
    // Last resort: ask for the base hash at the requested tier.
    tries.push({ hash: hash, quality: ui.quality });

    var tried = {};
    var lastErr = null;
    var noPermission = false;
    for (var t = 0; t < tries.length; t++) {
      var cand = tries[t];
      if (!cand || !cand.hash) continue;
      var key = cand.hash + '@' + cand.quality;
      if (tried[key]) continue;
      tried[key] = true;
      try {
        // ppage_id: MoeKoe's own player always sends this with /song/url, and
        // a handful of tracks return an empty url when it is absent. Harmless
        // for the ones that already work.
        var urlResp = await apiGet('/song/url', {
          hash: cand.hash,
          quality: apiQuality(cand.quality),
          ppage_id: 356753938
        });
        var playUrl = resolveUrl(urlResp);
        if (playUrl) return { url: playUrl, quality: cand.quality, variants: variants };
        if (urlIsDenied(urlResp)) noPermission = true;
        lastErr = new Error('未返回播放地址');
      } catch (e) {
        lastErr = e;
      }
    }

    if (noPermission) {
      // Every variant came back with priv_status=0, i.e. the server says this
      // account may not fetch this track. Saying "未返回播放地址" here reads
      // like our bug and invites pointless retries; this is the real reason,
      // and there is nothing a retry can change.
      var e = new Error('酷狗返回无播放权限（priv_status=0），该账号下拿不到这首');
      e.noRetry = true;
      throw e;
    }
    throw lastErr || new Error('未返回播放地址');
  }

  // Does the API say "you are not allowed to play this" rather than "try a
  // different quality"? Kugou answers that with status 3 and priv_status 0
  // (or error_code 20010 for the membership-only tiers).
  function urlIsDenied(resp) {
    if (!resp || typeof resp !== 'object') return false;
    var d = resp.data;
    if (d && typeof d === 'object' && !Array.isArray(d)) {
      if (d.priv_status === 0) return true;
      if (d.error_code === 20010 || d.error_code === 20028) return true;
    }
    return resp.status === 3;
  }

  function isMainPlayer() {
    var h = (location.hash || '').toLowerCase();
    // 桌面歌词窗的 hash 是裸 #lyrics，不是 #/lyrics，必须一并排除（这里只靠 hash，时序稳定）
    if (h.indexOf('lyrics') >= 0 || h.indexOf('/mv') >= 0 || h.indexOf('/video') >= 0 ||
        h.indexOf('#/share') === 0) {
      return false;
    }
    return true;
  }

  function buildUI() {
    if (document.getElementById('odl-toggle')) return;
    if (!isMainPlayer()) return;

    var btn = document.createElement('button');
    btn.id = 'odl-toggle';
    btn.className = 'odl-toggle';
    btn.title = '离线下载器';
    btn.textContent = '⤓';
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var panel = document.getElementById('odl-panel');
      if (panel) {
        panel.classList.toggle('odl-hidden');
        if (!panel.classList.contains('odl-hidden')) refreshContext();
      }
    });

    var host = document.querySelector('.extra-controls');
    if (host) {
      var vfx = document.getElementById('vfx-toggle');
      if (vfx) host.insertBefore(btn, vfx);
      else {
        var speed = host.querySelector('.playback-speed');
        if (speed) host.insertBefore(btn, speed.nextSibling);
        else host.appendChild(btn);
      }
    } else {
      btn.style.position = 'fixed';
      btn.style.right = '54px';
      btn.style.bottom = '96px';
      btn.style.zIndex = '99998';
      btn.style.background = 'rgba(255,255,255,.92)';
      btn.style.boxShadow = '0 4px 14px rgba(0,0,0,.18)';
      document.body.appendChild(btn);
    }

    var panel = document.createElement('div');
    panel.id = 'odl-panel';
    panel.className = 'odl-panel odl-hidden';

    var html = '';
    html += '<div class="odl-head"><div class="odl-title">离线下载器<small>单曲 · 歌单批量 · 下完不联网也能播</small></div>' +
      '<button class="odl-close" id="odl-close">&times;</button></div>';

    html += '<div class="odl-tabs"><button class="odl-tab" data-mode="single">单曲</button>' +
      '<button class="odl-tab" data-mode="batch">歌单批量</button></div>';

    html += '<div id="odl-view-single">';
    html += '<div class="odl-song"><img class="odl-cover" id="odl-cover" alt="">' +
      '<div class="odl-meta"><div class="odl-name" id="odl-name">未检测到歌曲</div>' +
      '<div class="odl-artist" id="odl-artist">播放任意歌曲后自动识别</div></div></div>';
    html += '<div class="odl-label">音质</div><div class="odl-qualities">';
    for (var i = 0; i < QUALITIES.length; i++) {
      html += '<button class="odl-q" data-q="' + QUALITIES[i].id + '">' + QUALITIES[i].label + '</button>';
    }
    html += '</div><div class="odl-actions"><button class="odl-go" id="odl-go">下载这首</button></div>';
    html += '<div class="odl-status" id="odl-status">就绪</div>';
    html += '</div>';

    html += '<div id="odl-view-batch" class="odl-hidden">';
    html += '<div class="odl-pl-detect" id="odl-pl-detect">打开任意歌单详情页可自动识别</div>';
    html += '<div class="odl-row"><button class="odl-mini" id="odl-pl-refresh">识别当前页</button>' +
      '<button class="odl-mini" id="odl-pl-mine">我的歌单</button>' +
      '<select class="odl-select" id="odl-pl-select"><option value="">— 选择歌单 —</option></select></div>';
    html += '<div class="odl-row">' +
      '<button class="odl-mini" id="odl-sel-all">全选</button>' +
      '<button class="odl-mini" id="odl-sel-none">清空</button>' +
      '<span class="odl-count" id="odl-count">0 首</span></div>';
    html += '<div class="odl-row"><label class="odl-check"><input type="checkbox" id="odl-skip" checked>' +
      '跳过目录里已有的同名文件（取消勾选＝重新下载，可用来换音质）</label></div>';
    html += '<div class="odl-list" id="odl-list"><div class="odl-empty">正在等待歌单</div></div>';
    html += '<div class="odl-label">音质</div><div class="odl-qualities">';
    for (var q = 0; q < QUALITIES.length; q++) {
      html += '<button class="odl-q odl-q2" data-q="' + QUALITIES[q].id + '">' + QUALITIES[q].label + '</button>';
    }
    html += '</div>';
    html += '<div class="odl-actions"><button class="odl-go" id="odl-go-batch">下载选中</button>' +
      '<button class="odl-stop odl-hidden" id="odl-stop">停止</button></div>';
    html += '<div class="odl-progress odl-hidden" id="odl-progress"><div class="odl-bar"><div class="odl-bar-in" id="odl-bar-in"></div></div>' +
      '<div class="odl-progress-txt" id="odl-progress-txt">0 / 0</div></div>';
    html += '<div class="odl-fails" id="odl-fails"></div>';
    html += '<div class="odl-row odl-retry-row odl-hidden" id="odl-retry-row">' +
      '<button class="odl-mini" id="odl-retry">只重试失败的</button>' +
      '<span class="odl-count" id="odl-retry-n"></span></div>';
    html += '<div class="odl-diag odl-hidden" id="odl-diag"></div>';
    html += '<div class="odl-savedir">保存到 <b id="odl-dir-text">' + escapeHtml(saveDir()) + '</b>' +
      '<span class="odl-host-flag" id="odl-host-flag">检测本地程序…</span></div>';
    html += '<div class="odl-status" id="odl-status2">就绪</div>';
    html += '</div>';

    panel.innerHTML = html;
    document.body.appendChild(panel);

    panel.querySelector('#odl-close').addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      panel.classList.add('odl-hidden');
    });

    panel.querySelectorAll('.odl-tab').forEach(function (b) {
      b.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        ui.mode = b.getAttribute('data-mode');
        saveState();
        renderMode();
        if (ui.mode === 'batch') refreshContext();
      });
    });

    // Set the property rather than relying on the bare `checked` attribute in
    // the markup: whatever the host page's form-control reset does, the
    // property is what the code actually reads.
    var skipBox = panel.querySelector('#odl-skip');
    if (skipBox) skipBox.checked = true;

    panel.querySelectorAll('.odl-q, .odl-q2').forEach(function (b) {
      b.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        ui.quality = b.getAttribute('data-q');
        saveState();
        syncQualityUI();
        // No re-scan here on purpose: the marks mean "already downloaded",
        // which does not depend on the quality setting. Re-querying 195
        // endpoints every time the selector moves would be wasted work.
      });
    });

    panel.querySelector('#odl-go').addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      runSingleDownload();
    });

    panel.querySelector('#odl-pl-refresh').addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      refreshContext(true);
    });

    panel.querySelector('#odl-pl-mine').addEventListener('click', async function (e) {
      e.preventDefault(); e.stopPropagation();
      await loadMyPlaylists();
    });

    panel.querySelector('#odl-pl-select').addEventListener('change', function (e) {
      var opt = e.target.selectedOptions[0];
      if (!opt || !opt.value) return;
      if (batch.running) {
        setStatus('正在下载，先停止再切换歌单', 'err', 'odl-status2');
        updateDetect();
        return;
      }
      batch.listid = opt.value;
      batch.gcid = opt.getAttribute('data-gcid') || '';
      batch.listName = opt.textContent;
      updateDetect();
      pullPlaylist();
    });

    panel.querySelector('#odl-sel-all').addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      batch.songs.forEach(function (s) { batch.selected[s.hash] = true; });
      renderList();
      updateCount();
    });

    panel.querySelector('#odl-sel-none').addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      batch.selected = {};
      renderList();
      updateCount();
    });

    panel.querySelector('#odl-go-batch').addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      runBatchDownload(null, !!skipToggle());
    });

    panel.querySelector('#odl-retry').addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      runBatchDownload(batch.failHashes.slice(), true);
    });

    panel.querySelector('#odl-stop').addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation();
      batch.stopFlag = true;
      setStatus('正在停止…', '', 'odl-status2');
    });

    renderMode();
    syncQualityUI();
    renderSong();
  }

  function renderMode() {
    var s = document.getElementById('odl-view-single');
    var b = document.getElementById('odl-view-batch');
    if (s) s.classList.toggle('odl-hidden', ui.mode !== 'single');
    if (b) b.classList.toggle('odl-hidden', ui.mode !== 'batch');
    document.querySelectorAll('#odl-panel .odl-tab').forEach(function (t) {
      t.classList.toggle('odl-active', t.getAttribute('data-mode') === ui.mode);
    });
  }

  function syncQualityUI() {
    document.querySelectorAll('#odl-panel .odl-q, #odl-panel .odl-q2').forEach(function (b) {
      b.classList.toggle('odl-active', b.getAttribute('data-q') === ui.quality);
    });
  }

  function setStatus(text, kind, id) {
    var el = document.getElementById(id || 'odl-status');
    if (!el) return;
    el.textContent = text;
    el.className = 'odl-status' + (kind === 'err' ? ' odl-err' : kind === 'ok' ? ' odl-ok' : '');
  }


  function renderSong() {
    var nameEl = document.getElementById('odl-name');
    var artistEl = document.getElementById('odl-artist');
    var coverEl = document.getElementById('odl-cover');
    if (!nameEl) return;
    var s = songInfo(getCurrentSong());
    if (!s) {
      nameEl.textContent = '未检测到歌曲';
      artistEl.textContent = '播放任意歌曲后自动识别';
      if (coverEl) coverEl.removeAttribute('src');
      return;
    }
    nameEl.textContent = s.title;
    artistEl.textContent = s.artist + (s.album ? ' · ' + s.album : '');
    if (coverEl) {
      if (s.img) coverEl.src = s.img;
      else coverEl.removeAttribute('src');
    }
  }

  function updateDetect() {
    var el = document.getElementById('odl-pl-detect');
    if (!el) return;
    if (batch.listid || batch.gcid) {
      var idTxt = [];
      if (batch.listid) idTxt.push('listid=' + escapeHtml(String(batch.listid)));
      if (batch.gcid) idTxt.push('gcid=' + escapeHtml(String(batch.gcid)));
      el.innerHTML = '当前歌单：<b>' + escapeHtml(batch.listName || batch.listid || batch.gcid) + '</b>' +
        '<span class="odl-id">' + idTxt.join(' · ') + '</span>';
      el.classList.add('odl-detected');
    } else {
      el.textContent = '打开任意歌单详情页可自动识别，或点「我的歌单」选择';
      el.classList.remove('odl-detected');
    }
    var sel = document.getElementById('odl-pl-select');
    if (sel && sel.value !== batch.listid) {
      var found = false;
      Array.prototype.forEach.call(sel.options, function (o) {
        if (o.value === String(batch.listid)) { sel.value = o.value; found = true; }
      });
      if (!found) sel.value = '';
    }
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function playlistContextKey() {
    return String(batch.listid || '') + '|' + String(batch.gcid || '');
  }

  function autoPullIfNeeded(force) {
    if (!batch.listid && !batch.gcid) return false;
    if (batch.running) return false;
    if (!force && batch.loadedKey === playlistContextKey() && batch.songs.length) return false;
    pullPlaylist();
    return true;
  }

  function refreshContext(forcePull) {
    renderSong();
    var panel = document.getElementById('odl-panel');
    var activeBatch = !!(panel && !panel.classList.contains('odl-hidden') && ui.mode === 'batch');
    var r = detectRoute();
    if (r.isPlaylistDetail) {
      var lid = r.params.listid || '';
      var gid = r.params.global_collection_id || r.params.list_create_gid || '';
      if (!gid && lid) gid = batch.playlistMap[String(lid)] || '';
      if (lid || gid) {
        var nextId = String(lid || '');
        var nextGid = String(gid || '');
        var switched = batch.listid !== nextId || batch.gcid !== nextGid;
        batch.listid = nextId;
        batch.gcid = nextGid;
        if (switched || !batch.listName) batch.listName = '当前打开的歌单';
        updateDetect();
        if (activeBatch) {
          autoPullIfNeeded(!!forcePull);
        } else {
          setStatus('检测到歌单，进入歌单批量会自动加载', '', 'odl-status2');
        }
        return;
      }
    }
    updateDetect();
    if (activeBatch && (batch.listid || batch.gcid)) autoPullIfNeeded(!!forcePull);
  }

  async function loadMyPlaylists() {
    setStatus('正在读取我的歌单…', '', 'odl-status2');
    try {
      var list = await fetchMyPlaylists();
      var sel = document.getElementById('odl-pl-select');
      if (!sel) return;
      sel.innerHTML = '<option value="">— 选择歌单 (' + list.length + ') —</option>';
      list.forEach(function (p) {
        var o = document.createElement('option');
        o.value = String(p.listid);
        o.setAttribute('data-gcid', String(p.gcid || ''));
        o.textContent = p.name + (p.count ? ' (' + p.count + ')' : '') + (p.mine ? '' : ' ♡');
        if (String(p.listid) === String(batch.listid)) o.selected = true;
        sel.appendChild(o);
      });
      updateDetect();
      setStatus('共 ' + list.length + ' 个歌单', 'ok', 'odl-status2');
      autoPullIfNeeded(false);
    } catch (e) {
      warn(e.message);
      setStatus('歌单列表失败：' + e.message, 'err', 'odl-status2');
    }
  }

  async function pullPlaylist() {
    if (batch.running) {
      setStatus('正在下载，先停止再切换歌单', 'err', 'odl-status2');
      return;
    }
    if (!batch.listid && !batch.gcid) {
      setStatus('先识别或选择一个歌单', 'err', 'odl-status2');
      return;
    }
    var ctxList = String(batch.listid || '');
    var ctxGcid = String(batch.gcid || '');
    var mySeq = ++pullSeq;
    setStatus('拉取歌单歌曲…', '', 'odl-status2');
    try {
      var res = await fetchPlaylistSongs(ctxList, ctxGcid);
      if (mySeq !== pullSeq) return;
      if (ctxList !== String(batch.listid || '') || ctxGcid !== String(batch.gcid || '')) return;
      var songs = res.songs;
      batch.gcid = String(res.gcid || ctxGcid);
      batch.songs = songs.map(function (raw) {
        var s = songInfo(raw);
        return { hash: s.hash, name: nameTitle(s.title, s.artist), author: s.artist, cover: s.img, goods: s.goods || [] };
      }).filter(function (s) { return !!s.hash; });

      // Entries with no hash are not a bug on our side. Kugou returns them as
      // {"fileid": 91, "shield": 1} -- a bare "this is blocked" marker with no
      // title, no artist and no playable id, so there is nothing to ask
      // /song/url about. Say so plainly instead of quietly dropping them.
      var shielded = songs.filter(function (raw) {
        return !(raw && (raw.hash || raw.playHash || raw.FileHash || raw.file_hash ||
          raw['270hash'] || raw.orig_hash));
      });

      batch.selected = {};
      batch.saved = {};
      batch.shielded = shielded.length;
      batch.songs.forEach(function (s) { batch.selected[s.hash] = true; });
      batch.loadedKey = playlistContextKey();
      updateDetect();
      renderList();
      updateCount();
      setStatus('拉取完成：' + batch.songs.length + ' 首可下载' +
        (shielded.length ? '（' + shielded.length + ' 首已被酷狗屏蔽，无法下载）' : '') +
        '，正在标记已下载…', shielded.length ? 'err' : 'ok', 'odl-status2');
      log('歌单拉取', batch.listid, batch.songs.length,
        '屏蔽 ' + shielded.length);
      // Marking writes the final status line, so let it run last.
      await markSaved();
    } catch (e) {
      if (mySeq !== pullSeq) return;
      if (ctxList !== String(batch.listid || '') || ctxGcid !== String(batch.gcid || '')) return;
      warn('拉取失败', e.message);
      setStatus('拉取失败：' + e.message, 'err', 'odl-status2');
    }
  }

  function renderList() {
    var box = document.getElementById('odl-list');
    if (!box) return;
    if (!batch.songs.length) {
      box.innerHTML = '<div class="odl-empty">正在等待歌单</div>';
      return;
    }
    var keepTop = box.scrollTop;
    var html = '';
    batch.songs.forEach(function (s, i) {
      var on = !!batch.selected[s.hash];
      var have = !!batch.saved[s.hash];
      html += '<label class="odl-item' + (on ? ' on' : '') + (have ? ' have' : '') + '" data-hash="' + escapeHtml(s.hash) + '">' +
        '<input type="checkbox"' + (on ? ' checked' : '') + '>' +
        '<span class="odl-idx">' + (i + 1) + '</span>' +
        '<span class="odl-item-name">' + escapeHtml(s.name) + '</span>' +
        (have ? '<span class="odl-badge">已下载</span>' : '') +
        '<span class="odl-item-artist">' + escapeHtml(s.author) + '</span>' +
        '</label>';
    });
    box.innerHTML = html;
    box.scrollTop = keepTop;

    box.querySelectorAll('.odl-item').forEach(function (el) {
      el.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        var h = el.getAttribute('data-hash');
        batch.selected[h] = !batch.selected[h];
        el.classList.toggle('on', !!batch.selected[h]);
        var cb = el.querySelector('input');
        if (cb) cb.checked = !!batch.selected[h];
        updateCount();
      });
    });
  }

  // A single source of truth for「这首歌在列表里已经下好了」:
  // panel row, batch.saved and the playlist page's mark table all go through
  // here so none of them can drift while a batch is running.
  function songBadgeKey(song) {
    var author = song.author || song.artist || '';
    var title = song.name || song.title || '';
    return plKey(nameTitle(title, author), author);
  }

  function markRowSavedLive(hash) {
    var box = document.getElementById('odl-list');
    if (!box) return;
    var items = box.querySelectorAll('.odl-item');
    for (var i = 0; i < items.length; i++) {
      if (items[i].getAttribute('data-hash') !== String(hash)) continue;
      items[i].classList.add('have');
      if (!items[i].querySelector('.odl-badge')) {
        var badge = document.createElement('span');
        badge.className = 'odl-badge';
        badge.textContent = '已下载';
        var artist = items[i].querySelector('.odl-item-artist');
        if (artist && artist.parentNode) artist.parentNode.insertBefore(badge, artist);
        else items[i].appendChild(badge);
      }
      return;
    }
  }

  function setSongMark(song, have) {
    var key = songBadgeKey(song);
    if (have) plMarks[key] = true;
    else delete plMarks[key];
    queuePlaylistPaint();
  }

  // Ask the host which of these songs are already sitting in the target
  // folder, and tag the rows. The host is the only party that can answer --
  // a browser-side cache lies as soon as localStorage gets cleared.
  //
  // Runs after a pull, after a quality change (the container changes with it)
  // and after a batch, so the marks always match what is actually on disk.
  async function markSaved() {
    if (!batch.songs.length) return;
    var songs = batch.songs.slice();
    var myMark = ++markSeq;
    var st = await nhStatus();
    if (myMark !== markSeq) return;
    if (!st) { setStatus('本地程序未就绪，无法标记已下载', 'err', 'odl-status2'); return; }

    batch.marking = true;
    var found = 0;
    var set = await refreshOnDisk(songs);
    if (myMark !== markSeq) return;
    batch.marking = false;
    if (!set) {
      setStatus('本地程序未就绪，无法读取下载目录', 'err', 'odl-status2');
      return;
    }
    for (var i = 0; i < songs.length; i++) {
      var s = songs[i];
      var haveNow = inDirIndex(set, s);
      if (haveNow) { batch.saved[s.hash] = true; found++; }
      else delete batch.saved[s.hash];
      var mk = songBadgeKey(s);
      if (haveNow) plMarks[mk] = true;
      else delete plMarks[mk];
    }
    queuePlaylistPaint();
    renderList();
    updateCount();
    if (batch.failHashes.length) renderFails();
    setStatus('拉取完成：' + songs.length + ' 首可下载' +
      (batch.shielded ? '（' + batch.shielded + ' 首已被酷狗屏蔽，无法下载）' : '') +
      '，其中 ' + found + ' 首已在目录里', batch.shielded ? 'err' : 'ok', 'odl-status2');
  }

  function selectedSongs() {
    return batch.songs.filter(function (s) { return batch.selected[s.hash]; });
  }

  function updateCount() {
    var el = document.getElementById('odl-count');
    if (el) el.textContent = '已选 ' + selectedSongs().length + ' / ' + batch.songs.length + ' 首';
    var go = document.getElementById('odl-go-batch');
    if (go) go.textContent = '下载选中 (' + selectedSongs().length + ')';
  }

  function updateProgress() {
    var wrap = document.getElementById('odl-progress');
    var bar = document.getElementById('odl-bar-in');
    var txt = document.getElementById('odl-progress-txt');
    if (!wrap || !bar || !txt) return;
    var hasActive = Object.keys(activeDownloads).length > 0;
    wrap.classList.toggle('odl-hidden', !batch.running && batch.done === 0 && !hasActive);
    if (batch.running && hasActive) { renderLiveProgress(); return; }
    var pct = batch.total ? Math.round(batch.done / batch.total * 100) : 0;
    bar.style.width = pct + '%';
    txt.textContent = batch.done + ' / ' + batch.total +
      ' · ' + (batch.bytes / 1048576).toFixed(1) + ' MB' +
      (batch.skipped ? ' · 跳过 ' + batch.skipped : '') +
      (batch.fails.length ? ' · 失败 ' + batch.fails.length : '');
  }

  function renderFails() {
    var el = document.getElementById('odl-fails');
    var row = document.getElementById('odl-retry-row');
    var cnt = document.getElementById('odl-retry-n');
    if (row) row.classList.toggle('odl-hidden', !batch.failHashes.length || batch.running);
    if (cnt) cnt.textContent = batch.failHashes.length ? batch.failHashes.length + ' 首待重试' : '';
    if (!el) return;
    if (!batch.fails.length) { el.innerHTML = ''; return; }
    el.innerHTML = batch.fails.slice(-6).map(function (f) {
      return '<div class="odl-fail">' + escapeHtml(f) + '</div>';
    }).join('');
  }

  async function runSingleDownload() {
    var btn = document.getElementById('odl-go');
    if (btn && btn.disabled) return;
    var s = songInfo(getCurrentSong());
    if (!s) { setStatus('未检测到当前歌曲', 'err'); return; }
    if (!s.hash) { setStatus('当前歌缺少 hash，无法取流', 'err'); return; }

    if (btn) btn.disabled = true;
    try {
      setStatus('解析地址…');
      var r = await resolvePlayUrl(s.hash, s.goods);
      var ext = extFromUrl(r.url, extForQuality(ui.quality));
      var fname = sanitize(s.artist + ' - ' + nameTitle(s.title, s.artist)) + '.' + ext;

      setStatus('写入 ' + saveDir() + ' …');
      var res = await saveViaHost(r.url, fname, 'single');
      if (!res || !res.ok) {
        setStatus('写入失败：' + (res && res.msg ? res.msg : '本地程序未授权'), 'err');
        return;
      }
      try {
        if (window.__odlLocalIndex) {
          window.__odlLocalIndex({ hash: s.hash, name: s.title, author: s.artist }, fname);
        }
      } catch (e2) {}
      var matched = null;
      for (var mi = 0; mi < batch.songs.length; mi++) {
        if (batch.songs[mi].hash === s.hash) { matched = batch.songs[mi]; break; }
      }
      if (matched) {
        batch.saved[matched.hash] = true;
        markRowSavedLive(matched.hash);
        setSongMark(matched, true);
      } else {
        setSongMark({ author: s.artist, name: s.title }, true);
      }
      onDisk[sanitize(s.artist + ' - ' + nameTitle(s.title, s.artist)).toLowerCase()] = true;
      setStatus('完成：' + res.path + '（' + (res.bytes / 1048576).toFixed(2) + ' MB · ' + r.quality + '）', 'ok');
      log('单曲下载完成', res.path, res.bytes);
    } catch (e) {
      warn('单曲下载失败', e.message);
      setStatus('失败：' + e.message, 'err');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  async function runBatchDownload(onlyHashes, skipExisting) {
    if (batch.running) return;
    var list = onlyHashes
      ? batch.songs.filter(function (s) { return onlyHashes.indexOf(s.hash) >= 0; })
      : selectedSongs();
    if (!list.length) {
      setStatus(onlyHashes ? '没有待重试的曲目' : '先选择歌单并勾选要下载的', 'err', 'odl-status2');
      return;
    }

    var goBtn = document.getElementById('odl-go-batch');
    var stopBtn = document.getElementById('odl-stop');
    var stHost = await nhStatus();
    if (!stHost) {
      setStatus('本地程序未启动，无法下载', 'err', 'odl-status2');
      return;
    }

    batch.running = true;
    batch.stopFlag = false;
    batch.total = list.length;
    batch.done = 0;
    batch.bytes = 0;
    batch.skipped = 0;
    batch.fails = [];
    batch.failHashes = [];
    batch.blockedCount = 0;

    if (goBtn) { goBtn.disabled = true; goBtn.textContent = '下载中…'; }
    if (stopBtn) stopBtn.classList.remove('odl-hidden');
    updateProgress();
    renderFails();
    setStatus('正在核对目录状态…', '', 'odl-status2');

    // Reconcile EVERY row with disk before progress starts. Previously the
    // panel kept stale 已下载 marks from the pull and the playlist page kept
    // an even older cached mark table, so counts and badges disagreed.
    var diskSet = await refreshOnDisk(batch.songs);
    var markedBefore = 0;
    for (var bi = 0; bi < batch.songs.length; bi++) {
      var bs = batch.songs[bi];
      var haveDisk = inDirIndex(diskSet, bs);
      if (haveDisk) { batch.saved[bs.hash] = true; markedBefore++; }
      else delete batch.saved[bs.hash];
      var mk = songBadgeKey(bs);
      if (haveDisk) plMarks[mk] = true;
      else delete plMarks[mk];
    }
    queuePlaylistPaint();
    renderList();
    updateCount();
    log('批量开始，目录中已有', markedBefore, '首');

    var cursor = 0;
    var BATCH_WORKERS = 4;
    function batchStatus() {
      if (!batch.running) return;
      setStatus('并行下载中 · 已完成 ' + batch.done + ' / ' + batch.total + ' 首' +
        (batch.fails.length ? ' · 失败 ' + batch.fails.length : ''), '', 'odl-status2');
    }
    batchStatus();
    async function worker() {
      while (true) {
        if (batch.stopFlag) return;
        var idx = cursor++;
        if (idx >= list.length) return;
        var s = list[idx];
        if (skipExisting && inDirIndex(onDisk, s)) {
          batch.skipped++;
          batch.done++;
          batch.saved[s.hash] = true;
          markRowSavedLive(s.hash);
          setSongMark(s, true);
          updateProgress();
          renderLiveProgress();
          batchStatus();
          continue;
        }
        try {
          var r = await resolvePlayUrl(s.hash, s.goods);
          if (batch.stopFlag) return;
          var ext = extFromUrl(r.url, extForQuality(ui.quality));
          var fname = sanitize(s.author + ' - ' + nameTitle(s.name, s.author)) + '.' + ext;
          var res = await saveViaHost(r.url, fname, s.hash);
          if (!res || !res.ok) throw new Error(res && res.msg ? res.msg : '本地程序写入失败');
          batch.bytes += res.bytes;
          // Flip the panel row and the playlist badge the moment this file
          // lands instead of waiting for the whole batch to finish.
          batch.saved[s.hash] = true;
          onDisk[sanitize(s.author + ' - ' + nameTitle(s.name, s.author)).toLowerCase()] = true;
          markRowSavedLive(s.hash);
          setSongMark(s, true);
          try {
            if (window.__odlLocalIndex) {
              window.__odlLocalIndex({ hash: s.hash, name: s.name, author: s.author }, fname);
            }
          } catch (e2) {}
          log('批量完成', res.path, res.bytes);
        } catch (e) {
          batch.fails.push(s.name + ' - ' + e.message);
          // A track the server refuses to serve will refuse again. Keep it out
          // of the retry list so the button only offers things that can work.
          if (!e.noRetry) batch.failHashes.push(s.hash);
          else batch.blockedCount++;
          warn('批量失败', s.name, e.message);
          renderFails();
        }
        batch.done++;
        updateProgress();
        renderLiveProgress();
        batchStatus();
      }
    }
    var workerCount = Math.min(BATCH_WORKERS, list.length);
    var workers = [];
    for (var w = 0; w < workerCount; w++) workers.push(worker());
    await Promise.all(workers);

    batch.running = false;
    if (goBtn) goBtn.disabled = false;
    if (stopBtn) stopBtn.classList.add('odl-hidden');

    // One final disk-backed reconcile so progress, panel badges and the
    // playlist page badges end on the exact same truth.
    var finalSet = await refreshOnDisk(batch.songs);
    var savedCount = 0;
    for (var ri = 0; ri < batch.songs.length; ri++) {
      var rs = batch.songs[ri];
      var rh = inDirIndex(finalSet, rs);
      if (rh) { batch.saved[rs.hash] = true; savedCount++; }
      else delete batch.saved[rs.hash];
      var rk = songBadgeKey(rs);
      if (rh) plMarks[rk] = true;
      else delete plMarks[rk];
    }
    queuePlaylistPaint();
    updateCount();
    renderList();
    updateProgress();
    renderFails();

    if (!batch.stopFlag) {
      var msg = '全部完成：' + batch.done + ' 首 · ' + (batch.bytes / 1048576).toFixed(1) + ' MB';
      if (batch.skipped) msg += ' · 跳过已存在 ' + batch.skipped;
      if (batch.blockedCount) msg += ' · 无权限 ' + batch.blockedCount;
      if (batch.failHashes.length) msg += ' · 失败 ' + batch.failHashes.length;
      msg += ' · 列表已标记 ' + savedCount + ' / ' + batch.songs.length;
      setStatus(msg, (batch.blockedCount || batch.failHashes.length) ? 'err' : 'ok', 'odl-status2');
    } else {
      setStatus('已停止，完成 ' + batch.done + ' / ' + batch.total +
        ' · 列表已标记 ' + savedCount + ' / ' + batch.songs.length, 'err', 'odl-status2');
    }

    // Keep the failures around across a restart. They are the only record of
    // which tracks could not be fetched, and losing them on every app launch
    // makes the retry button useless.
    try {
      if (batch.failHashes.length) {
        localStorage.setItem('__odl_fail_hashes', JSON.stringify(batch.failHashes));
      } else {
        localStorage.removeItem('__odl_fail_hashes');
      }
    } catch (e) {}
  }

  /* ============================================================
     歌单详情页：在应用自己的歌曲列表上标出「已下载」
     ------------------------------------------------------------
     行的结构（探针实测）：

       .vue-recycle-scroller__item-view
         .li
           .track-number
           .track-title[title=歌名]   > .track-title-text / .track-title-tags
           .track-artist[title=歌手]
           .track-album[title=专辑]

     行里没有 hash，只有 title 属性里的干净歌名/歌手，所以用「歌名+歌手」
     去匹配磁盘上已有的文件。

     这是个虚拟滚动列表：可视区之外的行不在 DOM 里，滚回去时又是新的节点。
     所以标记不能只在加载时打一次，得每轮重扫当前存在的行，缺哪个补哪个。
     ============================================================ */

  var plMarks = {};        // normalised key -> true
  var plMarksListId = '';
  var plMarking = false;
  var plPaintQueued = false;

  // Coalesce every mark change into one paint per animation frame. Download
  // workers can finish several songs in the same frame; repainting each time
  // would churn DOM nodes on the playlist page for no reason.
  function queuePlaylistPaint() {
    if (plPaintQueued) return;
    plPaintQueued = true;
    requestAnimationFrame(function () {
      plPaintQueued = false;
      try { paintPlaylistMarks(); } catch (e) { warn('标记绘制失败', e.message); }
    });
  }

  // Normalise before comparing. The API's `name` often already carries the
  // artist ("金志文 - 远走高飞 (独唱版)") while the row's title attribute holds
  // the bare title with full-width brackets ("远走高飞（独唱版）"), so the two never
  // match as plain strings. Keep only letters and CJK characters.
  function plNorm(s) {
    return String(s == null ? '' : s)
      .toLowerCase()
      .replace(/[^\w\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g, '');
  }

  function plKey(title, artist) {
    return plNorm(artist) + '|' + plNorm(title);
  }

  // Drop a redundant artist from the title: the API puts it back on some
  // tracks and the row never carries it.
  function plStripArtist(title, artist) {
    var t = String(title == null ? '' : title);
    var a = String(artist == null ? '' : artist).trim();
    if (!a) return t;
    var na = plNorm(a);
    if (!na || plNorm(t).indexOf(na) !== 0) return t;
    var need = na.length, seen = 0, cut = 0;
    for (var i = 0; i < t.length; i++) {
      if (plNorm(t[i])) seen++;
      if (seen === need) { cut = i + 1; break; }
    }
    if (!cut) return t;
    return t.slice(cut).replace(/^[\s\-_、,，&·:：）)\]】》」』”’]+/, '');
  }

  // The playlist API returns "歌手 - 歌名" in its name field while the
  // player's current_song only carries the bare title. Without stripping the
  // redundant artist a batch file becomes "歌手 - 歌手 - 歌名", which no longer
  // matches a single download or the playlist's 已下载 badge.
  function nameTitle(title, artist) {
    var t = String(title == null ? '' : title);
    var stripped = plStripArtist(t, artist);
    if (stripped === t && artist) {
      var first = String(artist).split(/[\/、,&]/)[0].trim();
      if (first && first !== artist) stripped = plStripArtist(t, first);
    }
    return stripped || t;
  }

  // Build the mark table once per playlist: pull the tracks, then ask the host
  // which of them are already in the download folder.
  async function loadPlaylistMarks() {
    if (plMarking) return;
    var r = detectRoute();
    if (!r.isPlaylistDetail) return;
    var lid = r.params.listid || '';
    var gid = r.params.global_collection_id || r.params.list_create_gid || '';
    if (!lid && !gid) return;
    var sig = String(lid) + '|' + String(gid);
    if (sig === plMarksListId) return;

    var st = await nhStatus();
    if (!st) return;

    plMarking = true;
    try {
      var ids = [];
      if (gid) ids.push(String(gid));
      var guess = guessGcid(lid);
      if (guess && guess !== String(gid)) ids.push(guess);
      if (lid && String(lid) !== String(gid) && String(lid) !== guess) ids.push(String(lid));

      var songs = [];
      for (var i = 0; i < ids.length && !songs.length; i++) {
        try { songs = await fetchSongsById(ids[i]); } catch (e) { songs = []; }
      }
      if (!songs.length) { plMarksListId = sig; return; }

      // Both shapes are needed: the disk lookup wants author+name, the badge key
      // wants the bare title. Carrying one object with both used to silently
      // produce keys like "artist|" with an empty title.
      var probe = [];
      for (var q = 0; q < songs.length; q++) {
        var qi = songInfo(songs[q]);
        if (qi.hash) probe.push({ author: qi.artist, name: qi.title, title: qi.title });
      }

      var set = await refreshOnDisk(probe);
      var marks = {};
      for (var k = 0; k < probe.length; k++) {
        if (inDirIndex(set, probe[k])) {
          marks[songBadgeKey(probe[k])] = true;
        }
      }
      plMarks = marks;
      plMarksListId = sig;
      queuePlaylistPaint();
    } catch (e) {
      // A failure here is not worth surfacing: the panel reports its own.
    } finally {
      plMarking = false;
    }
  }

  function paintPlaylistMarks() {
    var rows = document.querySelectorAll('.vue-recycle-scroller__item-view');
    if (!rows.length) return;
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      var badge = row.querySelector('.odl-pl-have');
      var t = row.querySelector('.track-title');
      var a = row.querySelector('.track-artist');
      if (!t) continue;
      var name = (t.getAttribute('title') || '').trim();
      var artist = a ? (a.getAttribute('title') || '').trim() : '';
      if (!name) continue;
      var hit = !!plMarks[plKey(name, artist)];

      if (hit && !badge) {
        badge = document.createElement('span');
        badge.className = 'odl-pl-have';
        badge.textContent = '已下载';
        badge.title = '目标目录里已经有这个文件';
        var tags = t.querySelector('.track-title-tags');
        if (tags && tags.parentNode) tags.parentNode.insertBefore(badge, tags.nextSibling);
        else t.appendChild(badge);
      } else if (hit && badge) {
        badge.style.display = '';
      } else if (badge) {
        badge.remove();
      }
    }
  }

  function init() {
    loadState();
    buildUI();
    refreshContext();

    try {
      var raw = localStorage.getItem('settings');
      var S = raw ? JSON.parse(raw) : {};
      S.loudnessNormalization = 'off';
      S.quality = 'flac';
      localStorage.setItem('settings', JSON.stringify(S));
    } catch (e) {}

    /* 观察器 rAF 合并重扫：虚拟滚动一次会改几十个节点，每帧最多重扫一次。 */
    var obs = new MutationObserver(function () {
      queuePlaylistPaint();
    });
    obs.observe(document.documentElement, { childList: true, subtree: true });

    // 每个钩子各自兜住：面板建不起来，不该连带把宿主状态和已下载标记
    // 一起废掉 —— 那是六个独立的功能，串在一起等下一次一起死。
    var HOOKS = [
      ['界面', buildUI],
      ['当前歌曲', renderSong],
      ['宿主状态', refreshHostFlag],
      ['已下载表', loadPlaylistMarks],
      ['已下载标记', paintPlaylistMarks]
    ];

    setInterval(function () {
      for (var i = 0; i < HOOKS.length; i++) {
        try { HOOKS[i][1](); } catch (e) { warn('定时任务「' + HOOKS[i][0] + '」失败', e.message); }
      }
    }, 3000);
    window.addEventListener('hashchange', function () {
      var panel = document.getElementById('odl-panel');
      if (panel && !panel.classList.contains('odl-hidden') && ui.mode === 'batch') refreshContext();
      // A different playlist means a different mark table.
      plMarks = {};
      plMarksListId = '';
      loadPlaylistMarks();
    });

    refreshHostFlag();
    log('已加载，音质:', ui.quality, '模式:', ui.mode, '保存目录:', saveDir());
  }

  var hostFlagState = null;

  async function refreshHostFlag() {
    var el = document.getElementById('odl-host-flag');
    if (!el) return;
    var st = await nhStatus();
    var txt, okFlag;
    if (!st) {
      txt = '本地程序未授权';
      okFlag = false;
    } else if (st.authorized === false) {
      txt = '需在「设置 → 插件」授权本地程序';
      okFlag = false;
    } else if (st.running) {
      txt = '本地程序就绪';
      okFlag = true;
    } else {
      txt = '本地程序待启动（首次下载时自动拉起）';
      okFlag = true;
    }
    if (hostFlagState === txt) return;
    hostFlagState = txt;
    el.textContent = txt;
    el.classList.toggle('odl-ok-flag', okFlag);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();


/* ---- 1.7.4 适配：kgFetch（通过主世界桥接调用 kugouapi.request）---- */
(function () {
  if (window.__kgFetch) return;
  var seq = 0, pending = {};
  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (!d || typeof d.__kgApiRes !== 'number') return;
    var p = pending[d.__kgApiRes];
    if (!p) return;
    delete pending[d.__kgApiRes]; clearTimeout(p.timer);
    if (!d.ok) { p.reject(new Error(d.error || 'kugouapi failed')); return; }
    var body = d.body;
    p.resolve({
      ok: d.status >= 200 && d.status < 300, status: d.status,
      json: function () { return Promise.resolve(body); },
      text: function () { return Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)); }
    });
  }, false);
  window.__kgFetch = function (path, payload) {
    try {
      var s = JSON.parse(localStorage.getItem('settings') || '{}');
      var c = (s.apiBaseUrl || '').toString().trim().replace(/\/+$/, '');
      if (c && /^https?:\/\//.test(c)) {
        return fetch(c + path, { method: payload ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: payload ? JSON.stringify(payload) : undefined, credentials: 'include' });
      }
    } catch (e) {}
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      pending[id] = { resolve: resolve, reject: reject, timer: setTimeout(function () { delete pending[id]; reject(new Error('kugouapi timeout')); }, 20000) };
      window.postMessage({ __kgApi: 'req', id: id, path: String(path || ''), payload: payload }, '*');
    });
  };
})();

