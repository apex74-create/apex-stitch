/*
 * 360 STITCH — MEDIA CREATOR EDITION — stitch engine.
 * Plain JavaScript, long form, no frameworks (Vanilla Doctrine).
 *
 * Geometry ported from the house DUAL360 StitchCore.java (pure logic core,
 * shared by that app and its benches): world direction from yaw lambda
 * (-pi..pi) and pitch phi (-pi/2..pi/2):
 *     u = (sin(l)cos(p), sin(p), cos(l)cos(p))
 * lambda = 0 looks down +Z. Each feed is a rectilinear camera whose axis
 * sits at its own yaw; a feed is sampled in its own camera space exactly
 * as StitchCore samples: nx = (cx/cz)/tanH, ny = (cy/cz)/tanV, outside
 * [-1..1] is NO DATA. The stitch never invents pixels: a direction no
 * feed covers stays NO DATA and is counted, not painted over.
 * Seam feather is the raised-cosine (Hann) form StitchCore adopted in its
 * Nov 26 fix pass — zero slope at band centre and band edge, no crease.
 *
 * Timing follows the PE Junction Timing paper (Dec 6, 2026): one shaft,
 * every feed gears its own clock to the shaft at Junction 1 with a
 * measured offset stamp, alignment at Junction 2 works from the stamps
 * (never from arrival order), plates run big-to-small in roster order,
 * and presentation (Junction 8) has exactly two outputs: a whole frame
 * or a black beat.
 */
'use strict';

/* ============================ THE SHAFT ============================ */
/* One master time anchor. Nothing in the pipe keeps a private clock
 * and calls it close enough; every other clock is measured against
 * this one and the offset is carried with its frames. */
function Shaft() {
  this.t0 = performance.now();
}
Shaft.prototype.now = function () { return performance.now() - this.t0; };
Shaft.prototype.reset = function () { this.t0 = performance.now(); };

/* Junction budget allocations, PE Junction Timing paper section 4.
 * Allocations are the law the bench is held to — not measurements. */
var JUNCTION_BUDGET_MS = {
  ingest: 25, stitch: 60, explode: 50, recollapse: 50,
  pin: 35, layers: 40, overlay: 35, present: 60
};
var WALL_MS = 400;

/* ============================ FEEDS ============================ */
/*
 * A feed is one camera of one caucus handset.
 *   yawDeg    — where its axis points around the circle
 *   hfovDeg / vfovDeg — its rectilinear field of view
 *   clockSkewMs — its own clock's offset from the shaft (synthetic
 *                 feeds carry a planted skew so the junction's
 *                 measurement work is real, not theatre)
 *   cadenceMs — how often the feed produces a frame
 *   source    — { kind: 'synthetic'|'camera'|'file', el: canvas|video }
 *   ring      — last RING_N captured frames, each stamped at ingest:
 *               { el, srcClockMs, arrivalShaftMs, offsetMs }
 */
var RING_N = 4;

function Feed(cfg) {
  this.id = cfg.id;
  this.name = cfg.name;
  this.yawDeg = cfg.yawDeg || 0;
  this.hfovDeg = cfg.hfovDeg || 100;
  this.vfovDeg = cfg.vfovDeg || 78;
  this.clockSkewMs = cfg.clockSkewMs || 0;
  this.cadenceMs = cfg.cadenceMs || 100;
  this.gain = 1.0;
  this.included = true;
  this.source = cfg.source;
  this.ring = [];
  this.lastCaptureSrcMs = -1e18;
  this.measuredOffsetMs = null;   // set at Junction 1, per stamp
  this.cosYaw = Math.cos(this.yawDeg * Math.PI / 180);
  this.sinYaw = Math.sin(this.yawDeg * Math.PI / 180);
  this.tanH = Math.tan((this.hfovDeg / 2) * Math.PI / 180);
  this.tanV = Math.tan((this.vfovDeg / 2) * Math.PI / 180);
  // half-angle of the coverage cone (to the frame corner) for quick reject
  var hd = Math.sqrt(Math.pow(this.hfovDeg / 2, 2) + Math.pow(this.vfovDeg / 2, 2));
  this.cosHalfDiag = Math.cos(hd * Math.PI / 180);
}
Feed.prototype.setYaw = function (deg) {
  this.yawDeg = deg;
  this.cosYaw = Math.cos(deg * Math.PI / 180);
  this.sinYaw = Math.sin(deg * Math.PI / 180);
};
/* The feed's own clock reading at a shaft instant. */
Feed.prototype.ownClock = function (shaftMs) { return shaftMs + this.clockSkewMs; };

