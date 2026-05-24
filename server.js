/**
 * Spotify Local API — Injected Script (server.js)
 * Injected into Spotify's xpui.spa via xpui patching.
 *
 * Reads Spotify's internal state and POSTs it to the standalone server
 * at http://localhost:6767/push every 500ms.
 *
 * Also intercepts Spotify's fetch calls to capture the Bearer token,
 * which the standalone server uses to hit spclient for on-demand lyrics.
 */

(function () {
  'use strict';

  var PUSH_URL = 'http://localhost:6767/push';
  var PUSH_INTERVAL = 500; // ms

  // =========================================================================
  // TOKEN INTERCEPTION
  // =========================================================================
  var _token = null;
  var _tokenTime = null;

  function initTokenInterceptor() {
    var origFetch = window.fetch;
    window.fetch = function (url, opts) {
      try {
        if (opts && opts.headers) {
          var auth = null;
          if (typeof opts.headers.get === 'function') {
            auth = opts.headers.get('authorization') || opts.headers.get('Authorization');
          } else {
            auth = opts.headers.authorization || opts.headers.Authorization;
          }
          if (auth && auth.startsWith('Bearer ') && auth.length > 50) {
            _token = auth;
            _tokenTime = Date.now();
          }
        }
      } catch (e) { }
      return origFetch.apply(this, arguments);
    };
  }

  // =========================================================================
  // PROGRESS BAR FIBER PROPS (position + duration)
  // =========================================================================
  function getProgressProps() {
    var bar = document.querySelector('[data-testid="progress-bar"]');
    if (!bar) return null;
    var fkey = Object.keys(bar).find(function (k) {
      return k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance');
    });
    if (!fkey) return null;
    var node = bar[fkey]; var depth = 0;
    while (node) {
      depth++;
      var props = node.memoizedProps || node.pendingProps;
      if (props && depth === 4 && typeof props.onDragEnd === 'function' && typeof props.max === 'number') return props;
      if (depth > 10) break;
      node = node.return;
    }
    return null;
  }

  // =========================================================================
  // OWN CLOCK (same interpolation as ab-loop for accurate position)
  // =========================================================================
  var _clockAnchorPos = null;
  var _clockAnchorT = null;
  var _clockBucket = null;

  function hardSyncClock(posMs) {
    _clockAnchorPos = posMs;
    _clockAnchorT = performance.now();
    _clockBucket = Math.round(posMs / 500);
  }

  function getPosition() {
    var props = getProgressProps();
    var raw = props && typeof props.value === 'number' ? props.value : null;

    if (raw !== null) {
      var bucket = Math.round(raw / 500);
      if (_clockAnchorPos === null) { hardSyncClock(raw); }
      else if (bucket !== _clockBucket) {
        var predicted = _clockAnchorPos + (performance.now() - _clockAnchorT);
        var diff = Math.abs(raw - predicted);
        if (diff > 1500) hardSyncClock(raw); // seek detected
        else {
          _clockBucket = bucket;
          _clockAnchorPos = raw - (performance.now() - _clockAnchorT);
        }
      }
    }

    if (_clockAnchorPos !== null) {
      return _clockAnchorPos + (performance.now() - _clockAnchorT);
    }
    return raw;
  }

  function getDuration() {
    var props = getProgressProps();
    return props && typeof props.max === 'number' ? props.max : null;
  }

  function getIsPlaying() {
    var btn = document.querySelector('[data-testid="control-button-playpause"]');
    if (!btn) return null;
    return btn.getAttribute('aria-label') === 'Pause';
  }

  // =========================================================================
  // TRACK INFO FROM REACT FIBER
  // URI found at depth ~14 in progress-bar fiber (confirmed via DevTools).
  // =========================================================================
  function getTrackInfo() {
    var bar = document.querySelector('[data-testid="progress-bar"]');
    if (bar) {
      var fkey = Object.keys(bar).find(function (k) { return k.startsWith('__reactFiber'); });
      if (fkey) {
        var node = bar[fkey];
        var depth = 0;
        while (node && depth++ < 60) {
          if (node.memoizedState) {
            var s = node.memoizedState;
            while (s) {
              var ms = s.memoizedState;
              if (ms && typeof ms === 'object' && ms.uri && ms.uri.includes('spotify:track:')) {
                return {
                  uri: ms.uri,
                  name: ms.name || null,
                  artists: (ms.artists || []).map(function (a) { return a.name || a; }),
                  album: ms.album ? (ms.album.name || ms.album) : null,
                  duration: ms.duration ? ms.duration.milliseconds : getDuration()
                };
              }
              s = s.next;
            }
          }
          node = node.return;
        }
      }
    }

    // Fallback: DOM text only (no URI available)
    var title = document.querySelector('[data-testid="context-item-info-title"]');
    var artist = document.querySelector('[data-testid="context-item-info-artist"]');
    return {
      uri: null,
      name: title ? title.textContent.trim() : null,
      artists: artist ? [artist.textContent.trim()] : [],
      album: null,
      duration: getDuration()
    };
  }

  // =========================================================================
  // PUSH TO STANDALONE SERVER
  // Only pushes playback state + token. Lyrics fetched server-side via spclient.
  // =========================================================================
  function buildPayload() {
    var pos = getPosition();
    var playing = getIsPlaying();
    var track = getTrackInfo();

    return {
      state: {
        track: track.name,
        artist: track.artists,
        album: track.album,
        uri: track.uri,
        duration: track.duration || getDuration(),
        position: pos,
        isPlaying: playing
      },
      trackId: track.uri ? track.uri.split(':')[2] : null,
      token: _token
    };
  }

  var _pushActive = false;
  var _pushWorker = null;

  // Inline Web Worker — fires every PUSH_INTERVAL ms on its own thread,
  // never throttled even when Spotify is in the background.
  var WORKER_SRC = [
    'var _t = null;',
    'self.onmessage = function(e) {',
    '  if (e.data === "start") { if (_t) return; _t = setInterval(function() { self.postMessage("tick"); }, ' + PUSH_INTERVAL + '); }',
    '  else if (e.data === "stop") { clearInterval(_t); _t = null; }',
    '};'
  ].join('\n');

  function createPushWorker() {
    try {
      var blob = new Blob([WORKER_SRC], { type: 'application/javascript' });
      var url = URL.createObjectURL(blob);
      var w = new Worker(url);
      URL.revokeObjectURL(url);
      return w;
    } catch (e) {
      return null;
    }
  }

  function push() {
    if (_pushActive) return;
    _pushActive = true;
    var payload = buildPayload();
    fetch(PUSH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
      .catch(function () { }) // server not running — silently fail
      .finally(function () { _pushActive = false; });
  }

  // =========================================================================
  // BOOT
  // =========================================================================
  function boot() {
    initTokenInterceptor();

    // Try Web Worker first (background-safe), fall back to setInterval
    _pushWorker = createPushWorker();
    if (_pushWorker) {
      _pushWorker.onmessage = function () { push(); };
      _pushWorker.postMessage('start');
      console.log('[Spotify Local API] Using Web Worker timer — background-safe');
    } else {
      setInterval(push, PUSH_INTERVAL);
      console.warn('[Spotify Local API] Web Worker unavailable — using setInterval (may throttle in background)');
    }

    console.log('[Spotify Local API] Pushing to', PUSH_URL, 'every', PUSH_INTERVAL + 'ms');
  }

  // Wait for DOM to be ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    setTimeout(boot, 1000);
  }

})();