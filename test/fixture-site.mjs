// "Ridgeline Motors" — fictional dealer site for offline tests. Ground truth returned with the server.
import http from 'node:http';

const MAP = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9 };
const W = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
export function makeVin(seed) {
  const base = ('1RM' + 'ABCDEFGHJ'[seed % 9] + String(seed).padStart(4, '0') + '0' + 'P' + 'R' + String(100000 + seed).slice(-6)).slice(0, 17).split('');
  let s = 0; base.forEach((c, i) => { s += (/\d/.test(c) ? +c : MAP[c]) * W[i]; });
  const r = s % 11; base[8] = r === 10 ? 'X' : String(r); return base.join('');
}

const MAKES = [['Toyota', 'Land Cruiser'], ['Ford', 'Bronco'], ['Subaru', 'Outback'], ['Honda', 'Pilot'], ['Jeep', 'Wrangler'], ['Mazda', 'CX-5']];
const COLORS = ['Blue', 'Silver', 'Red', 'Black', 'White', 'Green'];

export function inventory(n = 12) {
  return Array.from({ length: n }, (_, i) => {
    const [make, model] = MAKES[i % MAKES.length];
    return {
      id: i + 1, vin: i === 7 ? null : makeVin(i + 1), year: 2015 + (i % 9), make, model, trim: ['Base', 'Sport', 'Limited'][i % 3],
      price: i === 5 ? null : 21000 + i * 1375, mileage: 12000 + i * 4321, exterior_color: COLORS[i % COLORS.length],
      status: i === 3 ? 'sold' : 'available', style: ['jsonld', 'microdata', 'plain'][i % 3],
    };
  });
}

export function page(v) {
  const priceText = v.price === null ? 'Call for price' : '$' + v.price.toLocaleString('en-US');
  const head = `<title>${v.year} ${v.make} ${v.model} | Ridgeline Motors</title>`;
  if (v.style === 'jsonld') {
    const ld = { '@context': 'https://schema.org', '@type': 'Car', name: `${v.year} ${v.make} ${v.model}`, vehicleIdentificationNumber: v.vin, vehicleModelDate: String(v.year), brand: { '@type': 'Brand', name: v.make }, model: v.model, vehicleConfiguration: v.trim, color: v.exterior_color, mileageFromOdometer: { '@type': 'QuantitativeValue', value: v.mileage, unitCode: 'SMI' }, image: [`/img/${v.id}-1.jpg`], offers: { '@type': 'Offer', price: v.price, priceCurrency: 'USD', availability: v.status === 'sold' ? 'https://schema.org/SoldOut' : 'https://schema.org/InStock', seller: { '@type': 'AutoDealer', name: 'Ridgeline Motors', address: { addressLocality: 'Bend', addressRegion: 'OR' } } } };
    return `<!doctype html><html><head>${head}<script type="application/ld+json">${JSON.stringify(ld)}</script></head><body><h1>${v.year} ${v.make} ${v.model}</h1><p>${priceText}</p></body></html>`;
  }
  if (v.style === 'microdata') {
    return `<!doctype html><html><head>${head}</head><body><div itemscope itemtype="https://schema.org/Car">
<h1 itemprop="name">${v.year} ${v.make} ${v.model}</h1>
<span itemprop="brand" itemscope itemtype="https://schema.org/Brand"><span itemprop="name">${v.make}</span></span>
<span itemprop="model">${v.model}</span><span itemprop="vehicleConfiguration">${v.trim}</span>
<meta itemprop="vehicleModelDate" content="${v.year}">${v.vin ? `<span itemprop="vehicleIdentificationNumber">${v.vin}</span>` : ''}
<span itemprop="color">${v.exterior_color}</span>
<div itemprop="mileageFromOdometer" itemscope itemtype="https://schema.org/QuantitativeValue"><span itemprop="value">${v.mileage.toLocaleString('en-US')}</span> mi</div>
<img itemprop="image" src="/img/${v.id}-1.jpg">
<div itemprop="offers" itemscope itemtype="https://schema.org/Offer">${v.price === null ? '<span>Call for price</span>' : `<span itemprop="price" content="${v.price}">${priceText}</span><meta itemprop="priceCurrency" content="USD">`}
<link itemprop="availability" href="https://schema.org/${v.status === 'sold' ? 'SoldOut' : 'InStock'}"></div></div></body></html>`;
  }
  return `<!doctype html><html><head>${head}</head><body><h1>${v.year} ${v.make} ${v.model} ${v.trim}</h1>
<div class="vehicle"><span class="make">${v.make}</span> <span class="model">${v.model}</span> <span class="trim">${v.trim}</span>
<div class="price">${priceText}</div><div class="mileage">${v.mileage.toLocaleString("en-US")} miles</div>
${v.vin ? `<div>VIN: ${v.vin}</div>` : ''}<div class="exterior-color">${v.exterior_color}</div>
<div class="status">${v.status === 'sold' ? 'Sold' : 'Available'}</div><img src="/img/${v.id}-1.jpg"></div></body></html>`;
}

