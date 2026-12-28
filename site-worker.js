/* MyEiruv site worker: serves the static site, and gives each eiruv page (/eiruv/<name>)
   its own title, description and summary so search engines can find it. Also serves
   /sitemap.xml and /robots.txt. Everything else is the plain static site. */
const SITE = 'https://myeiruv.org';
const FS = 'https://firestore.googleapis.com/v1/projects/myer-b23f6/databases/(default)/documents/zones';
const TTL = 600; // seconds the zone list is kept at the edge

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (path === '/robots.txt') return text(`User-agent: *\nAllow: /\nDisallow: /seed/\nDisallow: /worker/\nSitemap: ${SITE}/sitemap.xml\n`, 'text/plain');
      if (path === '/sitemap.xml') return await sitemap(ctx);
      const m = path.match(/^\/(eiruv|eruv)\/([^/]+)$/);
      if (m) {
        // Old /eruv/ links move to /eiruv/
        if (m[1] === 'eruv') return Response.redirect(`${SITE}/eiruv/${m[2]}${url.search}`, 301);
        return await eiruvPage(req, env, ctx, decodeURIComponent(m[2]));
      }
    } catch (e) { /* on any problem, fall through to the plain site */ }
    return env.ASSETS.fetch(req);
  }
};

function text(body, type, status) {
  return new Response(body, {status: status || 200, headers: {'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'public, max-age=600'}});
}
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]); }

