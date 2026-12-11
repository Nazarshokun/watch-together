// Watch Together: the room link. Messages travel through public MQTT brokers
// (see mqtt.js; several at once), so it works on any network, behind any router.
//
// Everything is encrypted (AES-GCM) with a key made from the room code, so the relays and
// anyone listening on them see only scrambled data, and messages made without the code are
// dropped. The relay address is also made from the code, never the code itself:
//   wtogether/v3/<room id>/all      host -> everyone   (host's messages and relayed guest messages)
//   wtogether/v3/<room id>/host     guest -> host
//   wtogether/v3/<room id>/to/<id>  host -> one guest  (the welcome, clock replies)
// Inside the lock every message is JSON: { t: 'hello'|'ping'|'pong'|'data'|'bye', from, hts, ... }.
// Guests send their name and a clock reading (t0) with hello and ping; the host answers each
// with a pong carrying its own clock (th). hts = when it was sent, in the host's clock.

const HEARTBEAT = 5000;     // everyone pings this often
const GONE_AFTER = 16000;   // silent this long = left
const WELCOME_WAIT = 15000; // guest gives up on a host that never answers
const NAME_MAX = 24;
const MAX_AGE_MS = 15000;   // a message stamped further than this from now is an old copy: dropped
const KDF_SALT = 'watch-together/room-key/v3';
const KDF_ROUNDS = 300000;  // slow on purpose: trying every possible code becomes very expensive

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let link = null;   // Relay
let key = null;    // AES-GCM key for this room
let role = null;
let base = null;
let me = null;
let myName = '';
let timers = [];
const guests = new Map();  // host: guest id -> {seen, name}
let hostSeen = 0;          // guest: last message from the host
let welcomed = false;      // guest: got a welcome since the last (re)connect
let welcomeHts = 0;        // guest: when (host clock) the latest welcome was sent
let generation = 0;        // goes up on every reset; late work for an old room is dropped
let outbox = Promise.resolve();  // keeps outgoing messages in order
let inbox = Promise.resolve();   // keeps incoming messages in order
const seen = new Map();          // message nonce -> when; drops repeats (incl. the copies from 3 relays)

// Clock. Playback states carry the moment they were read, in the host's clock, so the
// receiver knows how long the message travelled. offset = host clock - our clock.
let offset = 0;
let samples = [];

function toBg(msg) {
  chrome.runtime.sendMessage({ target: 'bg', ...msg }).catch(() => {});
}

function every(ms, fn) { timers.push(setInterval(fn, ms)); }
function after(ms, fn) { timers.push(setTimeout(fn, ms)); }

const cleanName = n => (typeof n === 'string' ? n.trim().slice(0, NAME_MAX) : '');
const hostNow = () => Date.now() + (role === 'host' ? 0 : offset);

// ---- encryption ----

function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function fromB64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// Room code -> encryption key + room id for the relay address (different bits of one slow hash).
async function roomSecrets(code) {
  const raw = await crypto.subtle.importKey('raw', encoder.encode(code), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(KDF_SALT), iterations: KDF_ROUNDS }, raw, 384));
  const aes = await crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const id = [...bits.slice(32)].map(b => b.toString(16).padStart(2, '0')).join('');
  return { key: aes, id };
}

// The relay address is sealed in too, so a message cannot be moved to another address.
async function seal(k, topic, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: encoder.encode(topic) }, k, encoder.encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return toB64(out);
}
async function unseal(k, topic, text) {
  try {
    const all = fromB64(text);
    if (all.length < 12 + 16) return null;
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: all.subarray(0, 12), additionalData: encoder.encode(topic) }, k, all.subarray(12));
    const msg = JSON.parse(decoder.decode(pt));
    // nonce = the random start (iv) of the message; only remembered once the seal checks out
    return msg && typeof msg === 'object' && typeof msg.from === 'string' ? { nonce: text.slice(0, 16), msg } : null;
  } catch { return null; }  // wrong key, changed on the way, or not ours
}

function pub(topic, msg) {
  const l = link, k = key, full = base + topic;
  if (!l || !k) return Promise.resolve(false);
  const body = { ...msg, from: me, hts: hostNow() };
  outbox = outbox.then(async () => l.publish(full, await seal(k, full, body))).catch(() => false);
  return outbox;
}

// Every copy from every relay lands here; only genuine, new, recent messages get through.
function onWire(topic, text) {
  const k = key, gen = generation;
  inbox = inbox.then(async () => {
    if (!k || gen !== generation || seen.has(text.slice(0, 16))) return;  // a copy we already have
    const got = await unseal(k, topic, text);
    if (!got || gen !== generation || seen.has(got.nonce)) return;
    remember(got.nonce);
    const m = got.msg;
    const ok = fresh(topic, m);
    if (role === 'host') onHostMessage(topic, m, ok);
    else if (role === 'guest' && ok) onGuestMessage(topic, m);
    // Not welcomed yet, but the host is clearly there: it may have missed our hello.
    else if (role === 'guest' && !welcomed && m.from === 'host' && topic === base + '/all') sayHello();
  }).catch(() => {});
}

