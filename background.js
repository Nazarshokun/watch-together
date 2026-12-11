// Watch Together: service worker. Holds the room state, routes messages
// between the popup, the page (content.js) and the room link (offscreen.js).

const PREFIX = 'wtogether-';
const DEFAULT = {
  tabId: null, role: null, code: null, status: 'idle', peers: 0, people: [],
  hostUrl: null, hostTitle: null, offered: null, error: null,
};
let S = null;

async function load() {
  if (!S) {
    const r = await chrome.storage.session.get('S');
    S = Object.assign({}, DEFAULT, r.S || {});
  }
  return S;
}

async function save(patch) {
  await load();
  Object.assign(S, patch);
  await chrome.storage.session.set({ S });
  chrome.runtime.sendMessage({ kind: 'statusChanged', S }).catch(() => {});
  updateBadge();
}

function updateBadge() {
  const inRoom = !!S.role;
  chrome.action.setBadgeText({ text: inRoom ? String(S.peers + 1) : '' });
  const ok = S.status === 'hosting' || S.status === 'connected';
  chrome.action.setBadgeBackgroundColor({ color: ok ? '#1a7f37' : S.status === 'error' ? '#cf222e' : '#9a6700' });
}

async function myName() {
  const { name } = await chrome.storage.local.get('name');
  return typeof name === 'string' ? name.trim().slice(0, 24) : '';
}

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['WEB_RTC'],
    justification: 'Keeps a live connection to the room so video playback stays in sync between friends',
  });
}

async function toOffscreen(msg) {
  await ensureOffscreen();
  for (let i = 0; i < 30; i++) {
    try { return await chrome.runtime.sendMessage({ target: 'offscreen', ...msg }); }
    catch { await new Promise(r => setTimeout(r, 100)); }
  }
}

function toTab(msg) {
  if (S.tabId == null) return Promise.resolve();
  return chrome.tabs.sendMessage(S.tabId, msg).catch(() => undefined);
}

const toast = text => toTab({ kind: 'toast', text });

// 26 characters from 31 (no 0/o, 1/l/i): about 129 bits. The code is also the encryption key,
// and this length keeps guessing it out of reach, quantum computers included.
const CODE_LEN = 26;
function newCode() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  let code = '';
  while (code.length < CODE_LEN) {
    const x = crypto.getRandomValues(new Uint8Array(1))[0];
    if (x < 248) code += abc[x % 31];   // 248 = 8 × 31: every character equally likely
  }
  return code;
}

// The room code from what was pasted: the whole invite or just the code (spaces, dashes and
// line breaks allowed). A one-line text box drops the invite's line breaks, so the code may run
// straight into the link that follows it: take exactly CODE_LEN letters and digits.
function parseCode(raw) {
  raw = String(raw || '');
  const inInvite = new RegExp(`room code:\\s*((?:[a-z0-9][\\s-]*){${CODE_LEN}})`, 'i').exec(raw);
  const bare = raw.replace(/[\s-]/g, '');
  if (inInvite) return { code: inInvite[1].replace(/[\s-]/g, '').toLowerCase() };
  if (new RegExp(`^[a-z0-9]{${CODE_LEN}}$`, 'i').test(bare)) return { code: bare.toLowerCase() };
  const old = /room code:\s*[a-z0-9]{6}(?:https?:|[^a-z0-9]|$)/i.test(raw) || /^[a-z0-9]{6}$/i.test(bare);
  return { error: old
    ? 'That code is from an older version. Both of you update the extension, then the host starts a new room.'
    : 'Paste the whole invite your friend sent you (or the 26-character room code).' };
}

async function leave() {
  await load();
  if (S.tabId != null) await toTab({ kind: 'setActive', active: false });
  if (await chrome.offscreen.hasDocument()) {
    await toOffscreen({ cmd: 'leave' });
    await new Promise(r => setTimeout(r, 500));  // let the goodbye reach the broker
    await chrome.offscreen.closeDocument().catch(() => {});
  }
  await save({ ...DEFAULT });
}

