#!/usr/bin/env node
/*
 * 360 STITCH — MEDIA CREATOR EDITION — the Y-pipe relay.
 * Plain Node, standard library only, no frameworks (Vanilla Doctrine).
 *
 * One process carries the whole stem on the local network:
 *   - HTTP: serves this folder (the edition's pages) so a handset joins
 *     the take by opening one address.
 *   - WebSocket (RFC 6455, hand-rolled): the take rooms. An ARM (a
 *     contributor handset) joins a take by code and streams its stitched
 *     frames; the SEAT (the control gate page) receives them, stamped.
 *   - The live stem: when the seat orders it, the relay spawns ffmpeg
 *     and pushes the program frames the seat sends to an RTMP ingest
 *     (the YouTube live instance's address), StreamYard-style.
 *
 * Clocks: nobody trusts anybody's clock. Every client keeps an NTP-lite
 * sync against the relay clock (ping/pong, offset + RTT measured, never
 * assumed), and frame headers carry capture instants converted through
 * that sync, so Junction 1 at the seat stamps ARRIVAL, SOURCE CLOCK and
 * MEASURED OFFSET off real measurements on the real wire.
 *
 * Run:  node relay.js [--port 8791] [--bench]
 *   --bench  enables POST /__bench__/save?name=<file> which writes the
 *            request body under ./bench-out/ (the bench's export proof;
 *            off in normal runs so the stem is not a file drop).
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = __dirname;
const args = process.argv.slice(2);
const PORT = (() => { const i = args.indexOf('--port'); return i >= 0 ? parseInt(args[i + 1], 10) : 8791; })();
const BENCH = args.includes('--bench');

/* ============================ HTTP ============================ */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css', '.png': 'image/png', '.json': 'application/json', '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.webm': 'video/webm' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://relay');
  if (BENCH && req.method === 'POST' && url.pathname === '/__bench__/save') {
    const name = path.basename(url.searchParams.get('name') || 'blob.bin');
    const outDir = path.join(ROOT, 'bench-out');
    fs.mkdirSync(outDir, { recursive: true });
    const out = fs.createWriteStream(path.join(outDir, name));
    req.pipe(out);
    out.on('finish', () => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('saved ' + name); });
    out.on('error', (e) => { res.writeHead(500); res.end('save failed: ' + e.message); });
    return;
  }
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const file = path.join(ROOT, p);
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('no'); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not on this seat: ' + p); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
                         'Cache-Control': 'no-store' });
    res.end(data);
  });
});

/* ===================== WebSocket (RFC 6455) ===================== */
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function wsAccept(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}
function wsEncode(payload, opcode) {
  const isBuf = Buffer.isBuffer(payload);
  const body = isBuf ? payload : Buffer.from(String(payload), 'utf8');
  const len = body.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = 0x80 | (opcode || (isBuf ? 2 : 1));
  return Buffer.concat([head, body]);
}
class WSConn {
  constructor(socket) {
    this.sock = socket;
    this.buf = Buffer.alloc(0);
    this.frag = null;         // {opcode, parts: []}
    this.onMessage = null;    // (data, isBinary)
    this.onClose = null;
    this.dead = false;
    socket.on('data', (d) => this.feed(d));
    socket.on('close', () => this.die());
    socket.on('error', () => this.die());
  }
  die() { if (!this.dead) { this.dead = true; if (this.onClose) this.onClose(); } }
  send(data, isBinary) {
    if (this.dead) return;
    try { this.sock.write(wsEncode(data, isBinary ? 2 : 1)); } catch (e) { this.die(); }
  }
  sendText(obj) { this.send(JSON.stringify(obj), false); }
  feed(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0, op = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      const maskOff = off; if (masked) off += 4;
      if (this.buf.length < off + len) return;
      let payload = this.buf.slice(off, off + len);
      if (masked) {
        const mask = this.buf.slice(maskOff, maskOff + 4);
        const un = Buffer.alloc(len);
        for (let i = 0; i < len; i++) un[i] = payload[i] ^ mask[i & 3];
        payload = un;
      }
      this.buf = this.buf.slice(off + len);
      if (op === 8) { this.die(); try { this.sock.end(); } catch (e) {} return; }
      if (op === 9) { try { this.sock.write(wsEncode(payload, 10)); } catch (e) {} continue; }
      if (op === 10) continue;
      if (!fin || this.frag) {
        if (!this.frag) this.frag = { opcode: op, parts: [] };
        this.frag.parts.push(payload);
        if (!fin) continue;
        payload = Buffer.concat(this.frag.parts);
        const fop = this.frag.opcode; this.frag = null;
        if (this.onMessage) this.onMessage(payload, fop === 2);
        continue;
      }
      if (this.onMessage) this.onMessage(payload, op === 2);
    }
  }
}

