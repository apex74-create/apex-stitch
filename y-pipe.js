/*
 * 360 STITCH — MEDIA CREATOR EDITION — the Y pipe.
 * Plain JavaScript, long form, no frameworks (Vanilla Doctrine).
 *
 * The Y has two arms and a stem:
 *   ARM  — a contributor handset. It stitches its own front/rear pair
 *          at the endpoint (the proven Stitcher), then sends the one
 *          stitched feed up the arm. Dead simple on her side.
 *   SEAT — the aggregate endpoint + control gate. Arms land here and
 *          BOND: up to 16 ingests, each stamped at Junction 1 with
 *          arrival, source clock, and a MEASURED offset, then blended
 *          by the blend assembly into the program sphere.
 *   STEM — the program feed leaves the seat for the live instance
 *          (the relay pushes it to the YouTube RTMP ingest).
 *
 * Transport: one WebSocket to the house relay. Control rides JSON
 * text; frames ride binary — [4-byte header length][header JSON][JPEG].
 *
 * Clocks — the junction law, kept on the wire: no clock is trusted.
 * Each end keeps an NTP-lite sync against the relay clock: ping out,
 * pong back with relay receive/transmit stamps; offset and round-trip
 * are MEASURED every two seconds and carried, never assumed. A frame
 * header carries the capture instant on the arm's own clock plus the
 * arm's current offset-to-relay; the seat converts capture -> relay ->
 * seat shaft, and that converted instant is the stamp Junction 2
 * aligns by. Network time-of-flight for an arm = (arm RTT + seat RTT)
 * / 2, measured live, and it rides the junction accounting against
 * the 400 ms wall — the junction paper's named lag, now a number.
 */
'use strict';

/* ============================ TRANSPORT ============================ */
function Pipe(relayUrl) {
  this.url = relayUrl;
  this.ws = null;
  this.open = false;
  this.onText = null;        // (obj) control messages
  this.onBinary = null;      // (header, jpegBlob)
  this.onState = null;       // (plainWords) connection state changes
  this.sync = { offsetToRelayMs: 0, rttMs: 0, samples: 0, lastMs: 0 };
  this._pingSeq = 0;
  this._syncTimer = null;
}
Pipe.prototype.connect = function () {
  var self = this;
  if (this.onState) this.onState('Connecting to the relay at ' + this.url + ' …');
  var ws;
  try { ws = new WebSocket(this.url); } catch (e) {
    if (this.onState) this.onState('The relay address is not usable: ' + e.message);
    return;
  }
  this.ws = ws;
  ws.binaryType = 'arraybuffer';
  ws.onopen = function () {
    self.open = true;
    if (self.onState) self.onState('Relay connected.');
    self._ping();
    self._syncTimer = setInterval(function () { self._ping(); }, 2000);
  };
  ws.onclose = function () {
    self.open = false;
    if (self._syncTimer) clearInterval(self._syncTimer);
    if (self.onState) self.onState('Relay connection closed. Nothing is flowing.');
  };
  ws.onerror = function () {
    if (self.onState) self.onState('Relay connection error — is the relay running at that address?');
  };
  ws.onmessage = function (ev) {
    if (typeof ev.data === 'string') {
      var m = null;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.t === 'pong') { self._takePong(m); return; }
      if (self.onText) self.onText(m);
      return;
    }
    /* binary frame */
    var buf = new Uint8Array(ev.data);
    if (buf.length < 4) return;
    var hlen = (buf[0] << 24) | (buf[1] << 16) | (buf[2] << 8) | buf[3];
    var header = null;
    try { header = JSON.parse(new TextDecoder().decode(buf.slice(4, 4 + hlen))); } catch (e) { return; }
    var jpeg = new Blob([buf.slice(4 + hlen)], { type: 'image/jpeg' });
    if (self.onBinary) self.onBinary(header, jpeg);
  };
};
Pipe.prototype._ping = function () {
  if (!this.open) return;
  var id = ++this._pingSeq;
  this._pingSentAt = performance.now();
  this._pingClientMs = Date.now();
  this.ws.send(JSON.stringify({ t: 'ping', id: id, clientMs: this._pingClientMs }));
};
Pipe.prototype._takePong = function (m) {
  var now = performance.now();
  var rtt = now - (this._pingSentAt || now);
  /* NTP-lite: relay clock minus my clock, from the four stamps. */
  var offset = ((m.relayRxMs - m.clientMs) + (m.relayTxMs - Date.now())) / 2;
  if (rtt > 0 && rtt < 5000) {
    this.sync.offsetToRelayMs = offset;
    this.sync.rttMs = rtt;
    this.sync.samples++;
    this.sync.lastMs = now;
  }
};
Pipe.prototype.sendText = function (obj) {
  if (this.open) this.ws.send(JSON.stringify(obj));
};
Pipe.prototype.sendFrame = function (header, jpegArrayBuffer) {
  if (!this.open) return;
  var hj = new TextEncoder().encode(JSON.stringify(header));
  var out = new Uint8Array(4 + hj.length + jpegArrayBuffer.byteLength);
  out[0] = (hj.length >>> 24) & 255; out[1] = (hj.length >>> 16) & 255;
  out[2] = (hj.length >>> 8) & 255; out[3] = hj.length & 255;
  out.set(hj, 4);
  out.set(new Uint8Array(jpegArrayBuffer), 4 + hj.length);
  this.ws.send(out.buffer);
};
/* My clock reading converted to the relay clock. */
Pipe.prototype.toRelayMs = function (myDateMs) { return myDateMs + this.sync.offsetToRelayMs; };
/* A relay-clock instant converted onto my shaft (ms since shaft t0).
 * The shaft's Date-epoch anchor is taken once, off the shaft itself:
 * the Date.now() that corresponds to shaft time zero. */