/*
 * Junction 1 — ingest sync. The stamp is the first act: arrival
 * shaft-time, the source's own clock reading, the measured offset.
 * Synthetic feeds capture on their own cadence from their own clock;
 * camera/file feeds are drawn from their element as they stand.
 * Returns true if a new frame was stamped this call.
 */
Feed.prototype.ingest = function (shaft, scratch) {
  var shaftMs = shaft.now();
  this.lastDrawMs = 0;
  if (this.source.kind === 'synthetic') {
    var srcMs = this.ownClock(shaftMs);
    if (srcMs - this.lastCaptureSrcMs < this.cadenceMs) return false;
    this.lastCaptureSrcMs = srcMs;
    var dt = performance.now();
    drawSyntheticFrame(this, srcMs, scratch);
    this.pushFrame(scratch, srcMs, shaftMs);
    this.lastDrawMs = performance.now() - dt;
    return true;
  }
  // camera / file: sample the element now; its clock is the element's
  // own timeline where it has one (file), else the shaft itself.
  var el = this.source.el;
  if (!el || (el.readyState !== undefined && el.readyState < 2)) return false;
  var w = el.videoWidth || el.width, h = el.videoHeight || el.height;
  if (!w || !h) return false;
  if (scratch.width !== w || scratch.height !== h) { scratch.width = w; scratch.height = h; }
  var sctx = scratch.getContext('2d');
  sctx.drawImage(el, 0, 0, w, h);
  var srcClock = (typeof el.currentTime === 'number' && el.duration)
    ? el.currentTime * 1000 : shaftMs;
  this.pushFrame(scratch, srcClock, shaftMs);
  return true;
};
Feed.prototype.pushFrame = function (canvasEl, srcClockMs, arrivalShaftMs) {
  var c = document.createElement('canvas');
  c.width = canvasEl.width; c.height = canvasEl.height;
  c.getContext('2d').drawImage(canvasEl, 0, 0);
  var offset = srcClockMs - arrivalShaftMs;
  this.measuredOffsetMs = offset;
  this.ring.push({ el: c, srcClockMs: srcClockMs, arrivalShaftMs: arrivalShaftMs, offsetMs: offset });
  while (this.ring.length > RING_N) this.ring.shift();
};
/*
 * Junction 2 — alignment. Pick the ring frame whose stamp maps closest
 * to the target shaft instant. Alignment works from measured offsets,
 * never from arrival order. Returns {frame, residualMs} or null.
 */
Feed.prototype.alignedFrame = function (targetShaftMs) {
  var best = null, bestRes = Infinity;
  for (var i = 0; i < this.ring.length; i++) {
    var f = this.ring[i];
    var mapped = f.srcClockMs - f.offsetMs;   // source instant, on the shaft
    var res = Math.abs(mapped - targetShaftMs);
    if (res < bestRes) { bestRes = res; best = f; }
  }
  if (!best) return null;
  return { frame: best, residualMs: bestRes };
};

/* ==================== SYNTHETIC CAUCUS FEEDS ==================== */
/*
 * A synthetic handset camera: a procedural scene drawn on the feed's
 * own clock — sky and ground in the feed's hue, its name plate, a
 * centre stripe in the feed's colour (the bench's geometric witness),
 * and a sweep hand driven by the feed's OWN clock. If alignment were
 * done by arrival order the hands would disagree across the stitch;
 * aligned by stamp, they agree — that agreement is visible proof.
 */
