# Watch Together

Chrome extension that keeps a video in sync between friends on any website
(rezka, YouTube, anything with an HTML `<video>`): play, pause, seek and speed.
Each person streams the video on their own computer; only the controls are shared.
They travel through free public MQTT relays (HiveMQ, EMQX and Mosquitto, all three at once),
so it works on any network, behind any router, on Windows, Mac and Linux.
Everything sent is encrypted with the room code, so the relays only pass along scrambled data.
Talk over FaceTime, Telegram, Discord, whatever you like.

## Install (each person)
1. Chrome → `chrome://extensions` → turn on **Developer mode** (top right).
2. **Load unpacked** → choose this folder.
3. Pin the extension (puzzle icon → pin).

Friends need this folder too: zip it and send it, they load it the same way.
On Windows, right-click the zip → **Extract All** first, then choose the extracted folder.
After an update, everyone reloads the extension (`chrome://extensions` → ↻); old and new versions cannot share a room.
(Works in Chrome, Edge, Brave, Arc, any Chromium browser. Not in Safari.)

## Use
- The first time, type your name in the popup. It is remembered, and friends see it in the notes
  ("⏸ Anna paused at 12:03") and in the popup's list of who is in the room.
- Host: open the video page → extension icon → **Start a room on this tab** → **Copy invite** → send it.
- Friend: open the same page (or any page, then **Open the same page**) → extension icon →
  paste the whole invite (or just the room code) → **Join**. The code is long on purpose, so paste it
  rather than typing it.
- Anyone can play/pause/seek. A friend who reloads or arrives late is caught up within ~3 s.
- Small differences (under 1.5 s) are fixed by playing up to 10% faster or slower for a few seconds,
  with the pitch kept; only bigger gaps jump. Relay delay is measured and added, so friends are not behind.
- When the host opens another page or episode, friends get a note on their page: click it to follow.
- If Chrome blocks autoplay for a friend, a note appears on the page: click it once.
- Badge on the icon = number of people in the room. **Leave room** to stop.

## Limits
- Ads that play inside the same player can make one side jump; skip them before starting.
- Sites whose player hides the video in a closed shadow root or a canvas cannot be synced.
- DRM sites (Netflix etc.) sync fine, but everyone needs their own account.
- Privacy: messages are encrypted (AES-256-GCM) with a key made from the 26-character room code
  (about 129 bits, out of reach for guessing even with future quantum computers), and the
  relay address is made from it too, so people listening on the public relays see neither the code,
  the page address, names nor what you do. Messages made without the code, changed on the way or
  replayed later are dropped. Anyone who has the code (the invite) is in the room: share it only with
  the people you watch with. The relays can still tell that a room is active and see your internet
  address, like any website. No video, audio, logins or other personal data is sent.