Pipe.prototype.relayToShaft = function (relayMs, shaft) {
  if (!shaft._dateEpochMs) shaft._dateEpochMs = Date.now() - shaft.now();
  return (relayMs - this.sync.offsetToRelayMs) - shaft._dateEpochMs;
};

/* ===================== THE ARM, AT THE SEAT ===================== */
/*
 * One bonded ingest. The arm's plates are equirect spheres stitched
 * at the endpoint from its front/rear pair; the arm's front axis sits
 * at yawDeg in the take's world frame. The ring holds the last RING_N
 * plates, each stamped at Junction 1 (arrival shaft-time, source
 * instant converted onto the shaft, the measured offset between
 * them). Alignment reads the stamps, never arrival order — the same
 * law as the local pipe.
 */
var ARM_RING_N = 4;
var ARM_HFOV = 100, ARM_VFOV = 78;   // the contributor pair's fields, StitchCore's defaults
function Arm(id, name) {
  this.id = id;
  this.name = name || 'Handset';
  this.yawDeg = 0;
  this.gain = 1.0;
  this.included = true;
  this.ring = [];              // {canvas, srcShaftMs, arrivalShaftMs, offsetMs, tofMs}
  this.measuredOffsetMs = null;
  this.tofMs = 0;              // latest measured flight estimate for this arm
  this.frames = 0;
  this.lastHeader = null;
  this._img = new Image();
  this._pending = null;
}
/* Junction 1 for a network plate. header carries: capArmMs (arm
 * Date.now at capture), armOffsetToRelayMs, armRttMs, seq. The seat's
 * pipe sync gives relay->shaft. Everything stamped is measured. */
Arm.prototype.ingestPlate = function (header, jpegBlob, pipe, shaft, onReady) {
  var self = this;
  var arrivalShaftMs = shaft.now();
  var capRelayMs = header.capArmMs + (header.armOffsetToRelayMs || 0);
  var srcShaftMs = pipe.relayToShaft(capRelayMs, shaft);
  var tof = ((header.armRttMs || 0) + pipe.sync.rttMs) / 2;
  this.tofMs = tof;
  this.measuredOffsetMs = srcShaftMs - arrivalShaftMs;
  this.lastHeader = header;
  if (!this.yawLocked && typeof header.yawDeg === 'number') this.yawDeg = header.yawDeg;
  var url = URL.createObjectURL(jpegBlob);
  var img = new Image();
  img.onload = function () {
    URL.revokeObjectURL(url);
    var c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    self.ring.push({ el: c, srcShaftMs: srcShaftMs, arrivalShaftMs: arrivalShaftMs,
                     offsetMs: self.measuredOffsetMs, tofMs: tof });
    while (self.ring.length > ARM_RING_N) self.ring.shift();
    self.frames++;
    if (onReady) onReady(self);
  };
  img.onerror = function () { URL.revokeObjectURL(url); };
  img.src = url;
};
Arm.prototype.alignedPlate = function (targetShaftMs) {
  var best = null, bestRes = Infinity;
  for (var i = 0; i < this.ring.length; i++) {
    var f = this.ring[i];
    var res = Math.abs(f.srcShaftMs - targetShaftMs);
    if (res < bestRes) { bestRes = res; best = f; }
  }
  if (!best) return null;
  return { frame: best, residualMs: bestRes };
};