var FEED_HUES = [210, 150, 20, 265, 330, 95, 180, 0, 45, 285, 120, 200, 350, 70, 240, 310];
function drawSyntheticFrame(feed, srcMs, scratch) {
  var W = 320, H = 240;
  if (scratch.width !== W || scratch.height !== H) { scratch.width = W; scratch.height = H; }
  var g = scratch.getContext('2d');
  var hue = FEED_HUES[feed.id % FEED_HUES.length];
  // sky / ground
  var sky = g.createLinearGradient(0, 0, 0, H * 0.62);
  sky.addColorStop(0, 'hsl(' + hue + ',55%,' + (26 + (feed.id % 5) * 3) + '%)');
  sky.addColorStop(1, 'hsl(' + hue + ',45%,52%)');
  g.fillStyle = sky; g.fillRect(0, 0, W, H * 0.62);
  g.fillStyle = 'hsl(' + ((hue + 40) % 360) + ',30%,20%)';
  g.fillRect(0, H * 0.62, W, H * 0.38);
  // distant ridge line, fixed in the feed's world
  g.strokeStyle = 'hsla(' + hue + ',60%,80%,0.5)'; g.lineWidth = 2;
  g.beginPath();
  for (var x = 0; x <= W; x += 16) {
    var y = H * 0.62 - 14 - 10 * Math.sin((x / W) * Math.PI * 2 + feed.id);
    if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
  }
  g.stroke();
  // centre stripe — the bench witness, in the feed's pure colour
  g.fillStyle = 'hsl(' + hue + ',90%,55%)';
  g.fillRect(W / 2 - 5, 0, 10, H);
  // sweep hand on the feed's own clock: one revolution per 10 s
  var cx = W / 2, cy = H * 0.40, r = 52;
  g.fillStyle = 'rgba(0,0,0,0.35)';
  g.beginPath(); g.arc(cx, cy, r + 6, 0, Math.PI * 2); g.fill();
  var ang = (srcMs % 10000) / 10000 * Math.PI * 2 - Math.PI / 2;
  g.strokeStyle = '#fff'; g.lineWidth = 4;
  g.beginPath(); g.moveTo(cx, cy);
  g.lineTo(cx + Math.cos(ang) * r, cy + Math.sin(ang) * r); g.stroke();
  g.fillStyle = '#fff';
  g.font = 'bold 17px system-ui, sans-serif';
  g.textAlign = 'center';
  g.fillText(feed.name, cx, H - 34);
  g.font = '13px ui-monospace, monospace';
  g.fillText('own clock ' + (srcMs / 1000).toFixed(2) + 's', cx, H - 14);
}

/* ============================ STITCH ============================ */
/*
 * Junctions 3–6 as the web miniature runs them (PE paper section 8 —
 * the browser's two pipes; the Layered Optics Bench is the standing
 * miniature precedent):
 *   3 explode    — each aligned feed becomes a plate, roster order,
 *                  big to small; the plate order is stamped and never
 *                  re-derived inside the frame.
 *   4 recollapse — plates fold back by raised-cosine weights: a
 *                  direction's colour is the weighted sum over the
 *                  plates that cover it, weights from the Hann feather
 *                  of each feed's radial position (StitchCore's seam
 *                  law, generalised from two feeds to the caucus).
 *   5 pin        — output geometry is the fixed 2:1 equirectangular
 *                  reference; pins are set here and only here.
 *   6 layers     — per-feed gain grades ride the plates; the base
 *                  picture never waits for a grade.
 * NO DATA stays NO DATA: uncovered directions are painted as the
 * plate-black of the sphere and counted in coverageOut.
 */
/* Raised-cosine (Hann) feather weights tabulated over rr^2 in
 * 1024 steps: w = 0.5 * (1 + cos(pi * rr)). The table is the seam law
 * in a form the recollapse can read at speed; the values are the same
 * function StitchCore computes per sample. */
var WLUT = (function () {
  var t = new Float32Array(1025);
  for (var i = 0; i <= 1024; i++) {
    var rr = Math.sqrt(i / 1024);
    t[i] = 0.5 * (1 + Math.cos(Math.PI * rr));
  }
  return t;
})();

