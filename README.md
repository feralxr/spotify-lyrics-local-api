<div align="center">

# Spotify Local API

**A local HTTP server that exposes Spotify's real-time playback state and time-synced lyrics.**  
Zero config. Zero OAuth. Zero panel dependency. Runs on `http://localhost:6767`.

<!-- SCREENSHOT: Browser showing the UI — now playing panel, synced lyrics, song request, cache browser -->

</div>

---

## How it works

```
Spotify client (injected script)
  └─ POSTs track state + token every 500ms ──► standalone-server.js
                                                      │
                                              checks cache
                                                      │ miss
                                              hits spclient.wg.spotify.com
                                              (Spotify's own lyrics endpoint)
                                                      │
                                              caches + serves
                                                      │
                                               index.html (UI)
```

The injected script reads Spotify's React fiber tree to extract the current track URI and playback position, then pushes it to a standalone Node.js server every 500ms. The server fetches lyrics from Spotify's internal MusixMatch pipeline using the client's own Bearer token — **no lyrics panel required**.

Both the injected script and the push timer run on a **Web Worker thread**, making them immune to Chromium's background tab throttling. The loop and push keep firing accurately even when Spotify is minimized or behind other windows.

---

## Features

- **Real-time playback state** — track, artist, album, position (ms), isPlaying
- **Time-synced lyrics** — fetched automatically for any playing track via spclient
- **On-demand lyrics** — fetch lyrics for any Spotify track ID without playing it
- **LRU cache** — 500 tracks, 7-day TTL, persists in memory while server is running
- **Web Worker timer** — push interval never throttled in background
- **No lyrics panel needed** — fetches directly from Spotify's internal API
- **Current line tracking** — `/status` returns the current lyric line based on position

---

## Setup

### 1. Install Node.js
From [nodejs.org](https://nodejs.org). Verify with `node --version`.

### 2. Patch Spotify

Place `install.ps1` and `server.js` in the same folder:

```powershell
Unblock-File .\install.ps1
.\install.ps1
```

### 3. Start the server

```powershell
node standalone-server.js
```

### 4. Launch Spotify

Within a second you'll see:
```
[API] Spotify connected — Reckless
```

### 5. Open the UI

Open `index.html` in your browser. Click **Now Playing** in the lyrics panel — lyrics load automatically.

---

## Web UI

<!-- SCREENSHOT: Full four-panel UI -->

**Now Playing** — track name, artist, smooth progress bar, current lyric line highlighted in green.

**Lyrics** — full timestamped lyrics, auto-scrolls to current line. Load any track via Now Playing, song request, or cache browser. Switch between tracks freely — click Now Playing to snap back.

**Song Request** — paste any Spotify Track ID or `open.spotify.com/track/ID` URL. Fetches lyrics via spclient on demand, shows result with source badge and timestamps. Populates the lyrics panel directly.

**JSON Inspector** — collapsed by default, auto-opens on any fetch. Full syntax-highlighted raw API response with copy button.

**Cache Browser** — all cached tracks in LRU order with expiry info. Click any track to load its lyrics into the panel.

---

## Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /` | API info, all endpoints, live cache stats |
| `GET /status` | Track, position ms, isPlaying, currentLine (computed from cache) |
| `GET /track` | Current track metadata |
| `GET /lyrics` | Lyrics for current track — cache → live push → spclient |
| `GET /lyrics?refresh=true` | Force re-fetch from spclient |
| `GET /lyrics/current` | Current lyric line only |
| `GET /lyrics/fetch?id=TRACK_ID` | Lyrics for any track ID |
| `GET /lyrics/fetch?id=X&refresh=true` | Force re-fetch for any track |
| `GET /cache` | All cached tracks in LRU order with expiry |
| `GET /cache/stats` | Cache statistics |
| `GET /cache?purge=true` | Remove all expired entries |
| `GET /cache/:id` | Cached data for a specific track |
| `GET /cache/:id?refresh=true` | Re-fetch and update cache |
| `GET /cache/:id?delete=true` | Remove from cache |
| `POST /push` | Internal — injected script only |

---

## Example responses

### `GET /status`
```json
{
  "connected": true,
  "staleMs": 312,
  "track": "Reckless",
  "artist": ["Madison Beer"],
  "album": "Silence Between Songs",
  "uri": "spotify:track:1Dq5By1yUrOB0zSxhCc5v8",
  "duration": 214000,
  "position": 34521,
  "isPlaying": true,
  "currentLine": "I don't need no money, need no power over me",
  "currentLineStart": 32400,
  "currentLineEnd": 36800
}
```

### `GET /lyrics`
```json
{
  "source": "spclient",
  "cachedAt": 1716201234567,
  "track": "Reckless",
  "artist": ["Madison Beer"],
  "uri": "spotify:track:1Dq5By1yUrOB0zSxhCc5v8",
  "isTimeSynced": true,
  "syncType": "LINE_SYNCED",
  "provider": "MusixMatch",
  "lines": [
    { "start": 280,   "end": 7550,  "text": "Reckless" },
    { "start": 22810, "end": 27070, "text": "He puts the music on the speakers and I sing to the beat" }
  ]
}
```

### `GET /cache/stats`
```json
{
  "total": 47,
  "fresh": 45,
  "expired": 2,
  "maxSize": 500,
  "ttlDays": 7,
  "version": "v1"
}
```

---

## Caching

| Property | Value |
|----------|-------|
| TTL | 7 days |
| Max tracks | 500 (LRU eviction) |
| Storage | In-memory (resets on server restart) |
| Source priority | Cache → live push → spclient |

Append `?refresh=true` to any lyrics endpoint to bypass cache and re-fetch from spclient.

---

## Token interception

The injected script wraps `window.fetch` to passively capture the `Authorization: Bearer ...` header from Spotify's own API calls. This token is forwarded to the standalone server in each push. The server uses it to hit `spclient.wg.spotify.com/color-lyrics/v2/track/:id` — the same endpoint Spotify uses internally for lyrics. The token refreshes automatically as Spotify makes requests. `tokenAge` in `/status` shows how fresh it is.

---

## Position accuracy

Position is tracked using an interpolated real-time clock — anchors on Spotify's 1-second position ticks and extrapolates using `performance.now()` between ticks. This gives smooth sub-millisecond position tracking rather than 1-second jumps, which is what drives accurate `currentLine` detection in `/status`.

---

## Background safety

Both the push timer (500ms) and the AB loop timer (100ms) run inside **Web Workers** created via inline Blob URLs. Web Workers run on their own OS thread and are not subject to Chromium's background tab throttling. The timers fire reliably whether Spotify is focused, minimized, or behind other windows.

---

## Works alongside A-B Loop

Both patches inject into `xpui.spa` independently. Install one, then run the other installer — no conflicts. The interpolated position clock is shared logic between both projects.

---

## Uninstall

```powershell
.\uninstall.ps1
```

---

## Disclaimer

Not affiliated with Spotify. This tool reuses the client's own auth token for the same internal endpoints Spotify already calls. No DRM is bypassed, no ads are removed, no premium features are unlocked.