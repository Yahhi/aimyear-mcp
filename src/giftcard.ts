/**
 * The gift postcard: for a buyer who has no email for the person, or wants to hand the gift
 * over in a chat or on paper. GET /gift/card?code=… (linked from the buyer's email) shows the
 * gift on one of ten pictures; the browser draws the card on a canvas: the picture with the
 * name, message and sender in its empty part, and a tear-off strip with the code and a QR code
 * that opens the redeem page. Share (the phone's share sheet), download, print, copy the link.
 * The pictures are in assets/gift-cards/ (1500 x 1862 JPEG, plus a -thumb), served at
 * /gift/cards/. Nothing is stored: the picture choice lives in the URL (&d=).
 */
import { fileURLToPath } from 'node:url';
import qrcode from 'qrcode-generator';
import { esc, redeemUrl, shell, type Gift } from './gift.js';
export { cardUrl } from './gift.js';

/** box: the empty part of the picture for the text, as fractions [left, top, right, bottom]. */
export interface CardDesign { id: string; name: string; dark: boolean; box: [number, number, number, number] }

export const CARD_DESIGNS: readonly CardDesign[] = [
  { id: 'sunrise', name: 'Path at sunrise', dark: false, box: [0.10, 0.06, 0.90, 0.36] },
  { id: 'winter', name: 'Winter window', dark: true, box: [0.08, 0.05, 0.92, 0.34] },
  { id: 'plane', name: 'Paper plane', dark: false, box: [0.10, 0.06, 0.90, 0.40] },
  { id: 'target', name: 'On target', dark: false, box: [0.17, 0.11, 0.83, 0.34] },
  { id: 'summit', name: 'The summit', dark: false, box: [0.12, 0.08, 0.88, 0.37] },
  { id: 'seedling', name: 'Seedling', dark: false, box: [0.15, 0.08, 0.85, 0.33] },
  { id: 'balloon', name: 'Balloon at dawn', dark: false, box: [0.12, 0.08, 0.88, 0.40] },
  { id: 'fireworks', name: 'Fireworks', dark: true, box: [0.08, 0.06, 0.92, 0.37] },
  { id: 'compass', name: 'Compass and notebook', dark: false, box: [0.10, 0.06, 0.90, 0.42] },
  { id: 'giftbox', name: 'Gift with an arrow', dark: false, box: [0.19, 0.10, 0.81, 0.35] },
];
export const CARD_IMAGE = { w: 1500, h: 1862 } as const;
export const CARD_DIR = fileURLToPath(new URL('../assets/gift-cards/', import.meta.url));

/** The QR code as rows of '0'/'1', drawn by the page (no image round trip, no library in the browser). */
export function qrRows(text: string): string[] {
  const q = qrcode(0, 'M');
  q.addData(text); q.make();
  const n = q.getModuleCount(), rows: string[] = [];
  for (let r = 0; r < n; r++) { let s = ''; for (let c = 0; c < n; c++) s += q.isDark(r, c) ? '1' : '0'; rows.push(s); }
  return rows;
}

const CARD_STYLE = `main{max-width:520px}
.picker{display:grid;grid-template-columns:repeat(5,1fr);gap:8px;margin:0 0 16px}
.picker button{padding:0;margin:0;min-height:0;border:2px solid transparent;border-radius:8px;overflow:hidden;line-height:0;background:none}
.picker button[aria-pressed=true]{border-color:var(--accent)}
.picker img{width:100%;aspect-ratio:1500/1862;object-fit:cover}
#preview{width:100%;border-radius:10px;border:1px solid var(--line);margin:0 0 16px;display:block;min-height:200px;background:var(--soft)}
.row{display:flex;gap:8px}.row button{flex:1}
@media print{@page{margin:0}body{background:#fff;display:block;padding:0}main{border:0;padding:0;max-width:none;background:#fff}
main>*:not(#preview){display:none!important}#preview{width:100mm;margin:12mm auto;border:0;border-radius:0}}`;

