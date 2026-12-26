// 只向本扩展宿主页面广播，并校验消息结构
function broadcast(msg) {
  if (!msg || typeof msg.type !== 'string' || !/^odl-nh-/.test(msg.type)) return;
  if (msg.type === 'odl-nh-diag' && (!Array.isArray(msg.lines) || msg.lines.length > 100)) return;
  if (msg.type === 'odl-nh-progress' && (!msg.payload || typeof msg.payload !== 'object')) return;
  chrome.tabs.query({ url: 'file:///*' }, function (tabs) {
    if (chrome.runtime.lastError) return;
    tabs.forEach(function (t) {
      chrome.tabs.sendMessage(t.id, msg, function () { void chrome.runtime.lastError; });
    });
  });
}

// 内容脚本的消息会同时到达 service worker 和 bridge 页。
// bridge 页不能重复处理（会造成同一个下载跑两遍），所以这里只保留
// 「bridge → 全页面广播」和「内容脚本 → 后台 fetch」两类。
chrome.runtime.onMessage.addListener(function (request, sender, sendResponse) {
  if (!request || (sender && sender.id && sender.id !== chrome.runtime.id)) return false;

  if (JSON.stringify(request).length > 1024 * 1024) { sendResponse({ ok: false, error: 'message too large' }); return false; }

  if (request.type === 'odl-nh-diag') {
    broadcast({ type: 'odl-nh-diag', lines: request.lines });
    sendResponse({ ok: true });
    return false;
  }

  if (request.type !== 'odl-nh-progress' && request.type !== 'fetch-bytes') return false;

  if (request.type === 'odl-nh-progress') {
    broadcast({ type: 'odl-nh-progress', payload: request.payload });
    sendResponse({ ok: true });
    return false;
  }

  if (request.type === 'fetch-bytes') {
    // 只接受 http(s) URL，拒绝 file:/data:/javascript: 等协议
    try {
      var u = new URL(request.url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') { sendResponse({ error: 'invalid url' }); return false; }
    } catch (e) { sendResponse({ error: 'invalid url' }); return false; }
    fetch(request.url, { credentials: 'include' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.arrayBuffer();
      })
      .then(function (buf) {
        sendResponse({ data: arrayBufferToBase64(buf) });
      })
      .catch(function (e) {
        sendResponse({ error: e.message });
      });
    return true;
  }

  return false;
});

function arrayBufferToBase64(buffer) {
  var bytes = new Uint8Array(buffer);
  var chunkSize = 8192;
  var out = [];
  for (var i = 0; i < bytes.length; i += chunkSize) {
    var chunk = bytes.subarray(i, i + chunkSize);
    var s = '';
    for (var j = 0; j < chunk.length; j++) s += String.fromCharCode(chunk[j]);
    out.push(s);
  }
  return btoa(out.join(''));
}