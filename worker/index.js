// MyEiruv Proxy Worker - FINAL
const ALLOWED = ['https://myeiruv.org','https://www.myeiruv.org'];

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin')||'';
    const allow = ALLOWED.includes(origin) ? origin : null;

    if (req.method === 'OPTIONS') return new Response(null, {status:204, headers:{
      'Access-Control-Allow-Origin': allow||ALLOWED[0],
      'Access-Control-Allow-Methods': 'POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-Action,Authorization',
      'Vary':'Origin'
    }});

    // Public, cached list of eiruv outlines for visitors (GET /zones, or /zones?near=lng,lat for the area around a spot)
    if (req.method === 'GET' && new URL(req.url).pathname.replace(/\/+$/,'') === '/zones') {
      try { return await publicZones(req, env, allow); }
      catch (e) { return new Response(JSON.stringify({error: String(e && e.message || e)}), {status: 500, headers: {'Content-Type': 'application/json', 'Access-Control-Allow-Origin': allow || ALLOWED[0], 'Vary': 'Origin'}}); }
    }
    // Rough area of the visitor, from Cloudflare's own lookup of the connection (city level). Used only to open
    // the map near them. Nothing is stored or logged.
    if (req.method === 'GET' && new URL(req.url).pathname.replace(/\/+$/,'') === '/where') {
      const cf = req.cf || {};
      const lat = parseFloat(cf.latitude), lng = parseFloat(cf.longitude);
      const out = isFinite(lat) && isFinite(lng) ? {lat: Math.round(lat * 100) / 100, lng: Math.round(lng * 100) / 100, country: cf.country || ''} : {};
      return new Response(JSON.stringify(out), {headers: {'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', 'Access-Control-Allow-Origin': allow || ALLOWED[0], 'Vary': 'Origin'}});
    }
    if (req.method !== 'POST') return json({error:'method not allowed'},405,allow);
    if (!allow) return json({error:'forbidden'},403,ALLOWED[0]);

    let body; try{body=await req.json();}catch{return json({error:'bad json'},400,allow);}
    const action = req.headers.get('X-Action')||'anthropic';
    // Who is calling: the signed-in Firebase user, from "Authorization: Bearer <idToken>" (or body.idToken).
    // The Origin header alone proves nothing (any script can send it), so every action that spends
    // money or sends mail checks the caller here.
    const authTok = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') || body.idToken || '';

    if (action === 'zoho-connect' || action === 'zoho-poll' || action === 'status-poll' || action === 'web-test' || action === 'friday-check' || action === 'friday-report' || action === 'shul-suggestions' || action === 'shul-suggestion-done' || action === 'mail-list' || action === 'mail-read' || action === 'mail-to-status' || action === 'mail-send' || action === 'eruv-directory' || action === 'map-find') {
      const who = await verifyAdmin(env, body.idToken);
      if (!who) return json({error: 'Sign in as an admin first.'}, 403, allow);
      try {
        let r;
        if (action === 'zoho-connect') r = await zohoConnect(env, String(body.code || '').trim(), who);
        else if (action === 'friday-check') r = await fridayCrossCheck(env, true, false, Math.max(0, Number(body.start) || 0));
        else if (action === 'friday-report') r = await fridayReport(env, true);
        else if (action === 'shul-suggestions') r = await shulSuggestions(env);
        else if (action === 'shul-suggestion-done') r = await shulSuggestionDone(env, String(body.id || ''));
        else if (action === 'eiruv-submissions') r = await eiruvSubmissions(env);
        else if (action === 'eiruv-submission-done') r = await eiruvSubmissionDone(env, String(body.id || ''));
        else if (action === 'mail-list') r = await mailList(env, Number(body.limit) || 40, String(body.folder || 'inbox'));
        else if (action === 'mail-read') r = await mailRead(env, String(body.id || ''), String(body.folderId || ''));
        else if (action === 'map-find') r = await mapFind(String(body.url || ''));
        else if (action === 'eruv-directory') r = await eruvDirectory();
        else if (action === 'mail-send') r = await mailSend(env, body);
        else if (action === 'mail-to-status') r = await mailToStatus(env, String(body.id || ''), String(body.folderId || ''), String(body.group || ''));
        else if (action === 'web-test') r = await webTest(env, String(body.url || '').trim(), String(body.group || ''));
        else if (action === 'status-poll') {
          // One small batch per call (free-plan request limit); the page calls again for the next batch
          const w = await pollWebsites(env, 3);
          const z = body.skipMail ? {found: 0} : await pollZoho(env, true);
          r = {ok: true, web: w, zoho: z, found: (w.found || 0) + (z.found || 0)};
        } else r = await pollZoho(env, true);
        return json(r, r.ok ? 200 : 400, allow);
      } catch (e) { return json({ok: false, error: String(e && e.message || e)}, 500, allow); }
    }

    // Visitors tell us about an eiruv that is missing; kept for the admin and emailed
    if (action === 'eiruv-submit') {
      try { const r = await eiruvSubmit(env, body, req); return json(r, r.ok ? 200 : 400, allow); }
      catch (e) { return json({ok: false, error: 'Could not send right now. Please try again later.'}, 500, allow); }
    }

    // Visitors send Shabbos times or a missing shul; kept for the admin to check
    if (action === 'shul-suggest') {
      try { const r = await shulSuggest(env, body, req); return json(r, r.ok ? 200 : 400, allow); }
      catch (e) { return json({ok: false, error: 'Could not send right now. Please try again later.'}, 500, allow); }
    }

    if (action === 'anthropic') {
      // Zone builder only: admins and approved contractors
      const who = await callerInfo(env, authTok);
      if (!who.admin && !who.contractor) return json({error: 'Sign in as an admin or contractor first.'}, 403, allow);
      const req2 = {
        model: AI_MODELS.includes(body.model) ? body.model : AI_MODELS[0],
        max_tokens: Math.min(Number(body.max_tokens) || 1024, 4000),
        messages: Array.isArray(body.messages) ? body.messages : []
      };
      if (body.system) req2.system = body.system;
      const res = await fetch('https://api.anthropic.com/v1/messages',{
        method:'POST', headers:{'Content-Type':'application/json','x-api-key':env.ANTHROPIC_KEY,'anthropic-version':'2023-06-01'},
        body:JSON.stringify(req2)
      });
      return cors(await res.text(), res.status, allow);
    }

    if (action === 'kml-proxy') {
      // Fetch KML from Google My Maps — browser can't do this due to CORS.
      // Google often returns a KMZ (zip) even with forcekml=1, so unzip if needed.
      const who = await callerInfo(env, authTok);
      if (!who.admin && !who.contractor) return json({error: 'Sign in as an admin or contractor first.'}, 403, allow);
      const { mid } = body;
      if (!mid) return json({error:'mid required'},400,allow);
      try {
        const kml = await fetchKmlByMid(mid);
        return cors(JSON.stringify({kml}), 200, allow);
      } catch(e) {
        return json({error:e.message},502,allow);
      }
    }

    if (action === 'places-shuls') {
      // Shul landmarks: try Google Places, then Foursquare, else error (client falls back to OSM)
      const { lat, lng, radius } = body;
      if (!lat || !lng) return json({error:'lat/lng required'},400,allow);
      const rad = Math.min(radius||4000,10000);

      // Foursquare (set FSQ_KEY in worker env; category 4bf58dd8d48988d139941735 = Synagogue)
      if (env.FSQ_KEY) {
        try {
          const fUrl = `https://api.foursquare.com/v3/places/search?ll=${lat},${lng}&radius=${rad}&categories=4bf58dd8d48988d139941735&limit=50`;
          const fRes = await fetch(fUrl, {headers:{'Authorization': env.FSQ_KEY, 'Accept':'application/json'}});
          const fData = await fRes.json();
          const shuls = (fData.results||[]).map(p => ({
            id: 'fsq-'+p.fsq_id, name: p.name,
            lat: p.geocodes?.main?.latitude, lng: p.geocodes?.main?.longitude,
            address: (p.location&&p.location.formatted_address)||''
          })).filter(s => s.lat && s.lng);
          if (shuls.length) return cors(JSON.stringify({shuls, src:'foursquare'}), 200, allow);
        } catch(e) {}
      }

      return json({error:'no landmark source available'},502,allow);
    }

    if (action === 'brevo-send') {
      const who = await callerInfo(env, authTok);
      if (!who.email) return json({error: 'Sign in first.'}, 403, allow);
      const to = String(body.to || '').trim().toLowerCase();
      if (!to) return json({error: 'to required'}, 400, allow);
      // Visitors may only send mail to themselves (welcome, alert confirmation) or to the admin
      // (new contractor application). Admins and approved contractors send status alerts to subscribers.
      if (!who.admin && !who.contractor && to !== who.email && !ADMIN_NOTIFY.includes(to))
        return json({error: 'not allowed'}, 403, allow);
      const toName = esc(body.toName), eruvName = esc(body.eruvName), eruvCity = esc(body.eruvCity),
        status = String(body.status || ''), note = esc(body.note), timestamp = esc(body.timestamp);
      const donateUrl = /^https:\/\/[^\s"<>]+$/i.test(String(body.donateUrl || '')) ? esc(body.donateUrl) : '';
      const sl = {up:'✅ Up & Kosher',review:'⚠️ Under Review',down:'❌ Down'};
      const sc = {up:'#16a05a',review:'#d97706',down:'#d03030'};
      const db = donateUrl?`<p><a href="${donateUrl}" style="background:#c8923a;color:#fff;padding:8px 18px;border-radius:6px;text-decoration:none;font-weight:600">❤️ Support This Eiruv</a></p>`:'';
      const html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;background:#f4f6fb;margin:0"><div style="max-width:560px;margin:32px auto;background:#fff;border-radius:12px;overflow:hidden"><div style="background:linear-gradient(135deg,#0a1628,#1a3055);padding:28px 32px"><div style="color:#fff;font-size:22px;font-weight:700">MyEiruv</div><div style="color:rgba(255,255,255,.6);font-size:12px;letter-spacing:2px;text-transform:uppercase;margin-top:4px">Eiruv Status Alert</div></div><div style="padding:28px 32px"><h2 style="color:#0f1f38;margin:0 0 4px">${eruvName}</h2><p style="color:#6b7a99;font-size:14px;margin:0 0 20px">${eruvCity||''}</p><div style="background:#f4f6fb;border-radius:10px;padding:18px 20px;border-left:4px solid ${sc[status]||'#666'}"><div style="font-size:18px;font-weight:700;color:${sc[status]||'#666'}">${sl[status]||esc(status)}</div>${note?`<p style="color:#444;font-size:14px;margin:8px 0 0;white-space:pre-line">${note}</p>`:''}</div>${timestamp?`<p style="color:#a8b4cc;font-size:12px;margin-top:12px">Updated: ${timestamp}</p>`:''}${db}<div style="margin-top:24px;padding-top:18px;border-top:1px solid #e2e7f0"><a href="https://myeiruv.org" style="color:#2563b0;font-size:13px;text-decoration:none">View on MyEiruv →</a></div></div></div></body></html>`;
      const res = await fetch('https://api.brevo.com/v3/smtp/email',{
        method:'POST', headers:{'Content-Type':'application/json','api-key':env.BREVO_KEY},
        body:JSON.stringify({sender:{name:'MyEiruv',email:'noreply@myeiruv.org'},to:[{email:to,name:String(body.toName||to)}],subject:`${String(body.eruvName||'').slice(0,150)} — ${sl[status]||esc(status)}`,htmlContent:html})
      });
      return cors(await res.text(), res.status, allow);
    }

    if (action === 'user-message') {
      const who = await callerInfo(env, authTok);
      if (!who.email) return json({error: 'Sign in first.'}, 403, allow);
      const to = String(body.to || '').trim().toLowerCase();
      const cts = await approvedContractors(env);
      if (!cts.has(to) && !ADMIN_NOTIFY.includes(to)) return json({error: 'not allowed'}, 403, allow);
      const fromEmail = esc(who.email), fromName = esc(body.fromName || who.email), fromPhone = esc(body.fromPhone),
        eruvName = esc(body.eruvName), message = esc(body.message).replace(/\n/g, '<br>');
      const html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;background:#f4f6fb;margin:0">
<div style="max-width:560px;margin:32px auto;background:#fff;border-radius:12px;overflow:hidden">
<div style="background:linear-gradient(135deg,#0a1628,#1a3055);padding:24px 32px">
  <div style="color:#fff;font-size:20px;font-weight:700">MyEiruv</div>
  <div style="color:rgba(255,255,255,.6);font-size:12px;letter-spacing:2px;margin-top:4px">NEW MESSAGE FROM USER</div>
</div>
<div style="padding:28px 32px">
  <div style="background:#e8f4fd;border-radius:10px;padding:16px 20px;margin-bottom:20px;border-left:4px solid #2563b0">
    <div style="font-size:13px;font-weight:700;color:#1e3a5f;margin-bottom:10px;">👤 Sender Details</div>
    <div style="font-size:14px;color:#1e3a5f;margin-bottom:4px;"><strong>Name:</strong> ${fromName}</div>
    <div style="font-size:14px;color:#1e3a5f;margin-bottom:4px;"><strong>Email:</strong> <a href="mailto:${fromEmail}" style="color:#2563b0;">${fromEmail}</a></div>
    ${fromPhone ? `<div style="font-size:14px;color:#1e3a5f;"><strong>Phone:</strong> ${fromPhone}</div>` : ''}
  </div>
  <div style="font-size:13px;color:#6b7a99;margin-bottom:8px;">Re: <strong>${eruvName}</strong></div>
  <div style="background:#f4f6fb;border-radius:10px;padding:16px 20px;">
    <div style="font-size:13px;font-weight:700;color:#1e3a5f;margin-bottom:8px;">💬 Message</div>
    <div style="font-size:14px;color:#333;line-height:1.6;">${message}</div>
  </div>
  <div style="margin-top:20px;padding-top:16px;border-top:1px solid #e2e7f0">
    <a href="mailto:${fromEmail}?subject=Re: ${encodeURIComponent(String(body.eruvName || ''))}" style="display:inline-block;background:#1a3055;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none;font-size:13px;font-weight:600;">↩ Reply to ${fromName}</a>
  </div>
</div></div></body></html>`;
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method:'POST', headers:{'Content-Type':'application/json','api-key':env.BREVO_KEY},
        body:JSON.stringify({
          sender:{name:'MyEiruv',email:'noreply@myeiruv.org'},
          to:[{email:to}],
          replyTo:{email: who.email},
          subject:`New message from ${String(body.fromName || who.email).slice(0,80)} re: ${String(body.eruvName || '').slice(0,120)}`,
          htmlContent:html
        })
      });
      return cors(await res.text(), res.status, allow);
    }

    return json({error:'unknown action'},400,allow);
  },

  // Cloudflare only invokes `scheduled` when it is a method on the default
  // export. Route each cron expression to its job.
  // Incoming mail (Cloudflare Email Routing: status@in.myeiruv.org -> this worker)
  async email(message, env, ctx) {
    ctx.waitUntil(handleStatusEmail(message, env).catch(e => console.log('[email] failed:', e && e.message)));
  },

  async scheduled(event, env, ctx) {
    if (event.cron === ZOHO_CRON_FAST || event.cron === ZOHO_CRON_DAILY) {
      const t = new Date(event.scheduledTime || Date.now()), ny = nyHour(t), half = t.getUTCMinutes() % 30 < 15;
      // ChatGPT double-check, a few groups per run (free-plan request limit): Thursday 6-9pm and Friday 7am-noon
      // New York time, on the :00 and :30 runs. Those runs skip the status-page round so both fit in one run.
      const xThu = event.cron === ZOHO_CRON_FAST && t.getUTCDay() === 4 && ny >= 18 && ny <= 20 && half;
      const xFri = event.cron === ZOHO_CRON_FAST && t.getUTCDay() === 5 && ny >= 7 && ny <= 11 && half;
      if (xThu || xFri) ctx.waitUntil(fridayCrossCheck(env, false, xThu).catch(e => console.log('[cross-check] failed:', e && e.message)));
      else ctx.waitUntil(pollWebsites(env).catch(e => console.log('[web] poll failed:', e && e.message)));
      ctx.waitUntil(pollZoho(env, false).catch(e => console.log('[zoho] poll failed:', e && e.message)));
      // Friday about noon New York time: email the admin a list of eiruvin still not confirmed
      if (event.cron === ZOHO_CRON_FAST && t.getUTCDay() === 5 && t.getUTCMinutes() < 15 && nyHour(t) === 12)
        ctx.waitUntil(fridayReport(env, false).catch(e => console.log('[friday-report] failed:', e && e.message)));
      return;
    }
    if (event.cron === BOUNDARY_WATCH_CRON) {
      ctx.waitUntil(runBoundaryWatch(env));
    } else {
      // Free plan allows 5 schedules, so the ChatGPT double-check rides on the Friday-alerts schedule.
      // (The ChatGPT double-check now runs in batches on the 15-minute schedule above.)
      ctx.waitUntil(runFridayAlerts(event, env, ctx));
    }
  }
};

// Must match the boundary-watch entry in wrangler.toml
const BOUNDARY_WATCH_CRON = '0 22 * * THU';
// Zoho status-email checks (must match wrangler.toml): every 15 min Thu+Fri (UTC), once a day otherwise
const ZOHO_CRON_FAST = '*/15 * * * THU,FRI';
const ZOHO_CRON_DAILY = '30 * * * SUN,MON,TUE,WED,SAT';   // hourly, so every status page gets its turn

/* ── Who is calling ─────────────────────────────────────────────────────────
   Admins: these Google accounts, and only once Google has verified the address.
   Contractors: an approved entry in the contractors collection (written by admins only). */
const ADMIN_EMAILS = ['maprabinowitz@gmail.com', 'myeiruv@gmail.com'];
const ADMIN_NOTIFY = ['maprabinowitz@gmail.com', 'myeiruv@gmail.com', 'info@myeiruv.org'];
const AI_MODELS = ['claude-sonnet-4-6', 'claude-haiku-4-5-20251001'];
async function callerInfo(env, idToken) {
  const out = {email: '', verified: false, admin: false, contractor: false};
  if (!idToken || !env.FIREBASE_KEY) return out;
  try {
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_KEY}`, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({idToken})
    });
    const u = (((await r.json()).users || [])[0]) || {};
    out.email = String(u.email || '').toLowerCase();
    out.verified = !!u.emailVerified;
    out.admin = out.verified && ADMIN_EMAILS.includes(out.email);
    out.contractor = !!out.email && (await approvedContractors(env)).has(out.email);
  } catch (e) {}
  return out;
}
let _cts = {at: 0, set: new Set()};
async function approvedContractors(env) {
  if (Date.now() - _cts.at < 60e3) return _cts.set;
  try {
    const list = await fsListAll(env, 'contractors', '');
    _cts = {at: Date.now(), set: new Set(list.filter(c => c.status === 'approved').map(c => String(c.id || c.email || '').toLowerCase()))};
  } catch (e) {}
  return _cts.set;
}