/* ── zone list (public zones only, same rules as the app) ── */
function fromFs(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFs);
  if ('mapValue' in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, fromFs(x)]));
  return null;
}
const LKW_RX = /lakewood|jackson|toms river|howell|manchester|brick|eiruv mehudar/i;
const inBox = c => { c = c && c.g !== undefined ? [c.g, c.a] : c; return !!(c && c[0] > -74.40 && c[0] < -74.05 && c[1] > 39.90 && c[1] < 40.22); };
function hidden(z) {
  if (z.publicOk || /mehudar/i.test(z.name || '')) return false;
  if (LKW_RX.test((z.city || '') + ' ' + (z.name || '') + ' ' + (z.group || ''))) return true;
  if (inBox(z.center)) return true;
  const cs = z.coords || []; if (!cs.length) return false;
  let n = 0; for (const c of cs) if (inBox(c)) n++;
  return n > cs.length / 2;
}
async function zones(ctx) {
  const key = new Request(`${SITE}/__zones-index?v=1`);
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return hit.json();
  const out = []; let page = '';
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${FS}?pageSize=300${page ? '&pageToken=' + encodeURIComponent(page) : ''}`);
    if (!r.ok) throw new Error('zones ' + r.status);
    const d = await r.json();
    for (const doc of (d.documents || [])) {
      const z = {id: doc.name.split('/').pop()};
      for (const [k, v] of Object.entries(doc.fields || {})) z[k] = fromFs(v);
      if (z._deleted || hidden(z)) continue;
      const cs = (z.coords || []).map(c => c && c.g !== undefined ? [c.g, c.a] : c).filter(Boolean);
      if (!cs.length) continue;
      out.push({id: z.id, name: z.name || z.id, city: z.city || '', center: Array.isArray(z.center) ? z.center : cs[0],
        status: z.status || '', statusUrl: z.statusUrl || '', hotline: z.hotline || '', supervision: z.supervision || '',
        group: z.group || '', notes: String(z.boundaryNotes || '').slice(0, 1500), updated: z.statusAt || z.updatedAt || ''});
    }
    if (!d.nextPageToken) break; page = d.nextPageToken;
  }
  const res = new Response(JSON.stringify(out), {headers: {'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${TTL}`}});
  ctx.waitUntil(cache.put(key, res.clone()));
  return out;
}
/* Same page names as the app (index.html _slug / _zoneSlugs) */
function slug(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/['\u2019]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}
function slugs(list) {
  const live = list.slice().sort((a, b) => String(a.id) < String(b.id) ? -1 : 1);
  const byId = {}, bySlug = {};
  for (const z of live) {
    const base = slug(z.name) || ('zone-' + slug(z.id));
    let c = base;
    if (bySlug[c] && z.city) c = base + '-' + slug(String(z.city).split(',')[0]);
    if (bySlug[c]) c = base + '-' + slug(z.id).slice(0, 6);
    let n = 2; while (bySlug[c]) c = base + '-' + (n++);
    byId[z.id] = c; bySlug[c] = z;
  }
  return {byId, bySlug};
}

async function sitemap(ctx) {
  const list = await zones(ctx), {byId} = slugs(list);
  const urls = [`${SITE}/`, `${SITE}/privacy.html`, `${SITE}/terms.html`]
    .concat(list.map(z => `${SITE}/eiruv/${byId[z.id]}`));
  const body = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + urls.map(u => `  <url><loc>${esc(u)}</loc></url>`).join('\n') + '\n</urlset>\n';
  return text(body, 'application/xml');
}

const STATUS_WORD = {up: 'Up', down: 'Down', review: 'Under review'};
async function eiruvPage(req, env, ctx, raw) {
  const list = await zones(ctx), sl = slugs(list);
  const want = raw.toLowerCase();
  const z = sl.bySlug[slug(raw)] || list.find(x => x.id === raw) || list.find(x => (x.name || '').trim().toLowerCase() === want);
  const page = await env.ASSETS.fetch(new Request(new URL('/', req.url), {headers: req.headers}));
  if (!z) return new Response(page.body, {status: 404, headers: page.headers});
  const s = sl.byId[z.id];
  if (slug(raw) !== s) return Response.redirect(`${SITE}/eiruv/${s}`, 301);
  const canon = `${SITE}/eiruv/${s}`;
  const place = z.city ? ` in ${z.city}` : '';
  const title = `${z.name} — Eiruv Map & Weekly Status | MyEiruv`;
  const desc = `Map of the ${z.name}${place}: boundary, notes, connected eiruvin and where to check the weekly status`
    + `${z.hotline ? ' (hotline ' + z.hotline + ')' : ''}. Always confirm with the eiruv and your rav before carrying.`;
  const ld = {'@context': 'https://schema.org', '@type': 'Place', name: z.name, url: canon,
    description: desc, address: z.city ? {'@type': 'PostalAddress', addressLocality: z.city} : undefined,
    geo: Array.isArray(z.center) ? {'@type': 'GeoCoordinates', longitude: z.center[0], latitude: z.center[1]} : undefined};
  const summary = `<noscript><div style="max-width:720px;margin:20px auto;padding:0 16px;font-family:sans-serif">`
    + `<h1>${esc(z.name)}</h1>${z.city ? `<p>${esc(z.city)}</p>` : ''}`
    + (z.supervision ? `<p>Supervision: ${esc(z.supervision)}</p>` : '')
    + (z.statusUrl ? `<p>Weekly status: <a href="${esc(/^https?:/.test(z.statusUrl) ? z.statusUrl : 'https://' + z.statusUrl)}">${esc(z.statusUrl)}</a></p>` : '')
    + (z.hotline ? `<p>Hotline: ${esc(z.hotline)}</p>` : '')
    + (z.notes ? `<p style="white-space:pre-line">${esc(z.notes)}</p>` : '')
    + `<p>For information only. Always confirm with the eiruv and your rav before carrying.</p>`
    + `<p><a href="${SITE}/">All eiruvin on MyEiruv</a></p></div></noscript>`;
  const setAttr = (name, val) => ({element(e) { e.setAttribute(name, val); }});
  const res = new HTMLRewriter()
    .on('title', {element(e) { e.setInnerContent(title); }})
    .on('meta[name="description"]', setAttr('content', desc))
    .on('meta[property="og:title"]', setAttr('content', title))
    .on('meta[property="og:description"]', setAttr('content', desc))
    .on('meta[property="og:url"]', setAttr('content', canon))
    .on('head', {element(e) {
      e.append(`<link rel="canonical" href="${esc(canon)}">`, {html: true});
      e.append(`<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>`, {html: true});
    }})
    .on('body', {element(e) { e.prepend(summary, {html: true}); }})
    .transform(page);
  const h = new Headers(res.headers);
  h.set('Cache-Control', 'public, max-age=300');
  return new Response(res.body, {status: 200, headers: h});
}
