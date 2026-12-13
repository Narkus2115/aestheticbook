/* Aestheticbook: Hautanalyse direkt auf dem Gerät (kosmetische Bildauswertung, keine Diagnose).
 *
 * Ablauf: Gesichtspunkte von ABFace (MediaPipe Face Landmarker) legen fünf Zonen fest (Stirn, Wangen, Nase, Kinn).
 * Das offene Modell "MediaPipe Selfie Multiclass" (Apache 2.0, vendor/mediapipe/selfie_multiclass_256x256.tflite)
 * trennt Haut von Haaren, Brille und Hintergrund. Auf den Hautpixeln werden vier Merkmale im Lab-Farbraum gezählt:
 * Rötung, Pigment/Unreinheiten (dunkler als die Umgebung), feine Linien/Textur und Glanz.
 * Die Indizes (0 bis 100) sind Flächenanteile, auf eine feste Skala gestreckt; vergleichbar nur bei ähnlichem Licht.
 * Fällt das Segmentierungsmodell aus (altes iPad), läuft die Analyse nur mit den Zonen aus den Gesichtspunkten.
 *
 * ES5-Stil wie face.js. API (window.ABSkin): analyze(src) -> Promise<{ok, reason?, total, zones, maps, w, h, seg}>,
 * drawOverlay(canvas, result, layer), renderHtml(result, layer, prev), LAYERS, ZONES, DISCLAIMER, _math.
 */