function json(obj,status,origin){return cors(JSON.stringify(obj),status,origin);}
function cors(body,status,origin){
  return new Response(body,{status:status||200,headers:{
    'Content-Type':'application/json',
    'Access-Control-Allow-Origin':origin||'https://myeiruv.org',
    'Access-Control-Allow-Methods':'POST,OPTIONS',
    'Access-Control-Allow-Headers':'Content-Type,X-Action,Authorization',
    'Vary':'Origin'
  }});
}

/* ══════════════════════════════════════════════════════════════════════════
   KML / KMZ fetching + boundary fingerprinting
   ══════════════════════════════════════════════════════════════════════════ */

/** Fetch a Google My Maps export by map id, transparently unzipping KMZ. */
async function fetchKmlByMid(mid) {
  const url = `https://www.google.com/maps/d/kml?mid=${encodeURIComponent(mid)}&forcekml=1`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; MyEiruv/1.0)' } });
  if (!res.ok) throw new Error(`Google returned ${res.status}`);

  const buf = await res.arrayBuffer();
  const head = new Uint8Array(buf.slice(0, 4));

  // 'PK\x03\x04' = zip (KMZ). Otherwise assume plain text KML.
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
  const kml = isZip ? await unzipFirstKml(buf) : new TextDecoder().decode(buf);

  if (!kml.includes('<kml')) throw new Error('Not a valid KML response');
  return kml;
}

/** Minimal ZIP reader: pulls the first .kml entry out of a KMZ archive. */
async function unzipFirstKml(buf) {
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  let off = 0;

  while (off + 30 <= bytes.length) {
    if (view.getUint32(off, true) !== 0x04034b50) break;      // local file header sig
    const method   = view.getUint16(off + 8, true);
    const compSize = view.getUint32(off + 18, true);
    const nameLen  = view.getUint16(off + 26, true);
    const extraLen = view.getUint16(off + 28, true);
    const name     = new TextDecoder().decode(bytes.slice(off + 30, off + 30 + nameLen));
    const dataAt   = off + 30 + nameLen + extraLen;
    const data     = bytes.slice(dataAt, dataAt + compSize);

    if (name.toLowerCase().endsWith('.kml')) {
      if (method === 0) return new TextDecoder().decode(data);          // stored
      if (method === 8) {                                               // deflate
        const ds = new DecompressionStream('deflate-raw');
        const out = new Response(new Blob([data]).stream().pipeThrough(ds));
        return await out.text();
      }
      throw new Error(`Unsupported KMZ compression method ${method}`);
    }
    off = dataAt + compSize;
  }
  throw new Error('No .kml entry found inside KMZ');
}

/** Pull every coordinate pair out of a KML document. */
function kmlCoords(kml) {
  const pts = [];
  const re = /<coordinates>([\s\S]*?)<\/coordinates>/g;
  let m;
  while ((m = re.exec(kml)) !== null) {
    for (const tok of m[1].trim().split(/\s+/)) {
      const p = tok.split(',');
      if (p.length >= 2) {
        const lng = parseFloat(p[0]), lat = parseFloat(p[1]);
        if (!isNaN(lng) && !isNaN(lat)) pts.push([lng, lat]);
      }
    }
  }
  return pts;
}

/**
 * Boundary signature used to detect change.
 * Bounding box (4dp ≈ 11m) plus point count — both survive our stitching step,
 * so a signature taken from Google's raw KML is comparable to one taken from
 * the coordinates already stored in Firestore.
 */
function boundarySignature(pts) {
  if (!pts.length) return null;
  let minX = 180, minY = 90, maxX = -180, maxY = -90;
  for (const [x, y] of pts) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  const r = n => Math.round(n * 1e4) / 1e4;
  return { n: pts.length, bbox: [r(minX), r(minY), r(maxX), r(maxY)] };
}

/** True when two signatures differ enough to be worth a human look. */
function signatureChanged(a, b) {
  if (!a || !b) return false;
  for (let i = 0; i < 4; i++) {
    if (Math.abs(a.bbox[i] - b.bbox[i]) > 0.0002) return true;   // ~20m shift
  }
  const bigger = Math.max(a.n, b.n) || 1;
  return Math.abs(a.n - b.n) / bigger > 0.10;                    // >10% point change
}

