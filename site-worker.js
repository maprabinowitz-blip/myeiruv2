/* MyEiruv site worker: serves the static site, and gives each eiruv page (/eiruv/<name>)
   its own title, description and summary so search engines can find it. Also serves
   /sitemap.xml and /robots.txt. Everything else is the plain static site. */
const SITE = 'https://myeiruv.org';
const API_ZONES = 'https://api.myeiruv.org/zones';
// Firebase web key (public by design; the same one index.html uses), only to check who is signed in
const FIREBASE_KEY = 'AIzaSyDb-IDT2L4EVq8MiL4rG08IwevrZ4_Fd14';
const ADMIN_EMAILS = ['maprabinowitz@gmail.com', 'myeiruv@gmail.com'];
const TTL = 120; // seconds the zone list is kept at the edge

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (path === '/robots.txt') return text(`User-agent: *\nAllow: /\nDisallow: /seed/\nDisallow: /worker/\nSitemap: ${SITE}/sitemap.xml\n`, 'text/plain');
      if (path === '/sitemap.xml') return await sitemap(env, ctx);
      if (path === '/.well-known/assetlinks.json') return assetLinks();
      // One-time update files (some hold maps that are not public yet): admins only
      if (path.startsWith('/seed/')) return await seedFile(req, env);
      const wm = path.match(/^\/widget\/([^/]+)$/);
      if (wm) return await widget(env, ctx, decodeURIComponent(wm[1]), url.searchParams);
      const cm = path.match(/^\/city\/([^/]+)$/);
      if (cm) return await cityPage(req, env, ctx, decodeURIComponent(cm[1]));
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

/* ── Android app (Google Play) ──
   assetlinks.json tells Android that the MyEiruv app and this site belong to the same owner,
   so the app shows the site full screen with no browser address bar.
   After the app is created in Play Console, copy the "App signing key certificate" SHA-256
   fingerprint from Play Console > Test and release > App integrity > App signing, and add it below
   (and the upload key's fingerprint too, so test builds you install yourself also open full screen).
   Until a fingerprint is added this serves an empty list, which changes nothing. */