function Stitcher(outW, outH) {
  this.outW = outW; this.outH = outH;
  this.canvas = document.createElement('canvas');
  this.canvas.width = outW; this.canvas.height = outH;
  this.ctx = this.canvas.getContext('2d');
  this.img = this.ctx.createImageData(outW, outH);
  this.colCandidates = null;  // per-column candidate feed indices
  this.colKey = '';
}
/*
 * Per-column candidate table, with the stitch's pitch-independent
 * terms precomputed once per roster geometry (the riffle's plate
 * order is never re-derived inside a frame — Junction 3's law):
 * for a column at yaw lam and a feed at yaw psi, rotating the world
 * direction into the feed's camera space gives
 *   cx = A * cos(phi),  cz = B * cos(phi),  cy = sin(phi)
 * with A = cos(psi)sin(lam) - sin(psi)cos(lam),
 *      B = sin(psi)sin(lam) + cos(psi)cos(lam)  [= cos(lam - psi)].
 * So nx = A / (B * tanH) is constant down the whole column, and
 * ny = tan(phi) / (B * tanV) needs only the row's tan(phi).
 */
Stitcher.prototype.buildColumnMap = function (feeds) {
  var key = feeds.map(function (f) { return f.included ? f.yawDeg : 'x'; }).join(',');
  if (key === this.colKey) return;
  this.colKey = key;
  this.colCandidates = new Array(this.outW);
  for (var x = 0; x < this.outW; x++) {
    var lam = (x + 0.5) / this.outW * 2 * Math.PI - Math.PI;
    var sl = Math.sin(lam), cl = Math.cos(lam);
    var list = [];
    for (var i = 0; i < feeds.length; i++) {
      var f = feeds[i];
      if (!f.included) continue;
      var d = Math.atan2(Math.sin(lam - f.yawDeg * Math.PI / 180),
                         Math.cos(lam - f.yawDeg * Math.PI / 180));
      // generous column gate: half hfov + vfov slack for pitch corners
      if (Math.abs(d) >= (f.hfovDeg / 2 + f.vfovDeg / 2) * Math.PI / 180) continue;
      var A = f.cosYaw * sl - f.sinYaw * cl;
      var B = f.sinYaw * sl + f.cosYaw * cl;
      if (B <= 0.02) continue;              // axis points away: cz can never clear the gate
      var nx = A / (B * f.tanH);
      if (nx < -1.05 || nx > 1.05) continue; // outside the plate for every row
      list.push({ feed: f, nx: nx, nx2: nx * nx, invBtanV: 1 / (B * f.tanV), B: B });
    }
    this.colCandidates[x] = list;
  }
};
/*
 * Stitch one frame for target shaft instant. feedFrames: array parallel
 * to feeds of {pixels, w, h} (ImageData already read from the aligned
 * plate canvases) or null. Returns a timings object; coverage is
 * written into this.lastCoverage (0..1).
 */