/** Extract a Google My Maps id from any stored url field. */
function midFromUrl(url) {
  if (!url) return null;
  const m = String(url).match(/[?&]mid=([^&\s"'<>]+)/);
  return m ? m[1] : null;
}

// ── CRON: Friday eiruv status alerts ─────────────────────────────────────────
async function runFridayAlerts(event, env, ctx) {
  // Get current hour in ET (UTC-4 in summer, UTC-5 in winter)
  const now = new Date();
  const hour = now.getUTCHours() - 4; // rough EST
  
  // Load all active alerts from Firestore via REST API
  // Authenticate as the cron service account (Firebase Auth email/password)
  // Set CRON_EMAIL + CRON_PASS in worker env; the email must be listed in firestore.rules isAdmin()
  let idToken = '';
  try {
    const authRes = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${env.FIREBASE_KEY}`, {
      method: 'POST', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({email: env.CRON_EMAIL, password: env.CRON_PASS, returnSecureToken: true})
    });
    const authData = await authRes.json();
    idToken = authData.idToken || '';
  } catch(e) { console.log('[Cron] auth failed:', e.message); }
  const authHdr = idToken ? {Authorization: `Bearer ${idToken}`} : {};

  const fsUrl = `https://firestore.googleapis.com/v1/projects/myer-b23f6/databases/(default)/documents/alerts?pageSize=200&key=${env.FIREBASE_KEY}`;
  const alertsRes = await fetch(fsUrl, {headers: authHdr});
  const alertsData = await alertsRes.json();
  const alerts = (alertsData.documents||[]).map(d => {
    const f = d.fields||{};
    return {
      userEmail: f.userEmail?.stringValue,
      userName: f.userName?.stringValue||'',
      userPhone: f.userPhone?.stringValue||'',
      eruvName: f.eruvName?.stringValue||f.eruv?.stringValue||'',
      city: f.city?.stringValue||'',
      fridayTime: f.fridayTime?.stringValue||'09:00',
      viaEmail: f.viaEmail?.booleanValue!==false,
      viaSms: f.viaSms?.booleanValue===true,
      active: f.active?.booleanValue!==false,
    };
  }).filter(a => a.active && a.userEmail);

  // Load ALL zones (paged) and work out the status a person should see
  const zones = {};
  for (const z of await fsListAll(env, 'zones', idToken)) {
    if (z._deleted) continue;
    zones[z.id] = {
      name: z.name || z.id, note: z.note || '', city: z.city || '',
      status: shownStatus(z), statusUrl: z.statusUrl || '', hotline: z.hotline || ''
    };
  }

  // Send to alerts where fridayTime matches current hour
  const currentHour = String(hour).padStart(2,'0')+':00';
  const toSend = alerts.filter(a => a.fridayTime === currentHour || (!a.fridayTime && currentHour === '09:00'));
  
  for (const alert of toSend) {
    const zone = Object.values(zones).find(z => z.name === alert.eruvName);
    if (!zone) continue;
    const sl = {up:'✅ Up & Kosher',review:'⚠️ Under Review',down:'❌ Down',stale:'⏳ Not confirmed this week',ext:'ℹ️ Check with the eiruv',pending:'⏳ Not updated yet'};
    const sc = {up:'#16a05a',review:'#d97706',down:'#d03030',stale:'#5a6474',ext:'#3c5384',pending:'#5a6474'};
    const where = [zone.statusUrl ? `<a href="${zone.statusUrl.startsWith('http')?zone.statusUrl:'https://'+zone.statusUrl}" style="color:#2563b0">${zone.statusUrl.replace(/^https?:\/\/(www\.)?/,'').replace(/\/$/,'')}</a>` : '', zone.hotline ? `☎ ${zone.hotline}` : ''].filter(Boolean).join(' · ');
    const extra = zone.status==='pending'
      ? `<p style="margin:8px 0 0;color:#444;font-size:14px">This week\u2019s status hasn\u2019t been posted yet. Check again before Shabbos${where?': '+where:'.'}</p>`
      : (zone.status==='ext'||zone.status==='stale')
      ? `<p style="margin:8px 0 0;color:#444;font-size:14px">MyEiruv has no confirmation for this eiruv this week. Check with the eiruv before Shabbos${where?': '+where:'.'}</p>` : '';
    if (alert.viaEmail && alert.userEmail) {
      await fetch('https://api.brevo.com/v3/smtp/email', {
        method:'POST', headers:{'Content-Type':'application/json','api-key':env.BREVO_KEY},
        body: JSON.stringify({
          sender:{name:'MyEiruv',email:'noreply@myeiruv.org'},
          to:[{email:alert.userEmail,name:alert.userName||alert.userEmail}],
          subject:`${alert.eruvName} — Shabbos Status Update`,
          htmlContent:`<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto"><div style="background:linear-gradient(135deg,#0a1628,#1a3055);padding:24px 32px"><h1 style="color:#fff;margin:0;font-size:20px">MyEiruv</h1><p style="color:rgba(255,255,255,.6);margin:4px 0 0;font-size:12px;letter-spacing:2px">SHABBOS STATUS UPDATE</p></div><div style="padding:28px 32px"><h2 style="margin:0 0 4px;color:#0f1f38">${alert.eruvName}</h2><p style="color:#6b7a99;margin:0 0 16px">${alert.city}</p><div style="border-left:4px solid ${sc[zone.status]||'#666'};padding:12px 16px;background:#f4f6fb;border-radius:0 8px 8px 0"><p style="margin:0;font-size:18px;font-weight:700;color:${sc[zone.status]||'#666'}">${sl[zone.status]||zone.status}</p>${zone.note?`<p style="margin:8px 0 0;color:#444;font-size:14px">${zone.note}</p>`:''}${extra}</div><p style="margin-top:16px"><a href="https://myeiruv.org" style="color:#2563b0">View on MyEiruv →</a></p><p style="font-size:11px;color:#999">Reply STOP to unsubscribe from Friday reminders.</p></div></div>`
        })
      });
    }
  }
  console.log(`[Cron] Sent ${toSend.length} Friday alerts for hour ${currentHour}`);
}


// ── CRON: weekly boundary watch — flags Google My Maps changes for review ────
async function runBoundaryWatch(env) {
  const zonesUrl = `https://firestore.googleapis.com/v1/projects/myer-b23f6/databases/(default)/documents/zones?pageSize=200&key=${env.FIREBASE_KEY}`;
  const res = await fetch(zonesUrl);                 // zones are public-read
  if (!res.ok) { console.log('[Watch] zones fetch failed', res.status); return; }
  const data = await res.json();

  const changes = [], errors = [];

  for (const doc of (data.documents || [])) {
    const f  = doc.fields || {};
    const id = doc.name.split('/').pop();
    const name = f.name?.stringValue || id;

    const mid = midFromUrl(f.embedUrl?.stringValue) || midFromUrl(f.mapsUrl?.stringValue);
    if (!mid) continue;                               // nothing to watch

    // Signature of what the site is currently showing
    const stored = (f.coords?.arrayValue?.values || []).map(v => {
      const mv = v.mapValue?.fields || {};
      return [Number(mv.g?.doubleValue ?? mv.g?.integerValue),
              Number(mv.a?.doubleValue ?? mv.a?.integerValue)];
    }).filter(p => !isNaN(p[0]) && !isNaN(p[1]));
    if (stored.length < 3) continue;                  // embed-only zone, nothing to compare

    try {
      const live = boundarySignature(kmlCoords(await fetchKmlByMid(mid)));
      const mine = boundarySignature(stored);
      if (signatureChanged(live, mine)) {
        changes.push({ name, id, mid, mine, live });
        console.log(`[Watch] CHANGED ${name}: ${mine.n} -> ${live.n} pts`);
      }
    } catch (e) {
      errors.push(`${name}: ${e.message}`);
    }
  }

  if (!changes.length && !errors.length) { console.log('[Watch] all boundaries unchanged'); return; }

  // Flag for human review — never auto-updates a halachic boundary
  const rows = changes.map(c => `
    <tr>
      <td style="padding:8px 12px;border-bottom:1px solid #e2e7f0"><strong>${c.name}</strong></td>
      <td style="padding:8px 12px;border-bottom:1px solid #e2e7f0">${c.mine.n} → ${c.live.n} points</td>
      <td style="padding:8px 12px;border-bottom:1px solid #e2e7f0">
        <a href="https://www.google.com/maps/d/viewer?mid=${c.mid}">View source map</a>
      </td>
    </tr>`).join('');

  const errHtml = errors.length
    ? `<p style="color:#9a6b1f;font-size:13px">Could not check: ${errors.join('; ')}</p>` : '';

  const html = `<div style="font-family:Arial,sans-serif;max-width:640px;margin:0 auto">
    <div style="background:linear-gradient(135deg,#0a1628,#1a3055);padding:24px 32px">
      <h1 style="color:#fff;margin:0;font-size:20px">MyEiruv</h1>
      <p style="color:rgba(255,255,255,.6);margin:4px 0 0;font-size:12px;letter-spacing:2px">BOUNDARY CHANGE DETECTED</p>
    </div>
    <div style="padding:24px 32px">
      ${changes.length ? `<p>The source map${changes.length > 1 ? 's' : ''} for the following eiruv${changes.length > 1 ? 'in have' : ' has'} changed since it was imported:</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px">${rows}</table>
      <p style="margin-top:20px;font-size:14px">Nothing was changed on the site. Review the source map, then re-import from
      <a href="https://myeiruv.org">myeiruv.org</a> if the update should go live.</p>` : '<p>No boundary changes detected.</p>'}
      ${errHtml}
    </div>
  </div>`;

  await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'api-key': env.BREVO_KEY },
    body: JSON.stringify({
      sender: { name: 'MyEiruv', email: 'noreply@myeiruv.org' },
      to: [{ email: env.ADMIN_EMAIL || 'myeiruv@gmail.com' }],
      subject: changes.length
        ? `⚠️ ${changes.length} eiruv boundar${changes.length > 1 ? 'ies' : 'y'} changed — review needed`
        : 'MyEiruv boundary watch — check errors',
      htmlContent: html
    })
  });
  console.log(`[Watch] flagged ${changes.length} change(s), ${errors.length} error(s)`);
}


/* ══════════════════════════════════════════════════════════════════════════
   Shared: the status to SHOW (must match stOf() in index.html)
   ══════════════════════════════════════════════════════════════════════════ */
const STATUS_FRESH_DAYS = 7;

/* ══════════════════════════════════════════════════════════════════════════
   Friday second check (ChatGPT via OPENAI_KEY). Twice on Friday morning it
   rereads each group's newest status page / email and compares with the map.
   It never changes the map; it only flags disagreements for the admin.
   ══════════════════════════════════════════════════════════════════════════ */
const THURSDAY_CHECK_HOURS = [23];   // 6pm ET (winter): early read; posts not up yet are not flagged
const FRIDAY_CHECK_HOURS = [13, 16];   // UTC hours of the Friday-alerts schedule: 8am + 11am ET (winter)
async function openaiRead(env, zones, text, label) {
  const list = zones.map(z => `${z.id} | ${z.name}`).join('\n');
  const prompt = `You double-check eiruv status for MyEiruv. Today is ${new Date().toUTCString()}.
For each eiruv below, say whether the message says it is UP (kosher, may carry) or DOWN (not kosher / do not carry) for THIS coming Shabbos.${await parshaLine()}
- "eruv checked for <parsha>" with a check mark (✅) means UP for that parsha's Shabbos.
- "[picture ... (status picture: the eiruv is UP)]" means the page shows an UP picture; read it with any date near it.
- If the message gives one status for the whole eiruv with no exceptions, apply it to every section.
- A section named as an exception gets its own status.
- If the message is for a past week, unrelated, or unclear for a section: "unclear". Never guess.
Eiruvin (id | name):
${list}

Source: ${label}
Message:
<<<
${String(text).slice(0, 12000)}
>>>
Reply with JSON only: {"summary":"one sentence","items":[{"zone_id":"...","status":"up|down|unclear","note":""}]}`;
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST', headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.OPENAI_KEY},
    body: JSON.stringify({model: env.OPENAI_MODEL || 'gpt-4.1-mini', temperature: 0, response_format: {type: 'json_object'},
      messages: [{role: 'user', content: prompt}]})
  });
  const d = await r.json();
  if (!r.ok || d.error) throw new Error('ChatGPT: ' + ((d.error && d.error.message) || r.status));
  return JSON.parse(d.choices[0].message.content);
}
// Free-plan limit (50 outside requests per run): each run checks a few groups. `start` says where to begin;
// scheduled runs keep their place in config/fridayCheck and go on every 30 minutes through the morning.
const CROSSCHECK_GROUPS_PER_RUN = 4;
async function fridayCrossCheck(env, manual, thursday, start) {
  if (!env.OPENAI_KEY) return {ok: false, error: 'OPENAI_KEY is not set in the worker.'};
  const token = await cronToken(env);
  if (!token) return {ok: false, error: 'The site could not sign in to its database: ' + _cronWhy};
  const zones = (await fsListAll(env, 'zones', token)).filter(z => !z._deleted);
  const inbox = await fsListAll(env, 'statusInbox', token);
  const weekAgo = Date.now() - 7 * 864e5;
  const groupsAll = {};
  zones.forEach(z => {
    if (!z.statusUrl && !z.statusEmailFrom) return;
    const g = z.group || z.name; (groupsAll[g] = groupsAll[g] || []).push(z);
  });
  const mem = (await fsGet(env, 'config/fridayCheck', token)) || {};
  const today = new Date().toISOString().slice(0, 10);
  const seen = mem.date === today ? (mem.sigs || {}) : {};
  const names = Object.keys(groupsAll).sort();
  let from = Number.isFinite(start) ? start : (mem.date === today ? (mem.next || 0) : 0);
  if (from >= names.length) { if (!Number.isFinite(start)) return {ok: true, groups: names.length, start: from, checkedGroups: 0, checked: 0, flags: 0, errors: [], done: true}; from = 0; }
  const groups = {};
  names.slice(from, from + CROSSCHECK_GROUPS_PER_RUN).forEach(g => { groups[g] = groupsAll[g]; });
  const flags = [], errors = [];
  let checked = 0;
  for (const [g, zs] of Object.entries(groups)) {
    // Evidence: the live status page if there is one, else this week's newest email for the group.
    let text = '', label = '';
    const url = (zs.find(z => z.statusUrl) || {}).statusUrl;
    if (url) {
      try { const pg = await fetchStatusPage(url); if (!pg.thin) { text = pg.text; label = 'status website ' + pg.host; } }
      catch (e) { errors.push(g + ': ' + (e && e.message)); }
    }
    if (!text) {
      const ids = new Set(zs.map(z => z.id));
      const mail = inbox.filter(m => m.kind !== 'crosscheck' && !String(m.from || '').startsWith('web@') && Date.parse(m.receivedAt) > weekAgo &&
          (m.proposals || []).some(p => ids.has(p.zoneId)))
        .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt))[0];
      if (mail) { text = mail.text || ''; label = 'email from ' + mail.from + ' (' + String(mail.receivedAt).slice(0, 10) + ')'; }
    }
    let proposals = [], summary = '', problem = '';
    if (!text) {
      if (thursday) continue;   // many eruvin only post on Friday
      problem = 'No status post or email found this week.';
      proposals = zs.map(z => ({zoneId: z.id, zoneName: z.name, status: 'unclear', note: 'map shows: ' + shownStatus(z)}));
    } else {
      let ai;
      try { ai = await openaiRead(env, zs, text, label); checked++; }
      catch (e) { errors.push(g + ': ' + (e && e.message)); continue; }
      summary = String(ai.summary || '').slice(0, 400);
      const items = ai.items || [];
      const bad = [];
      proposals = zs.map(z => {
        const it = items.find(x => x.zone_id === z.id) || {};
        const st = ['up', 'down'].includes(it.status) ? it.status : 'unclear';
        const shown = shownStatus(z);
        if (st !== 'unclear' && shown !== st) bad.push(z.name + ': map ' + shown + ', ChatGPT ' + st);
        return {zoneId: z.id, zoneName: z.name, status: st, note: (String(it.note || '').slice(0, 160) + (st !== shown ? ' (map shows ' + shown + ')' : '')).trim()};
      });
      // Map shows no current status (check-with / not confirmed) but the source is clear: just fill it in.
      let filled = 0;
      for (const p of proposals) {
        const z = zs.find(x => x.id === p.zoneId), shown = shownStatus(z);
        if (p.status !== 'unclear' && shown !== 'up' && shown !== 'down' && z.statusManual !== true) {
          if (await fsPatch(env, 'zones/' + z.id, {status: p.status, note: p.note.replace(/ \(map shows [a-z]+\)$/, ''),
              statusAt: new Date().toISOString(), statusSource: 'email', checkedBy: (thursday ? 'Thursday' : 'Friday') + ' check of ' + (label || 'source')}, token)) {
            filled++; p.applied = true;
            const k = bad.findIndex(b => b.startsWith(z.name + ':')); if (k >= 0) bad.splice(k, 1);
          }
        }
      }
      if (bad.length) problem = 'ChatGPT reads it differently: ' + bad.slice(0, 6).join('; ') + (bad.length > 6 ? '…' : '');
      if (filled) summary = filled + ' filled in on the map. ' + summary;
    }
    if (!problem) continue;
    const sig = await sha(problem + JSON.stringify(proposals.map(p => p.status)));
    if (seen[g] === sig && !manual) continue;   // second run: same flag already raised today
    seen[g] = sig;
    flags.push({g, problem});
    await fsCreate(env, 'statusInbox', {
      kind: 'crosscheck', from: 'friday-check@myeiruv.org', fromName: (thursday ? 'Thursday' : 'Friday') + ' check (ChatGPT)',
      subject: (thursday ? 'Thursday' : 'Friday') + ' check: ' + g, emailDate: new Date().toUTCString(), receivedAt: new Date().toISOString(),
      text: (label ? 'Source: ' + label + '\n\n' : '') + text.slice(0, 20000), group: g,
      summary: problem + (summary ? ' — ' + summary : ''), proposals, state: 'pending'
    }, token);
  }
  const next = from + Object.keys(groups).length, done = next >= names.length;
  // Flags from earlier batches of today's pass, so the one email at the end lists them all
  const dayFlags = (mem.date === today && Array.isArray(mem.flags) ? mem.flags : []).concat(flags).slice(-40);
  await fsPatch(env, 'config/fridayCheck', {date: today, sigs: seen, next, flags: done ? [] : dayFlags}, token);
  await fsPatch(env, 'config/zohoStatus', {fridayLast: new Date().toISOString(), fridayGroups: names.length, fridayFlags: dayFlags.length, fridayErrors: errors.join('\n').slice(0, 600)}, token);
  if (done && dayFlags.length && env.BREVO_KEY && !manual) {
    flags.length = 0; dayFlags.forEach(f => flags.push(f));
    await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST', headers: {'Content-Type': 'application/json', 'api-key': env.BREVO_KEY},
      body: JSON.stringify({
        sender: {name: 'MyEiruv', email: 'noreply@myeiruv.org'},
        to: [{email: env.ADMIN_EMAIL || 'myeiruv@gmail.com'}],
        subject: `Friday check: ${flags.length} eiruv group(s) need a look`,
        htmlContent: `<div style="font-family:Arial,sans-serif;max-width:560px"><p>The Friday second check found:</p><ul>${flags.map(f => '<li><b>' + esc(f.g) + '</b>: ' + esc(f.problem) + '</li>').join('')}</ul><p><a href="https://myeiruv.org">Open MyEiruv → Admin → This week</a></p></div>`
      })
    }).catch(() => {});
  }
  return {ok: true, groups: names.length, start: from, checkedGroups: Object.keys(groups).length, checked, flags: flags.length, errors, done};
}
function shownStatus(z) {
  if (z.status === 'down') return 'down';
  const t = z.statusAt ? Date.parse(z.statusAt) : NaN;
  const fresh = !isNaN(t) && Date.now() - t <= STATUS_FRESH_DAYS * 864e5;
  if (z.status === 'up' && fresh) return 'up';
  // Updated last week but nothing yet this week
  if (!isNaN(t) && !fresh && Date.now() - t <= 2 * STATUS_FRESH_DAYS * 864e5 && z.status !== 'review') return 'pending';
  if (z.statusMode === 'tracked') return z.status === 'review' ? 'review' : 'stale';
  return 'ext';
}

