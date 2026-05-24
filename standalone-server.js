/**
 * Spotify Local API — Standalone Server
 * Run with: node standalone-server.js
 *
 * The injected Spotify script pushes state to POST /push every 500ms.
 * This server stores the latest state and serves it to the frontend.
 */

'use strict';

const http = require('http');
const PORT = 6767;

// ── State store ──────────────────────────────────────────────────────────────
let _state = {
    track: null,
    artist: null,
    album: null,
    uri: null,
    duration: null,
    position: null,
    isPlaying: null,
    currentLine: null,
    currentLineStart: null,
    currentLineEnd: null,
    lyrics: [],
    updatedAt: null
};

// Cache: trackId -> { id, name, artists, lyrics, cachedAt }
const CACHE_VERSION = 'v1';
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const CACHE_MAX_SIZE = 500;
let _cache = {};
let _lruOrder = [];

// ── Cache helpers ────────────────────────────────────────────────────────────
function lruTouch(id) {
    const idx = _lruOrder.indexOf(id);
    if (idx !== -1) _lruOrder.splice(idx, 1);
    _lruOrder.push(id);
}

function lruEvict() {
    while (_lruOrder.length > CACHE_MAX_SIZE) {
        const id = _lruOrder.shift();
        delete _cache[id];
    }
}

function isCacheExpired(entry) {
    return !entry || !entry.cachedAt || (Date.now() - entry.cachedAt) > CACHE_TTL_MS;
}

function cacheWrite(id, data) {
    const entry = Object.assign({}, data, { id, cachedAt: Date.now(), version: CACHE_VERSION });
    _cache[id] = entry;
    lruTouch(id);
    lruEvict();
    return entry;
}

function cacheRead(id) {
    const entry = _cache[id];
    if (!entry || isCacheExpired(entry)) {
        delete _cache[id];
        const idx = _lruOrder.indexOf(id);
        if (idx !== -1) _lruOrder.splice(idx, 1);
        return null;
    }
    lruTouch(id);
    return entry;
}

function cacheDelete(id) {
    delete _cache[id];
    const idx = _lruOrder.indexOf(id);
    if (idx !== -1) _lruOrder.splice(idx, 1);
}

function cacheStats() {
    const now = Date.now();
    let expired = 0;
    const total = Object.keys(_cache).length;
    Object.values(_cache).forEach(e => { if (isCacheExpired(e)) expired++; });
    return {
        total, expired, fresh: total - expired,
        maxSize: CACHE_MAX_SIZE, ttlDays: CACHE_TTL_MS / 86400000,
        version: CACHE_VERSION,
        lruOldest: _lruOrder[0] || null,
        lruNewest: _lruOrder[_lruOrder.length - 1] || null
    };
}

// ── HTTP helpers ─────────────────────────────────────────────────────────────
function cors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function json(res, code, data) {
    cors(res);
    res.setHeader('Content-Type', 'application/json');
    res.writeHead(code);
    res.end(JSON.stringify(data, null, 2));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
        req.on('error', reject);
    });
}

function parseParams(url) {
    const params = {};
    if (url.includes('?')) {
        url.split('?')[1].split('&').forEach(p => {
            const [k, v] = p.split('=');
            params[k] = decodeURIComponent(v || '');
        });
    }
    return params;
}