function remember(nonce) {
  const now = Date.now();
  seen.set(nonce, now);
  // Older copies fail the age check anyway, so they need not be remembered.
  if (seen.size > 500) for (const [n, t] of seen) if (now - t > 2 * MAX_AGE_MS + 60000) seen.delete(n);
}

// Copies a stranger recorded earlier and sends again must not count. A message is fresh
// when its send time (hts, host clock) is within MAX_AGE_MS of now; repeats inside that
// window are already dropped as seen.
// A guest learns the host clock from its first pong: until then it takes only messages to
// its own new random address, which nobody could have recorded before. Messages to
// everyone count only once it is welcomed, and only if sent after the welcome: a newcomer
// has not seen the earlier ones, so it could not tell a replayed copy from the original.
function fresh(topic, m) {
  if (typeof m.hts !== 'number') return false;
  if (role === 'guest') {
    if (topic === base + '/to/' + me && !samples.length) return true;
    if (topic === base + '/all' && (!welcomed || m.hts < welcomeHts)) return false;
  }
  return Math.abs(hostNow() - m.hts) < MAX_AGE_MS;
}

// ---- clock ----

// Our clock -> host clock on the way out, host clock -> our clock on the way in.
function stampOut(d) {
  if (!d || !d.state || typeof d.state.wall !== 'number') return d;
  const { wall, ...rest } = d.state;
  return { ...d, state: { ...rest, hostWall: wall + offset } };
}
function stampIn(d) {
  if (!d || !d.state || typeof d.state.hostWall !== 'number') return d;
  const { hostWall, ...rest } = d.state;
  return { ...d, state: { ...rest, wall: hostWall - offset } };
}

// One round trip: t0 sent, th = host clock when it answered, t1 = now.
// The quickest of the last few round trips gives the best estimate.
function clockSample(t0, th) {
  const t1 = Date.now();
  const rtt = t1 - t0;
  if (typeof t0 !== 'number' || typeof th !== 'number' || !(rtt >= 0 && rtt < 10000)) return;
  samples.push({ rtt, off: th - (t0 + t1) / 2 });
  if (samples.length > 8) samples.shift();
  offset = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a)).off;
}

async function reset() {
  generation++;
  const l = link;
  if (l && role === 'host') await pub('/all', { t: 'bye' });
  if (l) l.close();  // the goodbye is sent before the socket closes
  link = null;
  key = null;
  timers.forEach(t => { clearInterval(t); clearTimeout(t); });
  timers = [];
  guests.clear();
  seen.clear();
  role = null;
  welcomed = false;
  welcomeHts = 0;
  hostSeen = 0;
  offset = 0;
  samples = [];
}

// ---- host ----

// renamed: [old name, new name] when that is the only change, so pages can say so.
function roster(renamed) {
  const names = [myName || 'Host', ...[...guests.values()].map(g => g.name || 'Friend')];
  toBg({ ev: 'peers', n: guests.size, names, renamed });
}

async function host(id, name) {
  await reset();
  const gen = generation;
  role = 'host';
  me = 'host';
  myName = cleanName(name);
  const secrets = await roomSecrets(id);
  if (gen !== generation) return;
  key = secrets.key;
  base = 'wtogether/v3/' + secrets.id;
  link = new Relay({
    onUp: () => toBg({ ev: 'status', status: 'hosting' }),
    onDown: () => toBg({ ev: 'status', status: 'starting' }),
    onMessage: onWire,
  });
  link.subscribe(base + '/host');
  every(HEARTBEAT, () => {
    pub('/all', { t: 'ping' });
    const now = Date.now();
    let changed = false;
    for (const [g, v] of guests) if (now - v.seen > GONE_AFTER) { guests.delete(g); changed = true; }
    if (changed) roster();
  });
}

function onHostMessage(topic, m, ok) {
  if (topic !== base + '/host' || m.from === 'host') return;
  if (!ok) {
    // A guest whose computer clock is off cannot stamp its first hello right. Answer with the
    // host clock only, so it can correct itself and say hello again; nothing else counts.
    if (m.t === 'hello' && typeof m.t0 === 'number') pub('/to/' + m.from, { t: 'pong', t0: m.t0, th: Date.now() });
    return;
  }
  if (m.t === 'bye') { if (guests.delete(m.from)) roster(); return; }

  const name = cleanName(m.name);
  const g = guests.get(m.from);
  let changed = false, renamed;
  if (!g) { guests.set(m.from, { seen: Date.now(), name }); changed = true; }
  else {
    g.seen = Date.now();
    if (name && name !== g.name) { renamed = [g.name || 'Friend', name]; g.name = name; changed = true; }
  }
  if (typeof m.t0 === 'number') pub('/to/' + m.from, { t: 'pong', t0: m.t0, th: Date.now() });
  if (changed) roster(renamed);

  if (m.t === 'hello') {
    toBg({ ev: 'peerJoined', connId: m.from });   // background answers with a welcome
  } else if (m.t === 'data') {
    pub('/all', { t: 'data', d: m.d, via: m.from });  // relay to the other guests (already in host clock)
    toBg({ ev: 'remote', data: stampIn(m.d) });
  }
}

