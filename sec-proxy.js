/**
 * SEC Filings 本地代理 v5（最终版）
 *
 * 端点：
 *   /api?url=       — 透传 API（JSON 自动解压）
 *   /view?url=      — 渲染 HTML：注入 <base href>
 *   /download?url=&name= — 强制下载
 *   /               — 静态首页
 *
 * 用法: node sec-proxy.js  →  http://localhost:3000
 */

const http = require('http');
const https = require('https');
const url = require('url');
const fs = require('fs');
const path = require('path');
const { brotliDecompressSync, gunzipSync } = require('zlib');

const PORT = process.env.PORT || 3000;

/* ══════════════ 工具 ══════════════ */

function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'User-Agent, Content-Type, Origin, Accept');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Type, Content-Disposition, Content-Length, Content-Encoding');
}

function secHost(raw) {
  try { const h = new URL(raw).hostname; return h === 'sec.gov' || h.endsWith('.sec.gov'); }
  catch { return false; }
}

function json(r, c, o) { r.writeHead(c, { 'Content-Type': 'application/json; charset=utf-8' }); r.end(JSON.stringify(o)); }

/* ══════════════ proxySec ══════════════ */

function proxySec(targetUrl, res, opts = {}) {
  const p = new URL(targetUrl);
  const label = opts.view ? '👁' : opts.downloadName ? '↓' : '→';
  console.log(`  ${label} ${(targetUrl.length > 110 ? targetUrl.slice(0,110)+'…' : targetUrl)}`);

  const hr = https.request({
    hostname: p.hostname,
    path: p.pathname + p.search,
    method: 'GET',
    headers: { 'User-Agent': 'SECFilingsLookup/1.0 (contact@example.com)', 'Accept': '*/*', 'Accept-Encoding': 'gzip, deflate, br' }
  }, pr => {
    // Redirect
    if ([301,302,303,307,308].includes(pr.statusCode) && pr.headers.location) {
      let loc = pr.headers.location;
      if (loc.startsWith('/')) loc = `${p.protocol}//${p.hostname}${loc}`;
      return proxySec(loc, res, opts);
    }

    const enc = pr.headers['content-encoding'];
    const chunks = [];
    pr.on('data', c => chunks.push(c));
    pr.on('end', () => {
      let body = Buffer.concat(chunks);
      try {
        if (enc === 'br') body = brotliDecompressSync(body);
        else if (enc === 'gzip' || enc === 'deflate') body = gunzipSync(body);
      } catch (_) {}

      const ct = (pr.headers['content-type'] || '').split(';')[0];

      // ── /view: inject <base href> for CSS/JS/images ──
      if (opts.view && ct.includes('text/html')) {
        let html = body.toString('utf8');
        const dirUrl = targetUrl.substring(0, targetUrl.lastIndexOf('/') + 1);
        const baseTag = `<base href="${dirUrl}">`;

        if (/<head\b/i.test(html)) {
          html = html.replace(/<head\b[^>]*>/i, m => m + '\n' + baseTag);
        } else if (/<html\b/i.test(html)) {
          html = html.replace(/<html\b[^>]*>/i, m => m + '\n<head>\n' + baseTag + '\n</head>');
        } else {
          html = '<html><head>\n' + baseTag + '\n</head><body>' + html + '</body></html>';
        }

        // Inject auto-print script — waits for page to render, then opens
        // the browser's native "Save as PDF" dialog (Ctrl+P equivalent).
        // Only fires on first load; the user can still interact normally.
        const autoPrint = `
<script>
(function(){
  if (sessionStorage.getItem('__sec_pdf_printed')) return;
  sessionStorage.setItem('__sec_pdf_printed', '1');
  var tries = 0;
  function tryPrint() {
    tries++;
    // Wait until document looks ready (body has content, no spinners)
    if (document.readyState === 'loading') { setTimeout(tryPrint, 300); return; }
    if (tries < 3 && document.body && document.body.innerText.trim().length < 100) {
      // Content may still be loading via JS — give it more time
      setTimeout(tryPrint, 800);
      return;
    }
    // Final settle delay for CSS/images
    setTimeout(function(){ window.print(); }, 600);
  }
  setTimeout(tryPrint, 400);
})();
</script>`;

        // Insert before </body> or at end
        if (/<\/body>/i.test(html)) {
          html = html.replace(/<\/body>/i, autoPrint + '\n</body>');
        } else {
          html += autoPrint;
        }

        body = Buffer.from(html, 'utf8');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Content-Length', body.length);
        res.writeHead(pr.statusCode);
        return res.end(body);
      }

      // ── Default / download ──
      const h = { 'Content-Type': ct || 'application/octet-stream', 'Content-Length': body.length };
      if (opts.downloadName) h['Content-Disposition'] = `attachment; filename="${opts.downloadName}"`;
      else if (pr.headers['content-disposition']) h['Content-Disposition'] = pr.headers['content-disposition'];
      res.writeHead(pr.statusCode, h);
      res.end(body);
    });
  });

  hr.on('error', e => { console.error(`  ✗ ${e.message}`); if (!res.headersSent) json(res, 502, { error: e.message }); });
  hr.setTimeout(45000, () => { hr.destroy(); if (!res.headersSent) json(res, 504, { error: 'Timeout' }); });
  hr.end();
}

/* ══════════════ 服务器 ══════════════ */

const server = http.createServer((req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  const pq = url.parse(req.url, true);
  const tu = pq.query.url;

  // /api
  if (pq.pathname === '/api') {
    if (!tu || !secHost(tu)) return json(res, tu ? 403 : 400, { error: tu ? 'Only sec.gov URLs' : 'Missing ?url=' });
    return proxySec(tu, res);
  }

  // /view
  if (pq.pathname === '/view') {
    if (!tu || !secHost(tu)) return json(res, tu ? 403 : 400, { error: tu ? 'Only sec.gov URLs' : 'Missing ?url=' });
    return proxySec(tu, res, { view: true });
  }

  // /download
  if (pq.pathname === '/download') {
    if (!tu || !secHost(tu)) return json(res, tu ? 403 : 400, { error: tu ? 'Only sec.gov URLs' : 'Missing ?url=' });
    return proxySec(tu, res, { downloadName: pq.query.name || 'filing' });
  }

  // Static
  const hp = path.join(__dirname, 'sec-filings-lookup.html');
  if (pq.pathname === '/' || pq.pathname === '/sec-filings-lookup.html') {
    try {
      const h = fs.readFileSync(hp, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(h) });
      res.end(h);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<h1>404 — sec-filings-lookup.html not found</h1>');
    }
    return;
  }

  res.writeHead(404); res.end('Not found');
});

server.listen(PORT, () => {
  console.log(`\n  ╔═══════════════════════════════════════╗`);
  console.log(`  ║  SEC Proxy v5  →  localhost:${PORT}      ║`);
  console.log(`  ╠═══════════════════════════════════════╣`);
  console.log(`  ║  /api?url=       API pass             ║`);
  console.log(`  ║  /view?url=      render (+base href)  ║`);
  console.log(`  ║  /download?url=  force download        ║`);
  console.log(`  ╚═══════════════════════════════════════╝`);
  console.log(`\n  Open http://localhost:${PORT}\n`);
});