// ── Request handler ──────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
    const url = req.url.split('?')[0];
    const params = parseParams(req.url);

    // OPTIONS preflight
    if (req.method === 'OPTIONS') { cors(res); res.writeHead(204); res.end(); return; }

    // ── POST /push — injected script pushes state here ───────────────────────
    if (req.method === 'POST' && url === '/push') {
        try {
            const body = await readBody(req);

            // Update live state
            _state = Object.assign(_state, body.state || {}, { updatedAt: Date.now() });

            // Store token for spclient requests
            if (body.token) _state._token = body.token;

            // Log first connection
            if (!_state._connected) {
                _state._connected = true;
                console.log('[API] Spotify connected —', _state.track || 'no track yet');
            }
            json(res, 200, { ok: true });
        } catch (e) {
            json(res, 400, { error: 'Invalid body: ' + e.message });
        }
        return;
    }

    if (req.method !== 'GET') { json(res, 405, { error: 'Method not allowed' }); return; }

    // ── GET / ─────────────────────────────────────────────────────────────────
    if (url === '/') {
        json(res, 200, {
            name: 'Spotify Local API', version: '1.0.0', port: PORT,
            connected: !!_state.updatedAt && (Date.now() - _state.updatedAt) < 3000,
            lastPush: _state.updatedAt,
            cache: cacheStats(),
            endpoints: {
                'GET  /': 'API info + cache stats',
                'GET  /status': 'Current track, position, isPlaying, currentLine',
                'GET  /track': 'Current track metadata',
                'GET  /lyrics': 'Full lyrics for current track',
                'GET  /lyrics/current': 'Current lyric line',
                'GET  /lyrics/fetch?id=TRACK_ID': 'Fetch lyrics for any track (via spclient)',
                'GET  /cache': 'List all cached tracks',
                'GET  /cache/stats': 'Cache statistics',
                'GET  /cache?purge=true': 'Remove expired entries',
                'GET  /cache/:id': 'Cached data for a track',
                'GET  /cache/:id?refresh=true': 'Force re-fetch and update cache',
                'GET  /cache/:id?delete=true': 'Remove a track from cache',
                'POST /push': 'Internal — used by injected Spotify script'
            }
        });
        return;
    }

    // ── GET /status ───────────────────────────────────────────────────────────
    if (url === '/status') {
        // Compute currentLine from cached lyrics if available
        var currentLine = null; var currentLineStart = null; var currentLineEnd = null;
        const trackId = _state.uri ? _state.uri.split(':')[2] : null;
        if (trackId && _state.position !== null) {
            const cached = cacheRead(trackId);
            if (cached && cached.lyrics) {
                for (let i = 0; i < cached.lyrics.length; i++) {
                    if (_state.position >= cached.lyrics[i].start) {
                        currentLine = cached.lyrics[i].text;
                        currentLineStart = cached.lyrics[i].start;
                        currentLineEnd = cached.lyrics[i].end;
                    } else break;
                }
            }
        }
        json(res, 200, {
            connected: !!_state.updatedAt && (Date.now() - _state.updatedAt) < 3000,
            staleMs: _state.updatedAt ? Date.now() - _state.updatedAt : null,
            track: _state.track,
            artist: _state.artist,
            album: _state.album,
            uri: _state.uri,
            duration: _state.duration,
            position: _state.position,
            isPlaying: _state.isPlaying,
            currentLine,
            currentLineStart,
            currentLineEnd,
            updatedAt: _state.updatedAt
        });
        return;
    }

    // ── GET /track ────────────────────────────────────────────────────────────
    if (url === '/track') {
        if (!_state.track) { json(res, 404, { error: 'No track playing' }); return; }
        const trackId = _state.uri ? _state.uri.split(':')[2] : null;
        json(res, 200, {
            id: trackId, uri: _state.uri, name: _state.track,
            artists: _state.artist, album: _state.album, duration: _state.duration
        });
        return;
    }

    // ── GET /lyrics ───────────────────────────────────────────────────────────
    if (url === '/lyrics') {
        const forceRefresh = params.refresh === 'true';
        const trackId = _state.uri ? _state.uri.split(':')[2] : null;

        if (!trackId) {
            json(res, 404, { error: 'No track playing — start Spotify and play a song' }); return;
        }

        // 1. Check cache
        const cached = !forceRefresh ? cacheRead(trackId) : null;
        if (cached) {
            json(res, 200, {
                source: 'cache',
                cachedAt: cached.cachedAt,
                track: _state.track || cached.name,
                artist: _state.artist || cached.artists,
                uri: _state.uri,
                isTimeSynced: cached.isTimeSynced,
                syncType: cached.syncType,
                provider: cached.provider,
                lines: cached.lyrics
            });
            return;
        }

        // 2. Try live push data (lyrics panel was open)
        if (!forceRefresh && _state.lyrics && _state.lyrics.length) {
            const entry = cacheWrite(trackId, {
                uri: _state.uri, name: _state.track, artists: _state.artist,
                album: _state.album, duration: _state.duration,
                isTimeSynced: _state.isTimeSynced, syncType: _state.syncType,
                provider: _state.provider, lyrics: _state.lyrics
            });
            json(res, 200, {
                source: 'live', cachedAt: entry.cachedAt,
                track: _state.track, artist: _state.artist, uri: _state.uri,
                isTimeSynced: _state.isTimeSynced, syncType: _state.syncType,
                provider: _state.provider, lines: _state.lyrics
            });
            return;
        }

        // 3. Fetch from spclient directly (no panel needed)
        if (!_state._token) {
            json(res, 503, { error: 'No auth token yet — interact with Spotify first (click anything in the app)' }); return;
        }

        const https = require('https');
        const zlib = require('zlib');
        const opts = {
            hostname: 'spclient.wg.spotify.com',
            path: '/color-lyrics/v2/track/' + trackId + '?format=json&vocalRemoval=false',
            method: 'GET',
            headers: {
                'Authorization': _state._token,
                'App-Platform': 'Win32',
                'Accept': 'application/json',
                'Accept-Language': 'en',
                'Accept-Encoding': 'gzip, deflate',
                'User-Agent': 'Spotify/8.9.0 Win32/0 (PC laptop)'
            }
        };

        const spcReq = https.request(opts, spcRes => {
            const chunks = [];
            spcRes.on('data', c => chunks.push(c));
            spcRes.on('end', () => {
                const buf = Buffer.concat(chunks);
                const enc = spcRes.headers['content-encoding'] || '';

                function parse(body) {
                    try {
                        const parsed = JSON.parse(body.toString('utf8'));
                        if (!parsed.lyrics || !parsed.lyrics.lines) {
                            json(res, 404, { error: 'No lyrics found for this track' }); return;
                        }
                        const lines = parsed.lyrics.lines.map(l => ({
                            start: parseInt(l.startTimeMs || 0, 10),
                            end: parseInt(l.endTimeMs || 0, 10),
                            text: l.words || ''
                        }));
                        const entry = cacheWrite(trackId, {
                            uri: _state.uri, name: _state.track, artists: _state.artist,
                            album: _state.album, duration: _state.duration,
                            isTimeSynced: parsed.lyrics.syncType !== 'UNSYNCED',
                            syncType: parsed.lyrics.syncType, provider: parsed.lyrics.provider,
                            lyrics: lines
                        });
                        console.log('[API] Cached via spclient:', _state.track || trackId, '—', lines.length, 'lines');
                        json(res, 200, {
                            source: forceRefresh ? 'refresh' : 'spclient',
                            cachedAt: entry.cachedAt,
                            track: _state.track, artist: _state.artist, uri: _state.uri,
                            isTimeSynced: entry.isTimeSynced, syncType: entry.syncType,
                            provider: entry.provider, lines
                        });
                    } catch (e) {
                        json(res, 500, { error: 'Failed to parse spclient response: ' + e.message });
                    }
                }

                if (enc.includes('gzip')) {
                    zlib.gunzip(buf, (e, d) => e ? json(res, 500, { error: 'Decompression failed' }) : parse(d));
                } else if (enc.includes('deflate')) {
                    zlib.inflate(buf, (e, d) => e ? json(res, 500, { error: 'Decompression failed' }) : parse(d));
                } else {
                    parse(buf);
                }
            });
        });
        spcReq.on('error', e => json(res, 500, { error: 'spclient error: ' + e.message }));
        spcReq.end();
        return;
    }

    // ── GET /lyrics/current ───────────────────────────────────────────────────
    if (url === '/lyrics/current') {
        json(res, 200, {
            track: _state.track,
            position: _state.position,
            line: _state.currentLine,
            start: _state.currentLineStart,
            end: _state.currentLineEnd
        });
        return;
    }

    // ── GET /lyrics/fetch?id=TRACK_ID ─────────────────────────────────────────
    if (url === '/lyrics/fetch') {
        const trackId = params.id;
        if (!trackId) { json(res, 400, { error: 'Missing ?id=TRACK_ID' }); return; }
        const forceRefresh = params.refresh === 'true';
        const cached = !forceRefresh ? cacheRead(trackId) : null;
        if (cached) {
            json(res, 200, { source: 'cache', cachedAt: cached.cachedAt, ttlMs: CACHE_TTL_MS - (Date.now() - cached.cachedAt), data: cached });
            return;
        }
        // Need to fetch via spclient — requires the token from the injected script
        if (!_state._token) {
            json(res, 503, { error: 'No auth token yet — interact with Spotify to trigger a request, then try again' });
            return;
        }
        // Use Node.js https to hit spclient
        const https = require('https');
        const zlib = require('zlib');
        const options = {
            hostname: 'spclient.wg.spotify.com',
            path: `/color-lyrics/v2/track/${trackId}?format=json&vocalRemoval=false`,
            method: 'GET',
            headers: {
                'Authorization': _state._token,
                'App-Platform': 'Win32',
                'Accept': 'application/json',
                'Accept-Language': 'en',
                'Accept-Encoding': 'gzip, deflate',
                'User-Agent': 'Spotify/8.9.0 Win32/0 (PC laptop)'
            }
        };
        const spcReq = https.request(options, spcRes => {
            const chunks = [];
            spcRes.on('data', chunk => chunks.push(chunk));
            spcRes.on('end', () => {
                const buf = Buffer.concat(chunks);
                const enc = spcRes.headers['content-encoding'] || '';

                function parseBody(body) {
                    try {
                        const text = body.toString('utf8');
                        const parsed = JSON.parse(text);
                        if (!parsed.lyrics || !parsed.lyrics.lines) {
                            json(res, 404, { error: 'No lyrics found for this track', status: spcRes.statusCode }); return;
                        }
                        const lines = parsed.lyrics.lines.map(l => ({
                            start: parseInt(l.startTimeMs || 0, 10),
                            end: parseInt(l.endTimeMs || 0, 10),
                            text: l.words || ''
                        }));
                        const entry = cacheWrite(trackId, { lyrics: lines });
                        json(res, 200, { source: forceRefresh ? 'refresh' : 'spclient', cachedAt: entry.cachedAt, data: entry });
                    } catch (e) {
                        json(res, 500, { error: 'Failed to parse spclient response: ' + e.message, raw: buf.toString('utf8').slice(0, 200) });
                    }
                }

                if (enc.includes('gzip')) {
                    zlib.gunzip(buf, (err, decoded) => {
                        if (err) { json(res, 500, { error: 'Decompression failed: ' + err.message }); return; }
                        parseBody(decoded);
                    });
                } else if (enc.includes('deflate')) {
                    zlib.inflate(buf, (err, decoded) => {
                        if (err) { json(res, 500, { error: 'Decompression failed: ' + err.message }); return; }
                        parseBody(decoded);
                    });
                } else {
                    parseBody(buf);
                }
            });
        });
        spcReq.on('error', e => json(res, 500, { error: 'spclient request failed: ' + e.message }));
        spcReq.end();
        return;
    }

    // ── GET /cache/stats ──────────────────────────────────────────────────────
    if (url === '/cache/stats') { json(res, 200, cacheStats()); return; }

    // ── GET /cache ────────────────────────────────────────────────────────────
    if (url === '/cache') {
        if (params.purge === 'true') {
            let purged = 0;
            Object.keys(_cache).forEach(id => { if (isCacheExpired(_cache[id])) { cacheDelete(id); purged++; } });
            json(res, 200, { purged, stats: cacheStats() }); return;
        }
        const list = [..._lruOrder].reverse().map(id => {
            const c = _cache[id]; if (!c) return null;
            const ageMs = Date.now() - (c.cachedAt || 0);
            return {
                id, name: c.name, artists: c.artists, lines: c.lyrics ? c.lyrics.length : 0,
                cachedAt: c.cachedAt, ageMs, expiresIn: Math.max(0, CACHE_TTL_MS - ageMs)
            };
        }).filter(Boolean);
        json(res, 200, { stats: cacheStats(), tracks: list });
        return;
    }

    // ── GET /cache/:id ────────────────────────────────────────────────────────
    const cacheMatch = url.match(/^\/cache\/(.+)$/);
    if (cacheMatch) {
        const id = cacheMatch[1];
        if (params.delete === 'true') {
            if (!_cache[id]) { json(res, 404, { error: 'Track not in cache' }); return; }
            cacheDelete(id); json(res, 200, { deleted: id }); return;
        }
        if (params.refresh === 'true') {
            if (!_state._token) { json(res, 503, { error: 'No auth token available' }); return; }
            cacheDelete(id);
            req.url = `/lyrics/fetch?id=${id}&refresh=true`;
            server.emit('request', req, res);
            return;
        }
        const entry = cacheRead(id);
        if (!entry) { json(res, 404, { error: 'Track not in cache or expired' }); return; }
        json(res, 200, entry); return;
    }

    json(res, 404, { error: 'Unknown endpoint' });
});

server.listen(PORT, '127.0.0.1', () => {
    console.log('');
    console.log('  Spotify Local API');
    console.log('  -----------------');
    console.log('  Running at http://localhost:' + PORT);
    console.log('  Open index.html in your browser');
    console.log('');
    console.log('  Waiting for Spotify push...');
    console.log('  Lyrics fetched on demand via spclient (no panel needed)');
    console.log('');
});

server.on('error', err => {
    if (err.code === 'EADDRINUSE') {
        console.error(`  Port ${PORT} is already in use. Is another instance running?`);
    } else {
        console.error('  Server error:', err.message);
    }
    process.exit(1);
});

// Graceful shutdown
process.on('SIGINT', () => { console.log('\n  Shutting down...'); server.close(); process.exit(0); });
process.on('SIGTERM', () => { server.close(); process.exit(0); });