async function welcomeFor() {
  const tab = await chrome.tabs.get(S.tabId).catch(() => null);
  const state = await toTab({ kind: 'getState' });
  return { type: 'welcome', url: tab?.url, title: tab?.title, state, peers: S.peers + 1, names: S.people };
}

// Names that are in b but not in a (names may repeat).
function added(a, b) {
  const rest = [...a], out = [];
  for (const n of b) { const i = rest.indexOf(n); if (i >= 0) rest.splice(i, 1); else out.push(n); }
  return out;
}

// New list of people in the room: store it and tell this page who came and went.
// renamed: [old, new] from the host when someone changed their name.
async function setPeople(n, names, renamed) {
  const old = S.people || [];
  await save({ peers: n, people: names });
  if (!old.length) return;  // first list after joining: nothing to announce
  if (Array.isArray(renamed) && renamed.length === 2) {
    return toast(`${String(renamed[0]).slice(0, 24)} is now ${String(renamed[1]).slice(0, 24)}`);
  }
  const came = added(old, names), went = added(names, old);
  const parts = [...came.map(x => `${x} joined`), ...went.map(x => `${x} left`)];
  if (parts.length) await toast(parts.join(' · '));
}

const isWebUrl = u => /^https?:\/\//i.test(String(u || ''));
const short = t => (t && t.length > 80 ? t.slice(0, 77) + '…' : t);

// Guest: if the host is on another page, offer a one-click jump there. Once per host page:
// a reconnect does not ask again (the popup's "Open the same page" is always there).
async function offerFollow(verb) {
  if (S.role !== 'guest' || !isWebUrl(S.hostUrl) || S.tabId == null || S.offered === S.hostUrl) return;
  const tab = await chrome.tabs.get(S.tabId).catch(() => null);
  if (!tab || tab.url === S.hostUrl) return;
  await save({ offered: S.hostUrl });
  const who = S.people[0] || 'The host';
  await toTab({ kind: 'follow', text: `${who} ${verb} ${short(S.hostTitle) || 'another page'}. Click to follow.` });
}

async function followHost() {
  if (!isWebUrl(S.hostUrl) || S.tabId == null) return;
  const tab = await chrome.tabs.get(S.tabId).catch(() => null);
  if (!tab) return;
  const page = u => String(u || '').split('#')[0];
  await chrome.tabs.update(S.tabId, { url: S.hostUrl, active: true });
  // Same page with a different #part (on rezka that is another episode): reload so the site opens it.
  if (tab.url !== S.hostUrl && page(tab.url) === page(S.hostUrl)) {
    await new Promise(r => setTimeout(r, 300));
    await chrome.tabs.reload(S.tabId);
  }
}

