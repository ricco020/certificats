import express from 'express';
import crypto from 'node:crypto';
import {PDFDocument, StandardFonts, rgb, degrees} from 'pdf-lib';
import JSZip from 'jszip';
import fs from 'node:fs';

const app = express();
const base = process.env.BASE_URL || 'http://localhost:3146';
const key = process.env.STRIPE_SECRET_KEY;
const PORT = process.env.PORT || 3146;
const MAX_NAMES = 200;
const SAMPLE = 10, PACK_LOTS = 5;
const DATA = process.env.DATA_DIR || 'data';
fs.mkdirSync(DATA, {recursive: true});
const BOT = /bot|crawl|spider|slurp|curl|wget|python|httpx|headless|monitor|preview|facebookexternal|go-http/i;
// Journal de mesure : une ligne JSON par evenement (visit, csv_import, preview, checkout, download).
function ev(e, req, extra) {
  const ua = String(req.get('user-agent') || '');
  let ref = ''; try { ref = new URL(req.get('referer') || '').hostname; } catch {}
  const row = {t: new Date().toISOString(), e, bot: BOT.test(ua) ? 1 : 0, src: clean(req.query.src || req.body?.src || '', 60), ref, ...extra};
  fs.appendFile(DATA + '/events.jsonl', JSON.stringify(row) + '\n', () => {});
  console.log('[ev] ' + JSON.stringify(row));
}
const packFile = DATA + '/packs.json';
const loadPacks = () => { try { return JSON.parse(fs.readFileSync(packFile, 'utf8')); } catch { return {}; } };
const savePacks = o => fs.writeFileSync(packFile, JSON.stringify(o));
app.disable('x-powered-by');
app.use(express.json({limit: '512kb'}));
app.use(express.static('public'));

const esc = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const clean = (v, n) => String(v || '').replace(/[<>]/g, '').trim().slice(0, n || 120);
// 10/12 : les homonymes sont conserves (un certificat par ligne). Les sessions payees avant ce
// correctif portent un hash calcule sur la liste dedupliquee (pas de metadata hv) : on le recalcule
// pour qu'une ancienne session reste livrable.
const splitNames = t => String(t || '').split(/[\n;]+/).map(s => s.split(',')[0].trim()).filter(Boolean);
const parseNames = (t, lang, legacyOk) => {
  const all = splitNames(t);
  const uniq = [...new Set(all)];
  if (all.length > MAX_NAMES && !(legacyOk && uniq.length <= MAX_NAMES)) throw new Error(lang === 'fr' ? 'Maximum 200 participants par lot. Repartissez la liste en plusieurs lots.' : 'Maximum 200 attendees per batch. Split the list into multiple batches.');
  if (!all.length) throw new Error('Add at least one name.');
  if (all.some(n => n.length > 60)) throw new Error('Names are limited to 60 characters.');
  return all;
};
const canon = (event, date, organizer, names) => JSON.stringify({event, date, organizer, names});

function wrap(text, font, size, maxW) {
  const words = String(text).split(/\s+/); const lines = []; let cur = '';
  for (const w of words) { const t = cur ? cur + ' ' + w : w; if (font.widthOfTextAtSize(t, size) > maxW && cur) { lines.push(cur); cur = w; } else cur = t; }
  if (cur) lines.push(cur); return lines;
}

