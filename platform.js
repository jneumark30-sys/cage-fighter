/*!
 * Game Studio platform adapter v1.2.0
 * One API for every platform. On CrazyGames it drives the CrazyGames HTML5 SDK v3; everywhere else it falls back
 * to plain browser behaviour (localStorage, no ads). Games never call a platform SDK directly.
 * API checked against https://docs.crazygames.com/sdk/ (2026-12-15).
 *
 * Usage (classic script, before the game code; copy this file into games/<id>/src/):
 *   <script src="platform.js"></script>
 *   await Platform.init({ namespace: 'my-game' });    // during loading; safe if the SDK isn't on the page
 *   Platform.installPageGuards();                     // stop page scroll on arrows/space, no text selection
 *   Platform.attachAudio(audioCtx, masterGain);       // mute setting + iOS audio resume handled for you
 *   Platform.gameplayStart();  /  Platform.gameplayStop();   // playing vs menus/pause/game over
 *   Platform.storage.setItem(k, v) / getItem(k)       // drop-in for localStorage (CrazyGames Data module there)
 *   Platform.save(k, obj) / Platform.load(k, fallback)
 *   const { shown } = await Platform.midgameAd();     // only at natural breaks; block input while awaiting
 *   const { rewarded } = await Platform.rewardedAd(); // give the reward only if rewarded === true
 *   Platform.device()  -> 'desktop' | 'tablet' | 'mobile'   (don't use touch detection for mobile controls)
 *   await Platform.username()  -> the CrazyGames username (6-20 chars) when logged in there, else null
 */