const ANDROID_PACKAGE = 'org.myeiruv.app';
const ANDROID_FINGERPRINTS = [
  // 'AA:BB:CC:...'  (SHA-256, 32 pairs separated by colons)
];
function assetLinks() {
  const body = ANDROID_FINGERPRINTS.length ? [{
    relation: ['delegate_permission/common.handle_all_urls'],
    target: {namespace: 'android_app', package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: ANDROID_FINGERPRINTS}
  }] : [];
  return new Response(JSON.stringify(body), {headers: {'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600', 'Access-Control-Allow-Origin': '*'}});
}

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
async function zones(env, ctx) {
  const key = new Request(`${SITE}/__zones-index?v=2`);
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return hit.json();
  // The public list from the API worker already leaves out hidden zones and admin-only fields.
  // The database itself is no longer open to the public.
  const r = env.API ? await env.API.fetch(new Request(API_ZONES)) : await fetch(API_ZONES);
  if (!r.ok) throw new Error('zones ' + r.status);
  const d = await r.json();
  const out = [];
  for (const z of (d.zones || [])) {
    if (z._deleted || hidden(z)) continue;
    const cs = (z.coords || []).map(c => c && c.g !== undefined ? [c.g, c.a] : c).filter(Boolean);
    if (!cs.length) continue;
    out.push({id: z.id, name: z.name || z.id, city: z.city || '', center: Array.isArray(z.center) ? z.center : cs[0],
      status: z.status || '', statusAt: z.statusAt || '', statusMode: z.statusMode || '', note: String(z.note || '').slice(0, 300), statusUrl: z.statusUrl || '', hotline: z.hotline || '', supervision: z.supervision || '',
      group: z.group || '', notes: String(z.boundaryNotes || '').slice(0, 1500), updated: z.statusAt || z.updatedAt || ''});
  }
  const res = new Response(JSON.stringify(out), {headers: {'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${TTL}`}});
  ctx.waitUntil(cache.put(key, res.clone()));
  return out;
}
/* /seed/<file>.json: served only to a signed-in admin (Authorization: Bearer <Firebase idToken>) */
async function seedFile(req, env) {
  const tok = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  let ok = false;
  if (tok) {
    try {
      const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_KEY}`, {
        // Referer: the web key may be limited to myeiruv.org pages
        method: 'POST', headers: {'Content-Type': 'application/json', 'Referer': SITE + '/'}, body: JSON.stringify({idToken: tok})
      });
      const u = (((await r.json()).users || [])[0]) || {};
      ok = !!u.emailVerified && ADMIN_EMAILS.includes(String(u.email || '').toLowerCase());
    } catch (e) {}
    // Same test the database uses: whoever the database lets read the admin-only status inbox is an admin
    if (!ok) {
      try {
        const f = await fetch('https://firestore.googleapis.com/v1/projects/myer-b23f6/databases/(default)/documents/statusInbox?pageSize=1',
          {headers: {Authorization: 'Bearer ' + tok, Referer: SITE + '/'}});
        ok = f.ok;
      } catch (e) {}
    }
  }
  if (!ok) return new Response('Not found', {status: 404, headers: {'Cache-Control': 'no-store'}});
  const res = await env.ASSETS.fetch(req);
  const h = new Headers(res.headers); h.set('Cache-Control', 'no-store');
  return new Response(res.body, {status: res.status, headers: h});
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

async function sitemap(env, ctx) {
  const list = await zones(env, ctx), {byId} = slugs(list);
  const urls = [`${SITE}/`, `${SITE}/privacy.html`, `${SITE}/terms.html`]
    .concat(list.map(z => `${SITE}/eiruv/${byId[z.id]}`))
    .concat(Object.keys(cities(list)).map(c => `${SITE}/city/${c}`));
  const body = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
    + urls.map(u => `  <url><loc>${esc(u)}</loc></url>`).join('\n') + '\n</urlset>\n';
  return text(body, 'application/xml');
}

const STATUS_WORD = {up: 'Up', down: 'Down', review: 'Under review'};
async function eiruvPage(req, env, ctx, raw) {
  const list = await zones(env, ctx), sl = slugs(list);
  const want = raw.toLowerCase();
  const z = sl.bySlug[slug(raw)] || list.find(x => x.id === raw) || list.find(x => (x.name || '').trim().toLowerCase() === want);
  const page = await env.ASSETS.fetch(new Request(new URL('/', req.url), {headers: req.headers}));
  if (!z) return new Response(page.body, {status: 404, headers: page.headers});
  const s = sl.byId[z.id];
  if (slug(raw) !== s) return Response.redirect(`${SITE}/eiruv/${s}`, 301);
  const canon = `${SITE}/eiruv/${s}`;
  const place = z.city ? ` in ${z.city}` : '';
  const title = `${z.name} — Eiruv Map & Weekly Status | MyEiruv`;
  const st = shownStatus(z);
  const shareTitle = `${z.name}: ${SHARE_LABEL[st]}`;
  const shareImg = `${SITE}/og/${st}.png?d=${encodeURIComponent((z.statusAt || '').slice(0, 10) || 'x')}`;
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
    .on('meta[property="og:title"]', setAttr('content', shareTitle))
    .on('meta[property="og:image"]', setAttr('content', shareImg))
    .on('meta[name="twitter:card"]', setAttr('content', 'summary_large_image'))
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

/* ── Status box an eiruv can put on its own site: <iframe src="https://myeiruv.org/widget/<name>"> ── */
const FRESH_DAYS = 7;
function shownStatus(z) {   // same rule as the app and the Friday emails
  if (z.status === 'down') return 'down';
  const t = z.statusAt ? Date.parse(z.statusAt) : NaN;
  const fresh = !isNaN(t) && Date.now() - t <= FRESH_DAYS * 864e5;
  if (z.status === 'up' && fresh) return 'up';
  // Updated last week but nothing yet this week
  if (!isNaN(t) && !fresh && Date.now() - t <= 2 * FRESH_DAYS * 864e5 && z.status !== 'review') return 'pending';
  if (z.statusMode === 'tracked') return z.status === 'review' ? 'review' : 'stale';
  return 'ext';
}
const W_LABEL = {up: 'Up this Shabbos', down: 'Down', review: 'Under review', stale: 'Not confirmed this week', ext: 'Check with the eiruv', pending: 'Not updated yet'};
const W_COLOR = {up: '#16a05a', down: '#d03030', review: '#d97706', stale: '#5a6474', ext: '#3c5384', pending: '#5a6474'};
async function widget(env, ctx, raw, qs) {
  const list = await zones(env, ctx), sl = slugs(list);
  const want = raw.toLowerCase();
  const z = sl.bySlug[slug(raw)] || list.find(x => x.id === raw) || list.find(x => (x.name || '').trim().toLowerCase() === want);
  const dark = qs.get('theme') === 'dark';
  const bg = dark ? '#0f1f38' : '#ffffff', fg = dark ? '#ffffff' : '#0f1f38', mute = dark ? 'rgba(255,255,255,.7)' : '#6b7a99', bd = dark ? '#24395c' : '#e2e7f0';
  let inner;
  if (!z) inner = `<div class="nm">Eiruv not found</div><div class="mt">Check the link on MyEiruv.</div>`;
  else {
    const st = shownStatus(z), page = `${SITE}/eiruv/${sl.byId[z.id]}`;
    const when = z.statusAt && !isNaN(Date.parse(z.statusAt))
      ? new Date(z.statusAt).toLocaleString('en-US', {timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'}) : '';
    inner = `<div class="nm">${esc(z.name)}</div>`
      + `<div class="st" style="color:${W_COLOR[st]};border-color:${W_COLOR[st]}"><span class="dot" style="background:${W_COLOR[st]}"></span>${W_LABEL[st]}</div>`
      + (st === 'up' || st === 'down' ? (z.note ? `<div class="mt">${esc(z.note)}</div>` : '') : '')
      + (when && (st === 'up' || st === 'down' || st === 'review') ? `<div class="mt">Updated ${esc(when)}</div>` : '')
      + (st === 'ext' || st === 'stale' || st === 'pending' ? `<div class="mt">${z.hotline ? 'Hotline: ' + esc(z.hotline) : 'Check with the eiruv before Shabbos.'}</div>` : '')
      + `<a class="ln" href="${esc(page)}" target="_blank" rel="noopener">Map &amp; details on MyEiruv &rarr;</a>`;
  }
  const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Eiruv status</title>
<style>html,body{margin:0;background:${bg};}body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:${fg};}
.box{border:1px solid ${bd};border-radius:12px;padding:12px 14px;box-sizing:border-box;min-height:100vh}
.nm{font-weight:700;font-size:15px;line-height:1.3;margin-bottom:8px}.st{display:inline-flex;align-items:center;gap:7px;font-weight:700;font-size:15px;border:2px solid;border-radius:999px;padding:4px 12px}
.dot{width:9px;height:9px;border-radius:50%}.mt{color:${mute};font-size:12.5px;margin-top:7px;line-height:1.4}.ln{display:block;margin-top:9px;font-size:12.5px;color:${dark ? '#9cc3ff' : '#2563b0'};text-decoration:none;font-weight:600}
.ft{color:${mute};font-size:10.5px;margin-top:8px;line-height:1.35}</style></head>
<body><div class="box">${inner}<div class="ft">For information only. Confirm with the eiruv and your rav before carrying.</div></div></body></html>`;
  return new Response(html, {status: z ? 200 : 404, headers: {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=120'}});
}

/* ── Share previews (WhatsApp etc.) ── */
const SHARE_LABEL = {up: '\u2705 Up this Shabbos', down: '\u274c Down', review: '\u26a0\ufe0f Under review', pending: '\u23f3 Not updated yet', stale: '\u23f3 Not confirmed this week', ext: '\u2139\ufe0f Check with the eiruv'};

/* ── City pages: /city/<city-st> lists every eiruv in that city ── */
const REGION = {alabama:'al',alaska:'ak',arizona:'az',arkansas:'ar',california:'ca',colorado:'co',connecticut:'ct',delaware:'de',florida:'fl',georgia:'ga',hawaii:'hi',idaho:'id',illinois:'il',indiana:'in',iowa:'ia',kansas:'ks',kentucky:'ky',louisiana:'la',maine:'me',maryland:'md',massachusetts:'ma',michigan:'mi',minnesota:'mn',mississippi:'ms',missouri:'mo',montana:'mt',nebraska:'ne',nevada:'nv','new hampshire':'nh','new jersey':'nj','new mexico':'nm','new york':'ny','north carolina':'nc','north dakota':'nd',ohio:'oh',oklahoma:'ok',oregon:'or',pennsylvania:'pa','rhode island':'ri','south carolina':'sc','south dakota':'sd',tennessee:'tn',texas:'tx',utah:'ut',vermont:'vt',virginia:'va',washington:'wa','west virginia':'wv',wisconsin:'wi',wyoming:'wy','district of columbia':'dc',
  ontario:'on',quebec:'qc','québec':'qc','british columbia':'bc',alberta:'ab',manitoba:'mb','nova scotia':'ns'};
function cityOf(z) {
  const parts = String(z.city || '').split(',').map(x => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  const name = parts[0].split('/')[0].trim();
  let reg = (parts[1] || '').toLowerCase();
  reg = REGION[reg] || (/^[a-z]{2}$/.test(reg) ? reg : '');
  const s = slug(name + (reg ? ' ' + reg : ''));
  return s ? {slug: s, name: name + (reg ? ', ' + reg.toUpperCase() : (parts[1] ? ', ' + parts[1] : ''))} : null;
}
function cities(list) {
  const out = {};
  for (const z of list) { const c = cityOf(z); if (!c) continue; (out[c.slug] = out[c.slug] || {name: c.name, zones: []}).zones.push(z); }
  return out;
}
async function cityPage(req, env, ctx, raw) {
  const list = await zones(env, ctx), sl = slugs(list), all = cities(list);
  const page = await env.ASSETS.fetch(new Request(new URL('/', req.url), {headers: req.headers}));
  const c = all[slug(raw)];
  if (!c) return page;   // the app still finds the city on the map by name
  const canon = `${SITE}/city/${slug(raw)}`;
  const n = c.zones.length;
  const title = `Eiruvin in ${c.name} — Map & Weekly Status | MyEiruv`;
  const desc = `${n === 1 ? 'The eiruv' : n + ' eiruvin'} in ${c.name}: ` + c.zones.slice(0, 6).map(z => `${z.name} (${SHARE_LABEL[shownStatus(z)].replace(/^\S+\s/, '')})`).join(', ')
    + '. Maps, notes and where to check the weekly status. Always confirm with the eiruv and your rav before carrying.';
  const sts = [...new Set(c.zones.map(shownStatus))];
  const shareImg = `${SITE}/og/${sts.length === 1 ? sts[0] : 'default'}.png`;
  const summary = `<noscript><div style="max-width:720px;margin:20px auto;padding:0 16px;font-family:sans-serif"><h1>Eiruvin in ${esc(c.name)}</h1><ul>`
    + c.zones.map(z => `<li><a href="${SITE}/eiruv/${sl.byId[z.id]}">${esc(z.name)}</a>: ${esc(SHARE_LABEL[shownStatus(z)].replace(/^\S+\s/, ''))}</li>`).join('')
    + `</ul><p>For information only. Always confirm with the eiruv and your rav before carrying.</p><p><a href="${SITE}/">All eiruvin on MyEiruv</a></p></div></noscript>`;
  const setAttr = (name, val) => ({element(e) { e.setAttribute(name, val); }});
  const res = new HTMLRewriter()
    .on('title', {element(e) { e.setInnerContent(title); }})
    .on('meta[name="description"]', setAttr('content', desc))
    .on('meta[property="og:title"]', setAttr('content', `Eiruvin in ${c.name}`))
    .on('meta[property="og:description"]', setAttr('content', desc))
    .on('meta[property="og:url"]', setAttr('content', canon))
    .on('meta[property="og:image"]', setAttr('content', shareImg))
    .on('meta[name="twitter:card"]', setAttr('content', 'summary_large_image'))
    .on('head', {element(e) { e.append(`<link rel="canonical" href="${esc(canon)}">`, {html: true}); }})
    .on('body', {element(e) { e.prepend(summary, {html: true}); }})
    .transform(page);
  const h = new Headers(res.headers); h.set('Cache-Control', 'public, max-age=300');
  return new Response(res.body, {status: 200, headers: h});
}