async function certPage(doc, {event, date, organizer, name, watermark, lang}) {
  const page = doc.addPage([841.89, 595.28]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const navy = rgb(0.10, 0.17, 0.33), gold = rgb(0.72, 0.53, 0.20), grey = rgb(0.35, 0.37, 0.42);
  const W = page.getWidth(), H = page.getHeight(), cx = W / 2;
  page.drawRectangle({x: 16, y: 16, width: W - 32, height: H - 32, borderColor: gold, borderWidth: 2.5});
  page.drawRectangle({x: 23, y: 23, width: W - 46, height: H - 46, borderColor: navy, borderWidth: 0.8});
  const ctr = (txt, y, size, f, c) => page.drawText(txt, {x: cx - f.widthOfTextAtSize(txt, size) / 2, y, size, font: f, color: c});
  ctr(lang === 'fr' ? "CERTIFICAT D'EVENEMENT" : 'EVENT CERTIFICATE', H - 78, 27, bold, navy);
  page.drawRectangle({x: cx - 60, y: H - 92, width: 120, height: 2, color: gold});
  ctr(lang === 'fr' ? 'atteste que' : 'certifies that', H - 140, 15, font, grey);
  const nameLines = wrap(name, bold, 34, W - 160);
  nameLines.forEach((l, i) => ctr(l, H - 185 - i * 40, 34, bold, navy));
  const yEv = H - 185 - nameLines.length * 40 - 26;
  const evLines = wrap(event, font, 19, W - 140);
  evLines.forEach((l, i) => ctr(l, yEv - i * 24, 19, font, grey));
  const yDt = yEv - evLines.length * 24 - 30;
  ctr((lang === 'fr' ? 'a participe le ' : 'participated on ') + date, yDt, 15, font, grey);
  page.drawLine({start: {x: 90, y: 90}, end: {x: 330, y: 90}, thickness: 0.8, color: grey});
  page.drawLine({start: {x: W - 330, y: 90}, end: {x: W - 90, y: 90}, thickness: 0.8, color: grey});
  page.drawText(organizer, {x: 90, y: 74, size: 13, font: bold, color: navy});
  page.drawText(lang === 'fr' ? 'Organisateur' : 'Organizer', {x: 90, y: 60, size: 10, font, color: grey});
  page.drawText(lang === 'fr' ? 'Signature' : 'Signature', {x: W - 330, y: 60, size: 10, font, color: grey});
  if (watermark) page.drawText(lang === 'fr' ? 'APERCU GRATUIT' : 'FREE PREVIEW', {x: 130, y: H / 2 - 27, size: 54, font: bold, color: rgb(0.75, 0.12, 0.12), opacity: 0.16, rotate: degrees(-24)});
}

export async function buildZip(event, date, organizer, names, lang) {
  const zip = new JSZip();
  for (const [index, name] of names.entries()) {
    const doc = await PDFDocument.create();
    await certPage(doc, {event, date, organizer, name, watermark: false, lang});
    const safe = name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'certificat';
    zip.file(`certificat-${String(index + 1).padStart(3, '0')}-${safe}.pdf`, Buffer.from(await doc.save()));
  }
  return zip.generateAsync({type: 'nodebuffer', compression: 'DEFLATE'});
}

const stripePost = async (path, params) => {
  const r = await fetch('https://api.stripe.com' + path, {method: 'POST', headers: {Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded'}, body: params});
  return {ok: r.ok, json: await r.json()};
};
const stripeGet = async path => {
  const r = await fetch('https://api.stripe.com' + path, {headers: {Authorization: `Bearer ${key}`}});
  return {ok: r.ok, json: await r.json()};
};

const getPayload = (req, legacyOk) => {
  const lang = req.body.lang === 'fr' ? 'fr' : 'en';
  const event = clean(req.body.event, 120), date = clean(req.body.date, 40), organizer = clean(req.body.organizer, 80);
  if (!event) throw new Error(lang === 'fr' ? 'Indiquez le nom de l\'evenement.' : 'Enter the event name.');
  const names = parseNames(req.body.names, lang, legacyOk);
  return {lang, event, date, organizer, names};
};

async function validatePrintable({lang, event, date, organizer, names}) {
  const doc = await PDFDocument.create();
  const fonts = await Promise.all([doc.embedFont(StandardFonts.Helvetica), doc.embedFont(StandardFonts.HelveticaBold)]);
  try {
    for (const text of [event, date, organizer, ...names]) for (const font of fonts) font.encodeText(text);
  } catch {
    throw new Error(lang === 'fr' ? 'Certains caracteres ne sont pas pris en charge dans les PDF. Modifiez le texte avant de payer.' : 'Some characters are not supported in PDF certificates. Please change the text before paying.');
  }
}

app.post('/api/preview', async (req, res) => {
  try {
    const {lang, event, date, organizer, names} = getPayload(req);
    await validatePrintable({lang, event, date, organizer, names});
    const doc = await PDFDocument.create();
    for (const name of names.slice(0, SAMPLE)) {
      const one = await PDFDocument.create();
      await certPage(one, {event, date, organizer, name, watermark: true, lang});
      const [p] = await doc.copyPages(one, [0]);
      doc.addPage(p);
    }
    ev('preview', req, {n: names.length, lang});
    res.set({'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="apercu.pdf"', 'Cache-Control': 'no-store'}).send(Buffer.from(await doc.save()));
  } catch (e) { res.status(400).json({error: e.message}); }
});

app.post('/api/checkout', async (req, res) => {
  try {
    if (process.env.ENABLE_CHECKOUT !== '1' || !key) throw new Error('Checkout is unavailable.');
    const {lang, event, date, organizer, names} = getPayload(req);
    await validatePrintable({lang, event, date, organizer, names});
    const plan = ['month', 'pack5'].includes(req.body.plan) ? req.body.plan : 'lot';
    const hash = sha(canon(event, date, organizer, names));
    const root = lang === 'fr' ? '/fr' : '/';
    const p = new URLSearchParams();
    p.set('success_url', base + root + '?session_id={CHECKOUT_SESSION_ID}');
    p.set('cancel_url', base + root + '?cancelled=1');
    p.set('metadata[project]', 'certificats');
    p.set('metadata[plan]', plan);
    p.set('metadata[hash]', hash);
    p.set('metadata[hv]', '2');
    p.set('metadata[count]', String(names.length));
    p.set('metadata[lang]', lang);
    p.set('metadata[src]', clean(req.body.src, 60));
    p.set('consent_collection[terms_of_service]', 'required');
    p.set('custom_text[terms_of_service_acceptance][message]', `I agree to the [terms of sale](${base}/terms) and request immediate delivery. / J'accepte les [CGV](${base}/terms) et demande la livraison immediate.`);
    if (plan === 'month') {
      p.set('mode', 'subscription');
      p.set('line_items[0][quantity]', '1');
      p.set('line_items[0][price_data][currency]', 'eur');
      p.set('line_items[0][price_data][unit_amount]', '1900');
      p.set('line_items[0][price_data][recurring][interval]', 'month');
      p.set('line_items[0][price_data][product_data][name]', 'Certificats d\'evenement, illimite, 19 EUR/mois / Unlimited event certificates');
    } else if (plan === 'pack5') {
      p.set('mode', 'payment');
      p.set('line_items[0][quantity]', '1');
      p.set('line_items[0][price_data][currency]', 'eur');
      p.set('line_items[0][price_data][unit_amount]', '4900');
      p.set('line_items[0][price_data][product_data][name]', 'Pack 5 lots de certificats PDF (jusqu\'a 200 chacun), 49 EUR / Pack of 5 certificate batches (up to 200 each)');
    } else {
      p.set('mode', 'payment');
      p.set('line_items[0][quantity]', '1');
      p.set('line_items[0][price_data][currency]', 'eur');
      p.set('line_items[0][price_data][unit_amount]', '1900');
      p.set('line_items[0][price_data][product_data][name]', `Lot de ${names.length} certificats PDF (jusqu'a 200), 19 EUR / Batch of ${names.length} PDF certificates (up to 200)`);
    }
    // 07/12 levier wgmanager : moyens de paiement explicites (EUR one-time -> klarna/p24/bancontact/eps/ideal applicables)
    // abonnement : klarna/p24/bancontact/eps/ideal refuses par Stripe en mode subscription (503 le 21/12)
    (plan === 'month' ? ['card', 'link'] : ['card', 'link', 'klarna', 'p24', 'bancontact', 'eps', 'ideal']).forEach((t, i) => p.set(`payment_method_types[${i}]`, t));
    const r = await stripePost('/v1/checkout/sessions', p);
    if (!r.ok || !r.json.url) throw new Error('Checkout is unavailable.');
    ev('checkout', req, {plan, n: names.length, lang});
    res.json({url: r.json.url});
  } catch (e) { res.status(503).json({error: e.message}); }
});

app.post('/api/ev', (req, res) => {
  const e = req.body?.e === 'csv_import' ? 'csv_import' : null;
  if (e) ev(e, req, {n: Math.min(Number(req.body.n) || 0, 100000), lang: req.body.lang === 'fr' ? 'fr' : 'en'});
  res.status(204).end();
});

app.post('/api/download', async (req, res) => {
  try {
    const id = String(req.body.session_id || '');
    if (!/^cs_(live|test)_[a-zA-Z0-9]+$/.test(id) || !key) return res.status(403).json({error: 'Payment not verified.'});
    const payload = getPayload(req, true);
    const {lang, event, date, organizer} = payload;
    let names = payload.names;
    await validatePrintable(payload);
    const uniq = [...new Set(names)];
    const hash = sha(canon(event, date, organizer, names)), legacy = sha(canon(event, date, organizer, uniq));
    const r = await stripeGet(`/v1/checkout/sessions/${id}`);
    const s = r.json;
    if (!r.ok || s.metadata?.project !== 'certificats') return res.status(403).json({error: 'Payment not verified.'});
    const v2 = s.metadata.hv === '2';
    // Liste de plus de 200 lignes toleree seulement pour une ancienne session de lot reglee sur la liste dedupliquee.
    if (names.length > MAX_NAMES) {
      if (v2 || s.metadata.plan !== 'lot' || s.metadata.hash !== legacy) return res.status(400).json({error: lang === 'fr' ? 'Maximum 200 participants par lot. Repartissez la liste en plusieurs lots.' : 'Maximum 200 attendees per batch. Split the list into multiple batches.'});
      names = uniq;
    }
    let left = '';
    if (s.metadata.plan === 'lot') {
      if (s.metadata.hash !== (v2 ? hash : legacy) || s.payment_status !== 'paid' || s.status !== 'complete' || s.amount_total !== 1900 || s.currency !== 'eur') return res.status(403).json({error: 'Payment not verified for this list.'});
    } else if (s.metadata.plan === 'pack5') {
      if (s.payment_status !== 'paid' || s.status !== 'complete' || s.amount_total !== 4900 || s.currency !== 'eur') return res.status(403).json({error: 'Payment not verified.'});
    } else {
      if (s.mode !== 'subscription' || !s.subscription) return res.status(403).json({error: 'Subscription not verified.'});
      const sub = await stripeGet(`/v1/subscriptions/${s.subscription}`);
      if (!sub.ok || !['active', 'trialing'].includes(sub.json.status)) return res.status(403).json({error: 'Subscription not active.'});
    }
    const zip = await buildZip(event, date, organizer, names, lang);
    if (s.metadata.plan === 'pack5') {
      const packs = loadPacks(); const used = packs[id] || [];
      // Entrees v2 prefixees "2:" (liste complete) ; entrees sans prefixe = lots consommes avant le 10/12 (liste dedupliquee).
      if (!used.includes('2:' + hash) && !used.includes(legacy)) {
        if (used.length >= PACK_LOTS) return res.status(403).json({error: lang === 'fr' ? 'Les 5 lots du pack sont utilises.' : 'All 5 batches of this pack are used.'});
        used.push('2:' + hash); packs[id] = used; savePacks(packs);
      }
      left = String(PACK_LOTS - used.length);
    }
    ev('download', req, {plan: s.metadata.plan, n: names.length, lang});
    if (left) res.set('X-Pack-Left', left);
    res.set({'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="certificats.zip"', 'Cache-Control': 'no-store'}).send(zip);
  } catch (e) { res.status(400).json({error: e.message}); }
});

const shell = (lang, title, body) => `<!doctype html><html lang="${lang}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><meta name="description" content="${esc(lang === 'fr' ? 'Generez des certificats d\'evenement PDF en 5 minutes, sans compte ni abonnement. Apercu gratuit, lot jusqu\'a 200 certificats a 19 EUR.' : 'Generate event certificate PDFs in 5 minutes, no account, no subscription. Free preview, batch up to 200 certificates for 19 EUR.')}"><link rel="stylesheet" href="/style.css"><header><a class="brand" href="${lang === 'fr' ? '/fr' : '/'}">Certificats Minute</a><nav><a href="${lang === 'fr' ? '/' : '/fr'}">${lang === 'fr' ? 'English' : 'Francais'}</a><a href="/legal">Legal</a><a href="/terms">CGV</a></nav></header><main>${body}</main><footer>Certificats Minute, service de Eric LEROY (voir <a href="/legal">mentions legales</a>). Hebergement : Contabo GmbH, Munich, Allemagne. Paiement Stripe.</footer></html>`;

const form = lang => {
  const fr = lang === 'fr';
  const t = {
    event: fr ? "Nom de l'evenement" : 'Event name',
    date: fr ? 'Date (ex. 12 juin 2027)' : 'Date (e.g. 12 June 2027)',
    org: fr ? 'Organisateur (signature)' : 'Organizer (signature)',
    names: fr ? 'Participants, un nom par ligne (jusqu\'a 200)' : 'Attendees, one name per line (up to 200)',
    preview: fr ? 'Echantillon gratuit (10 certificats filigranes)' : 'Free sample (10 watermarked certificates)',
    pack: fr ? 'Pack 5 lots, 49 EUR' : 'Pack of 5 batches, 49 EUR',
    usepack: fr ? 'Utiliser un lot de mon pack' : 'Use a batch from my pack',
    csv: fr ? 'Importer un CSV ou Excel exporte en CSV (1re colonne = nom)' : 'Import a CSV (first column = name)',
    lot: fr ? 'Acheter le lot, 19 EUR' : 'Buy the batch, 19 EUR',
    month: fr ? 'Illimite, 19 EUR/mois' : 'Unlimited, 19 EUR/month',
    ph: fr ? 'Marie Dupont\nJean Martin\n...' : 'Jane Doe\nJohn Smith\n...'
  };
  return `<div class="card"><label>${t.event}</label><input id="event" maxlength="120" value="${fr ? 'Seminaire annuel 2027' : 'Annual seminar 2027'}"><label>${t.date}</label><input id="date" maxlength="40" value="12/12/2026"><label>${t.org}</label><input id="organizer" maxlength="80" value="${fr ? 'Association Horizon' : 'Horizon Association'}"><label>${t.csv}</label><input type="file" id="csv" accept=".csv,.txt,text/csv,text/plain"><label>${t.names}</label><textarea id="names" placeholder="${esc(t.ph)}">Jane Doe
John Smith
Marie Dupont</textarea><div class="err" id="err"></div><div><button class="ghost" id="bprev">${t.preview}</button> <button class="gold" id="blot">${t.lot}</button> <button class="gold" id="bpack">${t.pack}</button> <button id="bmonth">${t.month}</button> <button class="gold" id="buse" hidden>${t.usepack}</button></div><p class="note" id="packinfo"></p><p class="note">${fr ? 'Echantillon gratuit : jusqu\'a 10 certificats PDF filigranes, sans compte ni paiement. Achat : ZIP de tous les certificats PDF sans filigrane, telecharge immediatement apres paiement Stripe. Lot : jusqu\'a 200 certificats pour 19 EUR. Pack : 5 lots (5 evenements ou 5 listes) pour 49 EUR, a utiliser depuis ce navigateur. Illimite : 19 EUR par mois, resiliable a tout moment.' : 'Free sample: up to 10 watermarked PDF certificates, no account, no payment. Purchase: ZIP of all certificate PDFs without watermark, downloaded immediately after Stripe payment. Batch: up to 200 certificates for 19 EUR. Pack: 5 batches (5 events or 5 lists) for 49 EUR, used from this browser. Unlimited: 19 EUR per month, cancel anytime.'}</p></div>
<script>
const \$ = id => document.getElementById(id);
const F = ['event','date','organizer','names'];
const src = new URLSearchParams(location.search).get('src') || sessionStorage.getItem('cm_src') || '';
if (src) sessionStorage.setItem('cm_src', src);
try { const saved = JSON.parse(localStorage.getItem('cm_form') || 'null'); if (saved) F.forEach(k => { if (saved[k] != null) \$(k).value = saved[k]; }); } catch (e) {}
const save = () => localStorage.setItem('cm_form', JSON.stringify(Object.fromEntries(F.map(k => [k, \$(k).value]))));
F.forEach(k => \$(k).addEventListener('input', save));
async function payload(plan){ return {lang:'${lang}', event:\$('event').value, date:\$('date').value, organizer:\$('organizer').value, names:\$('names').value, plan, src}; }
\$('csv').onchange = async () => { const f = \$('csv').files[0]; if (!f) return; const txt = await f.text(); let rows = txt.split(/\\r?\\n/).map(l => l.split(/[;,\\t]/)[0].replace(/^["']|["']$/g, '').trim()).filter(Boolean); if (rows.length && /^(nom|name|names|participant|participants|full ?name|nom complet|prenom nom)$/i.test(rows[0])) rows.shift(); \$('names').value = rows.join('\\n'); save(); fetch('/api/ev',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({e:'csv_import', n:rows.length, lang:'${lang}', src})}); };
\$('bprev').onclick = async () => { \$('err').textContent=''; save(); const r = await fetch('/api/preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(await payload())}); if(!r.ok){\$('err').textContent=(await r.json()).error;return;} const b=await r.blob(); const a=document.createElement('a'); a.href=URL.createObjectURL(b); a.target='_blank'; a.click(); };
async function buy(plan){ \$('err').textContent=''; save(); const r = await fetch('/api/checkout',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(await payload(plan))}); const j=await r.json(); if(!r.ok||!j.url){\$('err').textContent=j.error;return;} location.href=j.url; }
\$('blot').onclick=()=>buy('lot'); \$('bpack').onclick=()=>buy('pack5'); \$('bmonth').onclick=()=>buy('month');
function showPack(){ const id = localStorage.getItem('cm_pack'), left = localStorage.getItem('cm_pack_left'); if (id && left !== '0') { \$('buse').hidden = false; \$('packinfo').textContent = ('${lang}'==='fr' ? 'Pack actif, lots restants : ' : 'Active pack, batches left: ') + (left || '5') + ' (' + id.slice(-8) + ')'; } else { \$('buse').hidden = true; \$('packinfo').textContent = ''; } }
async function download(id){ save(); const r=await fetch('/api/download',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(Object.assign(await payload(),{session_id:id}))}); if(!r.ok){\$('err').textContent=(await r.json()).error;return;} const left=r.headers.get('X-Pack-Left'); if(left!==null){ localStorage.setItem('cm_pack', id); localStorage.setItem('cm_pack_left', left); } const b=await r.blob(); const a=document.createElement('a'); a.href=URL.createObjectURL(b); a.download='certificats.zip'; a.click(); showPack(); }
\$('buse').onclick=()=>{ \$('err').textContent=''; download(localStorage.getItem('cm_pack')); };
showPack();
const q=new URLSearchParams(location.search);
if(q.get('session_id')){ download(q.get('session_id')).then(()=>history.replaceState(null,'',location.pathname)); }
</script>`;
};

app.get('/', (req, res) => (ev('visit', req, {lang: 'en'}), res.send(shell('en', 'Event certificates in 5 minutes, no account, no subscription', `
<h1>Event certificates in 5 minutes</h1>
<p class="lead">Paste your attendee list, get a ZIP of ready-to-print PDF certificates. No account, no subscription. Free watermarked sample of up to 10 certificates, no payment.</p>
<p><a href="#event" style="display:inline-block;background:#b88733;color:#fff;font-weight:700;padding:14px 22px;border-radius:8px;text-decoration:none">Make my certificates, free sample</a></p>
<ul class="steps"><li>Fill in the event, date, organizer and names (one per line, up to 200).</li><li>Import a CSV or paste names, then open the free sample (10 watermarked certificates).</li><li>Pay once (19 EUR, batch up to 200), take a pack of 5 batches for 49 EUR, or 19 EUR/month unlimited, and download the ZIP instantly.</li></ul>
<div class="prices"><div class="price"><b>19 EUR</b> one-time<small>Batch of up to 200 certificates, delivered as a ZIP of PDFs.</small></div><div class="price"><b>49 EUR</b> pack of 5<small>5 batches of up to 200 certificates each, for 5 events or training sessions.</small></div><div class="price"><b>19 EUR / month</b><small>Unlimited certificates while your subscription is active. Cancel anytime.</small></div></div>
<p class="note"><b>Automatic PDF invoice</b> with every payment. For training organizations (Qualiopi certification in France): OPCO funding or payment by purchase order available on request, same price.</p>
${form('en')}`))));

app.get('/fr', (req, res) => (ev('visit', req, {lang: 'fr'}), res.send(shell('fr', 'Certificats d\'evenement en 5 minutes, sans compte ni abonnement', `
<h1>Certificats d'evenement en 5 minutes</h1>
<p class="lead">Collez votre liste de participants, recevez un ZIP de certificats PDF prets a imprimer. Sans compte, sans abonnement. Echantillon gratuit de 10 certificats filigranes, sans paiement.</p>
<p><a href="#event" style="display:inline-block;background:#b88733;color:#fff;font-weight:700;padding:14px 22px;border-radius:8px;text-decoration:none">Creer mes certificats, echantillon gratuit</a></p>
<ul class="steps"><li>Renseignez l'evenement, la date, l'organisateur et les noms (un par ligne, jusqu'a 200).</li><li>Importez un CSV ou collez les noms, puis ouvrez l'echantillon gratuit (10 certificats filigranes).</li><li>Payez une fois (19 EUR, lot jusqu'a 200), prenez un pack de 5 lots a 49 EUR, ou 19 EUR/mois en illimite, et telechargez le ZIP instantanement.</li></ul>
<div class="prices"><div class="price"><b>19 EUR</b> en une fois<small>Lot de jusqu'a 200 certificats, livre sous forme de ZIP de PDF.</small></div><div class="price"><b>49 EUR</b> pack de 5<small>5 lots de jusqu'a 200 certificats, pour 5 evenements ou 5 sessions de formation.</small></div><div class="price"><b>19 EUR / mois</b><small>Certificats illimites tant que l'abonnement est actif. Resiliation a tout moment.</small></div></div>
<p class="note"><b>Facture PDF automatique</b> jointe a chaque paiement. Organismes de formation (Qualiopi) : paiement OPCO / bon de commande sur demande, au meme prix.</p>
${form('fr')}`))));

const legalBody = `<h1>Mentions legales / Legal notice</h1>
<p><b>FR.</b> Editeur : Eric LEROY, entrepreneur individuel, 18bis rue Bricka, 06160 Juan-les-Pins, France. SIRET 504 527 763 00024 ; SIREN 504 527 763. TVA non applicable, art. 293 B CGI. Directeur de la publication : Eric LEROY. Telephone : +33 6 79 04 78 65. Courriel : ads.ericgerard@gmail.com. Hebergement : Contabo GmbH, Aschauer Straße 32a, 81549 Munich, Allemagne.</p>
<p><b>EN.</b> Publisher: Eric LEROY, sole proprietor, 18bis rue Bricka, 06160 Juan-les-Pins, France. SIRET 504 527 763 00024 ; SIREN 504 527 763. VAT not applicable, art. 293 B CGI. Publication director: Eric LEROY. Phone: +33 6 79 04 78 65. Email: ads.ericgerard@gmail.com. Hosting: Contabo GmbH, Aschauer Straße 32a, 81549 Munich, Germany.</p>
<h2>Confidentialite / Privacy</h2>
<p><b>FR.</b> Votre liste de noms est envoyee au serveur uniquement pour generer vos certificats, en memoire, et n'est pas conservee. Le paiement est traite par Stripe. Aucun traceur publicitaire. Contactez-nous pour toute demande d'acces, de correction ou de suppression.</p>
<p><b>EN.</b> Your name list is sent to the server only to generate your certificates, in memory, and is not stored. Payment is processed by Stripe. No advertising trackers. Contact us for any access, correction or deletion request.</p>`;
app.get('/legal', (req, res) => res.send(shell('en', 'Legal notice', legalBody)));

const termsBody = `<h1>CGV / Terms of sale</h1>
<p><b>FR.</b> Certificats Minute est exploite par Eric LEROY (voir <a href="/legal">mentions legales</a>). Offre 1 : lot de jusqu'a 200 certificats PDF pour 19 EUR, paiement unique, livraison immediate d'un fichier ZIP apres confirmation Stripe. Offre 2 : pack de 5 lots (jusqu'a 200 certificats chacun) pour 49 EUR, paiement unique, chaque lot est consomme au premier telechargement d'une nouvelle liste depuis le navigateur ayant paye. Offre 3 : 19 EUR par mois, certificats illimites tant que l'abonnement est actif, resiliable a tout moment depuis le portail Stripe. Aucun compte requis. Les certificats sont generes a partir des informations fournies par l'acheteur, qui s'engage a disposer des droits sur les noms et contenus utilises. Droit de retractation : le telechargement immediat vaut demande d'execution immediate ; les demandes de remboursement sont traitees manuellement via la page de contact Stripe ou par courriel. Droit francais applicable, sous reserve des protections imperatives du consommateur.</p>
<p><b>EN.</b> Certificats Minute is operated by Eric LEROY (see <a href="/legal">legal notice</a>). Offer 1: batch of up to 200 PDF certificates for 19 EUR, one-time payment, immediate delivery of a ZIP file after Stripe confirms payment. Offer 2: pack of 5 batches (up to 200 certificates each) for 49 EUR, one-time payment, each batch is used at the first download of a new list from the browser that paid. Offer 3: 19 EUR per month, unlimited certificates while the subscription is active, cancel anytime from the Stripe portal. No account required. Certificates are generated from the information provided by the buyer, who undertakes to hold the rights to the names and content used. Withdrawal right: immediate download constitutes a request for immediate execution; refund requests are handled manually via the Stripe receipt page or by email. French law applies, subject to mandatory consumer protections.</p>`;
app.get('/terms', (req, res) => res.send(shell('en', 'Terms of sale', termsBody)));

app.get('/sitemap.xml', (req, res) => res.type('application/xml').send(`<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${base}/</loc></url><url><loc>${base}/fr</loc></url><url><loc>${base}/legal</loc></url><url><loc>${base}/terms</loc></url></urlset>`));
app.get('/robots.txt', (req, res) => res.type('text').send(`User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${base}/sitemap.xml\n`));

app.listen(PORT, '127.0.0.1', () => console.log('certificats listening on ' + PORT));