/* ══════════════════════════════════════════════════════════════════════════
   Firestore REST helpers (signed in as the cron admin account)
   ══════════════════════════════════════════════════════════════════════════ */
const FS_BASE = 'https://firestore.googleapis.com/v1/projects/myer-b23f6/databases/(default)/documents';
let _cronWhy = '';
async function cronToken(env) {
  _cronWhy = '';
  if (!env.FIREBASE_KEY) { _cronWhy = 'FIREBASE_KEY is not set in the worker.'; return ''; }
  if (!env.CRON_EMAIL || !env.CRON_PASS) { _cronWhy = 'CRON_EMAIL and/or CRON_PASS are not set in the worker (Cloudflare \u2192 myeiruv-api \u2192 Settings \u2192 Variables and Secrets).'; return ''; }
  try {
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${env.FIREBASE_KEY}`, {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({email: env.CRON_EMAIL, password: env.CRON_PASS, returnSecureToken: true})
    });
    const d = await r.json();
    if (d.idToken) return d.idToken;
    const code = ((d.error && d.error.message) || 'unknown').split(' ')[0];
    _cronWhy = ({
      EMAIL_NOT_FOUND: 'The background account (CRON_EMAIL) does not exist in Firebase \u2192 Authentication \u2192 Users.',
      INVALID_PASSWORD: 'CRON_PASS does not match the background account\u2019s password in Firebase.',
      INVALID_LOGIN_CREDENTIALS: 'The background account does not exist in Firebase, or CRON_PASS is wrong.',
      OPERATION_NOT_ALLOWED: 'Email/Password sign-in is turned off in Firebase \u2192 Authentication \u2192 Sign-in method.',
      PASSWORD_LOGIN_DISABLED: 'Email/Password sign-in is turned off in Firebase \u2192 Authentication \u2192 Sign-in method.',
      USER_DISABLED: 'The background account is disabled in Firebase \u2192 Authentication \u2192 Users.',
      INVALID_EMAIL: 'CRON_EMAIL is not a valid email address.'
    })[code] || ('Firebase refused the background sign-in: ' + code);
    return '';
  } catch (e) { _cronWhy = 'Could not reach Firebase sign-in.'; return ''; }
}
function toFs(v) {
  if (v === null || v === undefined) return {nullValue: null};
  if (typeof v === 'boolean') return {booleanValue: v};
  if (typeof v === 'number') return Number.isInteger(v) ? {integerValue: String(v)} : {doubleValue: v};
  if (Array.isArray(v)) return {arrayValue: {values: v.map(toFs)}};
  if (typeof v === 'object') return {mapValue: {fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toFs(x)]))}};
  return {stringValue: String(v)};
}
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
async function fsListAll(env, col, token) {
  const out = []; let page = '';
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${FS_BASE}/${col}?pageSize=300${page ? '&pageToken=' + encodeURIComponent(page) : ''}&key=${env.FIREBASE_KEY}`,
      {headers: token ? {Authorization: `Bearer ${token}`} : {}});
    const d = await r.json();
    (d.documents || []).forEach(doc => {
      const o = {id: doc.name.split('/').pop()};
      for (const [k, v] of Object.entries(doc.fields || {})) if (k !== 'coords' && k !== 'exclusions') o[k] = fromFs(v);
      out.push(o);
    });
    if (!d.nextPageToken) break; page = d.nextPageToken;
  }
  return out;
}
async function fsCreate(env, col, data, token) {
  const r = await fetch(`${FS_BASE}/${col}?key=${env.FIREBASE_KEY}`, {
    method: 'POST', headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
    body: JSON.stringify({fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toFs(v)]))})
  });
  return r.ok;
}
async function fsPatch(env, path, data, token) {
  const mask = Object.keys(data).map(k => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
  const r = await fetch(`${FS_BASE}/${path}?${mask}&key=${env.FIREBASE_KEY}`, {
    method: 'PATCH', headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
    body: JSON.stringify({fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toFs(v)]))})
  });
  return r.ok;
}

/* ══════════════════════════════════════════════════════════════════════════
   Minimal MIME reading (no dependencies): subject, from, date, plain text
   ══════════════════════════════════════════════════════════════════════════ */
function decodeWords(s) {   // =?utf-8?B?...?= / =?utf-8?Q?...?= in headers
  return String(s || '').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (m, cs, enc, txt) => {
    try {
      const bytes = enc.toUpperCase() === 'B'
        ? Uint8Array.from(atob(txt), c => c.charCodeAt(0))
        : qpBytes(txt.replace(/_/g, ' '));
      return new TextDecoder(cs.toLowerCase()).decode(bytes);
    } catch (e) { return txt; }
  });
}
function qpBytes(s) {
  s = s.replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(s.substr(i + 1, 2))) { out.push(parseInt(s.substr(i + 1, 2), 16)); i += 2; }
    else out.push(s.charCodeAt(i) & 255);
  }
  return new Uint8Array(out);
}
function splitHead(part) {
  const i = part.search(/\r?\n\r?\n/);
  const head = i < 0 ? part : part.slice(0, i), body = i < 0 ? '' : part.slice(i).replace(/^\r?\n\r?\n/, '');
  const hdr = {};
  head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/).forEach(l => {
    const j = l.indexOf(':'); if (j > 0) hdr[l.slice(0, j).trim().toLowerCase()] = l.slice(j + 1).trim();
  });
  return {hdr, body};
}
function decodeBody(body, hdr) {
  const enc = (hdr['content-transfer-encoding'] || '').toLowerCase();
  const cs = ((hdr['content-type'] || '').match(/charset="?([^";]+)/i) || [])[1] || 'utf-8';
  let bytes;
  try {
    if (enc === 'base64') bytes = Uint8Array.from(atob(body.replace(/\s+/g, '')), c => c.charCodeAt(0));
    else if (enc === 'quoted-printable') bytes = qpBytes(body);
    else bytes = Uint8Array.from(body, c => c.charCodeAt(0) & 255);
    return new TextDecoder(cs.toLowerCase()).decode(bytes);
  } catch (e) { return body; }
}
/* Some eiruv sites show their status only as a picture (e.g. Five Towns: btn-eruvup.png).
   Turn each picture into words from its alt text and file name so the reader can see it. */
