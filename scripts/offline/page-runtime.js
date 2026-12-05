/**
 * 离线单文件的页面运行时。
 * 由 scripts/build-offline-html.mjs 内联进每个页面（位于业务脚本之前）。
 *
 * 职责：
 *  1. 虚拟 history —— srcdoc 文档里原生 pushState 会抛 SecurityError
 *  2. fetch 兜底 —— 把 assets/ 与 资产包/ 的请求转给父页面取字节
 *  3. 图片兜底 —— <img> 不走 fetch，取到字节后换成 blob URL
 *  4. 导航接管 —— 站内跳转交给父页面重建 iframe
 */
(function () {
  'use strict';

  var ROUTE = window.__OFFLINE_ROUTE || { page: 'index', search: '' };

  /* ---------- 1. 虚拟 history ---------- */
  var stack = [{ state: null, search: ROUTE.search || '' }];
  var at = 0;

  function searchOf(url) {
    if (url == null) return stack[at].search;
    var s = String(url);
    var q = s.indexOf('?');
    if (q < 0) return '';
    var search = s.slice(q);
    var h = search.indexOf('#');
    return h >= 0 ? search.slice(0, h) : search;
  }

  try {
    history.pushState = function (state, _title, url) {
      stack = stack.slice(0, at + 1);
      stack.push({ state: state, search: searchOf(url) });
      at = stack.length - 1;
    };
    history.replaceState = function (state, _title, url) {
      stack[at] = { state: state, search: searchOf(url) };
    };
    history.back = function () {
      if (at <= 0) return;
      at -= 1;
      window.dispatchEvent(new PopStateEvent('popstate', { state: stack[at].state }));
    };
    Object.defineProperty(history, 'state', {
      configurable: true,
      get: function () { return stack[at].state; },
    });
  } catch (e) { /* 用原生实现兜底 */ }

  window.__ROUTE = {};
  Object.defineProperty(window.__ROUTE, 'search', {
    get: function () { return stack[at].search; },
  });

  /* ---------- 1.5 存储兜底（Safari 等对 file:// 可能禁用 localStorage） ---------- */
  (function storageFallback() {
    function usable(kind) {
      try {
        var probe = '__offline_probe__';
        window[kind].setItem(probe, '1');
        window[kind].removeItem(probe);
        return true;
      } catch (e) { return false; }
    }
    function memoryStore() {
      var map = new Map();
      return {
        getItem: function (key) { key = String(key); return map.has(key) ? map.get(key) : null; },
        setItem: function (key, value) { map.set(String(key), String(value)); },
        removeItem: function (key) { map.delete(String(key)); },
        clear: function () { map.clear(); },
        key: function (index) { var keys = Array.from(map.keys()); return index < keys.length ? keys[index] : null; },
        get length() { return map.size; },
      };
    }
    ['localStorage', 'sessionStorage'].forEach(function (kind) {
      if (usable(kind)) return;
      try { Object.defineProperty(window, kind, { configurable: true, value: memoryStore() }); } catch (e) { /* 交给页面自身处理 */ }
    });
  })();

  /* ---------- 2. 资源 RPC ---------- */
  var seq = 0;
  var waiting = new Map();

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.__offline !== 'res') return;
    var job = waiting.get(data.id);
    if (!job) return;
    waiting.delete(data.id);
    if (data.missing) job.reject(new Error('offline-miss'));
    else if (data.error) job.reject(new Error(data.error));
    else job.resolve(data.buffer);
  });

  function requestAsset(path) {
    return new Promise(function (resolve, reject) {
      var id = ++seq;
      var timer = setTimeout(function () {
        if (!waiting.has(id)) return;
        waiting.delete(id);
        reject(new Error('offline-timeout ' + path));
      }, 60000);
      waiting.set(id, {
        resolve: function (value) { clearTimeout(timer); resolve(value); },
        reject: function (error) { clearTimeout(timer); reject(error); },
      });
      parent.postMessage({ __offline: 'req', id: id, path: path }, '*');
    });
  }

  function urlOf(input) {
    if (typeof input === 'string') return input;
    if (input == null) return '';
    if (typeof input === 'object') {
      if (typeof input.href === 'string') return input.href;   // URL
      if (typeof input.url === 'string') return input.url;     // Request
    }
    return String(input);
  }

  function assetPath(url) {
    var s = urlOf(url);
    try { s = decodeURI(s); } catch (e) { /* 保留原样 */ }
    var a = s.indexOf('assets/');
    var b = s.indexOf('资产包/');
    if (a < 0 && b < 0) return null;
    var start = a < 0 ? b : (b < 0 ? a : Math.min(a, b));
    var path = s.slice(start);
    var q = path.indexOf('?');
    if (q >= 0) path = path.slice(0, q);
    path = path.replace(/#.*$/, '');
    return path;
  }

  var MIME = {
    bin: 'application/octet-stream', glb: 'model/gltf-binary', json: 'application/json',
    png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  };
  function mimeOf(path) {
    var dot = path.lastIndexOf('.');
    return (dot >= 0 && MIME[path.slice(dot + 1).toLowerCase()]) || 'application/octet-stream';
  }

  var realFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

  window.fetch = function (input, init) {
    var path = assetPath(input);
    if (!path) return realFetch ? realFetch(input, init) : Promise.reject(new Error('offline: ' + input));
    return requestAsset(path).then(function (buffer) {
      return new Response(buffer, {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': mimeOf(path), 'content-length': String(buffer.byteLength) },
      });
    }, function (error) {
      if (error && error.message === 'offline-miss' && realFetch) return realFetch(input, init);
      throw error;
    });
  };

  /* ---------- 3. 图片兜底 ---------- */
  var imageCache = new Map();

  function fixImage(img) {
    var src = img.getAttribute('src');
    if (!src || img.dataset.offlineImg) return;
    var path = assetPath(src);
    if (!path) return;
    img.dataset.offlineImg = '1';
    if (!imageCache.has(path)) {
      imageCache.set(path, requestAsset(path).then(function (buffer) {
        return URL.createObjectURL(new Blob([buffer], { type: mimeOf(path) }));
      }).catch(function () { return null; }));
    }
    imageCache.get(path).then(function (url) { if (url) img.src = url; });
  }

  function scanImages(root) {
    if (root.nodeType === 1 && root.tagName === 'IMG') fixImage(root);
    var list = root.querySelectorAll ? root.querySelectorAll('img[src]') : [];
    for (var i = 0; i < list.length; i++) fixImage(list[i]);
  }

  scanImages(document.documentElement);
  new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) {
      var record = records[i];
      if (record.type === 'attributes') { fixImage(record.target); continue; }
      for (var j = 0; j < record.addedNodes.length; j++) scanImages(record.addedNodes[j]);
    }
  }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });

  /* ---------- 4. 导航 ---------- */
  window.__nav = function (url) {
    if (url == null) return;
    parent.postMessage({ __offline: 'nav', url: String(url) }, '*');
  };

  window.__reload = function () {
    parent.postMessage({ __offline: 'reload' }, '*');
  };

  document.addEventListener('click', function (event) {
    if (event.defaultPrevented) return;
    var link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!link) return;
    var href = link.getAttribute('href');
    if (!href || href.charAt(0) === '#' || href.indexOf('javascript:') === 0) return;
    if (link.target === '_blank' || link.hasAttribute('download')) return;
    event.preventDefault();
    window.__nav(link.href);
  }, false);

  /* ---------- 5. 启动标记 ---------- */
  document.documentElement.setAttribute('data-offline-ready', '1');
  function notifyReady() { parent.postMessage({ __offline: 'ready' }, '*'); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', notifyReady);
  else notifyReady();
})();