/* ===================== THE BLEND ASSEMBLY ===================== */
/*
 * Junctions 3–6 for bonded plates. Each arm's sphere was stitched at
 * its endpoint from a front/rear rectilinear pair, so the arm's
 * coverage of any world direction is exactly StitchCore's question:
 * project the direction into each lobe (front at the arm's yaw, rear
 * at yaw+180); inside the lobe, the Hann feather of the radial
 * position is the plate's honest weight there, and outside both lobes
 * the arm has NO DATA and contributes nothing. The program pixel is
 * the weighted sum over the arms that cover it, plates in roster
 * order, big to small; a direction no arm covers stays plate-black
 * and is counted, never invented.
 */
function BlendAssembly(outW, outH) {
  this.outW = outW; this.outH = outH;
  this.canvas = document.createElement('canvas');
  this.canvas.width = outW; this.canvas.height = outH;
  this.ctx = this.canvas.getContext('2d');
  this.img = this.ctx.createImageData(outW, outH);
  this.lastCoverage = 0;
  this.lastBandCoverage = 0;
  this._colMap = null;
  this._colKey = '';
}
BlendAssembly.prototype._buildColMap = function (arms) {
  var key = arms.map(function (a) { return a.included ? (a.id + '@' + a.yawDeg) : 'x'; }).join(',');
  if (key === this._colKey) return;
  this._colKey = key;
  var tanH = Math.tan((ARM_HFOV / 2) * Math.PI / 180);
  var tanV = Math.tan((ARM_VFOV / 2) * Math.PI / 180);
  this._colMap = new Array(this.outW);
  for (var x = 0; x < this.outW; x++) {
    var lam = (x + 0.5) / this.outW * 2 * Math.PI - Math.PI;
    var sl = Math.sin(lam), cl = Math.cos(lam);
    var list = [];
    for (var i = 0; i < arms.length; i++) {
      var a = arms[i];
      if (!a.included) continue;
      for (var lobe = 0; lobe < 2; lobe++) {
        var psi = (a.yawDeg + lobe * 180) * Math.PI / 180;
        var cy = Math.cos(psi), sy = Math.sin(psi);
        var A = cy * sl - sy * cl;
        var B = sy * sl + cy * cl;
        if (B <= 0.02) continue;
        var nx = A / (B * tanH);
        if (nx < -1.05 || nx > 1.05) continue;
        list.push({ arm: a, nx: nx, nx2: nx * nx, invBtanV: 1 / (B * tanV), B: B });
      }
    }
    this._colMap[x] = list;
  }
};
/* plates: Map armId -> plate pixels {pixels, w, h} (or null).
 * Returns timings; coverage lands on this.lastCoverage. */
