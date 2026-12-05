/**
 * 把「义犹未尽 · 义乌三时市集」打包成一个双击即可打开的离线 HTML。
 *
 * 产物结构：一个外壳页面，内含
 *   - 三个页面模板（首页 / 市集 / 收银台），各有独立的 CSS 与打包好的脚本
 *   - 全部运行时资源（发布版优化后的 GLB 分段、音频、商品图）以 base64 内联
 *
 * 之所以用 iframe：各页面本来是多文档结构，浏览器对 file:// 下的 ES 模块
 * 和 fetch 有限制，用 srcdoc iframe 能保持「每个页面独立重建」的语义，
 * 同时资源只在外壳里存一份。
 *
 * 用法：node scripts/build-offline-html.mjs [输出路径]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'sites', 'yiwu-three-markets', 'dist');
const OUT = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, '义犹未尽-离线版.html');

let esbuild;
try {
  esbuild = require('/Users/yangzhe/node_modules/esbuild');
} catch {
  try { esbuild = require('esbuild'); } catch (error) {
    console.error('找不到 esbuild，请先运行 npm i esbuild');
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* 1. 打包三个入口                                                      */
/* ------------------------------------------------------------------ */

const aliasPlugin = {
  name: 'three-alias',
  setup(build) {
    build.onResolve({ filter: /^three$/ }, () => ({
      path: path.join(ROOT, 'vendor/three/three.module.js'),
    }));
    build.onResolve({ filter: /^three\/addons\// }, (args) => ({
      path: path.join(ROOT, 'vendor/three/addons', args.path.replace(/^three\/addons\//, '')),
    }));
    // 源码里的 asset-manifest.js 是空占位，真正的压缩模型清单在发布目录
    build.onResolve({ filter: /asset-manifest\.js$/ }, () => ({
      path: path.join(DIST, 'js/data/asset-manifest.js'),
    }));
  },
};

/** 把模块里的「网页环境假设」换成离线外壳的实现 */
function patchBundle(code) {
  return code
    .replace(/import\.meta\.url/g, 'document.baseURI')
    .replace(/location\.search/g, 'window.__ROUTE.search')
    .replace(/location\.href = withShare\(/g, 'window.__nav(')
    .replace(/location\.reload\(\)/g, 'window.__reload()')
    // 离线版没有 market.html 可预取，把 prefetch 改成浏览器忽略的值，避免无谓的失败请求
    .replace(/link\.rel = (["'])prefetch\1/g, "link.rel = 'offline-noop'");
}

async function bundle(entry) {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    format: 'esm',
    target: 'chrome110',
    write: false,
    minify: false,
    legalComments: 'none',
    logLevel: 'warning',
    plugins: [aliasPlugin],
  });
  return patchBundle(result.outputFiles[0].text);
}

/* ------------------------------------------------------------------ */
/* 2. 读取页面结构（CSS / body / 标题）                                  */
/* ------------------------------------------------------------------ */

function readPage(file) {
  const html = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const title = (html.match(/<title>([\s\S]*?)<\/title>/) || [, '义犹未尽'])[1].trim();
  const bodyMatch = html.match(/<body([^>]*)>([\s\S]*?)<\/body>/);
  if (!bodyMatch) throw new Error(`${file} 没有 body`);
  const bodyClass = (bodyMatch[1].match(/class="([^"]*)"/) || [, ''])[1];
  const body = bodyMatch[2].replace(/<script[\s\S]*?<\/script>/gi, '').trim();
  const cssFiles = [...html.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/g)]
    .map((match) => match[1]);
  const css = cssFiles
    .map((href) => fs.readFileSync(path.join(ROOT, href), 'utf8').trim())
    .join('\n\n');
  return { title, bodyClass, body, css };
}

/* ------------------------------------------------------------------ */
/* 3. 拼装页面模板                                                      */
/* ------------------------------------------------------------------ */

const runtime = fs.readFileSync(path.join(ROOT, 'scripts/offline/page-runtime.js'), 'utf8').trim();

function assemblePage({ title, bodyClass, body, css }, bundleCode) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<base href="http://offline.local/">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${title}</title>
<style>
${css}
</style>
</head>
<body class="${bodyClass}">
${body}
<script>window.__OFFLINE_ROUTE = __OFFLINE_ROUTE__;</script>
<script>
${runtime}
</script>
<script type="module">
${bundleCode}
</script>
</body>
</html>`;
}

/* ------------------------------------------------------------------ */
/* 4. 收集运行时资源                                                    */
/* ------------------------------------------------------------------ */

function walk(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

const assetFiles = walk(path.join(DIST, 'assets')).sort();
const assets = assetFiles.map((rel) => ({
  key: `assets/${rel}`,
  bytes: fs.readFileSync(path.join(DIST, 'assets', rel)),
}));

const assetScripts = assets.map(({ key, bytes }) => {
  const base64 = bytes.toString('base64');
  return `<script>__ASSETS[${JSON.stringify(key)}]="${base64}";</script>`;
});

const assetBytes = assets.reduce((sum, item) => sum + item.bytes.length, 0);

/* ------------------------------------------------------------------ */
/* 5. 外壳页面                                                          */
/* ------------------------------------------------------------------ */

const shellHead = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>义犹未尽 · 义乌三时市集（离线版）</title>
<style>
html, body { margin: 0; height: 100%; background: #14110e; overflow: hidden; }
#app { display: block; width: 100%; height: 100%; border: 0; background: #14110e; }
#boot { position: fixed; inset: 0; display: grid; place-content: center; justify-items: center; gap: 14px;
  background: #14110e; color: #e8ddc8; font-family: "Songti SC", "STSong", serif; letter-spacing: .4em;
  transition: opacity .5s ease, visibility .5s ease; z-index: 9; }
#boot span { display: grid; place-items: center; width: 62px; height: 62px; border: 1px solid rgba(232,221,200,.55);
  font-size: 30px; letter-spacing: 0; }
#boot p { margin: 0; font-size: 13px; opacity: .72; }
#boot.is-done { opacity: 0; visibility: hidden; }
</style>
</head>
<body>
<iframe id="app" title="义犹未尽 · 义乌三时市集" allow="autoplay; fullscreen; xr-spatial-tracking"></iframe>
<div id="boot"><span>义</span><p>正 在 开 门 迎 客</p></div>
<script>window.__ASSETS = Object.create(null);</script>
`;

const shellScript = `
<script>
(function () {
  'use strict';
  var PAGES = __PAGES__;
  var frame = document.getElementById('app');
  var boot = document.getElementById('boot');
  var suppress = false;
  var cache = new Map();

  function bytesFor(key) {
    if (cache.has(key)) return cache.get(key);
    var base64 = window.__ASSETS[key];
    if (base64 == null) return null;
    var binary = atob(base64);
    var length = binary.length;
    var bytes = new Uint8Array(length);
    for (var i = 0; i < length; i++) bytes[i] = binary.charCodeAt(i);
    cache.set(key, bytes);
    return bytes;
  }

  function parseHash() {
    var raw = location.hash.replace(/^#\\/?/, '');
    if (!raw) return { page: 'index', search: '' };
    var q = raw.indexOf('?');
    var page = q < 0 ? raw : raw.slice(0, q);
    var search = q < 0 ? '' : raw.slice(q);
    if (!PAGES[page]) return { page: 'index', search: '' };
    return { page: page, search: search };
  }

  var firstMount = true;
  var bootTimer = 0;

  function hideBoot() {
    clearTimeout(bootTimer);
    boot.classList.add('is-done');
  }

  function mount(route) {
    var routeJson = JSON.stringify({ page: route.page, search: route.search || '' });
    // 首次进入才立即显示遮罩；站内跳转先保持画面，超过 700ms 还没就绪才补遮罩，避免闪白。
    if (firstMount) boot.classList.remove('is-done');
    else {
      clearTimeout(bootTimer);
      bootTimer = setTimeout(function () { boot.classList.remove('is-done'); }, 700);
    }
    firstMount = false;
    frame.onload = function () { setTimeout(hideBoot, 160); };
    frame.srcdoc = PAGES[route.page].replace('__OFFLINE_ROUTE__', routeJson);
  }

  function go(url) {
    var parsed;
    try { parsed = new URL(url, 'http://offline.local/'); } catch (e) { return; }
    var path = decodeURIComponent(parsed.pathname).replace(/^\\/+/, '');
    var search = parsed.search || '';
    var page = 'index';
    if (path === 'market.html' || path === 'shop.html') { page = 'market'; if (!search) search = '?phase=morning'; }
    else if (path === 'checkout.html') { page = 'checkout'; }
    else if (path && path !== 'index.html') { page = 'index'; search = ''; }
    var hash = '#/' + page + search;
    suppress = true;
    if (location.hash !== hash) location.hash = hash;
    suppress = false;
    mount({ page: page, search: search });
  }

  window.addEventListener('hashchange', function () {
    if (!suppress) mount(parseHash());
  });

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || !data.__offline) return;
    if (data.__offline === 'req') {
      var bytes = bytesFor(data.path);
      var target = frame.contentWindow;
      if (!target) return;
      if (!bytes) {
        target.postMessage({ __offline: 'res', id: data.id, missing: true }, '*');
        return;
      }
      var copy = bytes.slice(0).buffer;
      target.postMessage({ __offline: 'res', id: data.id, buffer: copy }, '*', [copy]);
    } else if (data.__offline === 'nav') {
      go(data.url);
    } else if (data.__offline === 'ready') {
      hideBoot();
    } else if (data.__offline === 'reload') {
      mount(parseHash());
    }
  });

  mount(parseHash());
})();
</script>
</body>
</html>
`;

/* ------------------------------------------------------------------ */
/* 6. 构建                                                              */
/* ------------------------------------------------------------------ */

const started = Date.now();
console.log('打包脚本…');
const [indexBundle, marketBundle, checkoutBundle] = await Promise.all([
  bundle('js/overview/main.js'),
  bundle('js/market/main.js'),
  bundle('js/cart/checkout.js'),
]);

const pages = {
  index: assemblePage(readPage('index.html'), indexBundle),
  market: assemblePage(readPage('market.html'), marketBundle),
  checkout: assemblePage(readPage('checkout.html'), checkoutBundle),
};

// 用 JSON 序列化嵌进外壳脚本；<\/script> 防止提前闭合
const pagesJson = JSON.stringify(pages).replace(/<\/script/gi, '<\\/script');
const shellScriptSafe = shellScript.replace('__PAGES__', pagesJson);

console.log('写入文件…');
const stream = fs.createWriteStream(OUT, { encoding: 'utf8' });
const write = (chunk) => new Promise((resolve, reject) => {
  if (!stream.write(chunk)) stream.once('drain', resolve);
  else resolve();
});

await write(shellHead);
for (const script of assetScripts) {
  await write(script + '\n');
}
await write(shellScriptSafe);

await new Promise((resolve) => stream.end(resolve));

const size = fs.statSync(OUT).size;
const mb = (value) => `${(value / 1024 / 1024).toFixed(1)} MB`;
console.log('');
console.log(`输出：${OUT}`);
console.log(`大小：${mb(size)}（资源 ${mb(assetBytes)} / ${assets.length} 个文件，base64 后 ${mb(size - Buffer.byteLength(shellHead + shellScriptSafe))}）`);
console.log(`页面脚本：首页 ${mb(Buffer.byteLength(indexBundle))}，市集 ${mb(Buffer.byteLength(marketBundle))}，收银台 ${mb(Buffer.byteLength(checkoutBundle))}`);
console.log(`耗时：${((Date.now() - started) / 1000).toFixed(1)}s`);