Stitcher.prototype.stitch = function (feeds, feedFrames) {
  var t = {};
  var t0 = performance.now();
  this.buildColumnMap(feeds);
  var W = this.outW, H = this.outH, out = this.img.data;
  // Read plate pixels once (explode: plates in roster order).
  var plates = [];
  var plateByFeed = {};
  for (var i = 0; i < feeds.length; i++) {
    if (feeds[i].included && feedFrames[i]) {
      var pl = { feed: feeds[i], fr: feedFrames[i] };
      plates.push(pl);
      plateByFeed[feeds[i].id] = pl;
    }
  }
  t.explode = performance.now() - t0;

  /* Frame-ready samplers: per column, each candidate bound to this
   * frame's plate with everything pitch-independent already folded —
   * the sample column (x0, x1, fx), the plate pointers, the gain.
   * Built once per frame at the explode, read at the recollapse. */
  var colSamplers = new Array(W);
  for (var cxI = 0; cxI < W; cxI++) {
    var cands = this.colCandidates[cxI];
    var sList = [];
    for (var ci0 = 0; ci0 < cands.length; ci0++) {
      var cd0 = cands[ci0];
      var pl0 = plateByFeed[cd0.feed.id];
      if (!pl0) continue;
      var px0 = (cd0.nx * 0.5 + 0.5) * (pl0.fr.w - 1);
      var sx0 = Math.floor(px0);
      sList.push({
        d: pl0.fr.pixels, fw: pl0.fr.w, fh1: pl0.fr.h - 1,
        x0: sx0, x1: Math.min(sx0 + 1, pl0.fr.w - 1), fx: px0 - sx0,
        invBtanV: cd0.invBtanV, nx2: cd0.nx2, B: cd0.B, gain: cd0.feed.gain
      });
    }
    colSamplers[cxI] = sList;
  }

  var t1 = performance.now();
  var covered = 0, total = W * H;
  var coveredBand = 0, totalBand = 0;
  var BAND_PHI = 35 * Math.PI / 180;   // the horizon band level rectilinear feeds can honestly cover
  for (var y = 0; y < H; y++) {
    var phi = Math.PI / 2 - (y + 0.5) / H * Math.PI;
    var cp = Math.cos(phi), sp = Math.sin(phi);
    var tanPhi = sp / cp;
    var inBand = Math.abs(phi) <= BAND_PHI;
    if (inBand) totalBand += W;
    for (var x = 0; x < W; x++) {
      var cand = colSamplers[x];
      var rSum = 0, gSum = 0, bSum = 0, wSum = 0;
      for (var ci = 0; ci < cand.length; ci++) {
        var s = cand[ci];
        if (s.B * cp <= 0.02) continue;                    // cz gate (StitchCore)
        var ny = tanPhi * s.invBtanV;
        if (ny < -1 || ny > 1) continue;
        // Hann feather on radial position: 1 at centre, 0 at the edge,
        // zero slope at both ends (StitchCore Nov 26 seam law) —
        // read off the weight table built once, below.
        var rr2 = s.nx2 + ny * ny;
        if (rr2 > 1) continue;
        var wgt = WLUT[(rr2 * 1024) | 0];
        if (wgt <= 0.001) continue;
        // bilinear sample, channels unrolled
        var py = (0.5 - ny * 0.5) * s.fh1;
        var y0 = Math.floor(py);
        var y1 = Math.min(y0 + 1, s.fh1), fy = py - y0;
        var d = s.d, fw = s.fw;
        var i00 = (y0 * fw + s.x0) * 4, i10 = (y0 * fw + s.x1) * 4;
        var i01 = (y1 * fw + s.x0) * 4, i11 = (y1 * fw + s.x1) * 4;
        var gain = s.gain, fx = s.fx, top, bot;
        top = d[i00] + (d[i10] - d[i00]) * fx;         bot = d[i01] + (d[i11] - d[i01]) * fx;
        rSum += (top + (bot - top) * fy) * gain * wgt;
        top = d[i00 + 1] + (d[i10 + 1] - d[i00 + 1]) * fx; bot = d[i01 + 1] + (d[i11 + 1] - d[i01 + 1]) * fx;
        gSum += (top + (bot - top) * fy) * gain * wgt;
        top = d[i00 + 2] + (d[i10 + 2] - d[i00 + 2]) * fx; bot = d[i01 + 2] + (d[i11 + 2] - d[i01 + 2]) * fx;
        bSum += (top + (bot - top) * fy) * gain * wgt;
        wSum += wgt;
      }
      var o = (y * W + x) * 4;
      if (wSum > 0) {
        out[o] = Math.min(255, rSum / wSum);
        out[o + 1] = Math.min(255, gSum / wSum);
        out[o + 2] = Math.min(255, bSum / wSum);
        out[o + 3] = 255;
        covered++;
        if (inBand) coveredBand++;
      } else {
        out[o] = 6; out[o + 1] = 6; out[o + 2] = 8; out[o + 3] = 255;
      }
    }
  }
  t.recollapse = performance.now() - t1;   // includes pin: geometry is this loop's fixed reference
  t.pin = 0;                                // pinned by construction — the equirect grid IS the pin set

  var t2 = performance.now();
  this.ctx.putImageData(this.img, 0, 0);
  t.present = performance.now() - t2;
  this.lastCoverage = covered / total;
  this.lastBandCoverage = totalBand ? coveredBand / totalBand : 0;
  return t;
};

/* Read an aligned plate canvas into pixels for the stitch loop.
 * Cached on the canvas: a ring frame's pixels never change, so the
 * read is paid once per captured frame, not once per stitch. */
function readPlate(canvasEl) {
  if (canvasEl._plateCache) return canvasEl._plateCache;
  var g = canvasEl.getContext('2d');
  var img = g.getImageData(0, 0, canvasEl.width, canvasEl.height);
  canvasEl._plateCache = { pixels: img.data, w: canvasEl.width, h: canvasEl.height };
  return canvasEl._plateCache;
}