BlendAssembly.prototype.blend = function (arms, plates) {
  var t = {};
  var t0 = performance.now();
  this._buildColMap(arms);
  var W = this.outW, H = this.outH, out = this.img.data;
  /* Per column, bind candidates to this frame's plates once —
   * including the plate column each arm's sphere is sampled at for
   * this world column (its yaw rotation folded here, not per pixel). */
  var colSamplers = new Array(W);
  for (var x0 = 0; x0 < W; x0++) {
    var cands = this._colMap[x0];
    var lam0 = (x0 + 0.5) / W * 2 * Math.PI - Math.PI;
    var sList = [];
    for (var ci = 0; ci < cands.length; ci++) {
      var cd = cands[ci];
      var pl = plates[cd.arm.id];
      if (!pl) continue;
      var dLam = lam0 - cd.arm.yawDeg * Math.PI / 180;
      var lamLocal = Math.atan2(Math.sin(dLam), Math.cos(dLam));
      var px = Math.floor(((lamLocal + Math.PI) / (2 * Math.PI)) * pl.w) % pl.w;
      if (px < 0) px += pl.w;
      sList.push({ d: pl.pixels, pw: pl.w, ph: pl.h, px: px, nx2: cd.nx2,
                   invBtanV: cd.invBtanV, B: cd.B, gain: cd.arm.gain, arm: cd.arm });
    }
    colSamplers[x0] = sList;
  }
  t.explode = performance.now() - t0;

  var t1 = performance.now();
  var covered = 0, coveredBand = 0, totalBand = 0;
  var BAND_PHI = 35 * Math.PI / 180;
  for (var y = 0; y < H; y++) {
    var phi = Math.PI / 2 - (y + 0.5) / H * Math.PI;
    var cp = Math.cos(phi), sp = Math.sin(phi);
    var tanPhi = sp / cp;
    var inBand = Math.abs(phi) <= BAND_PHI;
    if (inBand) totalBand += W;
    var rowFrac = 0.5 - phi / Math.PI;   // plate row fraction at this pitch, per arm scaled by its own height
    for (var x = 0; x < W; x++) {
      var cand = colSamplers[x];
      var rSum = 0, gSum = 0, bSum = 0, wSum = 0;
      for (var si = 0; si < cand.length; si++) {
        var s = cand[si];
        if (s.B * cp <= 0.02) continue;
        var ny = tanPhi * s.invBtanV;
        if (ny < -1 || ny > 1) continue;
        var rr2 = s.nx2 + ny * ny;
        if (rr2 > 1) continue;
        var wgt = WLUT[(rr2 * 1024) | 0];
        if (wgt <= 0.001) continue;
        var prow = Math.min(s.ph - 1, Math.max(0, Math.floor(rowFrac * s.ph)));
        var idx = (prow * s.pw + s.px) * 4;
        rSum += s.d[idx] * s.gain * wgt;
        gSum += s.d[idx + 1] * s.gain * wgt;
        bSum += s.d[idx + 2] * s.gain * wgt;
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
  t.recollapse = performance.now() - t1;
  var t2 = performance.now();
  this.ctx.putImageData(this.img, 0, 0);
  t.present = performance.now() - t2;
  this.lastCoverage = covered / (W * H);
  this.lastBandCoverage = totalBand ? coveredBand / totalBand : 0;
  return t;
};

/* ===================== ARM-SIDE SENDER ===================== */
/*
 * The contributor's half of the arm: a local Stitcher over the
 * handset's own feeds (its cameras, or the bench's synthetic pair),
 * and a cadence loop that ships each stitched sphere up the pipe with
 * its capture stamp. The endpoint stitch is the house engine,
 * unchanged; this is only its mouth.
 */
function ArmSender(pipe, stitcher, feeds, opts) {
  this.pipe = pipe;
  this.stitcher = stitcher;
  this.feeds = feeds;
  this.shaft = opts.shaft;
  this.name = opts.name || 'Handset';
  this.yawDeg = opts.yawDeg || 0;
  this.outW = opts.outW || 640;
  this.outH = opts.outH || 320;
  this.cadenceMs = opts.cadenceMs || 120;
  this.seq = 0;
  this.sent = 0;
  this.timer = null;
  this.scratch = document.createElement('canvas');
  this.onStatus = opts.onStatus || null;
}
ArmSender.prototype.start = function () {
  var self = this;
  if (this.timer) return;
  this.timer = setInterval(function () { self._tick(); }, this.cadenceMs);
  if (this.onStatus) this.onStatus('Sending the stitched feed up the arm.');
};
ArmSender.prototype.stop = function () {
  if (this.timer) clearInterval(this.timer);
  this.timer = null;
  if (this.onStatus) this.onStatus('Arm stopped. The seat keeps the last picture it was handed.');
};
ArmSender.prototype._tick = function () {
  if (!this.pipe.open) return;
  var self = this;
  var target = this.shaft.now();
  var feedFrames = [];
  for (var i = 0; i < this.feeds.length; i++) {
    var f = this.feeds[i];
    f.ingest(this.shaft, this.scratch);
    var a = f.alignedFrame(target);
    feedFrames.push(a ? readPlate(a.frame.el) : null);
  }
  this.stitcher.stitch(this.feeds, feedFrames);
  var capArmMs = Date.now();
  this.stitcher.canvas.toBlob(function (blob) {
    if (!blob) return;
    blob.arrayBuffer().then(function (ab) {
      self.pipe.sendFrame({
        t: 'frame', name: self.name, seq: ++self.seq,
        capArmMs: capArmMs,
        armOffsetToRelayMs: self.pipe.sync.offsetToRelayMs,
        armRttMs: self.pipe.sync.rttMs,
        yawDeg: self.yawDeg, w: self.outW, h: self.outH
      }, ab);
      self.sent++;
    });
  }, 'image/jpeg', 0.72);
};