/** The postcard page for one gift. The gift's words go in as JSON, never as HTML. */
export function cardPage(g: Gift, base: URL, nonce: string, design: string | null): string {
  const link = redeemUrl(base, g.code);
  const o = g.order;
  const data = JSON.stringify({
    to: o.to_name, from: o.from_name, message: o.message, code: g.code, link,
    where: `${base.host}/gift/redeem`, qr: qrRows(link), designs: CARD_DESIGNS, img: CARD_IMAGE,
    start: CARD_DESIGNS.some(d => d.id === design) ? design : CARD_DESIGNS[0].id,
  }).replace(/</g, '\\u003c');
  const thumbs = CARD_DESIGNS.map(d => `<button type="button" data-id="${d.id}" aria-pressed="false" title="${esc(d.name)}"><img src="/gift/cards/${d.id}-thumb.jpg" alt="${esc(d.name)}"></button>`).join('');
  const used = g.status === 'redeemed' ? `<p class="test">${esc(o.to_name)} already redeemed this gift. The card still works as a keepsake.</p>` : '';
  const body = `<h1>A postcard for ${esc(o.to_name)}</h1>
<p>Pick a picture. The card has your message, the gift code and a QR code that opens the redeem page. Send it in any chat, or print it.</p>
${used}
<div class="picker" id="picker">${thumbs}</div>
<img id="preview" alt="The postcard">
<div class="row"><button class="go hide" id="share" type="button">Share</button><button class="go" id="save" type="button">Download image</button></div>
<div class="row"><button id="print" type="button">Print</button><button id="copy" type="button">Copy the redeem link</button></div>
<p id="msg" class="small" role="status"></p>
<p class="small">Anyone who has this card or the link can redeem the gift, so send it only to ${esc(o.to_name)}. The 3 months start on the day they redeem; the code doesn't expire.</p>
<script id="cfg" type="application/json">${data}</script>
<script nonce="${nonce}">
(function () {
  var cfg = JSON.parse(document.getElementById('cfg').textContent);
  var $ = function (id) { return document.getElementById(id); };
  var say = function (t) { $('msg').textContent = t || ''; };
  var W = cfg.img.w, IH = cfg.img.h, BAND = 470;
  var SERIF = '"Iowan Old Style","Palatino Linotype",Palatino,"Book Antiqua",Georgia,serif';
  var SANS = '-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';
  var MONO = 'ui-monospace,"SF Mono",Menlo,Consolas,"Courier New",monospace';
  var cv = document.createElement('canvas'); cv.width = W; cv.height = IH + BAND;
  var ctx = cv.getContext('2d');
  var images = {}, current = null, blob = null, url = null;

  function load(d) {
    if (!images[d.id]) images[d.id] = new Promise(function (ok, no) {
      var im = new Image(); im.onload = function () { ok(im); }; im.onerror = no; im.src = '/gift/cards/' + d.id + '.jpg';
    });
    return images[d.id];
  }
  // Lines that fit maxW; a word too long for a line is cut by letters.
  function wrap(text, maxW) {
    var out = [];
    text.split(/\\n+/).forEach(function (para) {
      var line = '';
      para.split(/\\s+/).filter(Boolean).forEach(function (w) {
        while (ctx.measureText(w).width > maxW && w.length > 1) {
          var i = w.length; while (i > 1 && ctx.measureText(w.slice(0, i)).width > maxW) i--;
          if (line) { out.push(line); line = ''; }
          out.push(w.slice(0, i)); w = w.slice(i);
        }
        var t = line ? line + ' ' + w : w;
        if (ctx.measureText(t).width > maxW && line) { out.push(line); line = w; } else line = t;
      });
      if (line) out.push(line);
    });
    return out;
  }
  function sizeToFit(text, font, start, min, maxW) {
    var s = start; ctx.font = font(s);
    while (s > min && ctx.measureText(text).width > maxW) { s -= 2; ctx.font = font(s); }
    return s;
  }

  function draw(d, im) {
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.drawImage(im, 0, 0, W, IH);
    var bx = d.box[0] * W, by = d.box[1] * IH, bw = (d.box[2] - d.box[0]) * W, bh = (d.box[3] - d.box[1]) * IH;
    var ink = d.dark ? '#f6eedf' : '#2a211b', accent = d.dark ? '#e3c27a' : '#a4502f', cx = bx + bw / 2;
    ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic'; ctx.fillStyle = ink;
    var title = 'For ' + cfg.to;
    var ts = sizeToFit(title, function (s) { return '600 ' + s + 'px ' + SERIF; }, 112, 44, bw);
    var fs = 48, fromH = fs * 1.9, size = 0, lh = 0, lines = [];
    if (cfg.message) {
      var room = bh - ts - fromH;
      size = 62;
      for (;;) {
        ctx.font = 'italic ' + size + 'px ' + SERIF; lh = size * 1.32;
        lines = wrap(cfg.message, bw);
        if (lines.length * lh + size * 0.5 <= room || size <= 28) break;
        size -= 2;
      }
      var fit = Math.max(1, Math.floor((room - size * 0.5) / lh));
      if (lines.length > fit) { lines = lines.slice(0, fit); lines[fit - 1] = lines[fit - 1].replace(/\\s*\\S*$/, '') + '…'; }
    }
    // The block (title, message, sender) sits in the middle of the empty part.
    var blockH = ts + (lines.length ? size * 0.5 + lines.length * lh : 0) + fromH;
    var y = by + Math.max(0, (bh - blockH) / 2) + ts;
    ctx.font = '600 ' + ts + 'px ' + SERIF;
    ctx.fillText(title, cx, y, bw);
    if (lines.length) {
      ctx.font = 'italic ' + size + 'px ' + SERIF;
      y += size * 0.5;
      lines.forEach(function (l) { y += lh; ctx.fillText(l, cx, y, bw); });
    }
    ctx.font = fs + 'px ' + SERIF; ctx.fillStyle = accent;
    ctx.fillText('from ' + cfg.from, cx, y + fs * 1.7, bw);

    // The tear-off strip: code, where to redeem, QR.
    ctx.fillStyle = '#fbf7f1'; ctx.fillRect(0, IH, W, BAND);
    ctx.strokeStyle = '#cdbfae'; ctx.lineWidth = 3; ctx.setLineDash([16, 12]);
    ctx.beginPath(); ctx.moveTo(0, IH + 2); ctx.lineTo(W, IH + 2); ctx.stroke(); ctx.setLineDash([]);
    var n = cfg.qr.length, qs = 340, cell = qs / (n + 8), qx = W - 64 - qs, qy = IH + (BAND - qs) / 2;
    ctx.fillStyle = '#ffffff'; ctx.fillRect(qx, qy, qs, qs);
    ctx.fillStyle = '#1d1b19';
    for (var r = 0; r < n; r++) for (var c = 0; c < n; c++) if (cfg.qr[r].charAt(c) === '1') ctx.fillRect(qx + (c + 4) * cell, qy + (r + 4) * cell, cell + 0.5, cell + 0.5);
    var lx = 72, lw = qx - 56 - lx;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#8a7f73'; ctx.font = '700 34px ' + SANS;
    ctx.fillText('3 MONTHS OF AIMYEAR PRO', lx, IH + 104, lw);
    ctx.fillStyle = '#1d1b19';
    var cs = sizeToFit(cfg.code, function (s) { return '700 ' + s + 'px ' + MONO; }, 76, 36, lw);
    ctx.fillText(cfg.code, lx, IH + 104 + 26 + cs, lw);
    ctx.fillStyle = '#6b665f'; ctx.font = '38px ' + SANS;
    ctx.fillText('Scan the QR code, or go to', lx, IH + 320, lw);
    ctx.fillStyle = '#1d1b19';
    sizeToFit(cfg.where, function (s) { return '600 ' + s + 'px ' + SANS; }, 42, 28, lw);
    ctx.fillText(cfg.where, lx, IH + 380, lw);
  }

  function render(id) {
    var d = cfg.designs.filter(function (x) { return x.id === id; })[0] || cfg.designs[0];
    current = d.id; say();
    Array.prototype.forEach.call($('picker').children, function (b) { b.setAttribute('aria-pressed', String(b.getAttribute('data-id') === d.id)); });
    try { var u = new URL(location.href); u.searchParams.set('d', d.id); history.replaceState(null, '', u.pathname + u.search); } catch (e) {}
    load(d).then(function (im) {
      if (current !== d.id) return;
      draw(d, im);
      cv.toBlob(function (b) {
        if (!b || current !== d.id) return;
        blob = b; if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(b); $('preview').src = url;
      }, 'image/jpeg', 0.9);
    }).catch(function () { say('The picture did not load. Check your connection and pick it again.'); });
  }

  var fileName = function () { return 'aimyear-gift-' + (cfg.to.replace(/[^\\p{L}\\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'card') + '.jpg'; };
  var file = function () { return new File([blob], fileName(), { type: 'image/jpeg' }); };
  try { if (navigator.canShare && navigator.canShare({ files: [new File(['x'], 'x.jpg', { type: 'image/jpeg' })] })) $('share').classList.remove('hide'); } catch (e) {}

  $('picker').onclick = function (e) { var b = e.target.closest('button'); if (b) render(b.getAttribute('data-id')); };
  $('share').onclick = function () {
    if (!blob) return;
    navigator.share({ files: [file()], text: cfg.to + ', a gift for you from ' + cfg.from + ': 3 months of AimYear Pro. Redeem it here: ' + cfg.link })
      .catch(function (e) { if (e && e.name !== 'AbortError') say('Sharing did not work here. Download the image and send it instead.'); });
  };
  $('save').onclick = function () {
    if (!url) return;
    var a = document.createElement('a'); a.href = url; a.download = fileName(); document.body.appendChild(a); a.click(); a.remove();
  };
  $('print').onclick = function () { window.print(); };
  $('copy').onclick = function () {
    (navigator.clipboard ? navigator.clipboard.writeText(cfg.link) : Promise.reject())
      .then(function () { say('Copied. Paste it under the picture in the chat.'); }, function () { say(cfg.link); });
  };
  render(cfg.start);
})();
</script>`;
  return shell(`A postcard for ${o.to_name}`, body, CARD_STYLE);
}

export const cardGonePage = () => shell('AimYear gift', '<h1>This gift was refunded</h1><p>The code no longer works, so there is no card for it.</p>');
export const cardMissingPage = () => shell('AimYear gift', '<h1>No gift with this code</h1><p>Check the link in your email, or write to support@aimyear.com.</p>');