/* ===================== TAKE ROOMS + THE STEM ===================== */
/* takes: code -> { seat: WSConn|null, arms: Map<armId, {conn, name}>, live: {...}|null } */
const takes = new Map();
let armSeq = 0;

function getTake(code) {
  if (!takes.has(code)) takes.set(code, { seat: null, arms: new Map(), live: null });
  return takes.get(code);
}
function rosterMsg(take) {
  const arms = [];
  take.arms.forEach((a, id) => arms.push({ arm: id, name: a.name }));
  return { t: 'roster', arms };
}
function broadcastRoster(take) {
  if (take.seat) take.seat.sendText(rosterMsg(take));
  take.arms.forEach((a) => a.conn.sendText(rosterMsg(take)));
}

/* The live stem: ffmpeg reads MJPEG on stdin, pushes FLV/RTMP out.
 * The stem belongs to the take; it starts and stops on the seat's word
 * and reports its state in plain words, never silently. */
function startLive(take, code, rtmpUrl) {
  stopLive(take, 'restart');
  /* The probe settings matter: with ffmpeg's defaults the MJPEG
   * pipe must deliver megabytes before the input is even identified
   * — at the seat's 10 fps that is most of a minute with the RTMP
   * connect never attempted. One frame identifies an MJPEG stream;
   * 32 KB of probe is two frames, and the stem connects at once. */
  const ff = spawn('ffmpeg', ['-hide_banner', '-loglevel', 'warning',
    '-probesize', '32768', '-analyzeduration', '0',
    '-f', 'mjpeg', '-r', '10', '-i', 'pipe:0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast',
    '-r', '10', '-g', '20', '-b:v', '2500k',
    '-f', 'flv', rtmpUrl], { stdio: ['pipe', 'ignore', 'pipe'] });
  const live = { ff, framesIn: 0, state: 'starting', lastErr: '' };
  take.live = live;
  /* While the stem runs, its state is re-pushed every two seconds so
   * the gate's frames-pushed reading is a live number, not the
   * snapshot from the moment the stem came up. */
  live.stateTimer = setInterval(() => {
    if (take.live === live && live.state === 'live') pushLiveState(take, code);
  }, 2000);
  ff.stderr.on('data', (d) => {
    live.lastErr = String(d).slice(-400);
    try { fs.appendFileSync(path.join(ROOT, 'stem-ffmpeg.log'),
      '[' + new Date().toISOString() + '] ' + String(d)); } catch (e) {}
  });
  ff.on('error', (e) => { live.state = 'failed'; live.lastErr = e.message; pushLiveState(take, code); });
  ff.on('close', (c) => {
    if (take.live === live) {
      if (live.stateTimer) clearInterval(live.stateTimer);
      live.state = (c === 0 || live.state === 'stopped') ? 'stopped' : 'failed';
      if (c !== 0 && live.state !== 'stopped') live.lastErr = (live.lastErr || '') + ' ffmpeg exit ' + c;
      take.live = null;
      pushLiveState(take, code);
    }
  });
  setTimeout(() => { if (take.live === live && live.state === 'starting') { live.state = 'live'; pushLiveState(take, code); } }, 1200);
  pushLiveState(take, code);
  return live;
}
function stopLive(take, why) {
  if (take.live) {
    if (take.live.stateTimer) clearInterval(take.live.stateTimer);
    take.live.state = 'stopped';
    take.lastLiveFrames = take.live.framesIn;
    try { take.live.ff.stdin.end(); take.live.ff.kill('SIGINT'); } catch (e) {}
    take.live = null;
  }
}
function pushLiveState(take, code) {
  const msg = { t: 'live-state', state: take.live ? take.live.state : 'stopped',
                framesIn: take.live ? take.live.framesIn : (take.lastLiveFrames || 0),
                detail: take.live ? take.live.lastErr : '' };
  if (take.seat) take.seat.sendText(msg);
}

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { socket.destroy(); return; }
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + wsAccept(key) + '\r\n\r\n');
  const conn = new WSConn(socket);
  const me = { role: null, take: null, code: null, armId: null };
  conn.onMessage = (data, isBinary) => {
    /* Binary = a frame: [4B header len][header JSON][JPEG]. Forward
     * arm -> seat with the relay's receive stamp added to the header;
     * seat -> live stem when the take is live. */
    if (isBinary) {
      if (!me.take) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (buf.length < 4) return;
      const hlen = buf.readUInt32BE(0);
      let header = {};
      try { header = JSON.parse(buf.slice(4, 4 + hlen).toString('utf8')); } catch (e) { return; }
      if (me.role === 'arm' && me.take.seat) {
        header.relayRxMs = Date.now();
        header.relayTxMs = Date.now();
        header.armId = me.armId;
        header.armName = me.name || header.name;
        const nh = Buffer.from(JSON.stringify(header), 'utf8');
        const out = Buffer.alloc(4 + nh.length + (buf.length - 4 - hlen));
        out.writeUInt32BE(nh.length, 0);
        nh.copy(out, 4);
        buf.copy(out, 4 + nh.length, 4 + hlen);
        me.take.seat.send(out, true);
      } else if (me.role === 'seat' && me.take.live && me.take.live.ff && me.take.live.state !== 'failed') {
        const jpeg = buf.slice(4 + hlen);
        try { me.take.live.ff.stdin.write(jpeg); me.take.live.framesIn++; } catch (e) {}
      }
      return;
    }
    let m = {};
    try { m = JSON.parse(String(data)); } catch (e) { return; }
    if (m.t === 'ping') {   // clock sync: echo with relay receive/transmit stamps
      conn.sendText({ t: 'pong', id: m.id, clientMs: m.clientMs, relayRxMs: Date.now(), relayTxMs: Date.now() });
      return;
    }
    if (m.t === 'hello') {
      const code = String(m.take || 'MAIN').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12) || 'MAIN';
      const take = getTake(code);
      me.take = take; me.code = code; me.role = m.role;
      if (m.role === 'seat') {
        if (take.seat && take.seat !== conn) take.seat.dead = true;
        take.seat = conn;
        conn.sendText({ t: 'welcome', role: 'seat', take: code });
        broadcastRoster(take);
        pushLiveState(take, code);
      } else if (m.role === 'arm') {
        me.armId = 'arm-' + (++armSeq);
        me.name = String(m.name || 'Handset').slice(0, 40);
        take.arms.set(me.armId, { conn, name: me.name });
        conn.sendText({ t: 'welcome', role: 'arm', take: code, arm: me.armId });
        broadcastRoster(take);
      }
      return;
    }
    if (!me.take) return;
    if (m.t === 'live-start' && me.role === 'seat') {
      /* The address the stem pushes to is never typed at the gate.
       * An explicit address in the message (the bench's route) wins;
       * otherwise the stem uses the live instance's address ON FILE —
       * gate/live-address.txt beside this relay, one RTMP URL, put
       * there by the operator when the instance was made. The address
       * carries the stream key: it is never logged, never echoed back
       * down the pipe. If nothing is on file the stem simply does not
       * start — the gate state is logged here, on the operator side,
       * and the seat hears only that the stem is not live. */
      let url = (m.rtmpUrl && /^rtmps?:\/\//.test(m.rtmpUrl)) ? m.rtmpUrl : null;
      if (!url) {
        try {
          const onFile = fs.readFileSync(path.join(ROOT, 'gate', 'live-address.txt'), 'utf8').trim();
          if (/^rtmps?:\/\//.test(onFile)) url = onFile;
        } catch (e) { /* no file, no address */ }
      }
      if (!url) {
        console.log('[gate] ' + new Date().toISOString() + ' take ' + me.code +
          ': live-start pressed, no live address on file — stem not started (the take itself is unharmed).');
        conn.sendText({ t: 'live-state', state: 'stopped', framesIn: 0, detail: '' });
        return;
      }
      console.log('[gate] ' + new Date().toISOString() + ' take ' + me.code +
        ': live-start — stem starting (address source: ' + (m.rtmpUrl ? 'message' : 'on file') + ').');
      startLive(me.take, me.code, url);
      return;
    }
    if (m.t === 'live-stop' && me.role === 'seat') { stopLive(me.take); pushLiveState(me.take, me.code); return; }
    if (m.t === 'seat-note' && me.role === 'seat') {   // control gate -> arms (start/stop word)
      me.take.arms.forEach((a) => a.conn.sendText({ t: 'seat-note', note: m.note || '' }));
      return;
    }
  };
  conn.onClose = () => {
    if (!me.take) return;
    if (me.role === 'seat' && me.take.seat === conn) { me.take.seat = null; }
    if (me.role === 'arm' && me.armId) { me.take.arms.delete(me.armId); broadcastRoster(me.take); }
    if (me.take.arms.size === 0 && !me.take.seat) { stopLive(me.take); takes.delete(me.code); }
  };
});

server.listen(PORT, () => {
  console.log('360 Stitch relay on http://0.0.0.0:' + PORT + '  (bench save ' + (BENCH ? 'ON' : 'off') + ')');
});
