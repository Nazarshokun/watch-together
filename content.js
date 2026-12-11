// Watch Together: runs in every frame. Watches the page's <video> for
// play / pause / seek / speed changes and applies the ones that come from friends.
(() => {
  if (window.__watchTogether) return;
  window.__watchTogether = true;

  // How far apart (seconds) two videos may be before we do something about it.
  const SEEK_OVER = 1.5;    // routine drift beyond this: jump
  const NUDGE_OVER = 0.15;  // routine drift beyond this: run slightly fast or slow until caught up
  const STRICT_OVER = 0.5;  // after someone's play / pause / seek: jump beyond this
  const NUDGE_MAX = 0.1;    // run at most 10% faster or slower (pitch is kept)
  const MAX_AGE = 2;        // relay delay we trust (s); stamps outside 0..MAX_AGE are ignored

  let active = false;
  let role = null;
  let current = null;       // the video the user last touched
  let expected = null;      // where the room's video should be: {playing, time, rate, at}
  let suppressUntil = 0;    // ignore our own echoes right after applying a remote change
  let tickTimer = null;
  let nudge = null;         // {v, base, timer} while we run slightly fast or slow
  const ownRates = new WeakMap();  // video -> deadlines of ratechange events we caused and still expect

  const now = () => performance.now();
  const isVideo = el => el && el.tagName === 'VIDEO';
  const isTop = window === window.top;

  function allVideos(root = document) {
    const out = [...root.querySelectorAll('video')];
    // open shadow roots (some custom players)
    for (const el of root.querySelectorAll('*')) if (el.shadowRoot) out.push(...allVideos(el.shadowRoot));
    return out;
  }

  function pick() {
    if (current && current.isConnected) return current;
    let best = null, bestArea = 0;
    for (const v of allVideos()) {
      const r = v.getBoundingClientRect();
      const a = r.width * r.height;
      if (a > bestArea) { bestArea = a; best = v; }
    }
    return best;
  }

  // While nudging, report the speed the user chose, not the nudged one.
  const baseRate = v => (nudge && nudge.v === v ? nudge.base : v.playbackRate);
  const stateOf = v => ({ playing: !v.paused && !v.ended, time: v.currentTime, rate: baseRate(v), wall: Date.now() });

  function expectedTime() {
    if (!expected) return null;
    return expected.playing ? expected.time + ((now() - expected.at) / 1000) * expected.rate : expected.time;
  }

  // Where the sender's video is *now*: its reported time plus how long the message travelled.
  function targetOf(s) {
    let age = typeof s.wall === 'number' ? (Date.now() - s.wall) / 1000 : 0;
    if (!(age >= 0 && age <= MAX_AGE)) age = 0;  // a clock we can't trust (yet): don't guess
    return s.playing ? s.time + age * s.rate : s.time;
  }

  function isEcho(v) {
    if (now() < suppressUntil) return true;
    if (!expected) return false;
    const s = stateOf(v);
    return s.playing === expected.playing && s.rate === expected.rate && Math.abs(s.time - expectedTime()) < 1.0;
  }

  function send(msg) {
    try { chrome.runtime.sendMessage(msg).catch(() => {}); } catch { /* extension reloaded */ }
  }

  // Every speed change we make fires one ratechange a moment later. Count them, so ours are
  // never mistaken for the user's, even when two land before the first event arrives.
  function setRate(v, r) {
    if (v.playbackRate === r) return;  // no change, no event
    try { v.playbackRate = r; } catch { return; }  // outside what the browser supports
    const due = (ownRates.get(v) || []).filter(t => t > now());
    due.push(now() + 1000);
    ownRates.set(v, due);
  }

  function ownRateChange(v) {
    const due = (ownRates.get(v) || []).filter(t => t > now());
    const ours = due.length > 0;
    if (ours) due.shift();
    ownRates.set(v, due);
    return ours;
  }

  // ---- gentle catch-up ----

  function stopNudge(restore) {
    if (!nudge) return;
    const n = nudge;
    nudge = null;
    clearInterval(n.timer);
    if (restore && n.v.playbackRate !== n.base) setRate(n.v, n.base);
  }

  // drift > 0: we are ahead of the room; < 0: behind.
  function steer(v, drift, base) {
    if (Math.abs(drift) < NUDGE_OVER) { stopNudge(true); return; }
    if (!nudge || nudge.v !== v) {
      stopNudge(true);
      nudge = { v, base, timer: setInterval(checkNudge, 250) };
    }
    nudge.base = base;
    setNudgeRate(v, drift);
  }

  function setNudgeRate(v, drift) {
    const adj = Math.max(-NUDGE_MAX, Math.min(NUDGE_MAX, -drift / 5));  // close the gap in about 5 s, capped
    const rate = nudge.base * (1 + adj);
    if (Math.abs(v.playbackRate - rate) > 0.01 * nudge.base) setRate(v, rate);
  }

  function checkNudge() {
    const n = nudge;
    if (!n) return;
    const v = n.v;
    if (!active || !v.isConnected || v.paused || !expected || !expected.playing) return stopNudge(true);
    const drift = v.currentTime - expectedTime();
    const overshot = (v.playbackRate - n.base) * drift > 0;  // running fast while already ahead, or slow while behind
    if (Math.abs(drift) < 0.05 || overshot || Math.abs(drift) > SEEK_OVER) return stopNudge(true);
    setNudgeRate(v, drift);
  }

  // ---- local changes -> room ----

  // Media events don't bubble, but they do pass the capture phase on document.
  for (const type of ['play', 'pause', 'seeked', 'ratechange']) {
    document.addEventListener(type, e => {
      const v = e.target;
      if (!active || !isVideo(v)) return;
      const r = v.getBoundingClientRect();
      if (r.width * r.height < 200 * 100 && v !== current) return; // thumbnails, previews
      if (type === 'ratechange') {
        if (ownRateChange(v)) return;              // our own catch-up or restore
        if (nudge && nudge.v === v) stopNudge(false); // the user picked a speed: that is the new base
      }
      current = v;
      if (isEcho(v)) return;
      const s = stateOf(v);
      expected = { ...s, at: now() };
      send({ kind: 'local', state: s });
    }, true);
  }

  // ---- room -> this video ----

  async function apply(s, strict, quiet, by) {
    const v = pick();
    if (!v || !s) return;
    const target = targetOf(s);
    const cur = stateOf(v);
    const drift = v.currentTime - target;
    expected = { playing: s.playing, time: target, rate: s.rate, at: now() };

    // Routine heartbeat while both play the same way: catch up smoothly instead of jumping.
    if (!strict && cur.playing === s.playing && cur.rate === s.rate && Math.abs(drift) <= SEEK_OVER) {
      if (s.playing) steer(v, drift, s.rate);
      return;
    }

    const who = by || 'A friend';
    let note;
    if (cur.playing !== s.playing) note = `${s.playing ? '▶' : '⏸'} ${who} ${s.playing ? 'pressed play' : 'paused'} at ${fmt(target)}`;
    else if (cur.rate !== s.rate) note = `${who} set speed to ${s.rate}×`;
    else if (Math.abs(drift) > STRICT_OVER) note = `${who} jumped to ${fmt(target)}`;
    // otherwise nothing visible changes here: no note

    stopNudge(false);
    suppressUntil = now() + 800;
    if (v.playbackRate !== s.rate) setRate(v, s.rate);
    if (Math.abs(drift) > (strict ? STRICT_OVER : SEEK_OVER)) v.currentTime = target;
    if (s.playing && v.paused) {
      try { await v.play(); }
      catch {
        toast(`${who} pressed play. Click here to start the video.`, () => { v.play().catch(() => {}); });
        return;
      }
    } else if (!s.playing && !v.paused) {
      v.pause();
    }
    if (strict && !quiet && note) toast(note);
  }

  function fmt(t) {
    t = Math.max(0, Math.floor(t));
    const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = t % 60;
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(sec).padStart(2, '0');
  }

  let toastEl = null, toastTimer = null;
  function toast(text, onClick, ms) {
    if (toastEl) toastEl.remove();
    const el = toastEl = document.createElement('div');
    el.textContent = text;
    Object.assign(el.style, {
      position: 'fixed', zIndex: 2147483647, left: '50%', top: '24px', transform: 'translateX(-50%)',
      background: 'rgba(20,20,24,.88)', color: '#fff', font: '600 14px/1.3 system-ui, sans-serif',
      padding: '10px 16px', borderRadius: '10px', boxShadow: '0 4px 20px rgba(0,0,0,.35)',
      cursor: onClick ? 'pointer' : 'default', pointerEvents: onClick ? 'auto' : 'none', maxWidth: '80vw',
    });
    if (onClick) el.addEventListener('click', () => { onClick(); el.remove(); }, { once: true });
    (document.fullscreenElement || document.body || document.documentElement).appendChild(el);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.remove(), ms || (onClick ? 15000 : 2500));
  }

  function setActive(on, r) {
    const was = active;
    active = !!on;
    role = r || null;
    if (!active) stopNudge(true);
    clearInterval(tickTimer);
    tickTimer = null;
    if (active && role === 'host') {
      // Heartbeat: guests correct drift from this.
      tickTimer = setInterval(() => {
        const v = pick();
        if (!v || v.readyState < 1) return;
        if (v !== current && !(v.duration > 60)) return;
        send({ kind: 'tick', state: stateOf(v) });
      }, 3000);
    }
    if (active && !was && isTop) toast(role === 'host' ? 'Watch Together: room open' : 'Watch Together: joined');
  }

  chrome.runtime.onMessage.addListener((m, _sender, sendResponse) => {
    if (!m) return false;
    if (m.kind === 'setActive') setActive(m.active, m.role);
    else if (m.kind === 'apply' && active) apply(m.state, m.strict, m.quiet, m.by);
    else if (m.kind === 'toast' && active && isTop) toast(m.text, null, 4000);
    else if (m.kind === 'follow' && active && isTop) toast(m.text, () => send({ kind: 'followHost' }), 30000);
    else if (m.kind === 'getState') {
      const v = pick();
      if (v && v.readyState >= 1) sendResponse(stateOf(v)); // frames without a video stay silent
    }
    return false;
  });

  // After a page load or navigation inside the room's tab, rejoin automatically.
  try {
    chrome.runtime.sendMessage({ kind: 'hello' }).then(r => { if (r && r.active) setActive(true, r.role); }).catch(() => {});
  } catch {}
})();