(function () {
  "use strict";
  var DISCLAIMER = "Kosmetische Bildauswertung auf diesem Gerät, keine medizinische Diagnose. Vergleichbar nur bei ähnlichem Licht und Abstand.";
  var BASE = new URL("vendor/mediapipe/", document.baseURI).href;
  var MAX_SIDE = 560;
  var OVAL = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
  var ZONES = [["stirn", "Stirn"], ["wangeR", "Wange rechts"], ["wangeL", "Wange links"], ["nase", "Nase"], ["kinn", "Kinn"]];
  // k streckt den Flächenanteil auf 0..100 (Anteil 1/k*100 ergibt 100)
  var LAYERS = {
    red: { label: "Rötung", color: [226, 60, 60], k: 400 },
    spots: { label: "Pigment und Unreinheiten", color: [150, 86, 28], k: 500 },
    lines: { label: "Linien und Textur", color: [40, 120, 220], k: 500 },
    shine: { label: "Glanz", color: [240, 196, 40], k: 500 }
  };
  var KEYS = ["red", "spots", "lines", "shine"];
  var seg = { p: null };

  function warn(where, e) { try { console.warn("[ABSkin] " + where + ":", e && e.message ? e.message : e); } catch (x) { /* egal */ } }
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function clampIdx(x) { return Math.max(0, Math.min(100, Math.round(x))); }
  function level(v) { return v < 25 ? "gering" : v < 55 ? "mittel" : "deutlich"; }

  // ---------------------------------------------------------------- reine Rechenfunktionen
  // sRGB (0..255) -> Lab. Ergebnis in out[0..2].
  var LIN = new Float32Array(256);
  for (var li = 0; li < 256; li++) { var cs = li / 255; LIN[li] = cs <= 0.04045 ? cs / 12.92 : Math.pow((cs + 0.055) / 1.055, 2.4); }
  function fLab(t) { return t > 0.008856 ? Math.pow(t, 1 / 3) : 7.787 * t + 16 / 116; }
  function rgb2lab(r, g, b, out) {
    var R = LIN[r], G = LIN[g], B = LIN[b];
    var fx = fLab((0.4124 * R + 0.3576 * G + 0.1805 * B) / 0.95047), fy = fLab(0.2126 * R + 0.7152 * G + 0.0722 * B), fz = fLab((0.0193 * R + 0.1192 * G + 0.9505 * B) / 1.08883);
    out[0] = 116 * fy - 16; out[1] = 500 * (fx - fy); out[2] = 200 * (fy - fz);
  }
  // Mittelwert im Quadrat mit Radius r, nur über Pixel der Maske (Rand der Haut verfälscht nichts). Zwei Durchläufe, O(n).
  function boxPass(src, dst, w, h, r, horiz) {
    var outer = horiz ? h : w, inner = horiz ? w : h, step = horiz ? 1 : w;
    for (var o = 0; o < outer; o++) {
      var start = horiz ? o * w : o, sum = 0, i;
      for (i = 0; i <= r && i < inner; i++) sum += src[start + i * step];
      for (i = 0; i < inner; i++) {
        dst[start + i * step] = sum;
        var add = i + r + 1, rem = i - r;
        if (add < inner) sum += src[start + add * step];
        if (rem >= 0) sum -= src[start + rem * step];
      }
    }
  }
  function maskedBlur(val, mask, w, h, r) {
    var n = w * h, a = new Float32Array(n), b = new Float32Array(n), ma = new Float32Array(n), i;
    for (i = 0; i < n; i++) a[i] = val[i] * mask[i];
    boxPass(a, b, w, h, r, true); boxPass(b, a, w, h, r, false);
    boxPass(mask, b, w, h, r, true); boxPass(b, ma, w, h, r, false);
    for (i = 0; i < n; i++) a[i] = ma[i] > 0.5 ? a[i] / ma[i] : val[i];
    return a;
  }
  function median(arr, mask) {
    var v = [], stepN = Math.max(1, Math.floor(arr.length / 20000));
    for (var i = 0; i < arr.length; i += stepN) if (mask[i]) v.push(arr[i]);
    v.sort(function (x, y) { return x - y; });
    return v.length ? v[v.length >> 1] : 0;
  }
  // Kern: aus Lab-Kanälen, Zonenkarte (0 = keine Haut, 1..5 = Zone) und Gesichtsbreite die Karten und Indizes rechnen.
  function measure(L, A, Bc, zid, w, h, faceW) {
    var n = w * h, mask = new Float32Array(n), i, cnt = 0;
    for (i = 0; i < n; i++) if (zid[i]) { mask[i] = 1; cnt++; }
    var r1 = Math.max(1, Math.round(faceW * 0.012)), r2 = Math.max(3, Math.round(faceW * 0.035));
    var Ls = maskedBlur(L, mask, w, h, r1), Lb = maskedBlur(L, mask, w, h, r2), As = maskedBlur(A, mask, w, h, r1);
    var C = new Float32Array(n); for (i = 0; i < n; i++) C[i] = Math.sqrt(A[i] * A[i] + Bc[i] * Bc[i]);
    var medL = median(L, mask), medA = median(A, mask), medC = median(C, mask);
    var maps = {}, zc = [], zn = [0, 0, 0, 0, 0, 0], k;
    KEYS.forEach(function (key) { maps[key] = new Uint8Array(n); });
    for (k = 0; k < 6; k++) zc.push({ red: 0, spots: 0, lines: 0, shine: 0 });
    for (i = 0; i < n; i++) {
      var z = zid[i]; if (!z) continue;
      zn[z]++;
      var shine = L[i] - medL > 15 && C[i] < medC * 0.85;
      if (shine) { maps.shine[i] = 1; zc[z].shine++; continue; }
      if (As[i] - medA > 4.5) { maps.red[i] = 1; zc[z].red++; }
      if (Lb[i] - Ls[i] > 5) { maps.spots[i] = 1; zc[z].spots++; }
      else if (Ls[i] - L[i] > 2.2) { maps.lines[i] = 1; zc[z].lines++; }
    }
    var zones = {}, total = {}, sum = { red: 0, spots: 0, lines: 0, shine: 0 };
    ZONES.forEach(function (zd, zi) {
      var o = {}; KEYS.forEach(function (key) { o[key] = zn[zi + 1] ? clampIdx(zc[zi + 1][key] / zn[zi + 1] * LAYERS[key].k) : null; sum[key] += zc[zi + 1][key]; });
      o.px = zn[zi + 1]; zones[zd[0]] = o;
    });
    KEYS.forEach(function (key) { total[key] = cnt ? clampIdx(sum[key] / cnt * LAYERS[key].k) : 0; });
    return { total: total, zones: zones, maps: maps, px: cnt };
  }

  // ---------------------------------------------------------------- Zonen aus den Gesichtspunkten
  function zonePolys(lm, w, h) {
    function P(i) { return [lm[i].x * w, lm[i].y * h]; }
    function lerp(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; }
    var top = P(10), chin = P(152), H = Math.sqrt(Math.pow(chin[0] - top[0], 2) + Math.pow(chin[1] - top[1], 2)) || 1;
    var dn = [(chin[0] - top[0]) / H, (chin[1] - top[1]) / H];
    function down(p, f) { return [p[0] + dn[0] * H * f, p[1] + dn[1] * H * f]; }
    function cheek(edge, eyeOut, eyeIn, ala, mouth) {
      return [lerp(P(edge), P(ala), 0.14), down(P(eyeOut), 0.1), down(P(eyeIn), 0.1), lerp(P(ala), P(edge), 0.12), lerp(P(mouth), P(edge), 0.18), lerp(P(edge), chin, 0.42)];
    }
    return [
      [70, 63, 105, 66, 107, 9, 336, 296, 334, 293, 300, 284, 332, 297, 338, 10, 109, 67, 103, 54].map(function (i, k) { return k < 11 ? down(P(i), -0.025) : down(P(i), 0.03); }),
      cheek(234, 33, 133, 129, 61),
      cheek(454, 263, 362, 358, 291),
      [lerp(P(168), P(133), 0.3), lerp(P(168), P(362), 0.3), lerp(P(358), P(1), 0.45), down(P(2), -0.02), lerp(P(129), P(1), 0.45)],
      [down(P(61), 0.06), down(P(17), 0.025), down(P(291), 0.06), lerp(P(291), chin, 0.72), down(chin, -0.025), lerp(P(61), chin, 0.72)]
    ];
  }
  function zoneMap(lm, w, h) {
    var c = document.createElement("canvas"); c.width = w; c.height = h;
    var x = c.getContext("2d", { willReadFrequently: true });
    // Ovalfläche als Grenze: nichts außerhalb des Gesichts
    x.beginPath(); OVAL.forEach(function (i, k) { var px = lm[i].x * w, py = lm[i].y * h; if (k) x.lineTo(px, py); else x.moveTo(px, py); }); x.closePath(); x.clip();
    zonePolys(lm, w, h).forEach(function (poly, zi) {
      x.fillStyle = "rgb(" + (zi + 1) * 40 + ",0,0)"; x.beginPath();
      poly.forEach(function (p, k) { if (k) x.lineTo(p[0], p[1]); else x.moveTo(p[0], p[1]); });
      x.closePath(); x.fill();
    });
    var d = x.getImageData(0, 0, w, h).data, zid = new Uint8Array(w * h);
    for (var i = 0; i < zid.length; i++) { var r = d[i * 4]; if (r && r % 40 === 0 && d[i * 4 + 3] === 255) zid[i] = r / 40; }   // Kantenpixel (geglättet) fallen weg
    c.width = c.height = 0;
    return zid;
  }

  // ---------------------------------------------------------------- Segmentierungsmodell (optional)
  function loadSeg() {
    if (seg.p) return seg.p;
    var p;
    try { p = Promise.resolve((new Function("u", "return import(u);"))(BASE + "vision_bundle.mjs")); } catch (e) { p = Promise.reject(e); }
    seg.p = p.then(function (mp) {
      return mp.FilesetResolver.forVisionTasks(BASE + "wasm").then(function (fs) {
        return mp.ImageSegmenter.createFromOptions(fs, { baseOptions: { modelAssetPath: BASE + "selfie_multiclass_256x256.tflite", delegate: "CPU" }, runningMode: "IMAGE", outputCategoryMask: true, outputConfidenceMasks: false });
      });
    }).then(null, function (e) { warn("Segmentierung nicht verfügbar", e); return null; });
    return seg.p;
  }
  // Klassen: 0 Hintergrund, 1 Haare, 2 Körperhaut, 3 Gesichtshaut, 4 Kleidung, 5 Sonstiges. Ergebnis: true, wenn die Maske angewendet wurde.
  function applySeg(s, canvas, zid, w, h) {
    if (!s) return false;
    try {
      var r = s.segment(canvas), m = r.categoryMask, arr = m.getAsUint8Array(), mw = m.width, mh = m.height, keep = new Uint8Array(w * h), before = 0, after = 0;
      for (var y = 0; y < h; y++) {
        var my = Math.min(mh - 1, Math.floor(y * mh / h));
        for (var x = 0; x < w; x++) {
          var i = y * w + x; if (!zid[i]) continue;
          before++;
          var c = arr[my * mw + Math.min(mw - 1, Math.floor(x * mw / w))];
          if (c === 3 || c === 2) { keep[i] = 1; after++; }
        }
      }
      try { m.close(); if (r.close) r.close(); } catch (e2) { /* egal */ }
      if (after < before * 0.4) return false;   // Maske unplausibel: lieber nur die Zonen
      for (var k = 0; k < zid.length; k++) if (!keep[k]) zid[k] = 0;
      return true;
    } catch (e) { warn("segment", e); return false; }
  }

  function loadImage(src) {
    return new Promise(function (res, rej) { var im = new Image(); im.onload = function () { res(im); }; im.onerror = function () { rej(new Error("Foto konnte nicht geladen werden")); }; im.src = src; });
  }
  function analyze(src) {
    var F = window.ABFace;
    if (!F || typeof F.analyze !== "function") return Promise.resolve({ ok: false, reason: "Die Hautanalyse wird auf diesem Gerät nicht unterstützt." });
    return Promise.resolve(F.analyze(src)).then(function (fr) {
      if (!fr || !fr.landmarks) return { ok: false, reason: (fr && fr.reason) || "Foto konnte nicht analysiert werden", noFace: !!(fr && /Kein Gesicht/i.test(fr.reason || "")) };
      return Promise.all([loadImage(src), loadSeg()]).then(function (r) {
        // Nur der Gesichtsausschnitt (mit Rand) wird gerechnet: gleiche Auflösung, egal wie groß das Gesicht im Foto ist.
        var img = r[0], W0 = img.naturalWidth, H0 = img.naturalHeight, x0 = 1, y0 = 1, x1 = 0, y1 = 0;
        OVAL.forEach(function (k) { var q = fr.landmarks[k]; x0 = Math.min(x0, q.x); x1 = Math.max(x1, q.x); y0 = Math.min(y0, q.y); y1 = Math.max(y1, q.y); });
        var mx = (x1 - x0) * 0.12, my = (y1 - y0) * 0.12;
        x0 = Math.max(0, x0 - mx); x1 = Math.min(1, x1 + mx); y0 = Math.max(0, y0 - my); y1 = Math.min(1, y1 + my);
        var bw = (x1 - x0) * W0, bh = (y1 - y0) * H0, sc = Math.min(1, MAX_SIDE / Math.max(bw, bh));
        var w = Math.max(1, Math.round(bw * sc)), h = Math.max(1, Math.round(bh * sc));
        var lm = fr.landmarks.map(function (q) { return { x: (q.x - x0) / (x1 - x0), y: (q.y - y0) / (y1 - y0) }; });
        var c = document.createElement("canvas"); c.width = w; c.height = h;
        var ctx = c.getContext("2d", { willReadFrequently: true }); ctx.drawImage(img, x0 * W0, y0 * H0, bw, bh, 0, 0, w, h);
        var zid = zoneMap(lm, w, h), usedSeg = applySeg(r[1], c, zid, w, h);
        var d = ctx.getImageData(0, 0, w, h).data, n = w * h, L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n), lab = [0, 0, 0];
        for (var i = 0; i < n; i++) { rgb2lab(d[i * 4], d[i * 4 + 1], d[i * 4 + 2], lab); L[i] = lab[0]; A[i] = lab[1]; B[i] = lab[2]; }
        c.width = c.height = 0;
        var faceW = Math.sqrt(Math.pow((lm[454].x - lm[234].x) * w, 2) + Math.pow((lm[454].y - lm[234].y) * h, 2));
        var out = measure(L, A, B, zid, w, h, faceW);
        if (out.px < 1500) return { ok: false, reason: "Das Gesicht ist im Bild zu klein für die Hautanalyse. Bitte näher fotografieren." };
        out.ok = true; out.w = w; out.h = h; out.zid = zid; out.seg = usedSeg; out.box = [x0, y0, x1 - x0, y1 - y0]; out.srcPx = Math.round(bw);
        return out;
      });
    }).then(null, function (e) { warn("analyze", e); return { ok: false, reason: "Foto konnte nicht analysiert werden" }; });
  }

  // ---------------------------------------------------------------- Anzeige
  function drawOverlay(canvas, res, layer) {
    var ctx = canvas.getContext("2d"); ctx.clearRect(0, 0, canvas.width, canvas.height);
    var map = res && res.maps && res.maps[layer], col = LAYERS[layer] && LAYERS[layer].color; if (!map || !col) return;
    var t = document.createElement("canvas"); t.width = res.w; t.height = res.h;
    var tx = t.getContext("2d"), im = tx.createImageData(res.w, res.h), d = im.data;
    for (var i = 0; i < map.length; i++) {
      var o = i * 4;
      if (map[i]) { d[o] = col[0]; d[o + 1] = col[1]; d[o + 2] = col[2]; d[o + 3] = 185; }
      else if (res.zid && res.zid[i]) { d[o] = d[o + 1] = d[o + 2] = 255; d[o + 3] = 26; }   // ausgewertete Hautfläche leicht aufgehellt
    }
    tx.putImageData(im, 0, 0);
    ctx.imageSmoothingEnabled = true; var b = res.box || [0, 0, 1, 1];
    ctx.drawImage(t, b[0] * canvas.width, b[1] * canvas.height, b[2] * canvas.width, b[3] * canvas.height);
    t.width = t.height = 0;
  }
  // prev: { dateText, total } einer früheren Analyse derselben Patientin (optional)
  function renderHtml(res, layer, prev) {
    var h = '<div class="skBars">' + KEYS.map(function (key) {
      var v = res.total[key], c = LAYERS[key].color, dv = prev && prev.total && prev.total[key] != null ? v - prev.total[key] : null;
      return '<button class="skBar' + (key === layer ? " on" : "") + '" data-a="skinLayer" data-v="' + key + '" aria-pressed="' + (key === layer ? "true" : "false") + '">' +
        '<span class="skTop"><b>' + esc(LAYERS[key].label) + '</b><span>' + v + ' · ' + level(v) + (dv != null && dv !== 0 ? ' <i class="' + (dv < 0 ? "skDn" : "skUp") + '">' + (dv > 0 ? "+" : "−") + Math.abs(dv) + '</i>' : "") + '</span></span>' +
        '<span class="skTrack"><span style="width:' + v + '%;background:rgb(' + c.join(",") + ')"></span></span></button>';
    }).join("") + '</div>';
    if (prev) h += '<p class="fcDisc">Veränderung gegenüber dem Foto vom ' + esc(prev.dateText) + '.</p>';
    h += '<h4 class="skH">' + esc(LAYERS[layer].label) + ' nach Zone</h4><dl class="meta skZ">' + ZONES.map(function (z) {
      var v = res.zones[z[0]] ? res.zones[z[0]][layer] : null;
      return '<dt>' + z[1] + '</dt><dd>' + (v == null ? "nicht sichtbar" : "<b>" + v + "</b> · " + level(v)) + '</dd>';
    }).join("") + '</dl>';
    h += '<p class="fcDisc">Index 0 bis 100: Anteil der markierten Hautfläche. ' + esc(DISCLAIMER) + (res.seg ? "" : " Ohne Hautmaske gerechnet.") + '</p>';
    return h;
  }

  // ---------------------------------------------------------------- Beschreibung in Worten (Claude, nur auf Knopfdruck)
  // Sendet den Gesichtsausschnitt und die Messwerte an die Claude API. Der Schlüssel liegt nur auf diesem Gerät (Einstellungen).
  // shortcut: Aufruf direkt aus dem Browser mit dem Schlüssel der Praxis; für mehrere Praxen gehört der Schlüssel auf einen eigenen Server.
  var AI_SYSTEM = "Du unterstützt eine Kosmetik- und Ästhetikpraxis bei der Fotodokumentation. Beschreibe das sichtbare Hautbild sachlich und in einfachen Worten für die Behandlerin. " +
    "Das ist eine kosmetische Beschreibung, keine Diagnose: keine Krankheitsnamen, keine Aussagen zu Muttermalen oder Hautkrebs. Fällt eine Stelle besonders auf, genügt der Hinweis, sie ärztlich ansehen zu lassen. " +
    "Die Messwerte (Index 0 bis 100 je Zone) stammen aus der Bildauswertung der App; nutze sie als Anhalt und widersprich ihnen, wenn das Foto etwas anderes zeigt, zum Beispiel wegen Schatten oder Make-up. " +
    "Antworte als reiner Text ohne Markdown, höchstens 120 Wörter, in drei kurzen Absätzen: Gesamteindruck, Zonen, worauf im Verlauf geachtet werden kann.";
  function cropJpeg(src, box) {
    return loadImage(src).then(function (img) {
      var W = img.naturalWidth, H = img.naturalHeight, b = box || [0, 0, 1, 1], bw = b[2] * W, bh = b[3] * H, sc = Math.min(1, 1024 / Math.max(bw, bh));
      var c = document.createElement("canvas"); c.width = Math.max(1, Math.round(bw * sc)); c.height = Math.max(1, Math.round(bh * sc));
      c.getContext("2d").drawImage(img, b[0] * W, b[1] * H, bw, bh, 0, 0, c.width, c.height);
      var d = c.toDataURL("image/jpeg", 0.85); c.width = c.height = 0;
      return d.slice(d.indexOf(",") + 1);
    });
  }
  // Ergebnis: Promise<{ok, text?, reason?}>
  function describe(src, res, apiKey) {
    return cropJpeg(src, res.box).then(function (b64) {
      // Ohne eigenen Schlüssel geht die Anfrage an den Server der Praxis (api/describe), der den Schlüssel hält und an Claude weiterreicht.
      return fetch(apiKey ? "https://api.anthropic.com/v1/messages" : "api/describe", {
        method: "POST",
        headers: apiKey ? { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2026-10-21", "anthropic-beta": "server-side-fallback-2026-07-01", "anthropic-dangerous-direct-browser-access": "true" } : { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 16000, output_config: { effort: "low" }, fallbacks: "default", system: AI_SYSTEM,
          messages: [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } },
            { type: "text", text: "Messwerte gesamt: " + JSON.stringify(res.total) + "\nMesswerte je Zone: " + JSON.stringify(res.zones) }] }] })
      });
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!r.ok) return { ok: false, reason: r.status === 401 ? "Der API-Schlüssel wurde nicht angenommen. Bitte in den Einstellungen prüfen." : "Claude hat nicht geantwortet (" + r.status + (j && j.error && j.error.message ? ": " + j.error.message : "") + ")." };
        if (j.stop_reason === "refusal") return { ok: false, reason: "Zu diesem Foto wurde keine Beschreibung erstellt." };
        var text = (j.content || []).filter(function (b) { return b.type === "text"; }).map(function (b) { return b.text; }).join("\n").trim();
        return text ? { ok: true, text: text, model: j.model } : { ok: false, reason: "Die Antwort war leer. Bitte noch einmal versuchen." };
      });
    }).then(null, function (e) { warn("describe", e); return { ok: false, reason: "Keine Verbindung zu Claude. Bitte Internetverbindung prüfen." }; });
  }

  window.ABSkin = { analyze: analyze, describe: describe, drawOverlay: drawOverlay, renderHtml: renderHtml, LAYERS: LAYERS, ZONES: ZONES, DISCLAIMER: DISCLAIMER, version: { model: "MediaPipe Selfie Multiclass 256" },
    _math: { rgb2lab: rgb2lab, maskedBlur: maskedBlur, measure: measure } };

  // Selbsttest der Rechnung: glatte Fläche = 0, ein dunkler Fleck und ein roter Bereich werden in der richtigen Karte gezählt.
  (function () {
    var w = 60, h = 60, n = w * h, L = new Float32Array(n), A = new Float32Array(n), B = new Float32Array(n), zid = new Uint8Array(n), i, lab = [0, 0, 0];
    for (i = 0; i < n; i++) { L[i] = 65; A[i] = 12; B[i] = 16; zid[i] = 1; }
    var flat = measure(L, A, B, zid, w, h, 100).total;
    for (var y = 28; y < 33; y++) for (var x = 28; x < 33; x++) L[y * w + x] = 45;          // Fleck
    for (y = 5; y < 20; y++) for (x = 5; x < 20; x++) A[y * w + x] = 24;                    // Rötung
    var m = measure(L, A, B, zid, w, h, 100);
    rgb2lab(255, 255, 255, lab);
    console.assert(flat.red === 0 && flat.spots === 0 && flat.lines === 0 && flat.shine === 0 && m.maps.spots[30 * w + 30] === 1 && m.maps.red[10 * w + 10] === 1 && m.maps.red[50 * w + 50] === 0 && Math.abs(lab[0] - 100) < 0.5, "ABSkin measure");
  })();
})();