// ---- guest ----

let lastHello = 0;
function sayHello() {
  if (welcomed || Date.now() - lastHello < 800) return;  // at most about once a second
  lastHello = Date.now();
  pub('/host', { t: 'hello', name: myName, t0: Date.now() });
}

async function join(id, name) {
  await reset();
  const gen = generation;
  role = 'guest';
  me = 'g' + Math.random().toString(36).slice(2, 10);
  myName = cleanName(name);
  const secrets = await roomSecrets(id);
  if (gen !== generation) return;
  key = secrets.key;
  base = 'wtogether/v3/' + secrets.id;
  link = new Relay({
    onUp: () => {
      welcomed = false;
      sayHello();
      // The first hello goes out on whichever relay connected first; say it again once the
      // others are up too, in case the host is only on those.
      after(1200, sayHello);
      after(3000, sayHello);
      const startedAt = Date.now();
      after(WELCOME_WAIT, () => {
        if (!welcomed && hostSeen < startedAt) {
          toBg({ ev: 'status', status: 'error', error: 'No answer from the host. Check the code, and that the host still has the room open.' });
        }
      });
    },
    onDown: () => toBg({ ev: 'status', status: 'connecting' }),
    onMessage: onWire,
  });
  link.subscribe(base + '/all');
  link.subscribe(base + '/to/' + me);
  every(HEARTBEAT, () => {
    pub('/host', { t: welcomed ? 'ping' : 'hello', name: myName, t0: Date.now() });
    if (welcomed && Date.now() - hostSeen > GONE_AFTER) {
      welcomed = false;
      toBg({ ev: 'status', status: 'connecting' });
      sayHello();
    }
    if (!welcomed && hostSeen && Date.now() - hostSeen > 30000) {
      toBg({ ev: 'status', status: 'error', error: 'Lost contact with the host.' });
    }
  });
}

function onGuestMessage(topic, m) {
  if (m.from !== 'host') return;
  hostSeen = Date.now();
  if (topic === base + '/to/' + me) {
    if (m.t === 'pong') {
      const first = !samples.length;
      clockSample(m.t0, m.th);
      // If our first hello carried a badly wrong clock the host only answered with its clock:
      // say hello again, now stamped right (does nothing once welcomed).
      if (first && samples.length) after(1000, sayHello);
      return;
    }
    if (m.t === 'data') {
      if (!welcomed) {
        welcomed = true;
        welcomeHts = Math.max(welcomeHts, m.hts);
        toBg({ ev: 'status', status: 'connected' });
      }
      toBg({ ev: 'remote', data: stampIn(m.d) });
    }
  } else if (topic === base + '/all') {
    if (m.t === 'bye') { toBg({ ev: 'status', status: 'error', error: 'The host closed the room.' }); return; }
    if (m.t === 'data' && m.via !== me) toBg({ ev: 'remote', data: stampIn(m.d) });
  }
}

// ---- commands from the background, one at a time ----

async function run(m) {
  switch (m.cmd) {
    case 'host': return host(m.id, m.name);
    case 'join': return join(m.id, m.name);
    case 'setName': {
      const was = myName;
      myName = cleanName(m.name);
      if (role === 'host' && was !== myName) roster([was || 'Host', myName || 'Host']);
      else if (role === 'guest') pub('/host', { t: 'ping', name: myName, t0: Date.now() });
      return;
    }
    case 'leave':
      if (role === 'guest') await pub('/host', { t: 'bye' });
      return reset();
    case 'broadcast':
      if (role === 'host') pub('/all', { t: 'data', d: stampOut(m.data) });
      else if (role === 'guest') pub('/host', { t: 'data', d: stampOut(m.data) });
      return;
    case 'sendTo':
      if (role === 'host') pub('/to/' + m.connId, { t: 'data', d: stampOut(m.data) });
      return;
  }
}

let commands = Promise.resolve();
chrome.runtime.onMessage.addListener((m, _sender, send) => {
  if (!m || m.target !== 'offscreen') return false;
  commands = commands.then(() => run(m)).catch(e => console.error('Watch Together:', e));
  send({ ok: true });
  return false;
});