export function startFixture({ n = 12, perPage = 5, duplicate = true, delayMs = 0 } = {}) {
  const inv = inventory(n);
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const html = (code, body, type = 'text/html') => {
      const send = () => { res.writeHead(code, { 'content-type': type }); res.end(body); };
      if (delayMs && type === 'text/html') setTimeout(send, delayMs); else send();
    };
    if (u.pathname === '/robots.txt') return html(200, 'User-agent: *\nDisallow: /private/\n', 'text/plain');
    if (u.pathname === '/sitemap.xml') return html(200, `<?xml version="1.0"?><urlset>${inv.map(v => `<url><loc>http://${req.headers.host}/inventory/${v.id}</loc></url>`).join('')}</urlset>`, 'application/xml');
    if (u.pathname === '/private/secret') return html(200, '<h1>should never be fetched</h1>');
    // Synthetic pages for capture tests: a redirect, bytes that are not valid UTF-8 (BOM + 0xFF), and an oversized page.
    const go = u.pathname.match(/^\/go\/(\d+)$/);
    if (go) { res.writeHead(302, { location: `/inventory/${go[1]}` }); return res.end(); }
    if (u.pathname === '/raw') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<html><head><title>Raw</title></head><body><p>caf'), Buffer.from([0xff, 0xe9]), Buffer.from('</p></body></html>\r\n')])); }
    // Browser-mode pages (render=browser): content built by JavaScript, device probes, and hops the address guard must stop.
    // `localhost:<port>` is not in the test allow-list (only 127.0.0.1 is), so the guard treats it as a private host.
    const port = server.address().port;
    if (u.pathname === '/js/device') return html(200, `<!doctype html><html><head><title>Device probe</title><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="out"></div><script>
document.getElementById('out').innerHTML = '<span class="width">' + innerWidth + '</span><span class="touch">' + (navigator.maxTouchPoints > 0) + '</span><span class="mobile">' + /Mobile/.test(navigator.userAgent) + '</span><span class="layout">' + (innerWidth < 600 ? 'phone' : innerWidth < 1000 ? 'tablet' : 'desktop') + '</span>';
</script></body></html>`);
    const js = u.pathname.match(/^\/js\/item\/(\d+)$/);
    if (js) { const v = inv[+js[1] - 1]; if (!v) return html(404, 'not found'); return html(200, `<!doctype html><html><head><title>Loading…</title></head><body><div id="root"></div><script>
document.title = ${JSON.stringify(`${v.year} ${v.make} ${v.model} | Ridgeline Motors`)};
document.getElementById('root').innerHTML = ${JSON.stringify(page({ ...v, style: 'microdata' }).replace(/^[\s\S]*<body>|<\/body>[\s\S]*$/g, ''))};
</script></body></html>`); }
    if (u.pathname === '/js/list') return html(200, `<!doctype html><html><head><title>JS inventory</title></head><body><ul id="l"></ul><script>
document.getElementById('l').innerHTML = ${JSON.stringify(inv.slice(0, 3).map(v => `<li><a href="/js/item/${v.id}">${v.make}</a></li>`).join(''))};
</script></body></html>`);
    if (u.pathname === '/js/redirect-private') { res.writeHead(302, { location: `http://localhost:${port}/inventory/1` }); return res.end(); }
    if (u.pathname === '/js/img-private') return html(200, `<!doctype html><html><head><title>Private image</title></head><body><h1>Kept page</h1><img src="http://localhost:${port}/img/1.jpg"><img src="/img/2.jpg"></body></html>`);
    if (u.pathname === '/js/ws') return html(200, `<!doctype html><html><head><title>Socket</title></head><body><h1>Socket page</h1><script>try { new WebSocket('ws://127.0.0.1:${port}/socket'); } catch {}</script></body></html>`);
    if (u.pathname === '/js/json') return html(200, '{"not":"html"}', 'application/json');
    if (u.pathname === '/big') return html(200, `<html><head><title>Big</title></head><body><p>${'x'.repeat(50_000)}</p></body></html>`);
    const m = u.pathname.match(/^\/inventory\/(\d+)$/);
    if (m) { const v = inv[+m[1] - 1]; return v ? html(200, page(v)) : html(404, 'not found'); }
    if (u.pathname === '/inventory/dup-of-1') return html(200, page(inv[0]));
    if (u.pathname === '/' || u.pathname === '/inventory') {
      const p = Number(u.searchParams.get('page') || 1); const pages = Math.ceil(n / perPage);
      const items = inv.slice((p - 1) * perPage, p * perPage).map(v => `<li><a class="listing" href="/inventory/${v.id}">${v.year} ${v.make} ${v.model}</a></li>`).join('');
      const extra = duplicate && p === 1 ? '<li><a class="listing" href="/inventory/dup-of-1">Featured</a></li><li><a href="/private/secret">x</a></li><li><a href="http://evil.example/">off-site</a></li>' : '';
      return html(200, `<!doctype html><html><head><title>Inventory</title></head><body><ul>${items}${extra}</ul>${p < pages ? `<a class="next" href="/inventory?page=${p + 1}">Next</a>` : ''}</body></html>`);
    }
    html(404, 'not found');
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, inv, base: `http://127.0.0.1:${server.address().port}` })));
}