(function (global) {
  'use strict';
  var VERSION = '1.2.0';
  var qs = new URLSearchParams(global.location ? global.location.search : '');
  var DEBUG = qs.get('platformDebug') === '1';

  var env = 'uninitialized';          // 'crazygames' | 'local' | 'disabled' | 'standalone'
  var initPromise = null;
  var namespace = 'game';
  var playing = false;
  var pausedByVisibility = false;
  var userMuted = false;
  var platformMuted = qs.get('muteAudio') === 'true';
  var adMuted = false;
  var adInProgress = false, adWaiting = false; // on the screen or about to be; asked for and not answered yet
  var muteListeners = [];
  var log = [];                        // event log, read by tools/qa.mjs as evidence

  function record(event, detail) {
    log.push({ t: Math.round((global.performance ? performance.now() : Date.now())), event: event, detail: detail });
    if (log.length > 500) log.shift();
    if (DEBUG) console.log('[Platform]', event, detail === undefined ? '' : detail);
  }
  function sdk() { return (global.CrazyGames && global.CrazyGames.SDK) || null; }
  function sdkUsable() { return env === 'crazygames' || env === 'local'; }
  function safe(fn, what) {
    try { return fn(); } catch (e) { record('sdk-error', what + ': ' + (e && e.message ? e.message : e)); return undefined; }
  }
  function withTimeout(promise, ms) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error('timeout')); }, ms);
      Promise.resolve(promise).then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
    });
  }

  // ---------- local storage helpers (never throw: private mode / quota / iframe restrictions) ----------
  var memoryStore = {};
  var local = {
    getItem: function (k) {
      try { var v = global.localStorage.getItem(k); return v === null && k in memoryStore ? memoryStore[k] : v; }
      catch (e) { return k in memoryStore ? memoryStore[k] : null; }
    },
    setItem: function (k, v) {
      v = String(v); memoryStore[k] = v;
      try { global.localStorage.setItem(k, v); return true; } catch (e) { record('storage-error', String(e && e.name)); return false; }
    },
    removeItem: function (k) { delete memoryStore[k]; try { global.localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  };

  // The package loads the SDK with <script async>, so a slow or silent SDK server can't leave the page black.
  // Wait here until it is ready, has failed, or time is up (then the game runs without it).
  function waitForSdk(ms) {
    var tag = global.document && document.querySelector('script[src*="crazygames-sdk"]');
    if (sdk() || !tag || global.__sdkFailed) return Promise.resolve();
    return new Promise(function (resolve) {
      var t0 = Date.now(), iv = setInterval(function () {
        var late = Date.now() - t0 > ms;
        if (sdk() || global.__sdkFailed || late) { clearInterval(iv); if (late) record('sdk-late'); resolve(); }
      }, 25);
    });
  }

  // ---------- init ----------
  function init(opts) {
    if (initPromise) return initPromise;
    opts = opts || {};
    if (opts.namespace) namespace = String(opts.namespace);
    userMuted = local.getItem(namespace + ':__muted') === '1';
    initPromise = (async function () {
      // Opened from a folder on someone's computer: never on CrazyGames, so don't wait for its script (it takes 7 seconds to say so).
      var file = !!global.location && global.location.protocol === 'file:';
      if (!file) await waitForSdk(opts.sdkWaitMs || 6000);
      var s = sdk();
      if (file || !s || typeof s.init !== 'function') {
        env = 'standalone';
      } else {
        try {
          await withTimeout(s.init(), opts.timeoutMs || 9000);
          env = s.environment || 'disabled';
        } catch (e) {
          env = 'disabled';
          record('sdk-init-failed', String(e && e.message));
        }
      }
      if (sdkUsable()) {
        var settings = safe(function () { return s.game.settings; }, 'settings');
        if (settings && settings.muteAudio) platformMuted = true;
        safe(function () {
          s.game.addSettingsChangeListener(function (next) {
            var m = !!(next && next.muteAudio);
            if (m !== platformMuted) { platformMuted = m; record('settings-mute', m); emitMute(); }
          });
        }, 'addSettingsChangeListener');
      }
      record('init', env);
      emitMute();
      return env;
    })();
    return initPromise;
  }

  // ---------- gameplay / loading events ----------
  function gameplayStart() {
    if (playing) return;
    playing = true; pausedByVisibility = false;
    record('gameplayStart');
    if (sdkUsable()) safe(function () { sdk().game.gameplayStart(); }, 'gameplayStart');
  }
  function gameplayStop() {
    if (!playing) return;
    playing = false;
    record('gameplayStop');
    if (sdkUsable()) safe(function () { sdk().game.gameplayStop(); }, 'gameplayStop');
  }
  function loadingStart() { record('loadingStart'); if (sdkUsable()) safe(function () { sdk().game.loadingStart(); }, 'loadingStart'); }
  function loadingStop() { record('loadingStop'); if (sdkUsable()) safe(function () { sdk().game.loadingStop(); }, 'loadingStop'); }
  function happytime() { record('happytime'); if (sdkUsable()) safe(function () { sdk().game.happytime(); }, 'happytime'); }

  if (global.document) {
    document.addEventListener('visibilitychange', function () {
      if (document.hidden && playing) { gameplayStop(); pausedByVisibility = true; }
      else if (!document.hidden && pausedByVisibility && !adInProgress) { gameplayStart(); }
    });
  }

  // ---------- audio / mute ----------
  function isMuted() { return userMuted || platformMuted || adMuted; }
  function isUserMuted() { return userMuted; }
  function setUserMuted(m) {
    userMuted = !!m;
    local.setItem(namespace + ':__muted', userMuted ? '1' : '0');
    record('user-mute', userMuted);
    emitMute();
  }
  function onMuteChange(fn) { if (typeof fn === 'function') { muteListeners.push(fn); fn(isMuted()); } return function () { muteListeners = muteListeners.filter(function (f) { return f !== fn; }); }; }
  function emitMute() { var m = isMuted(); for (var i = 0; i < muteListeners.length; i++) safe(function () { muteListeners[i](m); }, 'muteListener'); }

  // Connect a Web Audio graph: mute via the master gain (or suspend the context if no gain is given),
  // and resume a suspended/interrupted context on the next user gesture (iOS requirement).
  function attachAudio(ctx, masterGain) {
    if (!ctx) return;
    onMuteChange(function (m) {
      if (masterGain && masterGain.gain) {
        try { masterGain.gain.setTargetAtTime(m ? 0 : 1, ctx.currentTime, 0.015); } catch (e) { masterGain.gain.value = m ? 0 : 1; }
      } else if (m && ctx.state === 'running') { ctx.suspend().catch(function () {}); }
      else if (!m && ctx.state === 'suspended') { ctx.resume().catch(function () {}); }
    });
    var resume = function () {
      if (ctx.state !== 'running' && !(isMuted() && !masterGain)) ctx.resume().catch(function () {});
    };
    ['touchend', 'click', 'keydown', 'pointerup'].forEach(function (ev) { global.addEventListener(ev, resume, true); });
  }

  // ---------- storage (CrazyGames Data module when available, else localStorage) ----------
  function dataModule() {
    if (env !== 'crazygames' && env !== 'local') return null;
    var s = sdk();
    return s && s.data ? s.data : null;
  }
  var storage = {
    getItem: function (k) {
      var d = dataModule();
      if (d) { var v = safe(function () { return d.getItem(k); }, 'data.getItem'); if (v !== undefined) return v; }
      return local.getItem(k);
    },
    setItem: function (k, v) {
      var d = dataModule();
      if (d) { var ok = safe(function () { d.setItem(k, String(v)); return true; }, 'data.setItem'); if (ok) return; }
      local.setItem(k, v);
    },
    removeItem: function (k) {
      var d = dataModule();
      if (d) safe(function () { d.removeItem(k); }, 'data.removeItem');
      local.removeItem(k);
    }
  };
  function save(key, value) { storage.setItem(namespace + ':' + key, JSON.stringify(value)); }
  function load(key, fallback) {
    var raw = storage.getItem(namespace + ':' + key);
    if (raw === null || raw === undefined) return fallback;
    try { return JSON.parse(raw); } catch (e) { return fallback; }
  }

  // ---------- ads (only through the platform SDK; resolve quickly everywhere else) ----------
  function requestAd(type) {
    return new Promise(function (resolve) {
      if (!sdkUsable() || adWaiting) { resolve({ shown: false, reason: adWaiting ? 'busy' : env }); return; }
      adInProgress = adWaiting = true;
      var wasPlaying = playing;
      var settled = false, over = false, timer = 0;
      record('ad-request', type);
      // The game goes on after this long, even if the SDK never answers.
      function limit(ms, fn) { clearTimeout(timer); timer = setTimeout(fn, ms); }
      function answer(shown, reason) {
        if (settled) return; settled = true; clearTimeout(timer);
        adInProgress = false;
        record('ad-end', { type: type, shown: shown, reason: reason });
        resolve({ shown: shown, reason: reason });
      }
      /** The ad is off the screen (or there was none). Also cleans up after an ad that came after the game had gone on. */
      function finish(shown, reason) {
        if (over) return; over = true; clearTimeout(timer);
        adInProgress = adWaiting = false;
        if (adMuted) { adMuted = false; emitMute(); }
        if (wasPlaying) gameplayStart();
        answer(shown, reason);
      }
      // No answer at all: go on, and ask for no other ad until this one is answered (it would only wait again).
      limit(12000, function () { answer(false, 'timeout'); });
      try {
        sdk().ad.requestAd(type, {
          adStarted: function () {
            if (over) return;
            limit(180000, function () { finish(false, 'timeout'); }); // on the screen, but its end is never told
            if (settled) { wasPlaying = playing; adInProgress = true; } // it came late, over the next fight
            gameplayStop(); adMuted = true; emitMute(); record('ad-started', type);
          },
          adFinished: function () { finish(true, 'finished'); },
          // Always pass adError: without it the SDK calls adFinished on failure (a free reward).
          adError: function (err) { finish(false, (err && err.code) || 'error'); }
        });
      } catch (e) { finish(false, 'exception'); }
    });
  }
  function midgameAd() { return requestAd('midgame'); }
  function rewardedAd() { return requestAd('rewarded').then(function (r) { return { rewarded: r.shown === true, reason: r.reason }; }); }
  function adsAvailable() { return sdkUsable(); }

  // ---------- device / locale ----------
  function systemInfo() { return sdkUsable() ? safe(function () { return sdk().user.systemInfo; }, 'systemInfo') : null; }
  function device() {
    var forced = qs.get('device');
    if (forced === 'mobile' || forced === 'tablet' || forced === 'desktop') return forced;
    var si = systemInfo();
    if (si && si.device && si.device.type) return si.device.type;
    var mm = function (q) { try { return global.matchMedia(q).matches; } catch (e) { return false; } };
    // No hover + coarse pointer = a touch-first device (touchscreen laptops still have a fine pointer that hovers).
    if (mm('(hover: none) and (pointer: coarse)')) {
      return Math.min(global.screen.width, global.screen.height) >= 600 ? 'tablet' : 'mobile';
    }
    return 'desktop';
  }
  // The player's CrazyGames username, or null (not on CrazyGames, accounts not available there, or not logged in).
  // Display only: never use it to identify or authenticate anyone.
  function username() {
    if (!sdkUsable()) return Promise.resolve(null);
    var u = safe(function () { return sdk().user.isUserAccountAvailable ? sdk().user.getUser() : null; }, 'getUser');
    return withTimeout(Promise.resolve(u), 3000).then(function (user) {
      var name = user && user.username ? String(user.username).replace(/[^A-Za-z0-9._]/g, '').slice(0, 20) : '';
      record('username', name ? 'yes' : 'none');
      return name || null;
    }, function () { record('username', 'timeout'); return null; });
  }
  function locale() {
    var si = systemInfo();
    return (si && si.locale) || (global.navigator && global.navigator.language) || 'en-US';
  }

  // ---------- page guards ----------
  var guardsInstalled = false;
  function installPageGuards(opts) {
    if (guardsInstalled || !global.document) return;
    guardsInstalled = true;
    opts = opts || {};
    var scrollKeys = { ' ': 1, Spacebar: 1, ArrowUp: 1, ArrowDown: 1, ArrowLeft: 1, ArrowRight: 1, PageUp: 1, PageDown: 1 };
    function isTyping(t) { return t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)); }
    global.addEventListener('keydown', function (e) {
      if (scrollKeys[e.key] && !isTyping(e.target)) e.preventDefault();
    }, { passive: false });
    if (opts.preventWheel !== false) {
      global.addEventListener('wheel', function (e) {
        if (!(e.target && e.target.closest && e.target.closest('[data-allow-scroll]'))) e.preventDefault();
      }, { passive: false });
    }
    global.addEventListener('contextmenu', function (e) { if (e.target && e.target.tagName === 'CANVAS') e.preventDefault(); });
    var css = 'html,body{-webkit-user-select:none;-moz-user-select:none;-ms-user-select:none;user-select:none;' +
      '-webkit-touch-callout:none;-webkit-tap-highlight-color:transparent;overscroll-behavior:none}' +
      'input,textarea,[contenteditable]{-webkit-user-select:text;user-select:text}';
    var style = document.createElement('style');
    style.setAttribute('data-platform-guards', '');
    style.textContent = css;
    (document.head || document.documentElement).appendChild(style);
    record('page-guards');
  }

  // ---------- multiplayer: CrazyGames rooms, invites and instant multiplayer ----------
  // The room data (updateRoom/leftRoom) drives CrazyGames' own "Invite friends" button and friend joining.
  // Older SDKs without it fall back to the (deprecated) invite button. Off CrazyGames these do nothing.
  function sdkGame() { return sdkUsable() && sdk() && sdk().game ? sdk().game : null; }
  function isInstantMultiplayer() {
    var g = sdkGame(); if (!g) return false;
    return !!safe(function () { return g.isInstantMultiplayer || g.isInstantJoin; }, 'isInstantMultiplayer');
  }
  function inviteParam(k) {
    var g = sdkGame(); if (!g) return null;
    var v = safe(function () { return typeof g.getInviteParam === 'function' ? g.getInviteParam(k) : (g.inviteParams || {})[k]; }, 'getInviteParam');
    return v == null ? null : String(v);
  }
  function onJoinRoom(fn) {
    var g = sdkGame(); if (!g || typeof g.addJoinRoomListener !== 'function') return;
    safe(function () { g.addJoinRoomListener(function (p) { record('join-room'); try { fn(p || {}); } catch (e) { record('join-room-error', String(e && e.message)); } }); }, 'addJoinRoomListener');
  }
  function updateRoom(o) {
    var g = sdkGame(); if (!g) return;
    record('room', JSON.stringify(o));
    if (typeof g.updateRoom === 'function') { safe(function () { g.updateRoom(o); }, 'updateRoom'); return; }
    if (o.isJoinable === true && typeof g.showInviteButton === 'function') safe(function () { g.showInviteButton(o.inviteParams || {}); }, 'showInviteButton');
    else if (o.isJoinable === false && typeof g.hideInviteButton === 'function') safe(function () { g.hideInviteButton(); }, 'hideInviteButton');
  }
  function leftRoom() {
    var g = sdkGame(); if (!g) return;
    record('room-left');
    if (typeof g.leftRoom === 'function') safe(function () { g.leftRoom(); }, 'leftRoom');
    else if (typeof g.hideInviteButton === 'function') safe(function () { g.hideInviteButton(); }, 'hideInviteButton');
  }
  /** A CrazyGames link that opens the game with these invite parameters, or null off CrazyGames. */
  function inviteLink(params) {
    var g = sdkGame(); if (!g || typeof g.inviteLink !== 'function') return Promise.resolve(null);
    return withTimeout(Promise.resolve(safe(function () { return g.inviteLink(params); }, 'inviteLink')), 3000)
      .then(function (l) { return l ? String(l) : null; }, function () { record('sdk-error', 'inviteLink timeout'); return null; });
  }

  global.Platform = {
    VERSION: VERSION,
    init: init,
    get env() { return env; },
    get isPlaying() { return playing; },
    gameplayStart: gameplayStart, gameplayStop: gameplayStop,
    loadingStart: loadingStart, loadingStop: loadingStop, happytime: happytime,
    isMuted: isMuted, isUserMuted: isUserMuted, setUserMuted: setUserMuted, onMuteChange: onMuteChange, attachAudio: attachAudio,
    storage: storage, save: save, load: load,
    midgameAd: midgameAd, rewardedAd: rewardedAd, adsAvailable: adsAvailable, get adOn() { return adMuted; },
    device: device, locale: locale, systemInfo: systemInfo, username: username,
    installPageGuards: installPageGuards,
    isInstantMultiplayer: isInstantMultiplayer, inviteParam: inviteParam, onJoinRoom: onJoinRoom,
    updateRoom: updateRoom, leftRoom: leftRoom, inviteLink: inviteLink,
    _log: log
  };
})(typeof window !== 'undefined' ? window : this);