async function handle(m, sender) {
  await load();

  // ---- from the popup ----
  if (m.kind === 'popup') {
    switch (m.cmd) {
      case 'status': return S;
      case 'host': {
        if (S.role) await leave();
        const code = newCode();
        const name = await myName();
        await save({ tabId: m.tabId, role: 'host', code, status: 'starting', peers: 0, people: [name || 'Host'], error: null });
        await toTab({ kind: 'setActive', active: true, role: 'host' });
        await toOffscreen({ cmd: 'host', id: PREFIX + code, name });
        return S;
      }
      case 'join': {
        const { code, error } = parseCode(m.code);
        if (error) return { error };
        if (S.role) await leave();
        await save({ tabId: m.tabId, role: 'guest', code, status: 'connecting', peers: 0, people: [], error: null });
        await toTab({ kind: 'setActive', active: true, role: 'guest' });
        await toOffscreen({ cmd: 'join', id: PREFIX + code, name: await myName() });
        return S;
      }
      case 'setName': {
        const name = String(m.name || '').trim().slice(0, 24);
        await chrome.storage.local.set({ name });
        if (S.role) await toOffscreen({ cmd: 'setName', name });
        return S;
      }
      case 'leave': await leave(); return S;
      case 'openHostPage': await followHost(); return S;
      case 'useThisTab':
        await toTab({ kind: 'setActive', active: false });
        await save({ tabId: m.tabId });
        await toTab({ kind: 'setActive', active: true, role: S.role });
        return S;
    }
    return S;
  }

  // ---- from the room link (offscreen) ----
  if (m.target === 'bg') {
    if (!S.role) return;
    switch (m.ev) {
      case 'status': await save({ status: m.status, error: m.error || null }); break;
      case 'peers': {
        const names = Array.isArray(m.names) ? m.names : S.people;
        await setPeople(m.n, names, m.renamed);
        if (S.role === 'host') toOffscreen({ cmd: 'broadcast', data: { type: 'peers', n: m.n + 1, names, renamed: m.renamed } });
        break;
      }
      case 'peerJoined':
        if (S.role === 'host') await toOffscreen({ cmd: 'sendTo', connId: m.connId, data: await welcomeFor() });
        break;
      case 'remote': await onRemote(m.data); break;
    }
    return;
  }

  // ---- from a page (content.js) ----
  if (m.kind === 'hello') {
    const mine = !!S.role && sender.tab && sender.tab.id === S.tabId;
    return { active: mine, role: S.role };
  }
  if (!S.role || !sender.tab || sender.tab.id !== S.tabId) return;
  if (m.kind === 'local') {
    const by = (await myName()) || (S.role === 'host' ? 'Host' : 'Friend');
    await toOffscreen({ cmd: 'broadcast', data: { type: 'state', state: m.state, by } });
  } else if (m.kind === 'tick' && S.role === 'host') {
    await toOffscreen({ cmd: 'broadcast', data: { type: 'sync', state: m.state } });
  } else if (m.kind === 'followHost') {
    await followHost();
  }
}

async function onRemote(d) {
  if (!d || typeof d !== 'object') return;
  const guest = S.role === 'guest';
  switch (d.type) {
    case 'welcome': {
      if (!guest) return;
      await save({ hostUrl: d.url || null, hostTitle: d.title || null });
      const names = Array.isArray(d.names) ? d.names : S.people;
      await setPeople(Math.max(0, (d.peers || 1) - 1), names);
      if (d.state) await toTab({ kind: 'apply', state: d.state, strict: true, quiet: true });
      await offerFollow('is watching');
      break;
    }
    case 'url':
      if (!guest) return;
      await save({ hostUrl: d.url || null, hostTitle: d.title || null });
      await offerFollow('switched to');
      break;
    case 'peers':
      if (guest) await setPeople(Math.max(0, d.n - 1), Array.isArray(d.names) ? d.names : S.people, d.renamed);
      break;
    case 'state':
      await toTab({ kind: 'apply', state: d.state, strict: true, by: typeof d.by === 'string' ? d.by.slice(0, 24) : '' });
      break;
    case 'sync':
      if (guest) await toTab({ kind: 'apply', state: d.state, strict: false });
      break;
  }
}

chrome.runtime.onMessage.addListener((m, sender, send) => {
  if (m && m.target === 'offscreen') return false;
  if (m && m.kind === 'statusChanged') return false;
  handle(m, sender).then(send, e => send({ error: String(e && e.message || e) }));
  return true;
});

chrome.tabs.onRemoved.addListener(async tabId => {
  await load();
  if (S.role && tabId === S.tabId) await leave();
});

// Tell guests when the host moves to another page (e.g. the next episode).
// Wait a moment so single-page sites have updated the title.
let urlTimer = null;
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  await load();
  if (S.role !== 'host' || tabId !== S.tabId || !info.url) return;
  clearTimeout(urlTimer);
  urlTimer = setTimeout(async () => {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || S.role !== 'host' || tabId !== S.tabId) return;
    await toOffscreen({ cmd: 'broadcast', data: { type: 'url', url: tab.url, title: tab.title } });
  }, 1500);
});

chrome.runtime.onStartup.addListener(() => chrome.storage.session.clear());