function imgWords(tag) {
  const at = n => ((tag.match(new RegExp('\\b' + n + '\\s*=\\s*["\']([^"\']*)["\']', 'i')) || [])[1] || '');
  const src = at('src'), alt = at('alt') || at('title');
  const file = decodeURIComponent(src.split(/[?#]/)[0].split('/').pop() || '').replace(/\.(png|jpe?g|gif|svg|webp)$/i, '');
  const words = file.replace(/[-_.]+/g, ' ').trim();
  let hint = '';
  if (/(e(i)?ruv|status|btn)[\s]*(is[\s]*)?(up|open|kosher|ok)\b/i.test(words + ' ' + alt.replace(/[-_]+/g, ' '))) hint = ' (status picture: the eiruv is UP)';
  else if (/(e(i)?ruv|status|btn)[\s]*(is[\s]*)?(down|closed|pasul|out)\b/i.test(words + ' ' + alt.replace(/[-_]+/g, ' '))) hint = ' (status picture: the eiruv is DOWN)';
  if (!alt && !hint) return ' ';
  return ` [picture${alt ? ': ' + alt : ''}${hint}] `;
}
function htmlToText(h) {
  return h.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<img\b[^>]*>/gi, imgWords).replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
}
function bestText(part) {   // walk multiparts; prefer text/plain, else text/html
  const {hdr, body} = splitHead(part);
  const ct = (hdr['content-type'] || 'text/plain').toLowerCase();
  if (ct.startsWith('multipart/')) {
    const b = (hdr['content-type'].match(/boundary="?([^";]+)"?/i) || [])[1];
    if (!b) return {plain: '', html: ''};
    const res = {plain: '', html: ''};
    body.split('--' + b).slice(1).forEach(p => {
      if (p.startsWith('--')) return;
      const r = bestText(p.replace(/^\r?\n/, ''));
      if (!res.plain && r.plain) res.plain = r.plain;
      if (!res.html && r.html) res.html = r.html;
    });
    return res;
  }
  if (ct.startsWith('text/plain')) return {plain: decodeBody(body, hdr), html: ''};
  if (ct.startsWith('text/html')) return {plain: '', html: decodeBody(body, hdr)};
  return {plain: '', html: ''};
}
function parseEmail(raw) {
  const {hdr} = splitHead(raw);
  const t = bestText(raw);
  const text = (t.plain && t.plain.trim().length > 40 ? t.plain : htmlToText(t.html || t.plain || '')).trim();
  const fromHdr = decodeWords(hdr.from || '');
  const addr = ((fromHdr.match(/<([^>]+)>/) || [])[1] || fromHdr).trim().toLowerCase();
  return {subject: decodeWords(hdr.subject || ''), from: addr, fromName: fromHdr, date: hdr.date || '', text};
}
function senderMatches(addr, rule) {
  rule = String(rule || '').trim().toLowerCase();
  if (!rule || !addr) return false;
  if (rule.includes('@') && !rule.startsWith('@')) return addr === rule;
  const dom = rule.replace(/^@/, '');
  return addr.endsWith('@' + dom) || addr.endsWith('.' + dom);
}

/* ══════════════════════════════════════════════════════════════════════════
   Status emails: read, match to a group, let Claude propose statuses,
   store in the Status inbox, apply automatically only when allowed and clear.
   ══════════════════════════════════════════════════════════════════════════ */
async function handleStatusEmail(message, env) {
  const raw = await new Response(message.raw).text();
  const mail = parseEmail(raw.length > 3e6 ? raw.slice(0, 3e6) : raw);
  if (!mail.from) mail.from = String(message.from || '').toLowerCase();
  const token = await cronToken(env);
  if (!token) { console.log('[email] no cron token'); return; }
  const zones = (await fsListAll(env, 'zones', token)).filter(z => !z._deleted);
  await processStatusMail(env, mail, zones, token);
}

// Free reader (no AI): looks for plain "eruv is up / down" wording.
// Only gives a whole-group answer; anything mixed or unclear stays "unclear".
function keywordRead(mail, matched) {
  const t = (' ' + (mail.subject || '') + ' . ' + (mail.text || '').slice(0, 8000) + ' ')
    .toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, ' ');
  const E = '(?:eiruv|eruv|eruvin|eiruvin|עירוב)';
  const down = new RegExp(E + "[^.!\n]{0,40}\\b(?:is |are )?(?:down|not up|not kosher|pasul|possul|not in order|not to be relied|cannot be (?:used|relied))\\b|(?:do not|don't|may not|cannot) carry|\\bno eiruv\\b|\\bno eruv\\b|עירוב (?:פסול|אינו כשר)").test(t);
  const checkedOk = new RegExp(E + "[^.!\n]{0,15}\\bchecked\\b[^.!\n]{0,40}[\u2705\u2714\u2611]").test(t)
    && !/\b(?:being|will be|to be|not yet|not) checked\b/.test(t);   // e.g. Crown Heights: "eruv checked for Vayechi ✅"
  const up = checkedOk || new RegExp(E + "[^.!\n]{0,40}\\b(?:is |are )?(?:up|kosher|in order|operational|good)\\b|עירוב כשר").test(t);
  const except = /\b(?:except|excluding|other than|with the exception|but not|is down in|section[s]? \d+[^.]{0,30}down)\b/.test(t);
  let st = 'unclear', summary;
  if (up && !down && !except) { st = 'up'; summary = 'Reads as UP for the whole eiruv (simple word check, no AI). Please confirm.'; }
  else if (down && !up) { st = 'down'; summary = 'Reads as DOWN (simple word check, no AI). Please confirm and check which sections.'; }
  else summary = 'Mixed or unclear wording (simple word check, no AI). Open the text below and set by hand.';
  return {keyword: true, is_status_email: true, summary,
    items: matched.map(z => ({zone_id: z.id, status: st, note: ''}))};
}

async function processStatusMail(env, mail, zones, token, only) {
  const now = new Date().toISOString();
  const matched = only || zones.filter(z => senderMatches(mail.from, z.statusEmailFrom));
  if (only && !matched.length) return null;
  const groups = [...new Set(matched.map(z => z.group || z.name))];
  const doc = {
    from: mail.from, fromName: mail.fromName, subject: mail.subject, emailDate: mail.date,
    receivedAt: mail.receivedAt || now, text: mail.text.slice(0, 20000), group: groups.join(', '),
    zohoId: mail.zohoId || '',
    summary: '', proposals: [], state: 'pending'
  };

  if (!matched.length) {
    doc.summary = 'From a sender that is not linked to any group. If this eiruv sends weekly status emails, add this sender to its group in Admin → Groups & status.';
  } else {
    const list = matched.map(z => `${z.id} | ${z.name}${z.group ? ' (group: ' + z.group + ')' : ''}`).join('\n');
    const prompt = `You read eiruv status messages (emails or status web pages) for MyEiruv. Today is ${new Date().toUTCString()}. Decide, for each eiruv listed below, whether this message says it is UP (kosher, may carry) or DOWN (not kosher, may not carry) for this coming Shabbos.${await parshaLine()} If the status shown is clearly for a past week, use "unclear".

Rules:
- "up" only if the email clearly says that eiruv/section (or the whole eiruv system it belongs to) is up/kosher for this Shabbos.
- Many eiruvin write "eruv checked for <parsha>" with a check mark (✅). That means UP for the Shabbos of that parsha: use "up" if it is this coming Shabbos's parsha (or the Shabbos that just started), otherwise "unclear".
- A status shown only as a picture appears as "[picture ... (status picture: the eiruv is UP)]": treat it like the same words, together with any date shown near it.
- "down" if the email clearly says it is down, not kosher, or must not be relied on.
- If the email gives one status for the whole eiruv and lists no exceptions, apply it to every listed section.
- If a section is named as an exception, give it its own status.
- If the email does not cover a section, or is unclear, or is about something else (fundraising, events), use "unclear". Never guess.
- Put any condition or exception for that section in "note" (short).

Eiruvin (id | name):
${list}

Email subject: ${mail.subject}
Email from: ${mail.fromName}
Email date: ${mail.date}
Email text:
"""
${mail.text.slice(0, 12000)}
"""

Reply with JSON only, no other text:
{"is_status_email": true|false, "summary": "one or two plain sentences", "items": [{"zone_id": "...", "status": "up|down|unclear", "note": ""}]}`;
    let ai = null;
    if (mail.directStatus) {   // a status service that answers in data (eruvstat.us): no reading needed
      const ds = mail.directStatus;
      ai = {summary: ds.summary, is_status_email: true, items: matched.map(z => ({zone_id: z.id, status: ds.status, note: ds.note || ''}))};
    }
    if (!ai && env.ANTHROPIC_KEY) try {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {'Content-Type': 'application/json', 'x-api-key': env.ANTHROPIC_KEY, 'anthropic-version': '2023-06-01'},
        body: JSON.stringify({model: 'claude-sonnet-4-6', max_tokens: 2000, messages: [{role: 'user', content: prompt}]})
      });
      const d = await r.json();
      const txt = (d.content || []).map(c => c.text || '').join('');
      if (d.error) throw new Error(d.error.message || d.error.type);
      ai = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
    } catch (e) { console.log('[email] AI read failed:', e && e.message); }
    if (!ai && env.OPENAI_KEY) try {   // ChatGPT: main reader while there are no Claude credits
      const r = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST', headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.OPENAI_KEY},
        body: JSON.stringify({model: env.OPENAI_MODEL || 'gpt-4.1-mini', temperature: 0, response_format: {type: 'json_object'},
          messages: [{role: 'user', content: prompt}]})
      });
      const d = await r.json();
      if (!r.ok || d.error) throw new Error((d.error && d.error.message) || r.status);
      ai = JSON.parse(d.choices[0].message.content);
    } catch (e) { console.log('[email] ChatGPT read failed:', e && e.message); }
    if (!ai && env.AI) try {   // Cloudflare Workers AI: free daily allowance
      const r = await env.AI.run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
        messages: [{role: 'user', content: prompt}], max_tokens: 1500, temperature: 0
      });
      const txt = typeof r.response === 'string' ? r.response : JSON.stringify(r.response || '');
      ai = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
      ai.free = true;
    } catch (e) { console.log('[email] Workers AI read failed:', e && e.message); }
    const kw = keywordRead(mail, matched);
    if (ai && ai.free) {
      // The free model may only auto-apply when the plain word check reaches the same answer.
      const kwSt = kw.items[0] && kw.items[0].status;
      ai.agrees = kwSt !== 'unclear' && (ai.items || []).length >= matched.length &&
        (ai.items || []).every(it => it.status === kwSt);
    }
    if (!ai) ai = kw;   // word check only: never auto-applied

    if (!ai) {
      doc.summary = 'Could not read this email automatically. Open it below and set the status by hand.';
      doc.proposals = matched.map(z => ({zoneId: z.id, zoneName: z.name, status: 'unclear', note: ''}));
    } else {
      const byId = Object.fromEntries(matched.map(z => [z.id, z]));
      const items = (ai.items || []).filter(it => byId[it.zone_id]);
      doc.summary = String(ai.summary || '').slice(0, 600);
      doc.proposals = matched.map(z => {
        const it = items.find(x => x.zone_id === z.id) || {};
        const st = ['up', 'down'].includes(it.status) ? it.status : 'unclear';
        return {zoneId: z.id, zoneName: z.name, status: st, note: String(it.note || '').slice(0, 200)};
      });
      // A dated weekly post ("Status for December 11") that is for an earlier Shabbos than the coming one
      // can't say anything about this week, whatever the reader thought.
      if (mail.postT) {
        const now2 = new Date(), sat = new Date(Date.UTC(now2.getUTCFullYear(), now2.getUTCMonth(), now2.getUTCDate()));
        sat.setUTCDate(sat.getUTCDate() + ((6 - sat.getUTCDay() + 7) % 7));
        if ((sat.getTime() - mail.postT) / 864e5 > 4) {
          const d = new Date(mail.postT).toISOString().slice(0, 10);
          doc.proposals.forEach(p => { p.status = 'unclear'; p.note = ''; });
          doc.summary = `The newest post on the site is dated ${d}, which is for an earlier Shabbos. Nothing posted for this week yet.`;
        }
      }
      if (ai.is_status_email === false) doc.state = 'ignored';
      // Nothing clear to put on the map: keep it as a record, don't ask the admin (the Friday report lists eiruvin still not confirmed)
      else if (!doc.proposals.some(p => p.status !== 'unclear')) doc.state = 'nochange';
      // Automatic by default: every clear up/down answer goes on the map. Unclear ones wait for the admin.
      // A group can opt out (statusManual). The word check alone never applies; the free model only when the word check agrees.
      const auto = !ai.keyword && (!ai.free || ai.agrees);
      if (mail.dryRun) return doc;
      if (doc.state === 'pending' && auto) {
        const src = mail.from.startsWith('web@') ? 'Status page ' + mail.from.split('@')[1] : 'Email from ' + (mail.from.split('@')[1] || mail.from);
        let done = 0, held = 0;
        for (const p of doc.proposals) {
          if (p.status === 'unclear' || byId[p.zoneId].statusManual === true) { held++; continue; }
          if (await fsPatch(env, 'zones/' + p.zoneId, {
            status: p.status, note: p.note, statusAt: mail.receivedAt || now, statusSource: 'email', checkedBy: src
          }, token)) { done++; p.applied = true; } else held++;
        }
        if (!held) doc.state = 'auto';
        else if (done) doc.summary += ` (${done} updated on the map automatically; ${held} need you.)`;
      }
    }
  }

  if (mail.dryRun) return doc;
  if (mail.skipIf && mail.skipIf(doc)) return doc;   // websites: nothing new to report
  await fsCreate(env, 'statusInbox', doc, token);

  if (doc.state === 'pending' && env.BREVO_KEY) {
    const lines = doc.proposals.map(p => `<li>${esc(p.zoneName)}: <b>${p.status === 'unclear' ? 'unclear' : p.status.toUpperCase()}</b>${p.note ? ' — ' + esc(p.note) : ''}</li>`).join('');
    await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST', headers: {'Content-Type': 'application/json', 'api-key': env.BREVO_KEY},
      body: JSON.stringify({
        sender: {name: 'MyEiruv', email: 'noreply@myeiruv.org'},
        to: [{email: env.ADMIN_EMAIL || 'myeiruv@gmail.com'}],
        subject: `Status email waiting: ${doc.subject || doc.from}`.slice(0, 150),
        htmlContent: `<div style="font-family:Arial,sans-serif;max-width:560px"><p><b>${esc(doc.fromName || doc.from)}</b> sent a status email${doc.group ? ' for <b>' + esc(doc.group) + '</b>' : ''}.</p><p>${esc(doc.summary)}</p>${lines ? '<ul>' + lines + '</ul>' : ''}<p><a href="https://myeiruv.org">Open MyEiruv → Admin → Status inbox</a> to apply or reject it.</p></div>`
      })
    });
  }
  return doc;
}

function esc(s) { return String(s || '').replace(/[&<>"]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c])); }


/* ══════════════════════════════════════════════════════════════════════════
   Zoho Mail: read status emails straight from the admin's Zoho inbox.
   Only messages FROM senders listed on a group (statusEmailFrom) are opened;
   everything else is left alone. Secrets: ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET
   (worker env); ZOHO_DC = com | eu | in | com.au (default com).
   The refresh token lives in Firestore config/zoho, readable only by the cron account.
   ══════════════════════════════════════════════════════════════════════════ */
async function verifyAdmin(env, idToken) {
  if (!idToken) return '';
  try {
    const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_KEY}`, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({idToken})
    });
    const email = (((await r.json()).users || [])[0] || {}).email || '';
    if (!email) return '';
    // Admin = whoever the Firestore rules let read the admin-only status doc (one list of admins, in firestore.rules)
    const probe = await fetch(`${FS_BASE}/config/zohoStatus?key=${env.FIREBASE_KEY}`, {headers: {Authorization: `Bearer ${idToken}`}});
    return (probe.ok || probe.status === 404) ? email : '';
  } catch (e) { return ''; }
}
function zohoHosts(env) {
  const dc = env.ZOHO_DC || 'com';
  return {accounts: `https://accounts.zoho.${dc}`, mail: `https://mail.zoho.${dc}`};
}
async function zohoToken(env, params) {
  const q = new URLSearchParams(Object.assign({client_id: env.ZOHO_CLIENT_ID, client_secret: env.ZOHO_CLIENT_SECRET}, params));
  const r = await fetch(`${zohoHosts(env).accounts}/oauth/v2/token?${q}`, {method: 'POST'});
  return await r.json();
}
async function zohoGet(env, path, access) {
  const r = await fetch(`${zohoHosts(env).mail}/api/${path}`, {headers: {Authorization: `Zoho-oauthtoken ${access}`}});
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Zoho ${r.status}: ${JSON.stringify(d.status || d).slice(0, 200)}`);
  return d.data;
}
async function fsGet(env, path, token) {
  const r = await fetch(`${FS_BASE}/${path}?key=${env.FIREBASE_KEY}`, {headers: {Authorization: `Bearer ${token}`}});
  if (!r.ok) return null;
  const d = await r.json();
  return Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, fromFs(v)]));
}
async function zohoConnect(env, code, who) {
  if (!env.ZOHO_CLIENT_ID || !env.ZOHO_CLIENT_SECRET) return {ok: false, error: 'ZOHO_CLIENT_ID / ZOHO_CLIENT_SECRET are not set in the worker yet.'};
  if (!code) return {ok: false, error: 'Paste the code from Zoho first.'};
  const t = await zohoToken(env, {grant_type: 'authorization_code', code});
  if (!t.refresh_token) return {ok: false, error: 'Zoho did not accept the code (' + (t.error || 'no refresh token') + '). Codes expire after a few minutes; generate a new one.'};
  const accounts = await zohoGet(env, 'accounts', t.access_token);
  const acc = (accounts || [])[0];
  if (!acc) return {ok: false, error: 'Connected, but no Zoho mail account was found.'};
  const folders = await zohoGet(env, `accounts/${acc.accountId}/folders`, t.access_token);
  const inbox = (folders || []).find(f => (f.folderType || '').toLowerCase() === 'inbox' || (f.folderName || '').toLowerCase() === 'inbox');
  const token = await cronToken(env);
  if (!token) return {ok: false, error: 'Zoho accepted the code, but the site could not sign in to its database: ' + _cronWhy + ' Fix that, then generate a new code.'};
  const a = await fsPatch(env, 'config/zoho', {refreshToken: t.refresh_token, accountId: String(acc.accountId), inboxId: inbox ? String(inbox.folderId) : '',
    mailbox: acc.primaryEmailAddress || acc.mailboxAddress || '', connectedAt: new Date().toISOString(), connectedBy: who}, token);
  const b = await fsPatch(env, 'config/zohoStatus', {connected: true, mailbox: acc.primaryEmailAddress || acc.mailboxAddress || '', connectedAt: new Date().toISOString(), lastError: ''}, token);
  if (!a || !b) return {ok: false, error: 'Zoho accepted the code, but saving the connection was refused by the database. Check that the Firestore rules with the "config" block are published, then generate a NEW code and connect again.'};
  return {ok: true, mailbox: acc.primaryEmailAddress || acc.mailboxAddress || ''};
}
/* ── Admin inbox: read-only view of info@myeiruv.org through the Zoho API ── */
async function _zohoSession(env) {
  const token = await cronToken(env);
  if (!token) throw new Error('The site could not sign in to its database: ' + _cronWhy);
  const cfg = await fsGet(env, 'config/zoho', token);
  if (!cfg || !cfg.refreshToken) throw new Error('Zoho is not connected yet.');
  const t = await zohoToken(env, {grant_type: 'refresh_token', refresh_token: cfg.refreshToken});
  if (!t.access_token) throw new Error('Zoho refused the saved connection (' + (t.error || '?') + '). Connect again.');
  return {token, cfg, access: t.access_token};
}
async function mailList(env, limit, folder) {
  const {cfg, access} = await _zohoSession(env);
  const qs = folder === 'all' ? '' : (cfg.inboxId ? `folderId=${cfg.inboxId}&` : '');
  const list = await zohoGet(env, `accounts/${cfg.accountId}/messages/view?${qs}limit=${Math.min(Math.max(limit, 5), 100)}&sortorder=false`, access) || [];
  return {ok: true, mailbox: cfg.mailbox || '', messages: list.map(m => ({
    id: String(m.messageId || ''), folderId: String(m.folderId || cfg.inboxId || ''),
    from: String(m.fromAddress || '').replace(/^.*<|>.*$/g, '').trim(), fromName: String(m.sender || ''),
    subject: String(m.subject || ''), summary: String(m.summary || '').slice(0, 220),
    time: Number(m.receivedTime || 0), unread: String(m.status) === '0' || m.status === 0,
    attach: m.hasAttachment === '1' || m.hasAttachment === true
  }))};
}
async function mailRead(env, id, folderId) {
  if (!id) return {ok: false, error: 'No message chosen.'};
  const {cfg, access} = await _zohoSession(env);
  const c = await zohoGet(env, `accounts/${cfg.accountId}/folders/${folderId || cfg.inboxId}/messages/${id}/content`, access);
  return {ok: true, text: htmlToText((c && c.content) || '').slice(0, 60000)};
}
const SCOPE_HELP = 'Zoho has not given the site permission to send. In Zoho API Console \u2192 Self Client \u2192 Generate Code, use the scope ZohoMail.messages.ALL,ZohoMail.accounts.READ,ZohoMail.folders.READ, then paste the new code under Admin \u2192 Sources \u2192 Reconnect.';
async function mailSend(env, b) {
  const to = String(b.to || '').trim(), text = String(b.text || '').trim();
  if (!/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+(\s*[,;]\s*[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+)*$/.test(to)) return {ok: false, error: 'Enter a valid "To" address.'};
  if (!text) return {ok: false, error: 'Write a message first.'};
  const {cfg, access} = await _zohoSession(env);
  const from = cfg.mailbox;
  if (!from) return {ok: false, error: 'The connected mailbox address is unknown. Reconnect Zoho.'};
  const payload = {fromAddress: from, toAddress: to.replace(/;/g, ','), subject: String(b.subject || '').slice(0, 250),
    content: text.slice(0, 50000), mailFormat: 'plaintext'};
  if (b.cc) payload.ccAddress = String(b.cc).replace(/;/g, ',');
  let url = `${zohoHosts(env).mail}/api/accounts/${cfg.accountId}/messages`;
  if (b.replyTo) { url += '/' + encodeURIComponent(String(b.replyTo)); payload.action = 'reply'; }
  const r = await fetch(url, {method: 'POST', headers: {Authorization: `Zoho-oauthtoken ${access}`, 'Content-Type': 'application/json'}, body: JSON.stringify(payload)});
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const t = JSON.stringify(d).slice(0, 300);
    if (r.status === 401 || /SCOPE|scope|permission/i.test(t)) return {ok: false, error: SCOPE_HELP};
    return {ok: false, error: 'Zoho could not send it (' + r.status + '): ' + t};
  }
  return {ok: true};
}

async function mailToStatus(env, id, folderId, group) {
  if (!id || !group) return {ok: false, error: 'Choose an email and a group.'};
  const {token, cfg, access} = await _zohoSession(env);
  const zones = (await fsListAll(env, 'zones', token)).filter(z => !z._deleted);
  const only = zones.filter(z => (z.group || z.name) === group);
  if (!only.length) return {ok: false, error: 'No eiruvin in group "' + group + '".'};
  const list = await zohoGet(env, `accounts/${cfg.accountId}/messages/view?${cfg.inboxId ? 'folderId=' + cfg.inboxId + '&' : ''}limit=100&sortorder=false`, access) || [];
  const m = list.find(x => String(x.messageId) === id) || {};
  const c = await zohoGet(env, `accounts/${cfg.accountId}/folders/${folderId || cfg.inboxId}/messages/${id}/content`, access);
  const from = String(m.fromAddress || '').replace(/^.*<|>.*$/g, '').trim().toLowerCase();
  const when = Number(m.receivedTime || Date.now());
  const doc = await processStatusMail(env, {
    from, fromName: m.sender || from, subject: m.subject || '', date: new Date(when).toUTCString(),
    receivedAt: new Date(when).toISOString(), text: htmlToText((c && c.content) || '') || String(m.summary || ''), zohoId: id
  }, zones, token, only);
  return {ok: true, summary: doc && doc.summary};
}

async function pollZoho(env, manual) {
  const token = await cronToken(env);
  if (!token) return {ok: false, error: 'The site could not sign in to its database: ' + _cronWhy};
  const cfg = await fsGet(env, 'config/zoho', token);
  if (!cfg || !cfg.refreshToken) return {ok: false, error: 'Zoho is not connected yet.'};
  const status = {lastPoll: new Date().toISOString(), lastError: '', lastFound: 0};
  try {
    const t = await zohoToken(env, {grant_type: 'refresh_token', refresh_token: cfg.refreshToken});
    if (!t.access_token) throw new Error('Zoho refused the saved connection (' + (t.error || '?') + '). Connect again.');
    const zones = (await fsListAll(env, 'zones', token)).filter(z => !z._deleted);
    const rules = [...new Set(zones.map(z => String(z.statusEmailFrom || '').trim().toLowerCase()).filter(Boolean))];
    if (!rules.length) { await fsPatch(env, 'config/zohoStatus', status, token); return {ok: true, found: 0, note: 'No group has a status-email sender set yet.'}; }
    const seen = new Set((await fsListAll(env, 'statusInbox', token)).map(m => m.zohoId).filter(Boolean));
    // Status emails can land anywhere: Inbox, Spam, Newsletter, Notification, Trash or a folder of the admin's own.
    // Read every folder except the ones holding our own mail (Sent, Drafts, Outbox, Templates).
    // Only emails from a sender listed on a group are ever opened, so reading Spam is safe.
    let folderIds = cfg.inboxId ? [cfg.inboxId] : [''];
    try {
      const folders = await zohoGet(env, `accounts/${cfg.accountId}/folders`, t.access_token) || [];
      const mine = /^(sent|drafts?|outbox|templates?|snoozed)$/i;
      const extra = folders.filter(f => !mine.test(String(f.folderName || '').trim()) && !mine.test(String(f.folderType || '').trim()))
        .map(f => String(f.folderId)).filter(id => id && !folderIds.includes(id)).slice(0, 10);
      folderIds = folderIds.concat(extra);
    } catch (e) { /* Inbox only */ }
    const list = [];
    for (const fid of folderIds) {
      const qs = fid ? `folderId=${fid}&` : '';
      const part = await zohoGet(env, `accounts/${cfg.accountId}/messages/view?${qs}limit=100&sortorder=false`, t.access_token) || [];
      for (const m of part) { if (!m.folderId && fid) m.folderId = fid; list.push(m); }
    }
    const since = Date.now() - 8 * 864e5;
    for (const m of list) {
      const from = String(m.fromAddress || m.sender || '').replace(/^.*<|>.*$/g, '').trim().toLowerCase();
      const id = String(m.messageId || '');
      if (!id || seen.has(id) || Number(m.receivedTime || 0) < since) continue;
      if (!rules.some(r => senderMatches(from, r))) continue;
      let html = '';
      try {
        const c = await zohoGet(env, `accounts/${cfg.accountId}/folders/${m.folderId || cfg.inboxId}/messages/${id}/content`, t.access_token);
        html = (c && c.content) || '';
      } catch (e) { html = m.summary || ''; }
      await processStatusMail(env, {
        from, fromName: m.sender || from, subject: m.subject || '', date: new Date(Number(m.receivedTime)).toUTCString(),
        receivedAt: new Date(Number(m.receivedTime)).toISOString(), text: htmlToText(html) || String(m.summary || ''), zohoId: id
      }, zones, token);
      seen.add(id); status.lastFound++;
    }
  } catch (e) { status.lastError = String(e && e.message || e).slice(0, 300); }
  await fsPatch(env, 'config/zohoStatus', status, token);
  return status.lastError ? {ok: false, error: status.lastError} : {ok: true, found: status.lastFound};
}


/* ══════════════════════════════════════════════════════════════════════════
   Status websites: open each group's status page (statusUrl) on the same
   schedule, and when what the page SAYS changes, put it in the Status inbox
   (or apply it, if the group allows automatic updates).
   Per-page memory lives in Firestore config/web_<id> (cron account only).
   ══════════════════════════════════════════════════════════════════════════ */
async function sha(s) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
const STATUS_UA = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36 MyEiruvStatus/1.0', 'Accept': 'text/html,application/xhtml+xml,*/*'};
async function getHtml(u) {
  const r = await fetch(u, {headers: STATUS_UA, redirect: 'follow'});
  if (!r.ok) throw new Error(`the page answered ${r.status}`);
  return await r.text();
}
// Many eruv sites list dated links ("Status for December 04, 2026") instead of the status itself.
// Find the newest such link, so we can read the actual status behind it.
function newestStatusLink(html, base) {
  const MON = {jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,aug:7,sep:8,oct:9,nov:10,dec:11};
  let best = null;
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const label = htmlToText(m[2]).replace(/\s+/g, ' ').trim();
    if (!/status|eruv|eiruv|shabbos|shabbat/i.test(label + ' ' + m[1])) continue;
    let t = NaN;
    const a = label.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/i);
    const b = label.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
    if (a) t = Date.UTC(+a[3], MON[a[1].toLowerCase().slice(0, 3)], +a[2]);
    else if (b) t = Date.UTC(+(b[3].length === 2 ? '20' + b[3] : b[3]), +b[1] - 1, +b[2]);
    if (isNaN(t)) continue;
    let href;
    try { href = new URL(m[1].replace(/&amp;/g, '&'), base).href; } catch (e) { continue; }
    if (!/^https?:/.test(href)) continue;
    if (!best || t > best.t) best = {t, href, label};
  }
  return best;
}
async function fetchStatusPage(url) {
  const u = /^https?:\/\//i.test(url) ? url : 'https://' + url;
  let html = await getHtml(u);
  // RSS/Atom feeds (e.g. a Mastodon account like mastodon.social/@hperuv.rss): unwrap the escaped posts
  if (/^\s*<\?xml|<rss\b|<feed\b/i.test(html.slice(0, 500))) {
    html = html.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
      .replace(/<(item|entry)\b/gi, '\n<p>---</p><$1').replace(/<(pubDate|published|updated)>([^<]*)<\/\1>/gi, '<p>Posted: $2</p>');
  }
  let text = htmlToText(html.slice(0, 2e6));
  let via = '', postT = 0;
  // Status shown inside an embedded Google Sheet/Doc (e.g. Eruv Alerts): read the embed too
  const frames = [...html.matchAll(/<iframe\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)].map(m => m[1].replace(/&amp;/g, '&'))
    .filter(f => /docs\.google\.com\/(spreadsheets|document)|drive\.google\.com/i.test(f)).slice(0, 2);
  for (const f of frames) {
    try {
      const inner = htmlToText((await getHtml(new URL(f, u).href)).slice(0, 1e6));
      if (inner.replace(/\s+/g, ' ').trim().length > 3) text += '\n\nEmbedded on the page (' + new URL(f, u).host + '):\n' + inner.slice(0, 20000);
    } catch (e) { /* skip */ }
  }
  const link = newestStatusLink(html, u);
  if (link && Date.now() - link.t < 21 * 864e5) {      // only follow a link from the last 3 weeks
    try {
      const inner = htmlToText((await getHtml(link.href)).slice(0, 2e6));
      if (inner.replace(/\s+/g, ' ').length > 80) {
        via = link.label; postT = link.t;
        text = 'Newest status posted on ' + u + ': "' + link.label + '"\n\n' + inner;
      }
    } catch (e) { /* fall back to the list page itself */ }
  }
  const thin = text.replace(/\s+/g, ' ').length < 200;
  return {url: u, host: new URL(u).host.replace(/^www\./, ''), text, thin, via, postT};
}
function groupsByUrl(zones) {
  const m = {};
  zones.forEach(z => {
    const u = String(z.statusUrl || '').trim();
    if (!u) return;
    const k = u.replace(/^https?:\/\//i, '').replace(/^www\./, '').replace(/\/+$/, '').toLowerCase();
    (m[k] = m[k] || {url: u, zones: []}).zones.push(z);
  });
  return m;
}
function signature(doc) {
  return (doc.proposals || []).map(p => p.zoneId + ':' + p.status + ':' + String(p.note || '').toLowerCase().replace(/\s+/g, ' ').trim()).sort().join('|');
}
/* eruvstat.us: list of eruvin and each one's status, as JSON (https://eruvstat.us/api/v2/...) */
let _esList = null, _esAt = 0;
async function eruvstatList() {
  if (_esList && Date.now() - _esAt < 6 * 3600e3) return _esList;
  const r = await fetch('https://eruvstat.us/api/v2/eruvin', {headers: {'Accept': 'application/json', 'User-Agent': 'MyEiruv.org status reader'}});
  if (!r.ok) throw new Error('eruvstat.us list ' + r.status);
  const d = await r.json();
  _esList = Array.isArray(d) ? d : (d.data || d.eruvin || d.items || Object.values(d).find(v => Array.isArray(v)) || []); _esAt = Date.now();
  return _esList;
}
async function eruvstatStatus(url) {
  const slug = url.replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop().toLowerCase();
  const list = await eruvstatList();
  let e = list.find(x => String(x.url || '').replace(/\/+$/, '').split('/').pop().toLowerCase() === slug || String(x.id) === slug);
  // https://eruvstat.us/?find=words : the one eruv whose name/city has all the words (for eruvin whose page name isn't known)
  const fm = /[?&]find=([^&#]+)/.exec(url);
  if (!e && fm) {
    const words = decodeURIComponent(fm[1].replace(/\+/g, ' ')).toLowerCase().split(/[\s,]+/).filter(Boolean);
    const hits = list.filter(x => { const t = (String(x.title || '') + ' ' + (x.city || '') + ' ' + (x.state || '')).toLowerCase(); return words.every(w => t.includes(w)); });
    if (hits.length === 1) e = hits[0];
    else if (hits.length > 1) throw new Error('eruvstat.us has ' + hits.length + ' eiruvin matching "' + words.join(' ') + '": ' + hits.slice(0, 5).map(x => x.title).join('; '));
  }
  if (!e) throw new Error('eruvstat.us has no eiruv named "' + (fm ? decodeURIComponent(fm[1]) : slug) + '"');
  const r = await fetch(e.status_url || `https://eruvstat.us/api/v2/eruv/${e.id}/status`, {headers: {'Accept': 'application/json', 'User-Agent': 'MyEiruv.org status reader'}});
  if (!r.ok) throw new Error('eruvstat.us status ' + r.status);
  const d = await r.json();
  const st = d.status || {}, ts = d.timestamps || {}, tk = d.tokens || {};
  return {title: e.title || slug, effective: String(st.effective || st.raw || 'not checked').toLowerCase(), message: st.message || '',
    created: ts.created_iso || '', parsha: tk.parsha || ''};
}
// Look through an eruv's web page (and pages it links to on the same site with "map" in them)
// for an embedded Google My Maps id or a KML/KMZ file.
async function mapFind(url) {
  if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
  let u; try { u = new URL(url); } catch (_) { return {ok: false, error: 'That is not a web address.'}; }
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) || /^(localhost|127\.|10\.|192\.168\.|169\.254\.)/.test(u.hostname)) return {ok: false, error: 'That address is not allowed.'};
  const mids = new Set(), kmls = new Set(), seen = new Set();
  const scan = async (pageUrl, depth) => {
    if (seen.has(pageUrl) || seen.size > 6) return; seen.add(pageUrl);
    let html = '';
    try {
      const r = await fetch(pageUrl, {headers: {'User-Agent': 'Mozilla/5.0 (MyEiruv.org map finder)', 'Accept': 'text/html,*/*'}, redirect: 'follow'});
      if (!r.ok) return; html = (await r.text()).slice(0, 2_000_000);
    } catch (_) { return; }
    const dec = html.replace(/&amp;/g, '&').replace(/\\u003d/g, '=').replace(/\\u0026/g, '&');
    for (const m of dec.matchAll(/google\.[a-z.]+\/maps\/d\/(?:u\/\d+\/)?(?:embed|viewer|edit|view|kml)\?[^"'<>\s]*?mid=([A-Za-z0-9_-]{10,})/g)) mids.add(m[1]);
    for (const m of dec.matchAll(/(?:href|src)=["']([^"']+\.km[lz](?:\?[^"']*)?)["']/gi)) { try { kmls.add(new URL(m[1], pageUrl).href); } catch (_) {} }
    if (depth < 1) {
      const links = [...dec.matchAll(/href=["']([^"'#]+)["'][^>]*>([^<]{0,60})</gi)]
        .filter(m => /map|boundar|border|area/i.test(m[1] + ' ' + m[2]));
      for (const m of links.slice(0, 5)) {
        try { const n = new URL(m[1], pageUrl); if (n.hostname === u.hostname) await scan(n.href, depth + 1); } catch (_) {}
      }
    }
  };
  await scan(u.href, 0);
  const found = [...mids].map(mid => ({kind: 'google', mid, url: 'https://www.google.com/maps/d/viewer?mid=' + mid}))
    .concat([...kmls].map(k => ({kind: 'file', url: k})));
  if (!found.length) return {ok: false, error: 'No Google map or KML file was found on ' + u.hostname + ' (checked ' + seen.size + ' page' + (seen.size === 1 ? '' : 's') + '). The map may be a picture only.'};
  if (!mids.size) { const k = found.find(f => /\.kml(\?|$)/i.test(f.url)); if (k) { try { k.kml = (await kmlFromUrl(k.url)).slice(0, 3_000_000); } catch (_) {} } }
  return {ok: true, found};
}
async function kmlFromUrl(url) {
  const r = await fetch(url, {headers: {'User-Agent': 'Mozilla/5.0 (MyEiruv.org)'}});
  if (!r.ok) throw new Error('KML file ' + r.status);
  return r.text();
}

async function eruvDirectory() {
  const list = await eruvstatList();
  return {ok: true, source: 'eruvstat.us', eruvin: list.map(x => ({id: x.id, title: x.title, city: x.city, state: x.state, url: x.url}))};
}

// Cloudflare's free plan lets one run make only 50 outside requests (page reads, AI, database writes).
// So each run checks a few status pages and remembers where it stopped; the next run carries on from there.
const WEB_PAGES_PER_RUN = 4;
async function pollWebsites(env, maxPages) {
  const token = await cronToken(env);
  if (!token) return {ok: false, error: 'The site could not sign in to its database: ' + _cronWhy};
  const zones = (await fsListAll(env, 'zones', token)).filter(z => !z._deleted);
  const pages = groupsByUrl(zones);
  const keys = Object.keys(pages).sort();
  const cur = (await fsGet(env, 'config/webCursor', token)) || {};
  let start = keys.indexOf(cur.last || '') + 1; if (start <= 0 || start >= keys.length) start = 0;
  const n = Math.min(maxPages || WEB_PAGES_PER_RUN, keys.length);
  const batch = []; for (let i = 0; i < n; i++) batch.push(keys[(start + i) % keys.length]);
  let found = 0; const errors = [];
  for (const key of batch) {
    const pg = pages[key];
    const id = 'web_' + (await sha(key)).slice(0, 24);
    const mem = (await fsGet(env, 'config/' + id, token)) || {};
    const upd = {url: pg.url, lastCheck: new Date().toISOString(), lastError: ''};
    try {
      if (/^https?:\/\/(www\.)?eruvstat\.us\//i.test(pg.url)) {
        // eruvstat.us publishes each eruv's status as data: use it directly
        const st = await eruvstatStatus(pg.url);
        const key2 = st.effective + '|' + st.created;
        if (key2 !== mem.textHash) {
          upd.textHash = key2;
          const status = st.effective === 'up' ? 'up' : st.effective === 'down' ? 'down' : 'unclear';
          const doc = await processStatusMail(env, {
            from: 'web@eruvstat.us', fromName: st.title + ' (eruvstat.us)', subject: 'Status: ' + st.title,
            date: new Date().toUTCString(), receivedAt: st.created || new Date().toISOString(),
            text: `${st.title}: ${st.effective.toUpperCase()}${st.parsha ? ' \u2014 ' + st.parsha : ''}${st.message ? '\n' + st.message : ''}\nPosted ${st.created || '(no date)'}`,
            directStatus: {status, note: (st.message || '').slice(0, 160), summary: `${st.title} posted "${st.effective}"${st.parsha ? ' for ' + st.parsha : ''} on eruvstat.us.`},
            skipIf: d => signature(d) === (mem.resultSig || '')
          }, zones, token, pg.zones);
          if (doc) { const sig = signature(doc); if (sig !== (mem.resultSig || '')) found++; upd.resultSig = sig; upd.lastChange = new Date().toISOString(); }
        }
        await fsPatch(env, 'config/' + id, upd, token);
        continue;
      }
      const page = await fetchStatusPage(pg.url);
      if (page.thin) throw new Error('the page shows almost no text (its status may be a picture or load by script)');
      const h = await sha(page.text);
      if (h !== mem.textHash) {
        upd.textHash = h;
        const doc = await processStatusMail(env, {
          from: 'web@' + page.host, fromName: page.host + ' website', subject: 'Status page: ' + page.host,
          date: new Date().toUTCString(), receivedAt: new Date().toISOString(), text: page.text, postT: page.postT || 0,
          skipIf: d => signature(d) === (mem.resultSig || '') || d.state === 'ignored'
        }, zones, token, pg.zones);
        if (doc) {
          const sig = signature(doc);
          if (sig !== (mem.resultSig || '') && doc.state !== 'ignored') found++;
          upd.resultSig = sig;
          upd.lastChange = new Date().toISOString();
        }
      }
    } catch (e) { upd.lastError = String(e && e.message || e).slice(0, 200); errors.push(pg.url + ': ' + upd.lastError); }
    await fsPatch(env, 'config/' + id, upd, token);
  }
  if (batch.length) await fsPatch(env, 'config/webCursor', {last: batch[batch.length - 1], at: new Date().toISOString()}, token);
  await fsPatch(env, 'config/zohoStatus', {webLastPoll: new Date().toISOString(), webPages: keys.length, webErrors: errors.join('\n').slice(0, 800)}, token);
  // start/checked let the admin's "Check now" keep calling until every page has been read once
  return {ok: true, found, pages: keys.length, start, checked: batch.length, errors};
}
// Admin "Test" button: read one status page now, show what it says, change nothing.
async function webTest(env, url, group) {
  if (!url) return {ok: false, error: 'Enter the status website first.'};
  const token = await cronToken(env);
  const zones = (await fsListAll(env, 'zones', token)).filter(z => !z._deleted);
  const mine = zones.filter(z => group ? z.group === group : true).slice(0, 80);
  let page;
  try { page = await fetchStatusPage(url); } catch (e) { return {ok: false, error: 'Could not open the page: ' + (e && e.message || e)}; }
  if (page.thin) return {ok: false, error: 'The page opened but shows almost no text. Its status may be a picture or load by script, so this site needs the email route instead.', sample: page.text.slice(0, 300)};
  const doc = await processStatusMail(env, {from: 'web@' + page.host, fromName: page.host + ' website', subject: 'Test', date: new Date().toUTCString(), text: page.text, dryRun: true}, zones, token, mine);
  return {ok: true, via: page.via || '', summary: doc ? doc.summary : '', proposals: doc ? doc.proposals : [], sample: page.text.slice(0, 600)};
}


/* ══════════════════════════════════════════════════════════════════════════
   Public zone list for visitors. Small, rounded, cached at the edge for a minute.
   Hidden zones (Lakewood area, still being checked) and admin-only fields are left out.
   ══════════════════════════════════════════════════════════════════════════ */
const ZONES_TTL = 60;
const PRIVATE_ZONE_FIELDS = ['statusEmailFrom', 'checkedBy', 'adminNote', 'adminNotes', '_deleted', 'reviewNote'];
const LKW_RX = /lakewood|jackson|toms river|howell|manchester|brick|eiruv mehudar/i;
function _inLkwBox(c) { return !!(c && c[0] > -74.40 && c[0] < -74.05 && c[1] > 39.90 && c[1] < 40.22); }
function _hiddenFromPublic(z) {
  if (z.hiddenPublic === true) return true;   // an admin hid it from visitors (any area)
  if (z.publicOk || /mehudar/i.test(z.name || '')) return false;
  if (LKW_RX.test((z.city || '') + ' ' + (z.name || '') + ' ' + (z.group || ''))) return true;
  if (Array.isArray(z.center) && _inLkwBox(z.center)) return true;
  const cs = z.coords || []; if (!cs.length) return false;
  let n = 0; for (const c of cs) if (_inLkwBox(c)) n++;
  return n > cs.length / 2;
}
function _r6(v) { return Math.round(v * 1e6) / 1e6; }
function _pt(c) { return c && c.g !== undefined ? [_r6(Number(c.g)), _r6(Number(c.a))] : (Array.isArray(c) ? [_r6(c[0]), _r6(c[1])] : null); }
function _roundDeep(v) {
  if (typeof v === 'number') return Number.isInteger(v) ? v : _r6(v);
  if (Array.isArray(v)) return v.map(_roundDeep);
  if (v && typeof v === 'object') { const o = {}; for (const k in v) o[k] = _roundDeep(v[k]); return o; }
  return v;
}
async function _allPublicZones(env) {
  const token = await cronToken(env);
  if (!token) throw new Error('database sign-in failed: ' + _cronWhy);
  const out = []; let page = '';
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${FS_BASE}/zones?pageSize=300${page ? '&pageToken=' + encodeURIComponent(page) : ''}&key=${env.FIREBASE_KEY}`, {headers: {Authorization: `Bearer ${token}`}});
    if (!r.ok) throw new Error('Firestore ' + r.status);
    const d = await r.json();
    for (const doc of (d.documents || [])) {
      const z = {id: doc.name.split('/').pop()};
      for (const [k, v] of Object.entries(doc.fields || {})) z[k] = fromFs(v);
      if (z._deleted) continue;
      z.coords = (z.coords || []).map(_pt).filter(Boolean);
      if (!z.coords.length) continue;
      z.exclusions = (z.exclusions || []).map(ex => Object.assign({}, ex, {coords: (ex.coords || []).map(_pt).filter(Boolean)}));
      z.adjacency = z.adjacency || [];
      if (_hiddenFromPublic(z)) continue;
      for (const k of PRIVATE_ZONE_FIELDS) delete z[k];
      out.push(_roundDeep(z));
    }
    if (!d.nextPageToken) break; page = d.nextPageToken;
  }
  return out;
}
function _zoneBox(z) {
  let a = 180, b = 90, c = -180, d = -90;
  for (const p of z.coords) { if (p[0] < a) a = p[0]; if (p[0] > c) c = p[0]; if (p[1] < b) b = p[1]; if (p[1] > d) d = p[1]; }
  return [a, b, c, d];
}
async function publicZones(req, env, allow) {
  const url = new URL(req.url);
  const near = (url.searchParams.get('near') || '').split(',').map(Number);
  const hasNear = near.length === 2 && near.every(isFinite);
  // Round the spot so nearby visitors share one cached answer (about 25 km squares)
  const key = hasNear ? `near=${(Math.round(near[0] * 4) / 4).toFixed(2)},${(Math.round(near[1] * 4) / 4).toFixed(2)}` : 'all';
  const cacheKey = new Request(`https://api.myeiruv.org/zones?${key}&v=1`);
  const cache = caches.default;
  let res = await cache.match(cacheKey);
  if (!res) {
    let zones = await _allPublicZones(env);
    const total = zones.length;
    if (hasNear) {
      const [lng, lat] = key.slice(5).split(',').map(Number), R = 0.6; // about 50-65 km around the spot
      zones = zones.filter(z => { const b = _zoneBox(z); return b[2] > lng - R && b[0] < lng + R && b[3] > lat - R * 0.75 && b[1] < lat + R * 0.75; });
    }
    res = new Response(JSON.stringify({ok: true, near: hasNear, total, at: new Date().toISOString(), zones}), {
      headers: {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${ZONES_TTL}`}
    });
    await cache.put(cacheKey, res.clone());
  }
  const h = new Headers(res.headers);
  h.set('Access-Control-Allow-Origin', allow || ALLOWED[0]); h.set('Vary', 'Origin');
  return new Response(res.body, {status: res.status, headers: h});
}

/* "This coming Shabbos is Parashat X": helps the reader match "checked for Vayechi" to this week. */
let _parsha = {at: 0, line: ''};
async function parshaLine() {
  if (_parsha.line && Date.now() - _parsha.at < 6 * 3600e3) return _parsha.line;
  try {
    const r = await fetch('https://www.hebcal.com/shabbat?cfg=json&geonameid=5128581&M=on');
    const d = await r.json();
    const p = (d.items || []).find(i => i.category === 'parashat');
    _parsha = {at: Date.now(), line: p ? ` This coming Shabbos (${p.date}) is ${p.title}${p.hebrew ? ' (' + p.hebrew + ')' : ''}.` : ''};
  } catch (e) { _parsha = {at: Date.now(), line: ''}; }
  return _parsha.line;
}

/* ══════════════════════════════════════════════════════════════════════════
   Friday noon report to the admin: which eiruvin are still not confirmed, and why.
   Sent to ADMIN_EMAIL (a worker secret) or info@myeiruv.org.
   ══════════════════════════════════════════════════════════════════════════ */
function nyHour(d) { return Number(new Intl.DateTimeFormat('en-US', {timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23'}).format(d)); }
async function fridayReport(env, manual) {
  if (!env.BREVO_KEY) return {ok: false, error: 'BREVO_KEY is not set in the worker.'};
  const token = await cronToken(env);
  if (!token) return {ok: false, error: 'The site could not sign in to its database: ' + _cronWhy};
  const zones = (await fsListAll(env, 'zones', token)).filter(z => !z._deleted && !_hiddenFromPublic(z));
  const rows = {notYet: [], noPost: [], noSource: [], down: []};
  let up = 0;
  for (const z of zones) {
    const st = shownStatus(z);
    if (st === 'up') { up++; continue; }
    const src = z.statusUrl ? String(z.statusUrl).replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '') : (z.statusEmailFrom ? 'email from ' + z.statusEmailFrom : '');
    const item = {name: z.name, city: z.city || '', src, hotline: z.hotline || ''};
    if (st === 'down') rows.down.push(item);
    else if (!src) rows.noSource.push(item);
    else if (st === 'pending') rows.notYet.push(item);
    else rows.noPost.push(item);
  }
  const e = t => String(t || '').replace(/[&<>]/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;'})[c]);
  const sec = (title, list, why) => !list.length ? '' :
    `<h3 style="margin:18px 0 6px;font-size:15px">${title} (${list.length})</h3><p style="margin:0 0 6px;color:#666;font-size:13px">${why}</p><ul style="margin:0;padding-left:18px">`
    + list.sort((a, b) => a.name.localeCompare(b.name)).map(i => `<li style="margin:3px 0">${e(i.name)}${i.city ? ' <span style="color:#888">· ' + e(i.city) + '</span>' : ''}${i.src ? ' <span style="color:#2563b0">· ' + e(i.src) + '</span>' : ''}${i.hotline && !i.src ? ' · ' + e(i.hotline) : ''}</li>`).join('') + '</ul>';
  const total = zones.length;
  const html = `<div style="font-family:Arial,sans-serif;max-width:640px;color:#0f1f38">
<h2 style="margin:0 0 4px">MyEiruv: Friday status report</h2>
<p style="margin:0 0 12px;color:#555">${up} of ${total} public eiruvin are confirmed up for this Shabbos.</p>
${sec('Down', rows.down, 'Shown as down on the site.')}
${sec('Not updated yet', rows.notYet, 'Posted last week, nothing read yet this week. They may still post; if their site already shows this week\u2019s status, the site missed it: open the dashboard and check.')}
${sec('Has a source, but no status found', rows.noPost, 'The site reads these but found no status for this week. Worth a look at the source.')}
${sec('No online source', rows.noSource, 'Phone only or nothing online. These always show \u201cCheck with the eiruv\u201d.')}
<p style="margin:18px 0 0"><a href="https://myeiruv.org/" style="color:#2563b0">Open MyEiruv</a> \u2192 Admin \u2192 This week to fix anything by hand.</p></div>`;
  const to = env.ADMIN_EMAIL || 'info@myeiruv.org';
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {method: 'POST', headers: {'Content-Type': 'application/json', 'api-key': env.BREVO_KEY},
    body: JSON.stringify({sender: {name: 'MyEiruv', email: 'noreply@myeiruv.org'}, to: [{email: to}],
      subject: `MyEiruv Friday report: ${up}/${total} confirmed up` + (rows.down.length ? `, ${rows.down.length} down` : ''), htmlContent: html})});
  return {ok: r.ok, sentTo: to, up, total, notYet: rows.notYet.length, noPost: rows.noPost.length, noSource: rows.noSource.length, down: rows.down.length, error: r.ok ? '' : 'Brevo ' + r.status};
}


/* ══════════════════════════════════════════════════════════════════════════
   Shul submissions: kept in config/shulSuggestions (the cron account's area), shown to the admin.
   ══════════════════════════════════════════════════════════════════════════ */
const SHUL_FIELDS = ['friMincha', 'shacharis', 'mincha', 'maariv', 'notes', 'source'];
function _cut(v, n) { return String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n); }
async function shulSuggest(env, body, req) {
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  const key = new Request('https://api.myeiruv.org/__shul-rate/' + encodeURIComponent(ip));
  if (await caches.default.match(key)) return {ok: false, error: 'Please wait a minute before sending another.'};
  const times = {};
  for (const k of SHUL_FIELDS) { const v = _cut(body.times && body.times[k], 160); if (v) times[k] = v; }
  const item = {id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: new Date().toISOString(),
    shulId: _cut(body.shulId, 80), shulName: _cut(body.shulName, 120), address: _cut(body.address, 160), nusach: _cut(body.nusach, 40),
    zoneId: _cut(body.zoneId, 80), zoneName: _cut(body.zoneName, 120), from: _cut(body.from, 120), times};
  if (!item.shulName) return {ok: false, error: 'Please enter the shul name.'};
  if (!Object.keys(times).filter(k => k !== 'source').length) delete times.source;
  if (!Object.keys(times).length && item.shulId) return {ok: false, error: 'Please fill in at least one time.'};
  const token = await cronToken(env);
  if (!token) return {ok: false, error: 'Could not send right now. Please try again later.'};
  const cur = (await fsGet(env, 'config/shulSuggestions', token)) || {};
  const items = (Array.isArray(cur.items) ? cur.items : []).filter(x => !x.done).slice(-199);
  items.push(item);
  const ok = await fsPatch(env, 'config/shulSuggestions', {items}, token);
  if (!ok) return {ok: false, error: 'Could not send right now. Please try again later.'};
  await caches.default.put(key, new Response('1', {headers: {'Cache-Control': 'max-age=60'}}));
  if (env.BREVO_KEY) {
    const lines = Object.entries(times).map(([k, v]) => `${k}: ${v}`).join('<br>');
    fetch('https://api.brevo.com/v3/smtp/email', {method: 'POST', headers: {'Content-Type': 'application/json', 'api-key': env.BREVO_KEY},
      body: JSON.stringify({sender: {name: 'MyEiruv', email: 'noreply@myeiruv.org'}, to: [{email: env.ADMIN_EMAIL || 'info@myeiruv.org'}],
        subject: `Shul ${item.shulId ? 'times' : 'added'}: ${item.shulName}`,
        htmlContent: `<p><b>${item.shulName}</b>${item.address ? ' · ' + item.address : ''}${item.zoneName ? ' · ' + item.zoneName : ''}</p><p>${lines || '(no times)'}</p><p>From: ${item.from || 'no email'}</p><p>Review it in MyEiruv → Admin → Shuls.</p>`})}).catch(() => {});
  }
  return {ok: true};
}
async function shulSuggestions(env) {
  const token = await cronToken(env);
  if (!token) return {ok: false, error: 'The site could not sign in to its database.'};
  const cur = (await fsGet(env, 'config/shulSuggestions', token)) || {};
  return {ok: true, items: (Array.isArray(cur.items) ? cur.items : []).filter(x => !x.done).reverse()};
}
async function shulSuggestionDone(env, id) {
  const token = await cronToken(env);
  if (!token) return {ok: false, error: 'The site could not sign in to its database.'};
  const cur = (await fsGet(env, 'config/shulSuggestions', token)) || {};
  const items = (Array.isArray(cur.items) ? cur.items : []).filter(x => x.id !== id);
  return {ok: await fsPatch(env, 'config/shulSuggestions', {items}, token)};
}

/* Eiruv submissions from visitors: kept in config/eiruvSubmissions, emailed to the admin. */
async function eiruvSubmit(env, body, req) {
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  const key = new Request('https://api.myeiruv.org/__eiruv-rate/' + encodeURIComponent(ip));
  if (await caches.default.match(key)) return {ok: false, error: 'Please wait a minute before sending another.'};
  const link = _cut(body.link, 400);
  const item = {id: 'e' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), at: new Date().toISOString(),
    name: _cut(body.name, 120), town: _cut(body.town, 120), link: /^https?:\/\/\S+$/i.test(link) ? link : (link ? 'https://' + link.replace(/^\/+/, '') : ''),
    note: _cut(body.note, 1500), from: _cut(body.from, 120),
    kind: ['eiruv', 'problem', 'idea', 'manager', 'other'].includes(body.kind) ? body.kind : 'eiruv', zoneId: _cut(body.zoneId, 80)};
  if (item.kind === 'eiruv' && !item.name && !item.town) return {ok: false, error: 'Please enter the eiruv name or town.'};
  if (item.kind !== 'eiruv' && !item.note) return {ok: false, error: 'Please write your message.'};
  const token = await cronToken(env);
  if (!token) return {ok: false, error: 'Could not send right now. Please try again later.'};
  const cur = (await fsGet(env, 'config/eiruvSubmissions', token)) || {};
  const items = (Array.isArray(cur.items) ? cur.items : []).slice(-199);
  items.push(item);
  if (!(await fsPatch(env, 'config/eiruvSubmissions', {items}, token))) return {ok: false, error: 'Could not send right now. Please try again later.'};
  await caches.default.put(key, new Response('1', {headers: {'Cache-Control': 'max-age=60'}}));
  if (env.BREVO_KEY) {
    const e = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
    const msg = {sender: {name: 'MyEiruv', email: 'noreply@myeiruv.org'}, to: [{email: env.ADMIN_EMAIL || 'info@myeiruv.org'}],
      subject: item.kind === 'eiruv' ? `Eiruv sent in: ${item.name || item.town}` : `${({problem: 'Problem reported', idea: 'Idea', manager: 'From an eiruv team', other: 'Message'})[item.kind]}${item.name ? ': ' + item.name : ''} (MyEiruv)`,
      htmlContent: `<p><b>${e(item.name) || '(no name)'}</b>${item.town ? ' · ' + e(item.town) : ''}</p>${item.link ? `<p><a href="${e(item.link)}">${e(item.link)}</a></p>` : ''}${item.note ? `<p>${e(item.note)}</p>` : ''}<p>From: ${e(item.from) || 'no email'}</p><p>Also in MyEiruv → Admin → Updates → Sent in by visitors.</p>`};
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(item.from)) msg.replyTo = {email: item.from};
    fetch('https://api.brevo.com/v3/smtp/email', {method: 'POST', headers: {'Content-Type': 'application/json', 'api-key': env.BREVO_KEY}, body: JSON.stringify(msg)}).catch(() => {});
  }
  return {ok: true};
}
async function eiruvSubmissions(env) {
  const token = await cronToken(env);
  if (!token) return {ok: false, error: 'The site could not sign in to its database.'};
  const cur = (await fsGet(env, 'config/eiruvSubmissions', token)) || {};
  return {ok: true, items: (Array.isArray(cur.items) ? cur.items : []).slice().reverse()};
}
async function eiruvSubmissionDone(env, id) {
  const token = await cronToken(env);
  if (!token) return {ok: false, error: 'The site could not sign in to its database.'};
  const cur = (await fsGet(env, 'config/eiruvSubmissions', token)) || {};
  const items = (Array.isArray(cur.items) ? cur.items : []).filter(x => x.id !== id);
  return {ok: await fsPatch(env, 'config/eiruvSubmissions', {items}, token)};
}
