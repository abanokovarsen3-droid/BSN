
(function () {
  'use strict';

  var STORE_KEY = 'musica_v14_step1_store';
  function safeGetStorage(key, fallback) {
    try {
      var val = window.localStorage.getItem(key);
      return val === null ? (fallback === undefined ? null : fallback) : val;
    } catch (e) {
      return fallback === undefined ? null : fallback;
    }
  }
  function safeSetStorage(key, value) {
    try {
      window.localStorage.setItem(key, value);
      return true;
    } catch (e) {
      return false;
    }
  }
  var state = loadStore();

  var _ruCollator = (typeof Intl !== 'undefined' && Intl.Collator)
    ? new Intl.Collator('ru', { sensitivity: 'base' })
    : { compare: function (a, b) { return String(a).localeCompare(String(b), 'ru'); } };
  var _LIST_CHUNK_SIZE = 40;
  var _trackRenderCache = new WeakMap();
  var _saveDebounceTimer = null;
  var _listObserver = null;

  var _trackMapCache = null;
  var _trackMapLen = -1;
  function _getTrackMap() {
    if (_trackMapCache && _trackMapLen === state.tracks.length && _trackMapRef === state.tracks) return _trackMapCache;
    var m = Object.create(null);
    for (var i = 0; i < state.tracks.length; i++) {
      var t = state.tracks[i];
      if (t && t.id) m[t.id] = t;
    }
    _trackMapCache = m;
    _trackMapLen = state.tracks.length;
    _trackMapRef = state.tracks;
    return m;
  }
  var _trackMapRef = null;
  var _libCache = { ref: null, len: -1, plLen: -1, catLen: -1, artists: null, albums: null, categories: null, counts: null, dirty: true };
  function _invalidateLibCache() {
    _trackMapCache = null;
    _trackMapLen = -1;
    _trackMapRef = null;
    _libCache.dirty = true;
    _libCache.artists = null;
    _libCache.albums = null;
    _libCache.categories = null;
    _libCache.counts = null;
  }
  function _libCacheValid() {
    var cc = Array.isArray(state.customCategories) ? state.customCategories.length : 0;
    return !_libCache.dirty &&
      _libCache.ref === state.tracks &&
      _libCache.len === state.tracks.length &&
      _libCache.plLen === state.playlists.length &&
      _libCache.catLen === cc;
  }
  function _markLibCacheBase() {
    _libCache.ref = state.tracks;
    _libCache.len = state.tracks.length;
    _libCache.plLen = state.playlists.length;
    _libCache.catLen = Array.isArray(state.customCategories) ? state.customCategories.length : 0;
    _libCache.dirty = false;
  }
  var _BLOB_URL_LIMIT = 8;
  var _blobUrlOrder = [];
  function _touchBlobUrl(id) {
    if (!id) return;
    var idx = _blobUrlOrder.indexOf(id);
    if (idx !== -1) _blobUrlOrder.splice(idx, 1);
    _blobUrlOrder.push(id);
  }
  function _evictBlobUrls() {
    while (_blobUrlOrder.length > _BLOB_URL_LIMIT) {
      var oldest = _blobUrlOrder[0];
      if (oldest === currentTrackId && _blobUrlOrder.length > 1) {
        _blobUrlOrder.push(_blobUrlOrder.shift());
        oldest = _blobUrlOrder[0];
        if (oldest === currentTrackId) break;
      }
      _blobUrlOrder.shift();
      if (oldest && blobUrls[oldest]) {
        try { URL.revokeObjectURL(blobUrls[oldest]); } catch (_) {}
        delete blobUrls[oldest];
      }
    }
  }
  function _setBlobUrl(id, url) {
    if (!id || !url) return;
    if (blobUrls[id] && blobUrls[id] !== url) {
      try { URL.revokeObjectURL(blobUrls[id]); } catch (_) {}
    }
    blobUrls[id] = url;
    _touchBlobUrl(id);
    _evictBlobUrls();
  }
  function _findTrackById(id) {
    if (!id) return null;
    return _getTrackMap()[id] || null;
  }

  function _updateFavCountersOnly() {
    var favCount = 0;
    for (var i = 0; i < state.tracks.length; i++) {
      if (state.tracks[i].fav) favCount++;
    }
    var txt = favCount > 0 ? String(favCount) : '';
    var c1 = document.getElementById('cntFavorites');
    var c2 = document.getElementById('sCntFav');
    if (c1) c1.textContent = txt;
    if (c2) c2.textContent = txt;
  }

  function saveStoreDebounced(ms) {
    _invalidateLibCache();
    if (_saveDebounceTimer) clearTimeout(_saveDebounceTimer);
    _saveDebounceTimer = setTimeout(function () {
      _saveDebounceTimer = null;
      saveStore();
    }, ms == null ? 350 : ms);
  }


  /* === CANVAS STRESS TEST SEED: 1000 tracks / 200 artists / 45 playlists === */
  

  var libSortMode = safeGetStorage('musica_v14_sort_mode', 'newest');
  var activeTab = 'home';
  var tabScrollPos = { home: 0, library: 0, search: 0, favorites: 0, playlists: 0 };
  var activeLibSection = null;
  var activeSearchSub = null;
  var sortAsc = true;
  var audioEl = document.getElementById('audio');
  var blobUrls = {}; _blobUrlOrder.length = 0;
  var currentTrackId = null;
  var isPlaying = false;

  function loadStore() {
    try {
      var raw = safeGetStorage(STORE_KEY);
      if (raw) return JSON.parse(raw);
    } catch (e) {}
    return { tracks: [], playlists: [] };
  }

  /* =========================================================
     CORE PACKAGE (ported from MUSICA v13.8):
     1) IndexedDB v3 (audio + covers stores, persistent offline)
     2) ID3v2.3/v2.4 & M4A tag + embedded cover art parser
     3) MediaSession API (Lock Screen / Dynamic Island / Headsets)
     ========================================================= */
  var IDB_NAME = 'musica_v14_db';
  var IDB_VER = 3;
  var _idb = null;
  var _idbReady = null;
  var _msCoverObjUrl = null;
  var _audioMemAvailable = new Set();

  function _logWarn(ctx, err) {
    try { if (typeof console !== 'undefined' && console.warn) console.warn('[MUSICA] ' + ctx, err || ''); } catch (e) {}
  }

  function _resetIdbState() {
    _idb = null;
    _idbReady = null;
  }

  function openV14DB() {
    if (_idbReady) return _idbReady;
    if (!('indexedDB' in window)) return Promise.resolve(null);
    _idbReady = new Promise(function (resolve) {
      try {
        var req = indexedDB.open(IDB_NAME, IDB_VER);
        req.onupgradeneeded = function (e) {
          var db = e.target.result;
          if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('covers')) db.createObjectStore('covers', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
        };
        req.onsuccess = function () {
          _idb = req.result;
          _idb.onversionchange = function () {
            try { _idb.close(); } catch (e) { _logWarn('IDB close on versionchange', e); }
            _resetIdbState();
          };
          resolve(_idb);
        };
        req.onerror = function () {
          _logWarn('IDB open error', req.error);
          _resetIdbState();
          resolve(null);
        };
        req.onblocked = function () {
          _logWarn('IDB open blocked');
          _resetIdbState();
          resolve(null);
        };
      } catch (e) {
        _logWarn('IDB open exception', e);
        _resetIdbState();
        resolve(null);
      }
    });
    return _idbReady;
  }

  function _isQuotaError(err) {
    return !!(err && (err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED'));
  }

  function idbPutRecord(storeName, obj) {
    return openV14DB().then(function (db) {
      if (!db) return false;
      return new Promise(function (res) {
        var settled = false;
        function fail(label, err) {
          if (settled) return;
          settled = true;
          _logWarn('IDB put ' + storeName + ' ' + label, err);
          if (_isQuotaError(err)) {
            try {
              if (typeof toast === 'function') toast('Недостаточно места в хранилище браузера');
            } catch (e) {}
          }
          res(false);
        }
        try {
          var tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).put(obj);
          tx.oncomplete = function () { if (!settled) { settled = true; res(true); } };
          tx.onerror = function () { fail('error', tx.error); };
          tx.onabort = function () { fail('abort', tx.error); };
        } catch (e) { fail('exception', e); }
      });
    });
  }

  function idbGetRecord(storeName, key) {
    return openV14DB().then(function (db) {
      if (!db) return null;
      return new Promise(function (res) {
        try {
          var req = db.transaction(storeName, 'readonly').objectStore(storeName).get(key);
          req.onsuccess = function () { res(req.result || null); };
          req.onerror = function () { _logWarn('IDB get ' + storeName + ' error', req.error); res(null); };
        } catch (e) { _logWarn('IDB get ' + storeName + ' exception', e); res(null); }
      });
    });
  }

  function idbDelRecord(storeName, key) {
    return openV14DB().then(function (db) {
      if (!db) return false;
      return new Promise(function (res) {
        var settled = false;
        function fail(label, err) {
          if (settled) return;
          settled = true;
          _logWarn('IDB delete ' + storeName + ' ' + label, err);
          res(false);
        }
        try {
          var tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).delete(key);
          tx.oncomplete = function () { if (!settled) { settled = true; res(true); } };
          tx.onerror = function () { fail('error', tx.error); };
          tx.onabort = function () { fail('abort', tx.error); };
        } catch (e) { fail('exception', e); }
      });
    });
  }

  function idbClearStore(storeName) {
    return openV14DB().then(function (db) {
      if (!db) return false;
      return new Promise(function (res) {
        var settled = false;
        function fail(label, err) {
          if (settled) return;
          settled = true;
          _logWarn('IDB clear ' + storeName + ' ' + label, err);
          res(false);
        }
        try {
          var tx = db.transaction(storeName, 'readwrite');
          tx.objectStore(storeName).clear();
          tx.oncomplete = function () { if (!settled) { settled = true; res(true); } };
          tx.onerror = function () { fail('error', tx.error); };
          tx.onabort = function () { fail('abort', tx.error); };
        } catch (e) { fail('exception', e); }
      });
    });
  }

  function idbGetAllRecords(storeName) {
    return openV14DB().then(function (db) {
      if (!db) return [];
      return new Promise(function (res) {
        try {
          var req = db.transaction(storeName, 'readonly').objectStore(storeName).getAll();
          req.onsuccess = function () { res(req.result || []); };
          req.onerror = function () { _logWarn('IDB getAll ' + storeName + ' error', req.error); res([]); };
        } catch (e) { _logWarn('IDB getAll ' + storeName + ' exception', e); res([]); }
      });
    });
  }

  function idbGetAllRecordsStrict(storeName) {
    return openV14DB().then(function (db) {
      if (!db) return Promise.reject(new Error('IndexedDB недоступна'));
      return new Promise(function (resolve, reject) {
        try {
          var tx = db.transaction(storeName, 'readonly');
          var req = tx.objectStore(storeName).getAll();
          var result = null;
          req.onsuccess = function () { result = req.result || []; };
          req.onerror = function () { reject(req.error || new Error('Ошибка чтения ' + storeName)); };
          tx.oncomplete = function () { resolve(result || []); };
          tx.onerror = function () { reject(tx.error || new Error('Ошибка транзакции ' + storeName)); };
          tx.onabort = function () { reject(tx.error || new Error('Транзакция чтения отменена: ' + storeName)); };
        } catch (e) { reject(e); }
      });
    });
  }

  function _idbPutRecordsAtomic(storeMap) {
    var names = Object.keys(storeMap || {});
    if (!names.length) return Promise.resolve(true);
    return openV14DB().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(names, 'readwrite');
          names.forEach(function (name) { (storeMap[name] || []).forEach(function (record) { tx.objectStore(name).put(record); }); });
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { _logWarn('IDB restore records error', tx.error); resolve(false); };
          tx.onabort = function () { _logWarn('IDB restore records abort', tx.error); resolve(false); };
        } catch (e) { _logWarn('IDB restore records exception', e); resolve(false); }
      });
    });
  }

  function _idbDeleteIdsAtomic(ids) {
    var keys = Array.from(new Set((ids || []).filter(Boolean)));
    if (!keys.length) return Promise.resolve(true);
    return openV14DB().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        try {
          var tx = db.transaction(['audio', 'covers'], 'readwrite');
          keys.forEach(function (id) {
            tx.objectStore('audio').delete(id);
            tx.objectStore('covers').delete(id);
          });
          tx.oncomplete = function () { resolve(true); };
          tx.onerror = function () { _logWarn('IDB duplicate delete error', tx.error); resolve(false); };
          tx.onabort = function () { _logWarn('IDB duplicate delete abort', tx.error); resolve(false); };
        } catch (e) { _logWarn('IDB duplicate delete exception', e); resolve(false); }
      });
    });
  }

  function _idbReplaceStoresAtomic(storeMap) {
    var names = Object.keys(storeMap || {});
    if (!names.length) return Promise.resolve(true);
    return openV14DB().then(function (db) {
      if (!db) return false;
      return new Promise(function (resolve) {
        var settled = false;
        var finish = function (ok) { if (!settled) { settled = true; resolve(ok); } };
        try {
          var tx = db.transaction(names, 'readwrite');
          tx.oncomplete = function () { finish(true); };
          tx.onerror = function () { _logWarn('IDB atomic tx error', tx.error); finish(false); };
          tx.onabort = function () { _logWarn('IDB atomic tx abort', tx.error); finish(false); };
          for (var ni = 0; ni < names.length; ni++) {
            var sn = names[ni];
            var st = tx.objectStore(sn);
            st.clear();
            var list = storeMap[sn] || [];
            for (var li = 0; li < list.length; li++) {
              st.put(list[li]);
            }
          }
        } catch (e) {
          _logWarn('IDB atomic tx exception', e);
          finish(false);
        }
      });
    });
  }

  function ensureTrackBlobUrl(id) {
    if (blobUrls[id]) { _touchBlobUrl(id); return Promise.resolve(blobUrls[id]); }
    return idbGetRecord('audio', id).then(function (rec) {
      if (!rec) return null;
      var blob = null;
      if (rec.buffer) blob = new Blob([rec.buffer], { type: rec.mime || 'audio/mpeg' });
      else if (rec.blob) blob = rec.blob;
      if (!blob) return null;
      try {
        _setBlobUrl(id, URL.createObjectURL(blob));
        _audioMemAvailable.add(id);
        return blobUrls[id];
      } catch (e) { return null; }
    });
  }

  var _coverHydrationBusy = new Set();
  var _coverHydrationTimer = null;
  var _coverHydrationScrollBound = false;
  function _hydrateVisibleCovers() {
    var ids = new Set();
    try { document.querySelectorAll('[data-tid], [data-play-id]').forEach(function (el) { var id = el.getAttribute('data-tid') || el.getAttribute('data-play-id'); if (id) ids.add(id); }); } catch (_) {}
    if (currentTrackId) ids.add(currentTrackId);
    ids.forEach(function (id) {
      var tr = _findTrackById(id);
      if (!tr || tr.cover || _coverHydrationBusy.has(id)) return;
      _coverHydrationBusy.add(id);
      idbGetRecord('covers', id).then(function (rec) {
        if (!rec || typeof rec.dataUrl !== 'string' || !rec.dataUrl) return;
        tr.cover = rec.dataUrl;
        var safeId = (window.CSS && CSS.escape) ? CSS.escape(id) : String(id).replace(/["\\]/g, '\\$&');
        document.querySelectorAll('[data-tid="' + safeId + '"], [data-play-id="' + safeId + '"]').forEach(function (row) {
          var art = row.querySelector('.track-art, .t-art, .art, .track-cover, .cover, .home-grp-art');
          if (art && !art.querySelector('img')) art.innerHTML = '<img src="' + safeImgSrc(rec.dataUrl) + '" alt="" loading="lazy" decoding="async">';
        });
        if (id === currentTrackId) { try { renderMpState(); renderPlayerSheet(); } catch (_) {} }
      }).finally(function () { _coverHydrationBusy.delete(id); });
    });
  }
  function _scheduleVisibleCoverHydration() {
    if (_coverHydrationTimer) clearTimeout(_coverHydrationTimer);
    _coverHydrationTimer = setTimeout(function () { _coverHydrationTimer = null; _hydrateVisibleCovers(); }, 140);
  }
  function hydrateFromIDB() {
    openV14DB().then(function (db) {
      if (!db) return;
      try {
        var req = db.transaction('audio', 'readonly').objectStore('audio').getAllKeys();
        req.onsuccess = function () { (req.result || []).forEach(function (k) { _audioMemAvailable.add(k); }); };
      } catch (_) {}
      _hydrateVisibleCovers();
      if (!_coverHydrationScrollBound) {
        _coverHydrationScrollBound = true;
        window.addEventListener('scroll', _scheduleVisibleCoverHydration, { passive: true });
        window.addEventListener('resize', _scheduleVisibleCoverHydration, { passive: true });
      }
    });
  }

  function saveStore() {
    _invalidateLibCache();
    if (safeSetStorage(STORE_KEY, JSON.stringify(state))) {
      return true;
    }
    try {
      var stripped = [];
      var slim = {
        tracks: state.tracks.map(function (tr) {
          var copy = Object.assign({}, tr);
          if (copy.cover) { if (copy.cover.length > 5000) stripped.push({ id: copy.id, dataUrl: copy.cover }); delete copy.cover; } if (false) {
            stripped.push({ id: copy.id, dataUrl: copy.cover });
            delete copy.cover;
          }
          return copy;
        }),
        playlists: state.playlists
      };
      if (stripped.length) {
        _logWarn('saveStore fallback: moving ' + stripped.length + ' cover(s) to IndexedDB');
        stripped.forEach(function (c) {
          idbPutRecord('covers', c).then(function (ok) {
            if (!ok) _logWarn('Failed to persist cover in IndexedDB for track ' + c.id);
          });
        });
      }
      return safeSetStorage(STORE_KEY, JSON.stringify(slim));
    } catch (e2) {
      _logWarn('saveStore slim fallback failed', e2);
      return false;
    }
  }

  /* Pure-JS offline ID3v2.3/v2.4 & M4A tag + cover art parser */
  async function readM4ATags(file) {
    var out = {};
    try {
      var ab = await file.slice(0, Math.min(file.size, 2 * 1024 * 1024)).arrayBuffer();
      var u = new Uint8Array(ab);
      var dec = new TextDecoder('utf-8', { fatal: false });
      function findAtom(nameBytes, start, end) {
        for (var i = start; i + 8 <= end; i++) {
          if (u[i+4] === nameBytes[0] && u[i+5] === nameBytes[1] && u[i+6] === nameBytes[2] && u[i+7] === nameBytes[3]) {
            var sz = ((u[i] << 24) | (u[i+1] << 16) | (u[i+2] << 8) | u[i+3]) >>> 0;
            if (sz >= 8 && i + sz <= u.length) return { pos: i, size: sz };
          }
        }
        return null;
      }
      function readTextAtom(tag, is, ie) {
        var a = findAtom(tag, is, ie);
        if (!a) return '';
        var d = findAtom([0x64,0x61,0x74,0x61], a.pos + 8, a.pos + a.size);
        if (!d || d.size <= 16) return '';
        return dec.decode(u.subarray(d.pos + 16, d.pos + d.size)).trim();
      }
      var ilst = findAtom([0x69,0x6c,0x73,0x74], 0, u.length);
      if (!ilst) return out;
      var is = ilst.pos + 8, ie = ilst.pos + ilst.size;
      out.title = readTextAtom([0xa9,0x6e,0x61,0x6d], is, ie);
      out.artist = readTextAtom([0xa9,0x41,0x52,0x54], is, ie);
      out.album = readTextAtom([0xa9,0x61,0x6c,0x62], is, ie);
      var dayRaw = readTextAtom([0xa9,0x64,0x61,0x79], is, ie);
      if (dayRaw) { var ym = dayRaw.match(/(\d{4})/); if (ym) out.year = ym[1]; }
      var covr = findAtom([0x63,0x6f,0x76,0x72], is, ie);
      if (covr) {
        var d = findAtom([0x64,0x61,0x74,0x61], covr.pos + 8, covr.pos + covr.size);
        if (d && d.size > 16) {
          var typeFlag = u[d.pos + 11];
          var mime = typeFlag === 14 ? 'image/png' : 'image/jpeg';
          out.coverBlob = new Blob([u.subarray(d.pos + 16, d.pos + d.size)], { type: mime });
        }
      }
    } catch (e) {}
    return out;
  }

  async function readID3(file) {
    var out = {};
    try {
      var slice = await file.slice(0, Math.min(file.size, 2 * 1024 * 1024)).arrayBuffer();
      var u = new Uint8Array(slice);
      if (u.length < 10 || u[0] !== 0x49 || u[1] !== 0x44 || u[2] !== 0x33) return out;
      var ver = u[3];
      if (ver !== 3 && ver !== 4) return out;
      var tagSize = ((u[6] & 0x7f) << 21) | ((u[7] & 0x7f) << 14) | ((u[8] & 0x7f) << 7) | (u[9] & 0x7f);
      var limit = Math.min(u.length, 10 + tagSize);
      var pos = 10;
      if ((u[5] & 0x40) && pos + 4 <= limit) {
        var extSize = ver === 4
          ? (((u[pos] & 0x7f) << 21) | ((u[pos+1] & 0x7f) << 14) | ((u[pos+2] & 0x7f) << 7) | (u[pos+3] & 0x7f))
          : ((u[pos] << 24) | (u[pos+1] << 16) | (u[pos+2] << 8) | u[pos+3]) + 4;
        pos += extSize;
      }
      function decodeText(bytes) {
        if (!bytes.length) return '';
        var enc = bytes[0], data = bytes.subarray(1);
        try {
          if (enc === 0) return new TextDecoder('iso-8859-1').decode(data).replace(/\0+$/, '').trim();
          if (enc === 1) return new TextDecoder('utf-16').decode(data).replace(/\0+$/, '').trim();
          if (enc === 2) return new TextDecoder('utf-16be').decode(data).replace(/\0+$/, '').trim();
          return new TextDecoder('utf-8').decode(data).replace(/\0+$/, '').trim();
        } catch (e) {
          return new TextDecoder('utf-8', { fatal: false }).decode(data).replace(/\0+$/, '').trim();
        }
      }
      while (pos + 10 <= limit) {
        var id = String.fromCharCode(u[pos], u[pos+1], u[pos+2], u[pos+3]);
        if (!/^[A-Z0-9]{4}$/.test(id)) break;
        var size = ver === 4
          ? (((u[pos+4] & 0x7f) << 21) | ((u[pos+5] & 0x7f) << 14) | ((u[pos+6] & 0x7f) << 7) | (u[pos+7] & 0x7f))
          : ((u[pos+4] << 24) | (u[pos+5] << 16) | (u[pos+6] << 8) | u[pos+7]);
        if (size <= 0 || pos + 10 + size > limit) break;
        var frame = u.subarray(pos + 10, pos + 10 + size);
        if (id === 'TIT2') out.title = decodeText(frame);
        else if (id === 'TPE1') out.artist = decodeText(frame);
        else if (id === 'TALB') out.album = decodeText(frame);
        else if (id === 'TCON') out.genre = decodeText(frame).replace(/^\(\d+\)\s*/, '');
        else if (id === 'TDRC' || id === 'TYER') { var _yv = decodeText(frame).match(/(\d{4})/); if (_yv && !out.year) out.year = _yv[1]; }
        else if (id === 'APIC' && !out.coverBlob) {
          var enc = frame[0], p = 1;
          while (p < frame.length && frame[p] !== 0) p++;
          var mime = new TextDecoder('ascii').decode(frame.subarray(1, p)) || 'image/jpeg';
          p += 2;
          if (enc === 1 || enc === 2) {
            while (p + 1 < frame.length && !(frame[p] === 0 && frame[p+1] === 0)) p += 2;
            p += 2;
          } else {
            while (p < frame.length && frame[p] !== 0) p++;
            p += 1;
          }
          if (p < frame.length) {
            out.coverBlob = new Blob([frame.subarray(p)], { type: mime.indexOf('image/') === 0 ? mime : 'image/jpeg' });
          }
        }
        pos += 10 + size;
      }
    } catch (e) {}
    return out;
  }

  function blobToCoverDataUrl(blob, maxDim) {
    maxDim = maxDim || 600;
    return new Promise(function (resolve) {
      try {
        var objUrl = URL.createObjectURL(blob);
        var img = new Image();
        img.onload = function () {
          try {
            var w = img.naturalWidth || img.width;
            var h = img.naturalHeight || img.height;
            if (w > maxDim || h > maxDim) {
              var scale = maxDim / Math.max(w, h);
              w = Math.round(w * scale);
              h = Math.round(h * scale);
            }
            var c = document.createElement('canvas');
            c.width = w; c.height = h;
            c.getContext('2d').drawImage(img, 0, 0, w, h);
            URL.revokeObjectURL(objUrl);
            resolve(c.toDataURL('image/jpeg', 0.84));
          } catch (e) { URL.revokeObjectURL(objUrl); resolve(null); }
        };
        img.onerror = function () { URL.revokeObjectURL(objUrl); resolve(null); };
        img.src = objUrl;
      } catch (e) { resolve(null); }
    });
  }

  /* MediaSession API (Lock Screen / Dynamic Island / Headsets) */
  function dataUrlToBlobSafe(dataUrl) {
    var parts = dataUrl.split(',');
    var mimeMatch = parts[0].match(/:(.*?);/);
    var mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
    var bin = atob(parts[1] || '');
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  function updateMediaSession(tr) {
    if (!('mediaSession' in navigator) || !tr) return;
    try {
      if (_msCoverObjUrl) { URL.revokeObjectURL(_msCoverObjUrl); _msCoverObjUrl = null; }
      var artwork = [];
      if (tr.cover) {
        var artSrc = tr.cover;
        var artType = 'image/jpeg';
        if (tr.cover.indexOf('data:') === 0) {
          _msCoverObjUrl = URL.createObjectURL(dataUrlToBlobSafe(tr.cover));
          artSrc = _msCoverObjUrl;
          artType = tr.cover.indexOf('data:image/png') === 0 ? 'image/png' : 'image/jpeg';
        }
        artwork = [
          { src: artSrc, sizes: '512x512', type: artType },
          { src: artSrc, sizes: '192x192', type: artType }
        ];
      }
      navigator.mediaSession.metadata = new MediaMetadata({
        title: tr.title || 'Без названия',
        artist: tr.artist || 'Неизвестный исполнитель',
        album: tr.album || 'Музыка',
        artwork: artwork
      });
      navigator.mediaSession.setActionHandler('play', function () {
        if (!isPlaying) togglePlay();
        syncMediaPosition();
      });
      navigator.mediaSession.setActionHandler('pause', function () {
        if (isPlaying) togglePlay();
        syncMediaPosition();
      });
      navigator.mediaSession.setActionHandler('previoustrack', function () {
        if (!state.tracks.length) return;
        if (audioEl && audioEl.currentTime > 3) { audioEl.currentTime = 0; syncMediaPosition(); return; }
        var idx = state.tracks.findIndex(function (t) { return t.id === currentTrackId; });
        var prev = state.tracks[(idx - 1 + state.tracks.length) % state.tracks.length];
        if (prev) playTrackById(prev.id);
      });
      navigator.mediaSession.setActionHandler('nexttrack', function () {
        playNext(false);
      });
      navigator.mediaSession.setActionHandler('seekto', function (d) {
        if (d && d.seekTime != null && audioEl && isFinite(audioEl.duration)) {
          audioEl.currentTime = d.seekTime;
          syncMediaPosition();
        }
      });
      navigator.mediaSession.setActionHandler('seekbackward', function (d) {
        if (audioEl) { audioEl.currentTime = Math.max(0, audioEl.currentTime - (d && d.seekOffset || 15)); syncMediaPosition(); }
      });
      navigator.mediaSession.setActionHandler('seekforward', function (d) {
        if (audioEl && isFinite(audioEl.duration)) { audioEl.currentTime = Math.min(audioEl.duration, audioEl.currentTime + (d && d.seekOffset || 15)); syncMediaPosition(); }
      });
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused';
    } catch (e) {}
  }

  function syncMediaPosition() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    if (!audioEl || !isFinite(audioEl.duration) || audioEl.duration <= 0) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: audioEl.duration,
        playbackRate: audioEl.playbackRate || 1,
        position: Math.max(0, Math.min(audioEl.currentTime || 0, audioEl.duration))
      });
    } catch (e) {}
  }


  /* Liquid Glass Engine Setup */
  var api = window.LiquidGlassHQ || null;
  var _lgFallbackActive = false;
  function setWebGLFallback(on) {
    _lgFallbackActive = !!on;
    document.documentElement.classList.toggle('no-webgl-glass', _lgFallbackActive);
    document.documentElement.classList.toggle('lg-fallback-mode', _lgFallbackActive);
  }
  if (!api) {
    console.warn('[MUSICA] LiquidGlassHQ unavailable — running in CSS fallback mode.');
    setWebGLFallback(true);
    api = {
      theEngine: function () { return { invalidate: function () {}, wake: function () {}, contextLost: true, hasDrawn: false }; },
      glass: function () { return { remove: function () {} }; },
      setGlassBackdrop: function () {},
      refreshGlass: function () {},
      glassDrawn: function () { return Promise.resolve(); }
    };
  }
  var engine;
  try {
    engine = (typeof api.theEngine === 'function') ? api.theEngine() : { invalidate: function () {}, wake: function () {} };
  } catch (e) {
    console.warn('[MUSICA] WebGL2 engine init failed — switching to CSS fallback:', e);
    setWebGLFallback(true);
    engine = { invalidate: function () {}, wake: function () {}, contextLost: true, hasDrawn: false };
    api.glass = function () { return { remove: function () {} }; };
    api.refreshGlass = function () {};
    api.glassDrawn = function () { return Promise.resolve(); };
  }
  function syncWebGLFallbackState() {
    if (!engine || engine.contextLost || _lgFallbackActive && !engine.hasDrawn) {
      document.documentElement.classList.add('no-webgl-glass');
      return false;
    }
    if (engine.hasDrawn) {
      document.documentElement.classList.remove('no-webgl-glass');
      document.documentElement.classList.remove('lg-fallback-mode');
      return true;
    }
    return false;
  }
  var _activeDrives = new Set();
  function trackDrive(el, ms) {
    if (!engine || typeof engine.drive !== 'function' || !el) return null;
    var stop = engine.drive(el);
    if (typeof stop !== 'function') return null;
    var released = false;
    var timer = 0;
    var release = function () {
      if (released) return;
      released = true;
      if (timer) { clearTimeout(timer); timer = 0; }
      _activeDrives.delete(release);
      try { stop(); } catch (e) {}
    };
    _activeDrives.add(release);
    if (ms > 0) timer = setTimeout(release, ms);
    return release;
  }
  function releaseAllDrives() {
    if (!_activeDrives.size) return;
    Array.from(_activeDrives).forEach(function (fn) { fn(); });
    if (document.visibilityState === 'visible' && engine && !engine.contextLost) {
      try { if (engine.invalidate) engine.invalidate(); } catch (e) {}
    }
  }
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') releaseAllDrives();
  }, { passive: true });
  window.addEventListener('pagehide', releaseAllDrives, { passive: true });
  var _toastGlassMounted = false;
  function ensureToastGlass() {
    if (_toastGlassMounted) return;
    var el = document.getElementById('toast');
    if (!el || !api || typeof api.glass !== 'function') return;
    _toastGlassMounted = true;
    try {
      var g = api.glass(el, { radius: 'capsule', material: currentGlassMaterial(), appearance: currentTheme(), interactive: false });
      glassHandles.push({ el: el, handle: g, radius: 'capsule' });
    } catch (e) { console.warn('[MUSICA] toast glass init failed:', e); }
  }
  function cleanupDetachedGlass() {
    for (var i = glassHandles.length - 1; i >= 0; i--) {
      var item = glassHandles[i];
      if (item && item.el && !item.el.isConnected) {
        try { if (item.handle && typeof item.handle.remove === 'function') item.handle.remove(); } catch (e) {}
        glassHandles.splice(i, 1);
      }
    }
  }
  // === UiUi Spring.cpp analytical solver + 60/120Hz RAF driver ===
  window.UiUiSpring = {
    fromResponse: function (response, dampingRatio) {
      var r = Math.max(0.05, Number(response) || 0.34);
      var z = Math.max(0.05, Number(dampingRatio) || 0.86);
      var w0 = (2 * Math.PI) / r;
      return { stiffness: w0 * w0, damping: 2 * z * w0, mass: 1, response: r, dampingRatio: z };
    },
    step: function (value, velocity, target, dt, spring) {
      var s = spring || this.fromResponse(0.34, 0.86);
      var totalDt = Math.min(0.05, Math.max(0.001, dt));
      var substeps = Math.max(1, Math.ceil(totalDt / 0.008));
      var h = totalDt / substeps;
      var x = value, v = velocity;
      for (var i = 0; i < substeps; i++) {
        var force = -s.stiffness * (x - target);
        var drag = -s.damping * v;
        var acc = (force + drag) / s.mass;
        v += acc * h;
        x += v * h;
      }
      var settled = Math.abs(x - target) < 0.4 && Math.abs(v) < 6;
      return { value: settled ? target : x, velocity: settled ? 0 : v, settled: settled };
    },
    animate: function (opts) {
      var self = this;
      var x = Number(opts.from) || 0;
      var to = Number(opts.to) || 0;
      var v = Number(opts.velocity) || 0;
      // ui-ux-pro-max: respect prefers-reduced-motion
      if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        if (opts.onUpdate) opts.onUpdate(to, 0);
        if (opts.onDone) opts.onDone();
        return function () {};
      }
      var spring = opts.spring || self.fromResponse(0.34, 0.86);
      var last = performance.now();
      var cancelled = false;
      var rafId = 0;
      function tick(now) {
        if (cancelled) return;
        var dt = (now - last) / 1000;
        last = now;
        var res = self.step(x, v, to, dt, spring);
        x = res.value;
        v = res.velocity;
        if (opts.onUpdate) opts.onUpdate(x, v);
        try { if (engine && typeof engine.wake === 'function') engine.wake(); } catch (e) {}
        if (res.settled) {
          if (opts.onDone) opts.onDone();
          return;
        }
        rafId = requestAnimationFrame(tick);
      }
      rafId = requestAnimationFrame(tick);
      return function cancel() {
        cancelled = true;
        if (rafId) cancelAnimationFrame(rafId);
      };
    }
  };

  var _toastTimer = null;
  function toast(msg, ms) { return; /* disabled per user request */
    if (msg === undefined || msg === null) return;
    var text = String(msg).trim();
    if (!text) return;
    var el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      el.className = 'musica-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    } else if (!el.classList.contains('musica-toast')) {
      el.classList.add('musica-toast');
    }
    el.textContent = text;
    void el.offsetWidth;
    el.classList.add('is-visible');
    if (_toastTimer) clearTimeout(_toastTimer);
    _toastTimer = setTimeout(function () {
      el.classList.remove('is-visible');
    }, Math.max(1200, Number(ms) || 2300));
  }

  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }

  api.setGlassBackdrop(currentTheme() === 'light' ? '#f4f4f7' : '#000000');

  function currentGlassMaterial() {
    return 'headerFrost';
  }
  var glassHandles = [];
  var _headerOrbIds = { morphLeftBack: 1, hdrHomePill: 1, hdrLibPill: 1, hdrLibSubPill: 1, hdrSearchPill: 1, morphRightMore: 1, taCloseBtn: 1, qCloseBtn: 1, edCancelBtn: 1, edSaveBtn: 1, eqCloseBtn: 1, lyrTimingBtn: 1, lyrCloseBtn: 1, addMusicDoneBtn: 1, settingsCloseBtn: 1, lgSearchPill: 1, lgSearchCancel: 1 };
  function mount(el) {
    if (!el) return null;
    var isHdr = !!(el.id && _headerOrbIds[el.id]);
    var isSheetBtn = !!(el.matches && el.matches('.sub-sheet-head .ss-pill-btn, .add-music-done, .settings-close, #taCloseBtn, #qCloseBtn, #edCancelBtn, #edSaveBtn, #eqCloseBtn, #lyrTimingBtn, #lyrCloseBtn, #addMusicDoneBtn, #settingsCloseBtn'));
    var _mat = (isHdr || isSheetBtn) ? 'headerOrb' : 'headerFrost';
    var _isInteractive = el.id !== 'lgSearchPill';
    var g = api.glass(el, {
      radius: 'capsule',
      material: _mat,
      appearance: currentTheme(),
      interactive: _isInteractive,
    });
    glassHandles.push({ el: el, handle: g, radius: 'capsule', isHeaderOrb: isHdr || isSheetBtn });
    return g;
  }

  mount(document.getElementById('morphLeftBack'));
  mount(document.getElementById('hdrHomePill'));
  mount(document.getElementById('hdrLibPill'));
  mount(document.getElementById('hdrLibSubPill'));
  mount(document.getElementById('hdrSearchPill'));
  mount(document.getElementById('morphRightMore'));
  mount(document.getElementById('miniPlayer'));
  mount(document.getElementById('colTabBtn'));
  mount(document.getElementById('colMiniPill'));
  mount(document.getElementById('colSearchBtn'));
  var _searchGlassMounted = false;
  function ensureSearchGlass() {
    if (_searchGlassMounted) return;
    _searchGlassMounted = true;
    mount(document.getElementById('lgSearchPill'));
    mount(document.getElementById('lgSearchCancel'));
    api.refreshGlass();
    if (engine && engine.wake) engine.wake();
  }

  /* Official Lab TabsMotion bottom bar */
  var bar = document.getElementById('tabBar');
  var btns = Array.prototype.slice.call(bar.querySelectorAll(':scope > .tabbtn'));
  bar.setAttribute('data-lg-tabbar', '');

  var tPill = document.createElement('div');
  tPill.setAttribute('data-lg-pill', '');
  var tRow = document.createElement('div');
  tRow.setAttribute('data-lg-tabs', '');
  btns.forEach(function (b) {
    b.setAttribute('data-lg-tab', '');
    tRow.appendChild(b);
  });
  var tTinted = document.createElement('div');
  tTinted.setAttribute('data-lg-tabs', 'tinted');
  var copies = btns.map(function (b) {
    var c = b.cloneNode(true);
    c.setAttribute('tabindex', '-1');
    c.setAttribute('aria-hidden', 'true');
    tTinted.appendChild(c);
    return c;
  });
  bar.appendChild(tPill);
  bar.appendChild(tRow);
  bar.appendChild(tTinted);

  var tabSurface = engine.add(bar, { radius: 'capsule', material: 'headerFrost', appearance: currentTheme() });
  glassHandles.push({ handle: { update: function (n) { tabSurface.options = n; engine.invalidate(); } }, radius: 'capsule' });

  var navHeader = document.getElementById('navHeader');
  var navCompactTitle = document.getElementById('navCompactTitle');
  var navLargeTitle = document.getElementById('navLargeTitle');
  var views = {
    home: document.getElementById('view-home'),
    library: document.getElementById('view-library'),
    search: document.getElementById('view-search')
  };

  var _morphEndTimer = 0;
  var _morphMidTimer = 0;
  function pulseMorphGlass(durationMs) {
    clearTimeout(_morphEndTimer);
    clearTimeout(_morphMidTimer);
    try {
      if (engine && engine.invalidate) engine.invalidate();
      if (engine && engine.wake) engine.wake();
    } catch (e) {}
    _morphMidTimer = setTimeout(function () {
      try {
        if (engine && engine.invalidate) engine.invalidate();
        if (engine && engine.wake) engine.wake();
      } catch (e) {}
    }, 180);
    _morphEndTimer = setTimeout(function () {
      try {
        if (engine && engine.invalidate) engine.invalidate();
        if (engine && engine.wake) engine.wake();
      } catch (e) {}
    }, Math.max(durationMs || 340, 360));
  }

  var _hdrDriveStops = [];
  var _hdrDriveTimer = 0;
  function driveHeaderMorph(ms) {
    clearTimeout(_hdrDriveTimer);
    if (_hdrDriveStops.length) {
      _hdrDriveStops.forEach(function (fn) { try { fn(); } catch (e) {} });
      _hdrDriveStops = [];
    }
    if (engine && typeof engine.drive === 'function') {
      var _curHdr = navHeader ? navHeader.getAttribute('data-hdr') : 'home';
      var _activePillId = _curHdr === 'library' ? 'hdrLibPill'
        : (_curHdr === 'search' ? 'hdrSearchPill'
        : (_curHdr === 'libSub' ? 'hdrLibSubPill'
        : (_curHdr === 'searchSub' ? 'morphLeftBack' : 'hdrHomePill')));
      var _el = document.getElementById(_activePillId);
      if (_el) {
        var _s = trackDrive(_el, Math.min(ms || 300, 260));
        if (_s) _hdrDriveStops.push(_s);
      }
    }
    _hdrDriveTimer = setTimeout(function () {
      _hdrDriveStops.forEach(function (fn) { try { fn(); } catch (e) {} });
      _hdrDriveStops = [];
      try { if (engine && engine.invalidate) engine.invalidate(); } catch (e) {}
    }, ms || 440);
  }

  function syncHeader(headerState, compactTitle) {
    var prevHdr = navHeader.getAttribute('data-hdr');
    var fromSearchSub = (prevHdr === 'searchSub' && headerState !== 'searchSub');
    var isSubHdr = (headerState === 'libSub' || headerState === 'searchSub');
    if (fromSearchSub) {
      navHeader.classList.add('hdr-no-anim');
      navHeader.setAttribute('data-hdr', headerState);
      navCompactTitle.textContent = compactTitle;
      if (navLargeTitle) {
        navLargeTitle.textContent = compactTitle;
        navLargeTitle.classList.toggle('is-sub', isSubHdr);
      }
      void navHeader.offsetWidth;
      try { if (engine && engine.invalidate) engine.invalidate(); if (engine && engine.wake) engine.wake(); } catch (e) {}
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          navHeader.classList.remove('hdr-no-anim');
          if (typeof updateEdgeBlur === 'function') updateEdgeBlur();
        });
      });
      return;
    }
    navHeader.setAttribute('data-hdr', headerState);
    navCompactTitle.textContent = compactTitle;
    if (navLargeTitle) {
      navLargeTitle.textContent = compactTitle;
      navLargeTitle.classList.toggle('is-sub', isSubHdr);
    }
    if (typeof updateEdgeBlur === 'function') {
      requestAnimationFrame(updateEdgeBlur);
    }
    driveHeaderMorph(240);
  }

  function showTab(tabKey) {
    if (tabKey === 'favorites' || tabKey === 'playlists') {
      activeTab = tabKey;
      Object.keys(views).forEach(function (k) {
        views[k].classList.toggle('active', k === 'library');
      });
      btns.forEach(function (b, i) {
        var on = b.dataset.tab === tabKey;
        b.classList.toggle('active', on);
        if (copies[i]) copies[i].classList.toggle('active', on);
      });
      openLibSub(tabKey);
      window.scrollTo({ top: 0 });
      return;
    }
    if (activeTab === tabKey) {
      var _curY = window.scrollY || document.documentElement.scrollTop || 0;
      if (tabKey === 'search' && !activeSearchSub && _curY <= 20) {
        try {
          if (typeof ensureSearchGlass === 'function') ensureSearchGlass();
          if (typeof openSearchFocus === 'function') openSearchFocus();
          var _si = document.getElementById('searchInput');
          if (_si) _si.focus();
        } catch (e) {}
        return;
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
      tabScrollPos[tabKey] = 0;
      return;
    }
    tabScrollPos[activeTab] = window.scrollY || document.documentElement.scrollTop || 0;
    activeTab = tabKey;
    activeLibSection = null;
    activeSearchSub = null;
    if (navHeader) navHeader.classList.remove('lib-no-add');
    document.getElementById('libMain').style.display = '';
    document.getElementById('libSub').classList.remove('active');
    document.getElementById('searchMain').style.display = '';
    document.getElementById('searchSub').classList.remove('active');

    Object.keys(views).forEach(function (k) {
      views[k].classList.toggle('active', k === tabKey);
    });
    btns.forEach(function (b) {
      b.classList.toggle('active', b.dataset.tab === tabKey);
    });
    if (typeof tabMotion !== 'undefined' && tabMotion && typeof tabMotion.select === 'function') {
      var _syncTabIdx = btns.findIndex(function (b) { return b.dataset.tab === tabKey; });
      if (_syncTabIdx >= 0) {
        try { tabMotion.select(_syncTabIdx); } catch (e) {}
      }
    }
    var names = { home: 'Главная', library: 'Медиатека', search: 'Поиск' };
    var restoreY = tabScrollPos[tabKey] || 0;
    window._lastIsScr = undefined;
    window._lastEdgeP = undefined;
    window._lastTitleShift = undefined;
    _headerHasBlurState = restoreY > 18;
    navHeader.classList.toggle('is-scrolled', restoreY > 26);
    navHeader.classList.toggle('has-edge-blur', _headerHasBlurState);
    syncHeader(tabKey, names[tabKey] || 'Главная');
    if (tabKey === 'search') { ensureSearchGlass(); }
    requestAnimationFrame(function () {
      if (Math.abs((window.scrollY || 0) - restoreY) > 1) window.scrollTo({ top: restoreY, behavior: 'instant' });
      if (typeof updateEdgeBlur === "function") updateEdgeBlur();
      // One-shot refresh so #hdrHomePill, #hdrLibPill, #hdrLibSubPill, #hdrSearchPill never carries stale tinted pixels from the previous tab
      try {
        if (engine && engine.invalidate) engine.invalidate();
        if (engine && engine.wake) engine.wake();
      } catch (e) {}
      setTimeout(function () {
        try {
          if (engine && engine.invalidate) engine.invalidate();
          if (engine && engine.wake) engine.wake();
        } catch (e) {}
      }, 240);
    });
  
  if (typeof playerSheet !== "undefined" && playerSheet.classList.contains("open")) renderPlayerSheet();
  }

  var tabMotion = new api.TabsMotion(
    engine,
    function (glow) { tabSurface.glow = glow; },
    { control: bar, pill: tPill, row: tRow, tinted: tTinted },
    function (idx) { showTab(btns[idx].dataset.tab); }
  );

  var _extraBtn = null, _extraCopy = null;
  var _tabbarDock = document.querySelector('.tabbar-dock');
  function applyExtraTab(mode) {
    if (_extraBtn && _extraBtn.parentNode) _extraBtn.parentNode.removeChild(_extraBtn);
    if (_extraCopy && _extraCopy.parentNode) _extraCopy.parentNode.removeChild(_extraCopy);
    _extraBtn = null;
    _extraCopy = null;
    btns = btns.filter(function (b) { return b.dataset.extraTab !== '1'; });
    copies = copies.filter(function (c) { return c.dataset.extraTab !== '1'; });

    if (mode === 'favorites' || mode === 'playlists') {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tabbtn';
      btn.dataset.tab = mode;
      btn.dataset.extraTab = '1';
      btn.setAttribute('data-lg-tab', '');
      if (mode === 'favorites') {
        btn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.6l-1.45-1.32C5.4 14.66 2 11.58 2 7.8 2 4.72 4.42 2.3 7.5 2.3c1.74 0 3.41.81 4.5 2.09A5.99 5.99 0 0116.5 2.3C19.58 2.3 22 4.72 22 7.8c0 3.78-3.4 6.86-8.55 11.49L12 20.6z"/></svg><span>Избранное</span>';
      } else {
        btn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M4 6h10M4 11h10M4 16h6M17 15V6l4-1"/><circle cx="15" cy="16" r="2.1"/></svg><span>Плейлисты</span>';
      }
      var copy = btn.cloneNode(true);
      copy.setAttribute('tabindex', '-1');
      copy.setAttribute('aria-hidden', 'true');
      var searchIdx = btns.findIndex(function (b) { return b.dataset.tab === 'search'; });
      if (searchIdx >= 0) {
        tRow.insertBefore(btn, btns[searchIdx]);
        tTinted.insertBefore(copy, copies[searchIdx]);
        btns.splice(searchIdx, 0, btn);
        copies.splice(searchIdx, 0, copy);
      } else {
        tRow.appendChild(btn);
        tTinted.appendChild(copy);
        btns.push(btn);
        copies.push(copy);
      }
      _extraBtn = btn;
      _extraCopy = copy;
      if (_tabbarDock) _tabbarDock.style.width = 'min(calc(100% - 24px), 376px)';
    } else {
      if (_tabbarDock) _tabbarDock.style.width = '';
      if (activeTab === 'favorites' || activeTab === 'playlists') {
        showTab('home');
        tabMotion.select(0);
      }
    }
    var curIdx = Math.max(0, btns.findIndex(function (b) { return b.dataset.tab === activeTab; }));
    requestAnimationFrame(function () {
      tabMotion.layout(btns, copies);
      tabMotion.select(curIdx);
      if (typeof tabMotion.warm === 'function') tabMotion.warm();
      engine.invalidate();
      if (engine && engine.wake) engine.wake();
    });
  }

  requestAnimationFrame(function () {
    tabMotion.layout(btns, copies);
    tabMotion.select(0);
    var savedExtra = safeGetStorage('musica_v14_extra_tab_val') || 'none';
    if (savedExtra !== 'none') applyExtraTab(savedExtra);
    if (typeof tabMotion.warm === 'function') tabMotion.warm();
    engine.invalidate();
    if (engine && engine.wake) engine.wake();
    if (engine && typeof engine.draw === 'function') {
      try { engine.draw(); } catch (e) {}
    }
  });

  /* Exact Lab #iosEdgeBlur smooth scroll blur + large title fade */
  var _edgeBlurEl = document.getElementById('iosEdgeBlur');
  var _edgeRaf = 0;
  var _headerHasBlurState = false;
  function updateEdgeBlur() {
    _edgeRaf = 0;
    var rawY = window.scrollY || document.documentElement.scrollTop || 0;
    // Clamp negative overscroll (pull-down) to 0: because #navLargeTitle lives inside
    // position:fixed #navHeader, it stays rock-solid pinned beside the buttons on iOS!
    var y = Math.max(0, rawY);
    var pStr = Math.max(0, Math.min(1, y / 36)).toFixed(2);
    if (_edgeBlurEl && window._lastEdgeP !== pStr) {
      window._lastEdgeP = pStr;
      _edgeBlurEl.style.opacity = pStr;
    }
    var hasBlur = _headerHasBlurState ? (y > 4) : (y > 18);
    var isScr = y > 26;
    if (navHeader && navHeader.classList.contains('has-edge-blur') !== !!hasBlur) {
      navHeader.classList.toggle('has-edge-blur', !!hasBlur);
      _headerHasBlurState = !!hasBlur;
    }
    if (navHeader && navHeader.classList.contains('is-scrolled') !== !!isScr) {
      navHeader.classList.toggle('is-scrolled', !!isScr);
      window._lastIsScr = !!isScr;
    }
    if (navLargeTitle) {
      var shift = y <= 0 ? 0 : Math.min(y, 44);
      var tKey = Math.round(shift * 2) / 2;
      if (window._lastTitleShift !== tKey) {
        window._lastTitleShift = tKey;
        navLargeTitle.style.transform = 'translate3d(0, ' + (-tKey).toFixed(1) + 'px, 0)';
        navLargeTitle.style.opacity = y <= 0 ? '1' : Math.max(0, 1 - tKey / 30).toFixed(2);
      }
    }
  }
  var _glassScrollSettleTimer = 0;
  window.addEventListener('scroll', function () {
    if (!_edgeRaf) _edgeRaf = requestAnimationFrame(updateEdgeBlur);
    clearTimeout(_glassScrollSettleTimer);
    _glassScrollSettleTimer = setTimeout(function () {
      try {
        if (engine && engine.invalidate) engine.invalidate();
        if (engine && engine.wake) engine.wake();
      } catch (e) {}
    }, 180);
  }, { passive: true });
  updateEdgeBlur();

  /* Rendering helpers */
  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, function (c) {
      return ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' })[c];
    });
  }

  function safeImgSrc(src) {
    var s = String(src || '').trim();
    if (!s) return '';
    if (/^(data:image\/[a-zA-Z0-9.+-]+;|blob:|https?:\/\/|\.\/|\/)/i.test(s)) {
      return escapeHtml(s);
    }
    return '';
  }

  function safeCssColor(val, fallback) {
    var s = String(val || '').trim();
    if (/^(#[0-9a-fA-F]{3,8}|(rgb|rgba|hsl|hsla)\(\s*[0-9.,\s%deg/]+\)|[a-zA-Z]{3,20})$/.test(s)) {
      return escapeHtml(s);
    }
    return escapeHtml(fallback || '#5e5ce6');
  }

  function pluralTracks(n) {
    var num = Math.abs(parseInt(n, 10) || 0);
    var mod100 = num % 100;
    var mod10 = num % 10;
    if (mod100 >= 11 && mod100 <= 14) return num + ' треков';
    if (mod10 === 1) return num + ' трек';
    if (mod10 >= 2 && mod10 <= 4) return num + ' трека';
    return num + ' треков';
  }

  function parseFileName(name) {
    var clean = name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
    var parts = clean.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) {
      return { artist: parts[0].trim(), title: parts.slice(1).join(' — ').trim() };
    }
    return { artist: 'Неизвестный автор', title: clean };
  }

  var _lastRenderedTrackList = null;

  function _buildTrackRowHtml(tr) {
    var ch = (tr.title || '♪').charAt(0).toUpperCase();
    var artHtml = tr.cover
      ? '<img src="' + safeImgSrc(tr.cover) + '" alt="" loading="lazy" decoding="async">'
      : escapeHtml(ch);
    return (
      '<div class="track-row ' + (tr.id === currentTrackId ? 'is-playing' : '') + '" data-tid="' + escapeHtml(tr.id) + '">' +
        '<div class="track-art">' + artHtml + '</div>' +
        '<div class="track-meta">' +
          '<div class="track-title">' + escapeHtml(tr.title) + '</div>' +
          '<div class="track-artist">' + escapeHtml(tr.artist) + '</div>' +
        '</div>' +
        '<button type="button" class="fav-btn ' + (tr.fav ? 'is-fav' : '') + '" data-fav="' + escapeHtml(tr.id) + '" aria-label="Избранное">' +
          '<svg viewBox="0 0 24 24" fill="' + (tr.fav ? 'currentColor' : 'none') + '" stroke="currentColor" stroke-width="2"><path d="M12 20.6l-1.45-1.32C5.4 14.66 2 11.58 2 7.8 2 4.72 4.42 2.3 7.5 2.3c1.74 0 3.41.81 4.5 2.09A5.99 5.99 0 0116.5 2.3C19.58 2.3 22 4.72 22 7.8c0 3.78-3.4 6.86-8.55 11.49L12 20.6z"/></svg>' +
        '</button>' +
        '<button type="button" class="track-more-btn" data-ctx-id="' + escapeHtml(tr.id) + '" aria-label="Ещё">' +
          '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5.5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="18.5" cy="12" r="1.8"/></svg>' +
        '</button>' +
      '</div>'
    );
  }

  function renderTrackRows(list) {
    if (!list.length) {
      _lastRenderedTrackList = null;
      return '<div class="empty-state-center"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg><p>Треков пока нет. Добавь аудиофайлы через «+» на экране Медиатеки или Поиска.</p></div>';
    }
    _lastRenderedTrackList = list;
    var slice = list.slice(0, _LIST_CHUNK_SIZE);
    var rows = slice.map(_buildTrackRowHtml).join('');
    var more = list.length > slice.length
      ? '<button type="button" class="list-load-more" data-load-more="' + slice.length + '">Показать ещё (' + (list.length - slice.length) + ')</button>'
      : '';
    return '<div class="track-list" data-total="' + list.length + '">' + rows + '</div>' + more;
  }

  function _appendMoreTrackRows(container, list, startIdx) {
    var listEl = container.querySelector('.track-list');
    var btn = container.querySelector('[data-load-more]');
    if (!listEl || !list || startIdx >= list.length) {
      if (btn) btn.remove();
      return;
    }
    var end = Math.min(list.length, startIdx + _LIST_CHUNK_SIZE);
    var html = '';
    for (var i = startIdx; i < end; i++) html += _buildTrackRowHtml(list[i]);
    listEl.insertAdjacentHTML('beforeend', html);
    if (btn) {
      if (end < list.length) {
        btn.dataset.loadMore = String(end);
        btn.textContent = 'Показать ещё (' + (list.length - end) + ')';
      } else {
        btn.remove();
      }
    }
  }

  function bindTrackActions(container) {
    if (!container) return;
    if (_lastRenderedTrackList) _trackRenderCache.set(container, _lastRenderedTrackList);

    var moreBtn = container.querySelector('[data-load-more]');
    if (moreBtn && typeof IntersectionObserver !== 'undefined') {
      if (_listObserver) { try { _listObserver.disconnect(); } catch (e) {} }
      _listObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (!entry.isIntersecting) return;
          var b = container.querySelector('[data-load-more]');
          var list = _trackRenderCache.get(container);
          if (b && list) _appendMoreTrackRows(container, list, parseInt(b.dataset.loadMore, 10) || 0);
        });
      }, { rootMargin: '260px' });
      _listObserver.observe(moreBtn);
    }

    if (container.dataset.delegatedTracks === '1') return;
    container.dataset.delegatedTracks = '1';
    container.addEventListener('click', function (e) {
      var loadMore = e.target.closest('[data-load-more]');
      if (loadMore && container.contains(loadMore)) {
        e.stopPropagation();
        var cached = _trackRenderCache.get(container);
        if (cached) _appendMoreTrackRows(container, cached, parseInt(loadMore.dataset.loadMore, 10) || 0);
        return;
      }
      var favBtn = e.target.closest('[data-fav]');
      if (favBtn && container.contains(favBtn)) {
        e.stopPropagation();
        var id = favBtn.dataset.fav;
        var tr = _findTrackById(id);
        if (!tr) return;
        tr.fav = !tr.fav;
        favBtn.classList.toggle('is-fav', !!tr.fav);
        var svg = favBtn.querySelector('svg');
        if (svg) svg.setAttribute('fill', tr.fav ? 'currentColor' : 'none');
        _updateFavCountersOnly();
        saveStoreDebounced(350);
        if (activeLibSection === 'favorites') {
          var rowEl = favBtn.closest('.track-row');
          if (!tr.fav && rowEl) rowEl.remove();
        }
        return;
      }
      var moreIcon = e.target.closest('[data-ctx-id]');
      if (moreIcon && container.contains(moreIcon)) return;
      var row = e.target.closest('.track-row[data-tid]');
      if (row && container.contains(row)) {
        playTrackById(row.dataset.tid);
      }
    });
  }

  var _mpCollapsed = false;
  function renderMpState() {
    var dock = document.getElementById('miniPlayerDock');
    var tr = _findTrackById(currentTrackId);
    var titleEl = document.getElementById('mpTitle');
    var artistEl = document.getElementById('mpArtist');
    var iconEl = document.getElementById('mpPlayIcon');
    var shouldShow = !!tr;
    var isCol = (typeof _mpCollapsed !== 'undefined' && _mpCollapsed);
    if (dock) dock.classList.toggle('is-hidden', !shouldShow || isCol);
    if (tr) {
      titleEl.textContent = tr.title;
      artistEl.textContent = tr.artist;
      var mpCov = document.getElementById('mpCover');
      if (mpCov) {
        if (tr.cover) {
          mpCov.innerHTML = '<img src="' + safeImgSrc(tr.cover) + '" alt="" decoding="async" style="width:100%;height:100%;object-fit:cover;border-radius:7px;display:block">';
        } else {
          mpCov.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 3v11.5a3.5 3.5 0 11-2-3.16V6.8l-8 1.6v8.1a3.5 3.5 0 11-2-3.16V6.2c0-.72.5-1.35 1.2-1.5l9.5-1.9A1.2 1.2 0 0119 3z"/></svg>';
        }
      }
    }
    var _playSvg = isPlaying
      ? '<rect x="6" y="4.5" width="4.2" height="15" rx="1.4"/><rect x="13.8" y="4.5" width="4.2" height="15" rx="1.4"/>'
      : '<path d="M8 5.14v13.72a1 1 0 001.52.85l11-6.86a1 1 0 000-1.7l-11-6.86A1 1 0 008 5.14z"/>';
    iconEl.innerHTML = _playSvg;
    var _colIcon = document.getElementById('colPlayIcon');
    if (_colIcon) _colIcon.innerHTML = _playSvg;
    var _colTitle = document.getElementById('colTitle');
    if (_colTitle && tr) _colTitle.textContent = tr.title;
    var _colCov = document.getElementById('colCover');
    if (_colCov && tr) {
      _colCov.innerHTML = tr.cover
        ? '<img src="' + safeImgSrc(tr.cover) + '" alt="" decoding="async" style="width:100%;height:100%;object-fit:cover;border-radius:7px;display:block">'
        : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 3v11.5a3.5 3.5 0 11-2-3.16V6.8l-8 1.6v8.1a3.5 3.5 0 11-2-3.16V6.2c0-.72.5-1.35 1.2-1.5l9.5-1.9A1.2 1.2 0 0119 3z"/></svg>';
    }
    if (!shouldShow && typeof setMiniPlayerCollapsed === 'function') setMiniPlayerCollapsed(false);
  }

  function playTrackById(id) {
    var tr = _findTrackById(id);
    if (!tr) return;
    currentTrackId = tr.id;
    safeSetStorage('musica_v14_plays', String(parseInt(safeGetStorage('musica_v14_plays') || '0', 10) + 1));
    function _startUrl(u) {
      if (u && audioEl) {
        if (audioEl.src !== u) audioEl.src = u;
        audioEl.play().then(function () {
          isPlaying = true;
          renderMpState();
          updateMediaSession(tr);
          syncMediaPosition();
        }).catch(function () {
          isPlaying = true;
          renderMpState();
          updateMediaSession(tr);
        });
      } else {
        isPlaying = false;
        renderMpState();
        toast('Файл не найден — передобавьте трек');
      }
      renderAll();
    }
    var url = blobUrls[tr.id];
    if (url) {
      _startUrl(url);
    } else if (tr.streamUrl && !_audioMemAvailable.has(tr.id)) {
      _startUrl(tr.streamUrl);
    } else {
      ensureTrackBlobUrl(tr.id).then(function (u) {
        _startUrl(u || tr.streamUrl || '');
      });
    }
    updateMediaSession(tr);
    renderMpState();
    renderAll();
  }

  function togglePlay() {
    if (!state.tracks.length) {
      openAddMusicSheet();
      return;
    }
    if (!currentTrackId) {
      playTrackById(state.tracks[0].id);
      return;
    }
    if (isPlaying) {
      if (audioEl) audioEl.pause();
      isPlaying = false;
      if ('mediaSession' in navigator) try { navigator.mediaSession.playbackState = 'paused'; } catch (e) {}
      syncMediaPosition();
    } else {
      isPlaying = true;
      var url = blobUrls[currentTrackId];
      if (url && audioEl) {
        if (!audioEl.src || audioEl.src !== url) audioEl.src = url;
        audioEl.play().catch(function () {});
      } else {
        ensureTrackBlobUrl(currentTrackId).then(function (u) {
          if (u && audioEl) {
            if (!audioEl.src || audioEl.src !== u) audioEl.src = u;
            if (isPlaying) audioEl.play().catch(function () {});
          }
        });
      }
      if ('mediaSession' in navigator) try { navigator.mediaSession.playbackState = 'playing'; } catch (e) {}
      syncMediaPosition();
    }
    renderMpState();
  }

  function playNext(autoEnded) {
    if (!state.tracks.length) return;
    var idx = state.tracks.findIndex(function (x) { return x.id === currentTrackId; });
    if (autoEnded && repeatMode === 'one' && idx >= 0) {
      if (audioEl) { audioEl.currentTime = 0; audioEl.play().catch(function () {}); }
      return;
    }
    var nextIdx;
    if (isShuffle && state.tracks.length > 1) {
      do { nextIdx = Math.floor(Math.random() * state.tracks.length); } while (nextIdx === idx);
    } else if (autoEnded && repeatMode === 'off' && idx >= state.tracks.length - 1) {
      isPlaying = false;
      renderMpState();
      renderPlayerSheet();
      return;
    } else {
      nextIdx = (idx + 1) % state.tracks.length;
    }
    var next = state.tracks[nextIdx];
    if (next) playTrackById(next.id);
  }

  document.getElementById('mpPlayBtn').addEventListener('click', function (e) {
    e.stopPropagation();
    togglePlay();
  });
  var _mpPrevBtn = document.getElementById('mpPrevBtn');
  if (_mpPrevBtn) _mpPrevBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    if (!state.tracks.length) return;
    if (audioEl && audioEl.currentTime > 3) { audioEl.currentTime = 0; return; }
    var idx = state.tracks.findIndex(function (t) { return t.id === currentTrackId; });
    var prev = state.tracks[(idx - 1 + state.tracks.length) % state.tracks.length];
    playTrackById(prev.id);
  });
  document.getElementById('mpNextBtn').addEventListener('click', function (e) {
    e.stopPropagation();
    playNext();
  });
  var playerSheet = document.getElementById('playerSheet');
  var playerBackdrop = document.getElementById('playerBackdrop');
  var psBgArt = document.getElementById('psBgArt');
  var psTitle = document.getElementById('psTitle');
  var psArtist = document.getElementById('psArtist');
  var psFavBtn = document.getElementById('psFavBtn');
  var psSeek = document.getElementById('psSeek');
  var psElapsed = document.getElementById('psElapsed');
  var psRemain = document.getElementById('psRemain');
  var psPlayIcon = document.getElementById('psPlayIcon');
  var psShuffleBtn = document.getElementById('psShuffleBtn');
  var psRepeatBtn = document.getElementById('psRepeatBtn');
  var psSpeedBtn = document.getElementById('psSpeedBtn');
  var psQueueBtn = document.getElementById('psQueueBtn');

  var subSheetBackdrop = document.getElementById('subSheetBackdrop');
  var trackActionsSheet = document.getElementById('trackActionsSheet');
  var queueSheet = document.getElementById('queueSheet');
  var editTrackSheet = document.getElementById('editTrackSheet');
  var hiddenCoverPicker = document.getElementById('hiddenCoverPicker');

  var isShuffle = safeGetStorage('musica_v14_shuffle') === '1';
  var repeatMode = safeGetStorage('musica_v14_repeat') || 'off'; // off -> all -> one
  if (repeatMode !== 'off' && repeatMode !== 'all' && repeatMode !== 'one') repeatMode = 'off';
  var playbackSpeeds = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
  var speedIdx = 2; // 1x
  var seeking = false;
  var sleepTimerId = 0;
  var sleepMode = 'off';
  var editingTrackId = null;
  var editingCoverDraft = undefined; // undefined=unchanged, null=removed, string=dataURL

  var eqSheet = document.getElementById('eqSheet');
  var lyricsSheet = document.getElementById('lyricsSheet');
  var hiddenLrcPicker = document.getElementById('hiddenLrcPicker');
  var eqPreset = safeGetStorage('musica_v14_eq_preset') || 'flat';
  var EQ_PRESETS = {
    flat:  { bass: 0,  mid: 0,  treble: 0,  label: 'Стандарт' },
    bass:  { bass: 7,  mid: -1, treble: 1.5, label: 'Бас +' },
    vocal: { bass: -2, mid: 5,  treble: 2.5, label: 'Вокал' },
    night: { bass: 3,  mid: -2, treble: -5, label: 'Ночь' }
  };
  var _audioCtx = null, _eqLow = null, _eqMid = null, _eqHigh = null, _eqInited = false;
  var abStart = null, abEnd = null;
  var lyricsEditOpen = false;
  var _mountedSubGlass = new WeakSet();
  var _masterGain = null;
  var crossfadeEnabled = safeGetStorage('musica_v14_crossfade') === '1';
  var crossfadeSec = parseFloat(safeGetStorage('musica_v14_crossfade_sec')) || 3;

  function ensureWebAudioEq() {
    if (_eqInited || !audioEl) return;
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      _audioCtx = new AC();
      var srcNode = _audioCtx.createMediaElementSource(audioEl);
      _eqLow = _audioCtx.createBiquadFilter(); _eqLow.type = 'lowshelf'; _eqLow.frequency.value = 120;
      _eqMid = _audioCtx.createBiquadFilter(); _eqMid.type = 'peaking'; _eqMid.frequency.value = 1200; _eqMid.Q.value = 1;
      _eqHigh = _audioCtx.createBiquadFilter(); _eqHigh.type = 'highshelf'; _eqHigh.frequency.value = 6000;
      _masterGain = _audioCtx.createGain();
      _masterGain.gain.value = 1;
      srcNode.connect(_eqLow);
      _eqLow.connect(_eqMid);
      _eqMid.connect(_eqHigh);
      _eqHigh.connect(_masterGain);
      _masterGain.connect(_audioCtx.destination);
      _eqInited = true;
    } catch (err) {
      console.warn('WebAudio EQ init skipped', err);
    }
  }

  function applyEqPreset(key, silent) {
    if (!EQ_PRESETS[key]) key = 'flat';
    eqPreset = key;
    safeSetStorage('musica_v14_eq_preset', key);
    var p = EQ_PRESETS[key];
    ensureWebAudioEq();
    if (_audioCtx && _audioCtx.state === 'suspended') {
      try { _audioCtx.resume(); } catch (e) {}
    }
    if (_eqLow && _eqMid && _eqHigh) {
      _eqLow.gain.value = p.bass;
      _eqMid.gain.value = p.mid;
      _eqHigh.gain.value = p.treble;
    }
    document.querySelectorAll('#eqPresetList [data-eq]').forEach(function (row) {
      row.classList.toggle('is-active', row.dataset.eq === key);
    });
    if (!silent) showPlayerToast('EQ: ' + p.label);
  }

  function parseLrc(raw) {
    if (!raw) return [];
    var out = [];
    raw.split(/\r?\n/).forEach(function (line) {
      var trimmed = line.trim();
      if (!trimmed) return;
      var m = trimmed.match(/^\[(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?\]\s*(.*)$/);
      if (m) {
        var frac = m[3] ? parseInt(m[3].padEnd(3, '0'), 10) / 1000 : 0;
        var t = parseInt(m[1], 10) * 60 + parseInt(m[2], 10) + frac;
        out.push({ time: t, text: m[4] || '' });
      } else {
        out.push({ time: null, text: trimmed });
      }
    });
    return out;
  }

  function renderLyricsSheet() {
    var body = document.getElementById('lyrBody');
    if (!body) return;
    var tr = currentTrack();
    if (!tr) {
      body.innerHTML = '<div class="lyr-empty"><p>Сначала выбери трек.</p></div>';
      return;
    }
    if (lyricsEditOpen) {
      body.innerHTML = '<textarea class="lyr-editor" id="lyrTextarea" placeholder="Вставь текст или строки формата [00:12.50] Текст...">' + escapeHtml(tr.lyrics || '') + '</textarea>'
        + '<div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap">'
        +   '<button type="button" class="lyr-cta" id="lyrSaveTextBtn">Сохранить текст</button>'
        +   '<button type="button" class="ss-pill-btn lyr-action-btn" id="lyrImportFileBtn"><span>Выбрать .lrc</span></button>'
        + '</div>';
      document.getElementById('lyrSaveTextBtn').addEventListener('click', function () {
        tr.lyrics = document.getElementById('lyrTextarea').value.trim();
        lyricsEditOpen = false;
        saveStore();
        renderLyricsSheet();
        showPlayerToast('Текст сохранён');
      });
      document.getElementById('lyrImportFileBtn').addEventListener('click', function () {
        if (hiddenLrcPicker) { hiddenLrcPicker.value = ''; hiddenLrcPicker.click(); }
      });
      return;
    }
    var lines = parseLrc(tr.lyrics || '');
    if (!lines.length) {
      body.innerHTML = '<div class="lyr-empty"><p>Для этого трека пока нет текста</p>'
        + '<button type="button" class="lyr-cta" id="lyrAddBtn">Добавить текст или .lrc</button></div>';
      document.getElementById('lyrAddBtn').addEventListener('click', function () {
        lyricsEditOpen = true;
        renderLyricsSheet();
      });
      return;
    }
    var curT = audioEl ? (audioEl.currentTime || 0) : 0;
    var activeIdx = -1;
    lines.forEach(function (ln, idx) {
      if (ln.time !== null && ln.time <= curT) activeIdx = idx;
    });
    body.innerHTML = '<div class="lyr-lines">' + lines.map(function (ln, idx) {
      var ts = ln.time !== null ? '<span class="lyr-ts">' + fmtTime(ln.time) + '</span>' : '';
      return '<div class="lyr-line' + (idx === activeIdx ? ' active' : '') + '" data-ltime="' + (ln.time !== null ? ln.time : '') + '">' + ts + escapeHtml(ln.text || '♪') + '</div>';
    }).join('') + '</div>'
    + '<div style="text-align:center;margin-top:4px"><button type="button" class="ss-pill-btn lyr-action-btn" id="lyrEditOpenBtn"><span>Изменить текст</span></button></div>';
    var _lyrLinesWrap = body.querySelector('.lyr-lines');
    if (_lyrLinesWrap) {
      _lyrLinesWrap.addEventListener('click', function (e) {
        var el = e.target && e.target.closest ? e.target.closest('.lyr-line') : null;
        if (!el) return;
        var tv = parseFloat(el.dataset.ltime);
        if (!isNaN(tv) && audioEl) {
          audioEl.currentTime = tv;
          _lyrLinesWrap.querySelectorAll('.lyr-line.active').forEach(function (a) { a.classList.remove('active'); });
          el.classList.add('active');
        }
      });
    }
    var eo = document.getElementById('lyrEditOpenBtn');
    if (eo) eo.addEventListener('click', function () { lyricsEditOpen = true; renderLyricsSheet(); });
  }

  function updateAbLabel() {
    var abEl = document.getElementById('taAbVal');
    if (!abEl) return;
    if (abStart !== null && abEnd !== null) abEl.textContent = fmtTime(abStart) + ' – ' + fmtTime(abEnd);
    else if (abStart !== null) abEl.textContent = 'A: ' + fmtTime(abStart) + ' → ...';
    else abEl.textContent = 'Выкл';
  }

  function ensureSubSheetGlass(sheet) {
    if (!sheet) return;
    var body = sheet.querySelector('.sub-sheet-body');
    var blurBar = sheet.querySelector('.sub-sheet-blur');
    var headEl = sheet.querySelector('.sub-sheet-head');
    var compactEl = headEl ? headEl.querySelector('.ss-compact-title') : null;
    if (headEl && !compactEl) {
      compactEl = document.createElement('span');
      compactEl.className = 'ss-compact-title';
      compactEl.setAttribute('aria-hidden', 'true');
      headEl.appendChild(compactEl);
    }
    var largeEl = sheet.querySelector('.sub-sheet-large-title');
    var syncCompactText = function () {
      if (compactEl && largeEl) {
        var txt = (largeEl.textContent || '').trim();
        if (compactEl.textContent !== txt) compactEl.textContent = txt;
      }
    };
    syncCompactText();
    var syncBlur = function () {
      if (!body || !blurBar) return;
      syncCompactText();
      var o = Math.max(0, Math.min(1, body.scrollTop / 42));
      blurBar.style.opacity = o.toFixed(3);
      sheet.classList.toggle('is-scrolled', body.scrollTop > 6);
      sheet.classList.toggle('has-compact-title', body.scrollTop > 26);
    };
    if (body && !_mountedSubGlass.has(body)) {
      _mountedSubGlass.add(body);
      body.addEventListener('scroll', syncBlur, { passive: true });
    }
    syncBlur();
    sheet.querySelectorAll('.ss-pill-btn').forEach(function (btn) {
      if (!_mountedSubGlass.has(btn)) {
        _mountedSubGlass.add(btn);
        try { mount(btn); } catch (e) {}
      }
      // Verify WebGL2 canvas actually exists and has non-zero size
      var c = btn.querySelector('[data-lg-layer] canvas');
      var hasCanvas = !!(c && c.width > 0 && c.height > 0 && btn.hasAttribute('data-lg-surface'));
      btn.classList.toggle('lg-btn-fallback', !hasCanvas);
      // Force resting-position redraw if handle exists
      for (var i = 0; i < glassHandles.length; i++) {
        var it = glassHandles[i];
        if (it && it.handle && (it.el === btn || (btn.id && it.handle.host === btn))) {
          try { if (typeof it.handle.update === 'function') it.handle.update({ radius: 'capsule', material: 'headerOrb', appearance: currentTheme(), interactive: true }); } catch (e) {}
        }
      }
    });
    try {
      if (typeof wakeGlassFor === 'function') wakeGlassFor(sheet);
      else {
        if (engine && engine.invalidate) engine.invalidate();
        if (engine && engine.wake) engine.wake();
      }
    } catch (e) {}
  }

  // Reparent fullscreen player & sub-sheets directly to <body>
  [playerBackdrop, playerSheet, subSheetBackdrop, trackActionsSheet, queueSheet, editTrackSheet, eqSheet, lyricsSheet].forEach(function (el) {
    if (el && el.parentNode !== document.body) document.body.appendChild(el);
  });

  function showPlayerToast() {}

  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var m = Math.floor(sec / 60);
    var s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function currentTrack() {
    return _findTrackById(currentTrackId) || null;
  }

  function updateSeekVisual() {
    var pct = (Number(psSeek.value) || 0) / 10;
    psSeek.style.setProperty('--pct', pct + '%');
  }

  function renderPlayerSheet() {
    var tr = currentTrack();
    psTitle.textContent = tr ? tr.title : 'Нет трека';
    psArtist.textContent = tr ? tr.artist : 'Добавь музыку кнопкой «+»';
    var hasCover = !!(tr && tr.cover);
    playerSheet.classList.toggle('has-cover', hasCover);
    if (psBgArt) {
      if (hasCover) psBgArt.src = tr.cover;
      else psBgArt.removeAttribute('src');
    }
    if (psPlayBtn) psPlayBtn.setAttribute('aria-label', isPlaying ? 'Пауза' : 'Воспроизвести');
    psFavBtn.classList.toggle('is-fav', !!(tr && tr.fav));
    var favPath = psFavBtn.querySelector('svg');
    if (favPath) favPath.setAttribute('fill', tr && tr.fav ? 'currentColor' : 'none');
    psPlayIcon.innerHTML = isPlaying
      ? '<rect x="6" y="4.5" width="4.2" height="15" rx="1.4"/><rect x="13.8" y="4.5" width="4.2" height="15" rx="1.4"/>'
      : '<path d="M8 5.14v13.72a1 1 0 001.52.85l11-6.86a1 1 0 000-1.7l-11-6.86A1 1 0 008 5.14z"/>';
    psShuffleBtn.classList.toggle('is-on', !!isShuffle);
    psShuffleBtn.classList.toggle('is-muted', !isShuffle);
    psRepeatBtn.classList.toggle('is-on', repeatMode !== 'off');
    psRepeatBtn.classList.toggle('is-muted', repeatMode === 'off');
    playerSheet.classList.toggle('has-tint', safeGetStorage('musica_v14_cover_tint') !== '0');
    var _rdot = document.getElementById('psRepeatOneDot');
    if (_rdot) _rdot.style.display = repeatMode === 'one' ? 'block' : 'none';
    updateSeekVisual();
  }

  function closeSubSheets() {
    if (subSheetBackdrop) subSheetBackdrop.classList.remove('open');
    [trackActionsSheet, queueSheet, editTrackSheet, eqSheet, lyricsSheet].forEach(function (s) {
      if (s) s.classList.remove('open');
    });
    if (typeof _releaseStuckGlassGlow === 'function') _releaseStuckGlassGlow();
  }

  function openSubSheet(sheet) {
    closeSubSheets();
    if (subSheetBackdrop) subSheetBackdrop.classList.add('open');
    if (sheet) {
      sheet.classList.add('open');
      ensureSubSheetGlass(sheet);
      if (typeof wakeGlassFor === 'function') {
        try { wakeGlassFor(sheet); } catch (e) {}
      }
      requestAnimationFrame(function () {
        ensureSubSheetGlass(sheet);
        if (typeof wakeGlassFor === 'function') {
          try { wakeGlassFor(sheet); } catch (e) {}
        }
      });
      setTimeout(function () {
        if (sheet.classList.contains('open')) {
          ensureSubSheetGlass(sheet);
          if (typeof wakeGlassFor === 'function') {
            try { wakeGlassFor(sheet); } catch (e) {}
          }
        }
      }, 180);
      setTimeout(function () {
        if (sheet.classList.contains('open')) {
          ensureSubSheetGlass(sheet);
          if (typeof wakeGlassFor === 'function') {
            try { wakeGlassFor(sheet); } catch (e) {}
          }
        }
      }, 420);
    }
  }

  var _playerSettleTimer = 0;
  var _cancelPlayerSwipe = null;
  function _syncPlayerMetaTheme(isOpen) {
    try {
      var m = document.getElementById('metaThemeColor');
      if (!m) return;
      if (!isOpen) {
        m.setAttribute('content', currentTheme() === 'light' ? '#f2f2f7' : '#000000');
        return;
      }
      var ps = document.getElementById('playerSheet');
      if (!ps) return;
      var cs = getComputedStyle(ps);
      var tint = cs.getPropertyValue('--ps-tint').trim() || cs.getPropertyValue('--ps-tint-top').trim() || '';
      if (tint && tint !== 'none' && tint !== 'transparent') {
        m.setAttribute('content', tint);
      } else {
        m.setAttribute('content', cs.backgroundColor || '#141416');
      }
    } catch (e) {}
  }
  function openPlayer() {
    clearTimeout(_playerSettleTimer);
    if (_cancelPlayerSwipe) { _cancelPlayerSwipe(); }
    try { renderPlayerSheet(); } catch (err) { console.warn('renderPlayerSheet err', err); }
    document.body.classList.remove('sheet-dragging');
    playerSheet.classList.remove('is-dragging');
    playerSheet.style.transition = '';
    playerSheet.style.transform = '';
    playerBackdrop.style.transition = '';
    playerBackdrop.style.opacity = '';
    document.body.classList.add('player-open');
    playerBackdrop.classList.add('open');
    playerSheet.classList.add('open');
    setTimeout(function () { _syncPlayerMetaTheme(true); }, 60);
  }
  function closePlayer() {
    clearTimeout(_playerSettleTimer);
    if (_cancelPlayerSwipe) { _cancelPlayerSwipe(); }
    closeSubSheets();
    document.body.classList.remove('sheet-dragging');
    playerSheet.classList.remove('is-dragging');
    playerSheet.style.transition = '';
    playerSheet.style.transform = '';
    playerBackdrop.style.transition = '';
    playerBackdrop.style.opacity = '';
    document.body.classList.remove('player-open');
    playerBackdrop.classList.remove('open');
    playerSheet.classList.remove('open');
    _syncPlayerMetaTheme(false);
    // One clean post-close glass refresh after slide transition completes
    _playerSettleTimer = setTimeout(function () {
      try {
        if (engine && engine.invalidate) engine.invalidate();
        if (engine && engine.wake) engine.wake();
      } catch (e) {}
    }, 360);
  }

  function openActionsSheet(trackId) {
    var tr = trackId ? _findTrackById(trackId) : currentTrack();
    if (!tr) { showPlayerToast('Сначала добавь или выбери трек'); return; }
    editingTrackId = tr.id;
    document.getElementById('taSheetTitle').textContent = tr.title;
    document.getElementById('taFavLabel').textContent = tr.fav ? 'Убрать из избранного' : 'В избранное';
    openSubSheet(trackActionsSheet);
  }

  function renderQueueSheet() {
    var qShuffle = document.getElementById('qShuffleBtn');
    var qRepeat = document.getElementById('qRepeatBtn');
    var qRepeatLabel = document.getElementById('qRepeatLabel');
    if (qShuffle) qShuffle.classList.toggle('is-on', !!isShuffle);
    if (qRepeat) qRepeat.classList.toggle('is-on', repeatMode !== 'off');
    if (qRepeatLabel) qRepeatLabel.textContent = repeatMode === 'one' ? 'Повтор 1' : repeatMode === 'all' ? 'Повтор списка' : 'Повтор';
    var qList = document.getElementById('qList');
    if (!qList) return;
    if (!state.tracks.length) {
      qList.innerHTML = '<div class="empty-state-center" style="min-height:140px"><p>Очередь пуста — добавь треки.</p></div>';
      return;
    }
    function _buildQueueItemHtml(t) {
      var cov = t.cover
        ? '<img src="' + safeImgSrc(t.cover) + '" alt="" loading="lazy" decoding="async">'
        : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 3v11.5a3.5 3.5 0 11-2-3.16V6.8l-8 1.6v8.1a3.5 3.5 0 11-2-3.16V6.2c0-.72.5-1.35 1.2-1.5l9.5-1.9A1.2 1.2 0 0119 3z"/></svg>';
      return '<div class="q-item' + (t.id === currentTrackId ? ' active' : '') + '" draggable="true" data-qid="' + escapeHtml(t.id) + '">'
        + '<span class="q-drag-handle" aria-label="Перетащить" title="Перетащить"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 9h14M5 15h14"/></svg></span>'
        + '<div class="q-cover">' + cov + '</div>'
        + '<div class="q-meta"><div class="q-title">' + escapeHtml(t.title) + '</div><div class="q-artist">' + escapeHtml(t.artist) + '</div></div>'
        + '<button type="button" class="q-icon-btn' + (t.fav ? ' is-fav' : '') + '" data-qfav="' + escapeHtml(t.id) + '" aria-label="В избранное">'
        +   '<svg viewBox="0 0 24 24" fill="' + (t.fav ? 'currentColor' : 'none') + '" stroke="currentColor" stroke-width="2"><path d="M12 20.6l-1.45-1.32C5.4 14.66 2 11.58 2 7.8 2 4.72 4.42 2.3 7.5 2.3c1.74 0 3.41.81 4.5 2.09A5.99 5.99 0 0116.5 2.3C19.58 2.3 22 4.72 22 7.8c0 3.78-3.4 6.86-8.55 11.49L12 20.6z"/></svg>'
        + '</button>'
        + '<button type="button" class="q-icon-btn" data-qdel="' + escapeHtml(t.id) + '" aria-label="Убрать">'
        +   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>'
        + '</button>'
        + '</div>';
    }
    var qSlice = state.tracks.slice(0, _LIST_CHUNK_SIZE);
    var qMore = state.tracks.length > qSlice.length
      ? '<button type="button" class="list-load-more" data-q-more="' + qSlice.length + '">Показать ещё (' + (state.tracks.length - qSlice.length) + ')</button>'
      : '';
    qList.innerHTML = qSlice.map(_buildQueueItemHtml).join('') + qMore;
    if (qList.dataset.delegatedQueue !== '1') {
      qList.dataset.delegatedQueue = '1';
      qList.addEventListener('click', function (e) {
        var qm = e.target.closest('[data-q-more]');
        if (qm) {
          e.stopPropagation();
          var start = parseInt(qm.dataset.qMore, 10) || 0;
          var end = Math.min(state.tracks.length, start + _LIST_CHUNK_SIZE);
          var chunk = '';
          for (var qi = start; qi < end; qi++) chunk += _buildQueueItemHtml(state.tracks[qi]);
          qm.insertAdjacentHTML('beforebegin', chunk);
          if (end < state.tracks.length) {
            qm.dataset.qMore = String(end);
            qm.textContent = 'Показать ещё (' + (state.tracks.length - end) + ')';
          } else {
            qm.remove();
          }
          return;
        }
        var favBtn = e.target.closest('[data-qfav]');
        if (favBtn) {
          e.stopPropagation();
          var tr = _findTrackById(favBtn.dataset.qfav);
          if (!tr) return;
          tr.fav = !tr.fav;
          favBtn.classList.toggle('is-fav', !!tr.fav);
          var svg = favBtn.querySelector('svg');
          if (svg) svg.setAttribute('fill', tr.fav ? 'currentColor' : 'none');
          _updateFavCountersOnly();
          saveStoreDebounced(350);
          return;
        }
        var delBtn = e.target.closest('[data-qdel]');
        if (delBtn) {
          e.stopPropagation();
          var id = delBtn.dataset.qdel;
          state.tracks = state.tracks.filter(function (x) { return x.id !== id; });
          if (currentTrackId === id) {
            currentTrackId = state.tracks[0] ? state.tracks[0].id : null;
            if (!currentTrackId && audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); isPlaying = false; }
          }
          saveStoreDebounced(300); renderAll(); renderMpState(); renderPlayerSheet(); renderQueueSheet();
          return;
        }
        var item = e.target.closest('.q-item');
        if (item) {
          playTrackById(item.dataset.qid);
          renderPlayerSheet();
          qList.querySelectorAll('.q-item.active').forEach(function (a) { a.classList.remove('active'); });
          item.classList.add('active');
        }
      });
    }
    // Queue drag-and-drop reordering (HTML5 desktop + touch/pointer handle)
    var _dragSrcId = null;
    function moveQueueTrack(srcId, dstId) {
      if (!srcId || !dstId || srcId === dstId) return;
      var from = state.tracks.findIndex(function (x) { return x.id === srcId; });
      var to = state.tracks.findIndex(function (x) { return x.id === dstId; });
      if (from < 0 || to < 0 || from === to) return;
      var moved = state.tracks.splice(from, 1)[0];
      state.tracks.splice(to, 0, moved);
      saveStore();
      renderAll();
      renderQueueSheet();
    }
    qList.querySelectorAll('.q-item').forEach(function (item) {
      item.addEventListener('dragstart', function (e) {
        _dragSrcId = item.dataset.qid;
        item.classList.add('is-dragging');
        if (e.dataTransfer) {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', _dragSrcId);
        }
      });
      item.addEventListener('dragend', function () {
        _dragSrcId = null;
        qList.querySelectorAll('.q-item').forEach(function (x) { x.classList.remove('is-dragging', 'is-drag-over'); });
      });
      item.addEventListener('dragover', function (e) {
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
        qList.querySelectorAll('.q-item.is-drag-over').forEach(function (x) { if (x !== item) x.classList.remove('is-drag-over'); });
        if (item.dataset.qid !== _dragSrcId) item.classList.add('is-drag-over');
      });
      item.addEventListener('drop', function (e) {
        e.preventDefault();
        var srcId = _dragSrcId || (e.dataTransfer && e.dataTransfer.getData('text/plain'));
        moveQueueTrack(srcId, item.dataset.qid);
      });
      var handle = item.querySelector('.q-drag-handle');
      if (handle) {
        handle.addEventListener('pointerdown', function (e) {
          if (e.pointerType === 'mouse') return;
          e.preventDefault(); e.stopPropagation();
          var srcId = item.dataset.qid;
          var lastTarget = null;
          item.classList.add('is-dragging');
          try { handle.setPointerCapture(e.pointerId); } catch (err) {}
          function onMove(ev) {
            var el = document.elementFromPoint(ev.clientX, ev.clientY);
            var target = el && el.closest ? el.closest('.q-item') : null;
            if (lastTarget && lastTarget !== target) lastTarget.classList.remove('is-drag-over');
            if (target && target !== item) { target.classList.add('is-drag-over'); lastTarget = target; }
            else lastTarget = null;
          }
          function onUp() {
            handle.removeEventListener('pointermove', onMove);
            handle.removeEventListener('pointerup', onUp);
            handle.removeEventListener('pointercancel', onUp);
            item.classList.remove('is-dragging');
            if (lastTarget) {
              lastTarget.classList.remove('is-drag-over');
              moveQueueTrack(srcId, lastTarget.dataset.qid);
            }
          }
          handle.addEventListener('pointermove', onMove);
          handle.addEventListener('pointerup', onUp);
          handle.addEventListener('pointercancel', onUp);
        });
      }
    });
  }

  function openQueueSheet() {
    renderQueueSheet();
    openSubSheet(queueSheet);
  }

  function renderEditCoverPreview(src) {
    var box = document.getElementById('edCoverPreview');
    if (!box) return;
    if (src) box.innerHTML = '<img src="' + safeImgSrc(src) + '" alt="" decoding="async">';
    else box.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 3v11.5a3.5 3.5 0 11-2-3.16V6.8l-8 1.6v8.1a3.5 3.5 0 11-2-3.16V6.2c0-.72.5-1.35 1.2-1.5l9.5-1.9A1.2 1.2 0 0119 3z"/></svg>';
  }

  function openEditSheet(trackId) {
    var tr = trackId ? _findTrackById(trackId) : currentTrack();
    if (!tr) return;
    editingTrackId = tr.id;
    editingCoverDraft = undefined;
    document.getElementById('edTitle').value = tr.title || '';
    document.getElementById('edArtist').value = tr.artist || '';
    document.getElementById('edAlbum').value = tr.album || '';
    var _edYr = document.getElementById('edYear'); if (_edYr) _edYr.value = tr.year || '';
    document.getElementById('edGenre').value = tr.genre || '';
    document.getElementById('edCategory').value = tr.category || '';
    renderEditCoverPreview(tr.cover || null);
    openSubSheet(editTrackSheet);
  }

  function saveEditSheet() {
    var tr = _findTrackById(editingTrackId);
    if (!tr) { closeSubSheets(); return; }
    tr.title = document.getElementById('edTitle').value.trim() || tr.title;
    tr.artist = document.getElementById('edArtist').value.trim() || 'Неизвестен';
    tr.album = document.getElementById('edAlbum').value.trim();
    var _edYrS = document.getElementById('edYear'); if (_edYrS) tr.year = String(_edYrS.value || '').trim().slice(0, 4);
    tr.genre = document.getElementById('edGenre').value.trim();
    tr.category = document.getElementById('edCategory').value.trim();
    if (editingCoverDraft === null) {
      delete tr.cover;
      idbDelRecord('covers', tr.id);
    } else if (typeof editingCoverDraft === 'string') {
      tr.cover = editingCoverDraft;
      idbPutRecord('covers', { id: tr.id, dataUrl: editingCoverDraft });
    }
    var savedOk = saveStore();
    if (tr.id === currentTrackId) updateMediaSession(tr);
    renderAll();
    renderMpState();
    renderPlayerSheet();
    closeSubSheets();
    showPlayerToast(savedOk ? 'Сохранено' : 'Сохранено (без записи — мало места)');
  }

  function setSleepTimer(val) {
    sleepMode = val;
    clearTimeout(sleepTimerId);
    sleepTimerId = 0;
    if (val === 'off') { showPlayerToast('Таймер сна выкл'); return; }
    if (val === 'end') { showPlayerToast('Остановится в конце трека'); return; }
    var mins = parseInt(val, 10);
    if (mins > 0) {
      sleepTimerId = setTimeout(function () {
        if (audioEl) audioEl.pause();
        isPlaying = false;
        sleepMode = 'off';
        renderMpState();
        renderPlayerSheet();
        var _es = document.getElementById('eqSleepSelect'); if (_es) _es.value = 'off';
        var _ev = document.getElementById('eqSleepVal'); if (_ev) _ev.textContent = 'Выкл';
        showPlayerToast('Таймер сна сработал');
      }, mins * 60000);
      showPlayerToast('Таймер сна: ' + mins + ' мин');
    }
  }

  window.__openPlayerSheet = openPlayer;
  window.__closePlayerSheet = closePlayer;
  window.__openTrackActions = openActionsSheet;
  window.__openEditTrack = openEditSheet;

  var _mpHost = document.getElementById('miniPlayer');
  var _mpInner = _mpHost ? _mpHost.querySelector('.mp-inner') : null;
  var _lastOpenAt = 0;
  var _mpDownX = 0, _mpDownY = 0;
  function tryOpenPlayer(e) {
    if (e && e.target && e.target.closest && e.target.closest('.mp-btn')) return;
    var now = Date.now();
    if (now - _lastOpenAt < 350) return;
    _lastOpenAt = now;
    openPlayer();
  }
  if (_mpHost) {
    _mpHost.addEventListener('click', tryOpenPlayer);
    _mpHost.addEventListener('pointerdown', function (e) {
      _mpDownX = e.clientX;
      _mpDownY = e.clientY;
    }, { passive: true });
    _mpHost.addEventListener('pointerup', function (e) {
      if (e.target && e.target.closest && e.target.closest('.mp-btn')) return;
      if (Math.abs(e.clientX - _mpDownX) > 12 || Math.abs(e.clientY - _mpDownY) > 12) return;
      tryOpenPlayer(e);
    }, { passive: true });
    _mpHost.addEventListener('touchend', function (e) {
      if (e.target && e.target.closest && e.target.closest('.mp-btn')) return;
      tryOpenPlayer(e);
    }, { passive: true });
  }
  if (_mpInner) _mpInner.addEventListener('click', tryOpenPlayer);

  playerBackdrop.addEventListener('click', closePlayer);
  subSheetBackdrop.addEventListener('click', closeSubSheets);
  document.getElementById('psGrabber').addEventListener('click', closePlayer);

  // Universal smooth finger-tracking swipe-down-to-close for ALL sheets (touch + velocity aware)
  function _getSheetScroller(sheet, tgt) {
    if (tgt && tgt.closest) {
      var direct = tgt.closest('.sub-sheet-body, .settings-body, .pl-picker-list, .queue-list, .lyr-body');
      if (direct && sheet.contains(direct)) return direct;
    }
    return sheet.querySelector('.sub-sheet-body, .settings-body') || sheet;
  }

  function attachSheetSwipe(sheet, closeFn, backdropEl) {
    if (!sheet) return;
    var startY = 0, startX = 0, lastY = 0, lastT = 0, dy = 0, velY = 0;
    var active = false, decided = false, isVert = false, cancelSpring = null;
    var scroller = null, startScrollTop = 0, startedInHeader = false;
    var sheetSpring = window.UiUiSpring.fromResponse(0.32, 0.86);
    sheet.addEventListener('touchstart', function (e) {
      if (sheet._swipeCloseTimer) { clearTimeout(sheet._swipeCloseTimer); sheet._swipeCloseTimer = null; sheet.style.transition = ''; }
      if (cancelSpring) { cancelSpring(); cancelSpring = null; }
      if (!sheet.classList.contains('open')) return;
      if (e.touches.length !== 1) return;
      var tgt = e.target;
      if (tgt && tgt.closest && tgt.closest('input, textarea, select, button, [type="range"], .ss-pill-btn, .settings-close, .add-music-done, #taCloseBtn, #qCloseBtn, #edCancelBtn, #edSaveBtn, #eqCloseBtn, #lyrTimingBtn, #lyrCloseBtn, #settingsCloseBtn, #addMusicDoneBtn')) return;
      startedInHeader = !!(tgt && tgt.closest && tgt.closest('.sub-sheet-head, .settings-head, .add-music-head, .ps-grabber'));
      scroller = _getSheetScroller(sheet, tgt);
      startScrollTop = scroller ? scroller.scrollTop : 0;
      if (!startedInHeader && startScrollTop > 1) return;
      startY = lastY = e.touches[0].clientY;
      startX = e.touches[0].clientX;
      lastT = performance.now();
      dy = 0;
      velY = 0;
      active = true;
      decided = false;
      isVert = false;
    }, { passive: true });
    sheet.addEventListener('touchmove', function (e) {
      if (!active || _lgDragLock || e.touches.length !== 1) return;
      var now = performance.now();
      var y = e.touches[0].clientY;
      var x = e.touches[0].clientX;
      var rawY = y - startY;
      var rawX = x - startX;
      var curScrollTop = scroller ? scroller.scrollTop : 0;
      if (!decided) {
        if (!startedInHeader && curScrollTop > 1) {
          active = false;
          decided = true;
          return;
        }
        if (Math.abs(rawY) < 10 && Math.abs(rawX) < 10) return;
        decided = true;
        // Swiping UP (rawY < 0) always means scrolling down into the sheet, never dragging it
        if (!startedInHeader && rawY < 0) {
          active = false;
          return;
        }
        isVert = rawY > 0 && rawY > Math.abs(rawX) * 1.35 && (startedInHeader || curScrollTop <= 1);
        if (!isVert) { active = false; return; }
        sheet.classList.add('is-dragging');
        document.body.classList.add('sheet-dragging');
        if (backdropEl) backdropEl.style.transition = 'none';
      }
      var dtSec = Math.max(0.004, (now - lastT) / 1000);
      var instV = (y - lastY) / dtSec; // px/s
      velY = velY * 0.35 + instV * 0.65;
      if (rawY > 0) {
        dy = rawY;
        if (e.cancelable) e.preventDefault();
      } else {
        dy = rawY * 0.10;
      }
      sheet.style.transform = 'translate3d(-50%, ' + dy.toFixed(1) + 'px, 0)';
      if (backdropEl) {
        var prog = Math.max(0, Math.min(1, dy / 360));
        backdropEl.style.opacity = String((1 - prog * 0.85).toFixed(3));
      }
      lastY = y;
      lastT = now;
    }, { passive: false });
    function finish() {
      if (!active) return;
      active = false;
      if (!decided || !isVert) return;
      var curY = dy;
      var staleMs = performance.now() - lastT;
      var vPxSec = staleMs > 90 ? 0 : Math.max(-2400, Math.min(3200, velY));
      var shouldClose = curY > 105 || (vPxSec > 680 && curY > 36);
      if (shouldClose) {
        var sheetH = Math.max(window.innerHeight || 800, sheet.getBoundingClientRect().height + 32);
        var durMs = vPxSec > 1200 ? 210 : 270;
        sheet.classList.remove('is-dragging');
        document.body.classList.remove('sheet-dragging');
        sheet.style.transition = 'transform ' + durMs + 'ms cubic-bezier(0.22, 1, 0.36, 1)';
        sheet.style.transform = 'translate3d(-50%, ' + sheetH.toFixed(1) + 'px, 0)';
        if (backdropEl) {
          backdropEl.style.transition = 'opacity ' + durMs + 'ms ease';
          backdropEl.style.opacity = '0';
        }
        var _closeTimer = setTimeout(function () {
          closeFn();
          sheet.style.transition = '';
          sheet.style.transform = '';
          if (backdropEl) {
            backdropEl.style.transition = '';
            backdropEl.style.opacity = '';
          }
          sheet._swipeCloseTimer = null;
        }, durMs + 16);
        sheet._swipeCloseTimer = _closeTimer;
      } else {
        cancelSpring = window.UiUiSpring.animate({
          from: curY,
          to: 0,
          velocity: vPxSec,
          spring: sheetSpring,
          onUpdate: function (val) {
            sheet.style.transform = 'translate3d(-50%, ' + val.toFixed(1) + 'px, 0)';
            if (backdropEl) {
              var prog = Math.max(0, Math.min(1, val / 360));
              backdropEl.style.opacity = String((1 - prog * 0.85).toFixed(3));
            }
          },
          onDone: function () {
            cancelSpring = null;
            sheet.classList.remove('is-dragging');
            document.body.classList.remove('sheet-dragging');
            sheet.style.transform = '';
            if (backdropEl) {
              backdropEl.style.transition = '';
              backdropEl.style.opacity = '';
            }
          }
        });
      }
    }
    sheet.addEventListener('touchend', finish, { passive: true });
    sheet.addEventListener('touchcancel', finish, { passive: true });
    return function cancelAll() {
      active = false; decided = false; isVert = false;
      if (sheet._swipeCloseTimer) { clearTimeout(sheet._swipeCloseTimer); sheet._swipeCloseTimer = null; }
      if (cancelSpring) { cancelSpring(); cancelSpring = null; }
      sheet.style.transition = '';
      sheet.classList.remove('is-dragging');
      document.body.classList.remove('sheet-dragging');
      sheet.style.transform = '';
      if (backdropEl) {
        backdropEl.style.transition = '';
        backdropEl.style.opacity = '';
      }
    };
  }

  _cancelPlayerSwipe = attachSheetSwipe(playerSheet, closePlayer, playerBackdrop);
  attachSheetSwipe(trackActionsSheet, closeSubSheets, subSheetBackdrop);
  attachSheetSwipe(queueSheet, closeSubSheets, subSheetBackdrop);
  attachSheetSwipe(editTrackSheet, closeSubSheets, subSheetBackdrop);
  attachSheetSwipe(eqSheet, closeSubSheets, subSheetBackdrop);
  attachSheetSwipe(lyricsSheet, closeSubSheets, subSheetBackdrop);
  
  /* Exact Lab Collapsible Mini-Player auto-collapse on scroll */
  var _colDock = document.getElementById('collapsedDock');
  var _tabDock = document.querySelector('.tabbar-dock');
  var _miniDock = document.getElementById('miniPlayerDock');
  var _colTabBtn = document.getElementById('colTabBtn');
  var _colMiniPill = document.getElementById('colMiniPill');
  var _colPlayBtn = document.getElementById('colPlayBtn');
  var _colSearchBtn = document.getElementById('colSearchBtn');
  _mpCollapsed = !!_mpCollapsed;
  var _lastScrollY = 0;

  var _dockDriveStops = [];
  var _dockDriveTimer = 0;
  function setMiniPlayerCollapsed(collapsed) {
    collapsed = !!collapsed;
    if (_mpCollapsed === collapsed) return;
    _mpCollapsed = collapsed;
    if (_miniDock) _miniDock.classList.toggle('is-hidden', collapsed || !_hasVisibleTrack());
    if (_tabDock) _tabDock.classList.toggle('is-hidden', collapsed);
    if (_colDock) {
      _colDock.classList.toggle('is-open', collapsed);
      _colDock.setAttribute('aria-hidden', collapsed ? 'false' : 'true');
    }
    try {
      clearTimeout(_dockDriveTimer);
      if (_dockDriveStops.length) {
        _dockDriveStops.forEach(function (fn) { try { fn(); } catch (e) {} });
        _dockDriveStops = [];
      }
      if (engine && typeof engine.drive === 'function') {
        [_miniDock, _tabDock, _colDock].forEach(function (el) {
          var _s = trackDrive(el, 450); if (_s) _dockDriveStops.push(_s);
        });
      }
      _dockDriveTimer = setTimeout(function () {
        _dockDriveStops.forEach(function (fn) { try { fn(); } catch (e) {} });
        _dockDriveStops = [];
        if (engine && engine.invalidate) engine.invalidate();
      }, 450);
    } catch (e) {}
  }
  function _hasVisibleTrack() {
    var tr = currentTrack();
    return !!tr;
  }

  var _mpScrollRaf = 0;
  window.addEventListener('scroll', function () {
    if (_mpScrollRaf) return;
    _mpScrollRaf = requestAnimationFrame(function () {
      _mpScrollRaf = 0;
      _onMpScrollTick();
    });
  }, { passive: true });
  function _onMpScrollTick() {
    var y = Math.max(0, window.scrollY || document.documentElement.scrollTop || 0);
    var dy = y - _lastScrollY;
    _lastScrollY = y;
    if (document.body.classList.contains('player-open') || document.body.classList.contains('settings-open')) return;
    if (!_hasVisibleTrack()) { if (_mpCollapsed) setMiniPlayerCollapsed(false); return; }
    if (y < 16) { setMiniPlayerCollapsed(false); return; }
    if (dy > 2 && y > 20) setMiniPlayerCollapsed(true);
    else if (dy < -3) setMiniPlayerCollapsed(false);
    }


  if (_colTabBtn) _colTabBtn.addEventListener('click', function () { setMiniPlayerCollapsed(false); });
  if (_colSearchBtn) _colSearchBtn.addEventListener('click', function () {
    setMiniPlayerCollapsed(false);
    showTab('search');
  });
  if (_colPlayBtn) _colPlayBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    togglePlay();
  });
  if (_colMiniPill) _colMiniPill.addEventListener('click', function (e) {
    if (e.target && e.target.closest && e.target.closest('.mp-btn')) return;
    openPlayer();
  });

  /* settingsSheet swipe attached below after settingsSheet is initialized */

  document.getElementById('psPlayBtn').addEventListener('click', function () {
    togglePlay();
    renderPlayerSheet();
  });
  document.getElementById('psNextBtn').addEventListener('click', function () {
    if (safeGetStorage('musica_v14_reset_speed') === '1') {
      speedIdx = 2; if (audioEl) audioEl.playbackRate = 1;
    }
    playNext();
    renderPlayerSheet();
  });
  document.getElementById('psPrevBtn').addEventListener('click', function () {
    if (!state.tracks.length) return;
    if (audioEl && audioEl.currentTime > 3) { audioEl.currentTime = 0; return; }
    var idx = state.tracks.findIndex(function (t) { return t.id === currentTrackId; });
    var prev = state.tracks[(idx - 1 + state.tracks.length) % state.tracks.length];
    if (safeGetStorage('musica_v14_reset_speed') === '1') {
      speedIdx = 2; if (audioEl) audioEl.playbackRate = 1;
    }
    playTrackById(prev.id);
    renderPlayerSheet();
  });
  psShuffleBtn.addEventListener('click', function () {
    isShuffle = !isShuffle;
    try { safeSetStorage('musica_v14_shuffle', isShuffle ? '1' : '0'); } catch (e) {}
    renderPlayerSheet();
    renderQueueSheet();
    showPlayerToast(isShuffle ? 'Перемешивание включено' : 'Перемешивание выключено');
  });
  psRepeatBtn.addEventListener('click', function () {
    repeatMode = repeatMode === 'off' ? 'all' : repeatMode === 'all' ? 'one' : 'off';
    try { safeSetStorage('musica_v14_repeat', repeatMode); } catch (e) {}
    if (audioEl) audioEl.loop = (repeatMode === 'one');
    renderPlayerSheet();
    renderQueueSheet();
    showPlayerToast(repeatMode === 'off' ? 'Повтор выключен' : repeatMode === 'all' ? 'Повтор списка' : 'Повтор трека');
  });
  psFavBtn.addEventListener('click', function () {
    var tr = currentTrack();
    if (!tr) return;
    tr.fav = !tr.fav;
    saveStore();
    renderAll();
    renderPlayerSheet();
    showPlayerToast(tr.fav ? 'Добавлено в любимые' : 'Убрано из любимых');
  });
  document.getElementById('psMoreBtn').addEventListener('click', function () { openActionsSheet(currentTrackId); });
  document.getElementById('psLyricsBtn').addEventListener('click', function () {
    lyricsEditOpen = false;
    renderLyricsSheet();
    openSubSheet(lyricsSheet);
  });
  psSpeedBtn.addEventListener('click', function () {
    var _curSpdNow = audioEl ? (audioEl.playbackRate || 1) : 1;
    var _eqS = document.getElementById('eqSpeedSelect');
    var _eqV = document.getElementById('eqSpeedVal');
    if (_eqS) _eqS.value = String(_curSpdNow);
    if (_eqV) _eqV.textContent = _curSpdNow + '×';
    document.querySelectorAll('#eqPresetList [data-eq]').forEach(function (row) {
      row.classList.toggle('is-active', row.dataset.eq === eqPreset);
    });
    openSubSheet(eqSheet);
  });
  psQueueBtn.addEventListener('click', openQueueSheet);

  // Actions sheet listeners
  document.getElementById('taCloseBtn').addEventListener('click', closeSubSheets);
  document.getElementById('taPlayNextBtn').addEventListener('click', function () {
    var idx = state.tracks.findIndex(function (x) { return x.id === editingTrackId; });
    var curIdx = state.tracks.findIndex(function (x) { return x.id === currentTrackId; });
    if (idx >= 0 && curIdx >= 0 && idx !== curIdx) {
      var moved = state.tracks.splice(idx, 1)[0];
      var insertAt = state.tracks.findIndex(function (x) { return x.id === currentTrackId; }) + 1;
      state.tracks.splice(insertAt, 0, moved);
      saveStore();
    }
    closeSubSheets();
    showPlayerToast('Будет играть следующим');
  });
  document.getElementById('taFavBtn').addEventListener('click', function () {
    var tr = _findTrackById(editingTrackId);
    if (!tr) return;
    tr.fav = !tr.fav;
    saveStore(); renderAll(); renderPlayerSheet();
    closeSubSheets();
    showPlayerToast(tr.fav ? 'Добавлено в любимые' : 'Убрано из любимых');
  });
  function _showSimilarForTrack(tid) {
    var tr = _findTrackById(tid);
    if (!tr) return;
    closeSubSheets();
    closeTrackContextMenu();
    closePlayer();
    showTab('search');
    var q = tr.category || tr.genre || tr.artist || tr.title || '';
    var sIdx = btns.findIndex(function (b) { return b.dataset.tab === 'search'; });
    if (sIdx >= 0 && typeof tabMotion !== 'undefined' && tabMotion) tabMotion.select(sIdx);
    if (tr.category || tr.genre) {
      openSearchSub('cat:' + (tr.category || tr.genre));
    } else if (tr.artist && tr.artist !== 'Неизвестен') {
      openSearchSub('artist:' + tr.artist);
    } else {
      var si = document.getElementById('searchInput');
      if (si) { si.value = q; renderSearchResults(); }
    }
  }
  document.getElementById('taSimilarBtn').addEventListener('click', function () {
    _showSimilarForTrack(editingTrackId);
  });
  function _applySpeedUi(val) {
    var found = playbackSpeeds.indexOf(val);
    if (found >= 0) speedIdx = found;
    if (audioEl) {
      audioEl.playbackRate = val;
      try { audioEl.defaultPlaybackRate = val; } catch (e) {}
    }
    var s2 = document.getElementById('eqSpeedSelect');
    var v2 = document.getElementById('eqSpeedVal');
    if (s2) s2.value = String(val);
    if (v2) v2.textContent = val + '×';
  }
  var _eqSpdSel = document.getElementById('eqSpeedSelect');
  if (_eqSpdSel) {
    _eqSpdSel.addEventListener('change', function (e) {
      var val = parseFloat(e.target.value) || 1;
      _applySpeedUi(val);
      showPlayerToast('Скорость: ' + val + '×');
    });
  }
  var _eqAbBtn = document.getElementById('eqAbBtn');
  if (_eqAbBtn) {
    _eqAbBtn.addEventListener('click', function () {
      var cur = audioEl ? (audioEl.currentTime || 0) : 0;
      if (abStart === null) {
        abStart = cur; abEnd = null;
        showPlayerToast('Точка A: ' + fmtTime(abStart));
      } else if (abEnd === null) {
        if (cur <= abStart + 1) {
          abEnd = Math.min(audioEl && audioEl.duration ? audioEl.duration : abStart + 10, abStart + 10);
        } else {
          abEnd = cur;
        }
        showPlayerToast('Повтор A–B: ' + fmtTime(abStart) + ' – ' + fmtTime(abEnd));
      } else {
        abStart = null; abEnd = null;
        showPlayerToast('Повтор A–B выключен');
      }
      updateAbLabel();
    });
  }
  var _eqSlpSel = document.getElementById('eqSleepSelect');
  if (_eqSlpSel) {
    _eqSlpSel.addEventListener('change', function (e) {
      var slpMap = { off: 'Выкл', '15': '15 мин', '30': '30 мин', '45': '45 мин', '60': '60 мин', end: 'В конце трека' };
      var slpValEl = document.getElementById('eqSleepVal');
      if (slpValEl) slpValEl.textContent = slpMap[e.target.value] || 'Выкл';
      setSleepTimer(e.target.value);
    });
  }
  document.getElementById('taEditBtn').addEventListener('click', function () {
    openEditSheet(editingTrackId);
  });

  function _guessAudioExt(mime, origName) {
    if (origName && /\.[a-z0-9]{2,5}$/i.test(origName)) {
      return origName.match(/(\.[a-z0-9]{2,5})$/i)[1].toLowerCase();
    }
    var map = {
      'audio/mpeg': '.mp3',
      'audio/mp3': '.mp3',
      'audio/mp4': '.m4a',
      'audio/x-m4a': '.m4a',
      'audio/aac': '.aac',
      'audio/wav': '.wav',
      'audio/x-wav': '.wav',
      'audio/flac': '.flac',
      'audio/ogg': '.ogg',
      'audio/opus': '.opus'
    };
    return map[String(mime || '').toLowerCase()] || '.mp3';
  }
  function _sanitizeFileName(name) {
    return String(name || 'track')
      .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'track';
  }
  function _downloadBlobFile(blob, fileName) {
    try {
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () {
        if (a.parentNode) a.parentNode.removeChild(a);
        URL.revokeObjectURL(url);
      }, 1500);
      if (typeof toast === 'function') toast('Файл скачивается…');
    } catch (e) {
      if (typeof toast === 'function') toast('Не удалось скачать файл');
    }
  }
  function shareTrackFile(trackId, usePlayerToast) {
    var notify = (usePlayerToast && typeof showPlayerToast === 'function') ? showPlayerToast : toast;
    var tr = _findTrackById(trackId);
    if (!tr) { notify('Трек не найден'); return; }
    var label = (tr.artist ? tr.artist + ' — ' : '') + (tr.title || 'Трек');
    var fallbackText = function () {
      if (navigator.share) {
        navigator.share({ title: tr.title || 'Трек', text: label }).catch(function () {});
      } else if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(label).then(function () { notify('Скопировано'); }).catch(function () { notify(label); });
      } else {
        notify(label);
      }
    };
    idbGetRecord('audio', tr.id).then(function (rec) {
      var blob = null;
      var mime = 'audio/mpeg';
      if (rec) {
        mime = rec.mime || (rec.blob && rec.blob.type) || 'audio/mpeg';
        if (rec.buffer) blob = new Blob([rec.buffer], { type: mime });
        else if (rec.blob) blob = rec.blob;
      }
      if (!blob) {
        fallbackText();
        return;
      }
      var ext = _guessAudioExt(mime, tr.fileName || tr.name || '');
      var baseName = _sanitizeFileName(label);
      var fileName = baseName.toLowerCase().endsWith(ext) ? baseName : (baseName + ext);
      var file = null;
      try {
        file = new File([blob], fileName, { type: mime });
      } catch (e) {
        file = null;
      }
      if (file && navigator.canShare && navigator.canShare({ files: [file] }) && navigator.share) {
        navigator.share({ files: [file], title: tr.title || fileName, text: label }).catch(function (err) {
          if (err && err.name === 'AbortError') return;
          _downloadBlobFile(blob, fileName);
        });
      } else {
        _downloadBlobFile(blob, fileName);
      }
    }).catch(function () {
      fallbackText();
    });
  }

  var _taShareBtn = document.getElementById('taShareBtn');
  if (_taShareBtn) {
    _taShareBtn.addEventListener('click', function () {
      var id = editingTrackId;
      closeSubSheets();
      shareTrackFile(id, true);
    });
  }
  document.getElementById('taDeleteBtn').addEventListener('click', function () {
    var id = editingTrackId;
    state.tracks = state.tracks.filter(function (x) { return x.id !== id; });
    try { if (blobUrls[id]) { URL.revokeObjectURL(blobUrls[id]); delete blobUrls[id]; } } catch (e) {}
    idbDelRecord('audio', id);
    idbDelRecord('covers', id);
    if (currentTrackId === id) {
      currentTrackId = state.tracks[0] ? state.tracks[0].id : null;
      if (!currentTrackId && audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); isPlaying = false; }
    }
    saveStore(); renderAll(); renderMpState(); renderPlayerSheet();
    closeSubSheets();
    showPlayerToast('Трек удалён');
  });

  // Queue sheet listeners
  document.getElementById('qCloseBtn').addEventListener('click', closeSubSheets);
  document.getElementById('qShuffleBtn').addEventListener('click', function () {
    isShuffle = !isShuffle;
    try { safeSetStorage('musica_v14_shuffle', isShuffle ? '1' : '0'); } catch (e) {}
    renderPlayerSheet(); renderQueueSheet();
    showPlayerToast(isShuffle ? 'Перемешивание включено' : 'Перемешивание выключено');
  });
  document.getElementById('qRepeatBtn').addEventListener('click', function () {
    repeatMode = repeatMode === 'off' ? 'all' : repeatMode === 'all' ? 'one' : 'off';
    try { safeSetStorage('musica_v14_repeat', repeatMode); } catch (e) {}
    if (audioEl) audioEl.loop = (repeatMode === 'one');
    renderPlayerSheet(); renderQueueSheet();
  });

  // Edit sheet listeners + Canvas downscale for cover image
  document.getElementById('edCancelBtn').addEventListener('click', closeSubSheets);
  document.getElementById('edSaveBtn').addEventListener('click', saveEditSheet);
  document.getElementById('edPickCoverBtn').addEventListener('click', function () {
    if (hiddenCoverPicker) { hiddenCoverPicker.value = ''; hiddenCoverPicker.click(); }
  });
  document.getElementById('edRemoveCoverBtn').addEventListener('click', function () {
    editingCoverDraft = null;
    renderEditCoverPreview(null);
  });
  document.getElementById('edImportLrcBtn').addEventListener('click', function () {
    if (hiddenLrcPicker) { hiddenLrcPicker.value = ''; hiddenLrcPicker.click(); }
  });
  document.getElementById('eqCloseBtn').addEventListener('click', closeSubSheets);
  document.getElementById('lyrCloseBtn').addEventListener('click', closeSubSheets);
  document.getElementById('lyrTimingBtn').addEventListener('click', function () {
    var tr = currentTrack();
    if (!tr) return;
    var raw = (tr.lyrics || '').split(/\r?\n/);
    var cur = audioEl ? (audioEl.currentTime || 0) : 0;
    var stamp = '[' + String(Math.floor(cur / 60)).padStart(2, '0') + ':' + String(Math.floor(cur % 60)).padStart(2, '0') + '.' + String(Math.floor((cur % 1) * 100)).padStart(2, '0') + '] ';
    var stamped = false;
    for (var i = 0; i < raw.length; i++) {
      if (raw[i].trim() && !/^\[\d{1,2}:\d{2}/.test(raw[i].trim())) {
        raw[i] = stamp + raw[i].trim();
        stamped = true;
        break;
      }
    }
    if (!stamped) raw.push(stamp + '♪');
    tr.lyrics = raw.join('\n');
    saveStore();
    lyricsEditOpen = false;
    renderLyricsSheet();
    showPlayerToast('Метка ' + fmtTime(cur));
  });
  document.querySelectorAll('#eqPresetList [data-eq]').forEach(function (row) {
    row.addEventListener('click', function () { applyEqPreset(row.dataset.eq); });
  });
  if (hiddenLrcPicker) {
    hiddenLrcPicker.addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var tr = _findTrackById(editingTrackId || currentTrackId);
      if (!tr) return;
      var r = new FileReader();
      r.onload = function (ev) {
        tr.lyrics = String(ev.target.result || '').trim();
        saveStore();
        lyricsEditOpen = false;
        if (lyricsSheet.classList.contains('open')) renderLyricsSheet();
        showPlayerToast('.lrc импортирован');
      };
      r.readAsText(file, 'utf-8');
    });
  }
  if (hiddenCoverPicker) {
    hiddenCoverPicker.addEventListener('change', function (e) {
      var file = e.target.files && e.target.files[0];
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function (ev) {
        var img = new Image();
        img.onload = function () {
          var maxSide = 600;
          var w = img.width, h = img.height;
          if (w > maxSide || h > maxSide) {
            if (w > h) { h = Math.round(h * maxSide / w); w = maxSide; }
            else { w = Math.round(w * maxSide / h); h = maxSide; }
          }
          var cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          cv.getContext('2d').drawImage(img, 0, 0, w, h);
          editingCoverDraft = cv.toDataURL('image/jpeg', 0.82);
          renderEditCoverPreview(editingCoverDraft);
        };
        img.src = ev.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  var psSeekZone = document.getElementById('psSeekZone');
  var psTimes = document.getElementById('psTimes');
  var _seekPtrId = null;
  function setScrubbing(on) {
    seeking = !!on;
    if (psSeekZone) psSeekZone.classList.toggle('is-scrubbing', !!on);
    if (psTimes) psTimes.classList.toggle('is-scrubbing', !!on);
  }
  function seekFromClientX(clientX) {
    var rect = psSeek.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    var ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    psSeek.value = Math.round(ratio * 1000);
    updateSeekVisual();
    if (audioEl && audioEl.duration) {
      var targetTime = ratio * audioEl.duration;
      audioEl.currentTime = targetTime;
      psElapsed.textContent = fmtTime(targetTime);
      psRemain.textContent = '-' + fmtTime(audioEl.duration - targetTime);
    }
  }
  if (psSeekZone) {
    psSeekZone.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      _seekPtrId = e.pointerId;
      e.preventDefault();
      e.stopPropagation();
      try { psSeekZone.setPointerCapture(e.pointerId); } catch (err) {}
      setScrubbing(true);
      seekFromClientX(e.clientX);
    });
    psSeekZone.addEventListener('pointermove', function (e) {
      if (_seekPtrId !== e.pointerId) return;
      e.preventDefault();
      e.stopPropagation();
      seekFromClientX(e.clientX);
    });
    ['pointerup', 'pointercancel'].forEach(function (ev) {
      psSeekZone.addEventListener(ev, function (e) {
        if (_seekPtrId !== e.pointerId) return;
        _seekPtrId = null;
        try { psSeekZone.releasePointerCapture(e.pointerId); } catch (err) {}
        setScrubbing(false);
      });
    });
  }
  window.addEventListener('pointerup', function () {
    if (seeking) { _seekPtrId = null; setScrubbing(false); }
  });
  window.addEventListener('blur', function () {
    if (seeking) { _seekPtrId = null; setScrubbing(false); }
  });
  psSeek.addEventListener('input', function () {
    updateSeekVisual();
    if (audioEl && audioEl.duration) {
      audioEl.currentTime = (psSeek.value / 1000) * audioEl.duration;
      psElapsed.textContent = fmtTime(audioEl.currentTime);
      psRemain.textContent = '-' + fmtTime(audioEl.duration - audioEl.currentTime);
    }
  });
  if (audioEl) {
    audioEl.addEventListener('timeupdate', function () {
      if (abStart !== null && abEnd !== null && audioEl.currentTime >= abEnd) {
        audioEl.currentTime = abStart;
      }
      if (seeking || !audioEl.duration) return;
      psSeek.value = Math.round((audioEl.currentTime / audioEl.duration) * 1000);
      updateSeekVisual();
      psElapsed.textContent = fmtTime(audioEl.currentTime);
      psRemain.textContent = '-' + fmtTime(audioEl.duration - audioEl.currentTime);
      if (crossfadeEnabled && audioEl.duration > 6 && sleepMode !== 'end' && repeatMode !== 'one') {
        var rem = audioEl.duration - audioEl.currentTime;
        var tCur = audioEl.currentTime;
        var cfSec = crossfadeSec;
        var targetGain = 1;
        if (rem < cfSec && rem > 0) targetGain = Math.max(0.02, rem / cfSec);
        else if (tCur < 1.2) targetGain = Math.min(1, Math.max(0.08, tCur / 1.2));
        if (_masterGain && _audioCtx) {
          _masterGain.gain.setTargetAtTime(targetGain, _audioCtx.currentTime, 0.06);
        }
      } else if (_masterGain && _audioCtx && _masterGain.gain.value < 0.99) {
        _masterGain.gain.setTargetAtTime(1, _audioCtx.currentTime, 0.06);
      }
      if (lyricsSheet && lyricsSheet.classList.contains('open') && !lyricsEditOpen) {
        var nodes = lyricsSheet.querySelectorAll('.lyr-line');
        var active = -1;
        nodes.forEach(function (el, idx) {
          var tv = parseFloat(el.dataset.ltime);
          if (!isNaN(tv) && tv <= audioEl.currentTime) active = idx;
        });
        nodes.forEach(function (el, idx) { el.classList.toggle('active', idx === active); });
      }
    });
    audioEl.addEventListener('play', function () {
      if (crossfadeEnabled) ensureWebAudioEq();
      if (_masterGain && _audioCtx && crossfadeEnabled) {
        _masterGain.gain.setValueAtTime(0.08, _audioCtx.currentTime);
        _masterGain.gain.linearRampToValueAtTime(1, _audioCtx.currentTime + 1.2);
      } else if (_masterGain && _audioCtx) {
        _masterGain.gain.setValueAtTime(1, _audioCtx.currentTime);
      }
    });
    audioEl.addEventListener('ended', function () {
      if (sleepMode === 'end') {
        sleepMode = 'off';
        isPlaying = false;
        renderMpState(); renderPlayerSheet();
        showPlayerToast('Таймер сна: конец трека');
        return;
      }
      playNext(true);
      renderPlayerSheet();
    });
    audioEl.addEventListener('error', function () {
      if (!audioEl.getAttribute('src')) return;
      isPlaying = false;
      try { renderMpState(); renderPlayerSheet(); } catch (e) {}
      showPlayerToast('Не удалось воспроизвести трек');
    });
  }

  function _normMetaKey(s) {
    return String(s || '').trim().replace(/\s+/g, ' ').toLowerCase().replace(/ё/g, 'е');
  }
  function _getTrackTimestamp(t, idx) {
    if (t && typeof t.addedAt === 'number' && t.addedAt > 0) return t.addedAt;
    var m = String((t && t.id) || '').match(/t_(\d+)/);
    if (m) return parseInt(m[1], 10) || (idx || 0);
    return idx || 0;
  }
  function _sortByAddedDesc(arr) {
    return (arr || []).map(function (t, i) { return { t: t, ts: _getTrackTimestamp(t, i), i: i }; })
      .sort(function (a, b) { return (b.ts - a.ts) || (b.i - a.i); })
      .map(function (x) { return x.t; });
  }
  async function _computeSha256Hex(ab) {
    try {
      if (!ab || !window.crypto || !window.crypto.subtle) return '';
      var digest = await window.crypto.subtle.digest('SHA-256', ab);
      var bytes = new Uint8Array(digest);
      var hex = '';
      for (var i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
      return hex;
    } catch (_) { return ''; }
  }
  function _getPlaylistTimestamp(pl, idx) {
    if (pl && typeof pl.createdAt === 'number' && pl.createdAt > 0) return pl.createdAt;
    var n = parseInt(String((pl && pl.id) || '').replace(/\D/g, ''), 10);
    return n || (idx || 0);
  }
  function getUnifiedCategories() {
    if (_libCacheValid() && _libCache.categories) return _libCache.categories;
    var map = Object.create(null);
    var seenSets = Object.create(null);
    var add = function (raw, trackObj) {
      var display = String(raw || '').trim().replace(/\s+/g, ' ');
      if (!display) return;
      var k = _normMetaKey(display);
      if (!map[k]) {
        map[k] = { key: k, name: display, count: 0, tracks: [] };
        seenSets[k] = typeof Set === 'function' ? new Set() : null;
      }
      if (trackObj) {
        var s = seenSets[k];
        if (s) {
          if (!s.has(trackObj)) {
            s.add(trackObj);
            map[k].tracks.push(trackObj);
            map[k].count = map[k].tracks.length;
          }
        } else if (map[k].tracks.indexOf(trackObj) === -1) {
          map[k].tracks.push(trackObj);
          map[k].count = map[k].tracks.length;
        }
      }
    };
    var tracks = state.tracks;
    for (var i = 0; i < tracks.length; i++) {
      var t = tracks[i];
      if (t.category) add(t.category, t);
      if (t.genre) add(t.genre, t);
    }
    if (Array.isArray(state.customCategories)) {
      for (var j = 0; j < state.customCategories.length; j++) add(state.customCategories[j], null);
    }
    var keys = Object.keys(map);
    var out = new Array(keys.length);
    for (var q = 0; q < keys.length; q++) out[q] = map[keys[q]];
    out.sort(function (a, b) { return b.count - a.count || _ruCollator.compare(a.name, b.name); });
    _markLibCacheBase();
    _libCache.categories = out;
    return out;
  }
  function getNormalizedArtists(sourceTracks) {
    var useCache = !sourceTracks;
    if (useCache && _libCacheValid() && _libCache.artists) return _libCache.artists;
    var map = Object.create(null);
    var list = sourceTracks || state.tracks;
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      var display = String(t.artist || '').trim().replace(/\s+/g, ' ') || 'Неизвестен';
      var k = _normMetaKey(display);
      var entry = map[k];
      if (!entry) {
        entry = { key: k, name: display, tracks: [], albums: Object.create(null), cover: '' };
        map[k] = entry;
      }
      entry.tracks.push(t);
      if (!entry.cover && t.cover) entry.cover = t.cover;
      var alb = String(t.album || '').trim().replace(/\s+/g, ' ');
      if (alb) entry.albums[_normMetaKey(alb)] = alb;
    }
    var keys = Object.keys(map);
    var out = new Array(keys.length);
    for (var q = 0; q < keys.length; q++) out[q] = map[keys[q]];
    if (useCache) {
      _markLibCacheBase();
      _libCache.artists = out;
    }
    return out;
  }
  function getNormalizedAlbums(sourceTracks) {
    var useCache = !sourceTracks;
    if (useCache && _libCacheValid() && _libCache.albums) return _libCache.albums;
    var map = Object.create(null);
    var list = sourceTracks || state.tracks;
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      var alb = String(t.album || '').trim().replace(/\s+/g, ' ');
      if (!alb) continue;
      var k = _normMetaKey(alb);
      var entry = map[k];
      if (!entry) {
        entry = { key: k, name: alb, artist: String(t.artist || '').trim() || 'Неизвестен', year: t.year || '', cover: '', tracks: [] };
        map[k] = entry;
      }
      entry.tracks.push(t);
      if (!entry.cover && t.cover) entry.cover = t.cover;
      if (!entry.year && t.year) entry.year = t.year;
    }
    var keys = Object.keys(map);
    var out = new Array(keys.length);
    for (var q = 0; q < keys.length; q++) out[q] = map[keys[q]];
    if (useCache) {
      _markLibCacheBase();
      _libCache.albums = out;
    }
    return out;
  }
  function computeCounts() {
    if (_libCacheValid() && _libCache.counts) return _libCache.counts;
    var artists = getNormalizedArtists();
    var albums = getNormalizedAlbums();
    var cats = getUnifiedCategories();
    var favCount = 0;
    for (var i = 0; i < state.tracks.length; i++) {
      if (state.tracks[i].fav) favCount++;
    }
    var res = {
      playlists: state.playlists.length,
      artists: artists.length,
      albums: albums.length,
      favorites: favCount,
      categories: cats.length,
      all: state.tracks.length
    };
    _markLibCacheBase();
    _libCache.counts = res;
    return res;
  }

  function renderAll() {
    var c = computeCounts();
    function setCnt(id, n) {
      var el = document.getElementById(id);
      if (el) el.textContent = n > 0 ? String(n) : '';
    }
    setCnt('cntPlaylists', c.playlists);
    setCnt('cntArtists', c.artists);
    setCnt('cntAlbums', c.albums);
    setCnt('cntFavorites', c.favorites);
    setCnt('cntCategories', c.categories);
    setCnt('cntAll', c.all);
    var _cntRec = 0, _cntTop = 0, _noCov = 0, _noLyr = 0, _noArt = 0, _noAlb = 0;
    for (var _ci = 0; _ci < state.tracks.length; _ci++) {
      var _ct = state.tracks[_ci];
      if (_ct.lastPlayed) _cntRec++;
      if ((_ct.plays || 0) > 0) _cntTop++;
      if (!_ct.cover) _noCov++;
      if (!_ct.lyrics || !String(_ct.lyrics).trim()) _noLyr++;
      var _ta = String(_ct.artist || '').trim();
      if (!_ta || _normMetaKey(_ta) === 'неизвестен' || _normMetaKey(_ta) === 'unknown artist') _noArt++;
      if (!String(_ct.album || '').trim()) _noAlb++;
    }
    setCnt('sCntRecent', _cntRec);
    setCnt('sCntFav', c.favorites);
    setCnt('sCntAdded', c.all);
    setCnt('sCntTop', _cntTop);
    setCnt('sCntOld', c.all);
    var _elNC = document.getElementById('sCntNoCover');
    var _elNL = document.getElementById('sCntNoLyrics');
    var _elNA = document.getElementById('sCntNoArtist');
    var _elNAl = document.getElementById('sCntNoAlbum');
    if (_elNC) _elNC.textContent = String(_noCov);
    if (_elNL) _elNL.textContent = String(_noLyr);
    if (_elNA) _elNA.textContent = String(_noArt);
    if (_elNAl) _elNAl.textContent = String(_noAlb);
    if (typeof renderDynamicSearchCategories === 'function') renderDynamicSearchCategories();

    // Home
    var homeEl = document.getElementById('homeContent');
    if (!state.tracks.length) {
      homeEl.innerHTML =
        '<div class="empty-card">' +
          '<strong>Медиатека пока пуста</strong>' +
          'Выбери аудиофайлы с устройства — они появятся здесь, в Медиатеке и в Поиске.' +
          '<div><button type="button" class="empty-cta" id="homeAddBtn">Добавить треки</button></div>' +
        '</div>';
      var b = document.getElementById('homeAddBtn');
      if (b) b.addEventListener('click', openAddMusicSheet);
    } else {
      var homeFilter = window._homeFilter || 'all';
      if (homeFilter !== 'all' && homeFilter !== 'fav' && homeFilter !== 'top') homeFilter = 'all';

      var byPlayedDesc = function (a, b) {
        return (b.lastPlayed || 0) - (a.lastPlayed || 0) || (b.plays || 0) - (a.plays || 0);
      };
      var byPlaysDesc = function (a, b) {
        return (b.plays || 0) - (a.plays || 0) || (b.lastPlayed || 0) - (a.lastPlayed || 0);
      };
      var takeUnique = function (arr, used, limit) {
        var out = [];
        for (var idx = 0; idx < arr.length && out.length < limit; idx++) {
          var item = arr[idx];
          if (!item || used[item.id]) continue;
          used[item.id] = 1;
          out.push(item);
        }
        return out;
      };

      var basePool = homeFilter === 'fav'
        ? state.tracks.filter(function (t) { return !!t.fav; })
        : state.tracks.slice();
      if (homeFilter === 'fav' && !basePool.length) basePool = state.tracks.slice();

      var usedIds = {};
      var heroList = [];
      var shelfTitle = 'Часто слушаете';
      var shelfPool = [];
      var listTitle = 'Недавно добавлено';
      var listPool = [];
      var extraTitle = '';
      var extraPool = [];
      var kickerText = 'Недавно слушали';
      var showPlaysMeta = false;

      if (homeFilter === 'top') {
        var topSorted = basePool.slice().sort(byPlaysDesc);
        kickerText = 'Топ';
        showPlaysMeta = true;
        heroList = takeUnique(topSorted, usedIds, 5);
        shelfTitle = 'Лидеры прослушиваний';
        shelfPool = takeUnique(topSorted, usedIds, 10);
        listTitle = 'Дальше в рейтинге';
        listPool = takeUnique(topSorted, usedIds, 8);
      } else if (homeFilter === 'fav') {
        var hasFavs = state.tracks.some(function (t) { return !!t.fav; });
        var favRecent = basePool.slice().sort(byPlayedDesc);
        var favTop = basePool.slice().sort(byPlaysDesc);
        var favOld = basePool.slice();
        kickerText = hasFavs ? 'Избранное' : 'Рекомендуем';
        heroList = takeUnique(favRecent, usedIds, 5);
        shelfTitle = hasFavs ? 'Любимые хиты' : 'Для старта';
        shelfPool = takeUnique(favTop, usedIds, 10);
        listTitle = hasFavs ? 'Давно не включали' : 'Остальные треки';
        listPool = takeUnique(favOld, usedIds, 6);
      } else {
        var recentlyPlayed = basePool.filter(function (t) { return (t.lastPlayed || 0) > 0; }).sort(byPlayedDesc);
        var newestAdded = _sortByAddedDesc(basePool);
        var mostPlayed = basePool.slice().sort(byPlaysDesc);
        var forgotten = basePool.filter(function (t) { return (t.plays || 0) === 0; });

        heroList = takeUnique(recentlyPlayed.length ? recentlyPlayed : newestAdded, usedIds, 5);
        kickerText = recentlyPlayed.length ? 'Недавно слушали' : 'Недавно добавлено';

        shelfTitle = 'Часто слушаете';
        shelfPool = takeUnique(mostPlayed, usedIds, 10);

        listTitle = 'Недавно добавлено';
        listPool = takeUnique(newestAdded, usedIds, 6);

        extraTitle = 'Забытые треки';
        extraPool = takeUnique(forgotten.length ? forgotten : basePool, usedIds, 6);
      }

      var discSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5.5"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/></svg>';
      var playSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="8.6,5.8 8.6,18.2 18.6,12" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
      var shuffleSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>';
      var moreSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5.5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="18.5" cy="12" r="1.7"/></svg>';

      var renderRowList = function (title, items, showPlays) {
        if (!items || !items.length) return '';
        return '<div class="home-sec-head"><h2>' + escapeHtml(title) + '</h2></div>' +
          '<div class="home-grp-list">' +
            items.map(function (t) {
              var rowCov = t.cover ? '<img src="' + safeImgSrc(t.cover) + '" alt="" loading="lazy" decoding="async">' : discSvg;
              var metaSub = escapeHtml(t.artist) + (showPlays && t.plays ? ' · ' + t.plays + ' просл.' : '');
              return '<div class="home-grp-row" data-play-id="' + t.id + '">' +
                '<div class="home-grp-art">' + rowCov + '</div>' +
                '<div class="home-grp-meta">' +
                  '<div class="home-grp-title">' + escapeHtml(t.title) + '</div>' +
                  '<div class="home-grp-artist">' + metaSub + '</div>' +
                '</div>' +
                (t.fav ? '<button type="button" class="home-fav-badge" data-toggle-fav="' + t.id + '" aria-label="Убрать из избранного"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 20.6l-1.45-1.32C5.4 14.66 2 11.58 2 7.8 2 4.72 4.42 2.3 7.5 2.3c1.74 0 3.41.81 4.5 2.09A5.99 5.99 0 0116.5 2.3C19.58 2.3 22 4.72 22 7.8c0 3.78-3.4 6.86-8.55 11.49L12 20.6z"/></svg></button>' : '') +
                '<button type="button" class="home-n-more" data-fav-id="' + t.id + '" aria-label="Ещё">' + moreSvg + '</button>' +
              '</div>';
            }).join('') +
          '</div>';
      };

      var chipsHtml =
        '<div class="home-top-bar">' +
          '<div class="home-seg-row">' +
            '<button type="button" class="home-chip-v2' + (homeFilter === 'all' ? ' active' : '') + '" data-hf="all">Всё</button>' +
            '<button type="button" class="home-chip-v2' + (homeFilter === 'fav' ? ' active' : '') + '" data-hf="fav">Избранное</button>' +
            '<button type="button" class="home-chip-v2' + (homeFilter === 'top' ? ' active' : '') + '" data-hf="top">Топ</button>' +
          '</div>' +
          '<button type="button" class="home-mix-btn-v2" id="homeMixBtn">' + shuffleSvg + '<span>Микс</span></button>' +
        '</div>';

      var heroHtml =
        '<div class="home-ed-carousel">' +
          heroList.map(function (t) {
            var art = t.cover
              ? '<img class="home-ed-art" src="' + safeImgSrc(t.cover) + '" alt="" loading="lazy" decoding="async">'
              : '<div class="home-ed-fallback">' + discSvg + '</div>';
            var subMeta = escapeHtml(t.artist) + (showPlaysMeta && t.plays ? ' · ' + t.plays + ' просл.' : '');
            return '<div class="home-ed-card" data-play-id="' + t.id + '">' +
              art +
              '<div class="home-ed-scrim"></div>' +
              '<div class="home-ed-footer">' +
                '<div class="home-ed-meta">' +
                  '<div class="home-ed-kicker">' + kickerText + '</div>' +
                  '<div class="home-ed-title">' + escapeHtml(t.title) + '</div>' +
                  '<div class="home-ed-artist">' + subMeta + '</div>' +
                '</div>' +
                '<button type="button" class="home-ed-play" data-play-id="' + t.id + '" aria-label="Слушать">' + playSvg + '</button>' +
              '</div>' +
            '</div>';
          }).join('') +
        '</div>';

      var shelfHtml = shelfPool.length ? (
        '<div class="home-sec-head"><h2>' + escapeHtml(shelfTitle) + '</h2><button type="button" class="home-all-btn" id="homeAllBtn">Все</button></div>' +
        '<div class="home-shelf">' +
          shelfPool.map(function (t) {
            var sqArt = t.cover
              ? '<img src="' + safeImgSrc(t.cover) + '" alt="" loading="lazy" decoding="async">'
              : discSvg;
            var sqSub = escapeHtml(t.artist) + (showPlaysMeta && t.plays ? ' · ' + t.plays : '');
            return '<div class="home-sq-card" data-play-id="' + t.id + '">' +
              '<div class="home-sq-art">' + sqArt + '</div>' +
              '<div class="home-sq-title">' + escapeHtml(t.title) + '</div>' +
              '<div class="home-sq-artist">' + sqSub + '</div>' +
            '</div>';
          }).join('') +
        '</div>'
      ) : '';

      var listHtml = renderRowList(listTitle, listPool, showPlaysMeta);
      var extraHtml = renderRowList(extraTitle, extraPool, false);

      homeEl.innerHTML = chipsHtml + heroHtml + shelfHtml + listHtml + extraHtml;

      homeEl.querySelectorAll('.home-chip-v2').forEach(function (ch) {
        ch.addEventListener('click', function () {
          window._homeFilter = ch.dataset.hf;
          renderAll();
        });
      });
      var mixBtn = document.getElementById('homeMixBtn');
      if (mixBtn) mixBtn.addEventListener('click', function () {
        isShuffle = true;
        var pool = basePool.length ? basePool : state.tracks;
        var rnd = pool[Math.floor(Math.random() * pool.length)];
        if (rnd) playTrackById(rnd.id);
      });
      var allBtn = document.getElementById('homeAllBtn');
      if (allBtn) allBtn.addEventListener('click', function () {
        showTab('library');
        var libIdx = btns.findIndex(function (b) { return b.dataset.tab === 'library'; });
        if (libIdx >= 0) tabMotion.select(libIdx);
        openLibSub('all');
      });
      homeEl.querySelectorAll('[data-play-id]').forEach(function (el) {
        el.addEventListener('click', function (e) {
          if (e.target.closest('[data-fav-id], [data-toggle-fav]')) return;
          playTrackById(el.dataset.playId);
        });
      });
      homeEl.querySelectorAll('[data-toggle-fav]').forEach(function (el) {
        el.addEventListener('click', function (e) {
          e.stopPropagation();
          var tr = _findTrackById(el.dataset.toggleFav);
          if (tr) {
            tr.fav = !tr.fav;
            saveStore();
            renderAll();
            renderPlayerSheet();
            toast(tr.fav ? 'Добавлено в любимые' : 'Убрано из любимых');
          }
        });
      });
      homeEl.querySelectorAll('[data-fav-id]').forEach(function (el) {
        el.addEventListener('click', function (e) {
          e.stopPropagation();
          var tr = _findTrackById(el.dataset.favId);
          if (tr) {
            tr.fav = !tr.fav;
            saveStore();
            renderAll();
            toast(tr.fav ? 'Добавлено в любимые' : 'Убрано из любимых');
          }
        });
      });
      var heroTrack = document.getElementById('homeHeroTrack');
      var dots = homeEl.querySelectorAll('#homeHeroDots .home-dot');
      if (heroTrack && dots.length > 1) {
        var _heroRaf = 0;
        var _heroCardW = heroTrack.firstElementChild ? heroTrack.firstElementChild.offsetWidth + 12 : 1;
        heroTrack.addEventListener('scroll', function () {
          if (_heroRaf) return;
          _heroRaf = requestAnimationFrame(function () {
            _heroRaf = 0;
            var cardW = _heroCardW > 1 ? _heroCardW : (heroTrack.firstElementChild ? heroTrack.firstElementChild.offsetWidth + 12 : 1);
            var idx = Math.max(0, Math.min(dots.length - 1, Math.round(heroTrack.scrollLeft / cardW)));
            dots.forEach(function (d, i) { d.classList.toggle('active', i === idx); });
          });
        }, { passive: true });
      }
    }

    // Library recent
    var recentWrap = document.getElementById('libRecentWrap');
    if (state.tracks.length) {
      var _recentItems = _sortByAddedDesc(state.tracks).slice(0, 4);
      var _disc = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5.5"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/></svg>';
      recentWrap.innerHTML =
        '<div class="home-section-title" style="margin-top:22px;margin-bottom:12px">Недавно добавлено</div>' +
        '<div class="lib-recent-grid">' +
          _recentItems.map(function (t) {
            var cov = t.cover ? '<img src="' + safeImgSrc(t.cover) + '" alt="" loading="lazy" decoding="async">' : _disc;
            return '<div class="lib-recent-card" data-play-id="' + t.id + '">' +
              '<div class="lib-recent-art">' + cov + '</div>' +
              '<div class="lib-recent-title">' + escapeHtml(t.title) + '</div>' +
              '<div class="lib-recent-artist">' + escapeHtml(t.artist) + '</div>' +
            '</div>';
          }).join('') +
        '</div>';
      recentWrap.querySelectorAll('[data-play-id]').forEach(function (el) {
        el.addEventListener('click', function () { playTrackById(el.dataset.playId); });
      });
    } else {
      recentWrap.innerHTML = '';
    }

    if (activeLibSection) renderLibSub(activeLibSection);
    if (activeSearchSub) renderSearchSub(activeSearchSub);
    renderSearchResults();
    renderMpState();
    _scheduleVisibleCoverHydration();
  }

  var libTitles = {
    playlists: 'Плейлисты',
    artists: 'Исполнители',
    albums: 'Альбомы',
    favorites: 'Избранное',
    categories: 'Категории',
    all: 'Все треки'
  };

  function openLibSub(key) {
    activeLibSection = key;
    window._currentOpenArtist = null;
    window._currentOpenAlbum = null;
    window._currentOpenCategory = null;
    window._currentOpenPlId = null;
    window._libNavStack = [];
    if (key === 'playlists' && (libFilterMode === 'fav' || libFilterMode === 'downloaded')) libFilterMode = 'all';
    if (key !== 'playlists' && (libFilterMode === 'nonempty' || libFilterMode === 'empty')) libFilterMode = 'all';
    if (navHeader) { navHeader.classList.toggle('lib-no-add', key !== 'playlists'); if (key !== 'playlists') navHeader.classList.remove('in-open-playlist'); } if (engine && engine.invalidate) { engine.invalidate(); if (engine.wake) engine.wake(); }
    document.getElementById('libMain').style.display = 'none';
    document.getElementById('libSub').classList.add('active');
    syncHeader('libSub', libTitles[key] || 'Раздел');
    window.scrollTo({ top: 0 });
    renderLibSub(key);
    _scheduleVisibleCoverHydration();
  }

  function renderLibSub(key) {
    document.getElementById('libSubTitle').textContent = libTitles[key] || 'Раздел';
    var body = document.getElementById('libSubBody');
    var _fBtn = document.getElementById('libSubFilterBtn');
    if (_fBtn) _fBtn.classList.toggle('is-filtered', libFilterMode !== 'all');
    body.classList.toggle('lib-grid-view', libViewMode === 'grid' && key !== 'playlists');
    var list = state.tracks.slice();
    if (libSortField === 'date') {
      list = list.map(function (t, i) { return { t: t, ts: _getTrackTimestamp(t, i) }; })
        .sort(function (a, b) { return libSortDir === 'desc' ? (b.ts - a.ts) : (a.ts - b.ts); })
        .map(function (x) { return x.t; });
    } else if (libSortField === 'title') {
      list.sort(function (a, b) {
        var r = _ruCollator.compare(a.title || '', b.title || '');
        return libSortDir === 'desc' ? -r : r;
      });
    } else if (libSortField === 'artist') {
      list.sort(function (a, b) {
        var r = _ruCollator.compare(a.artist || '', b.artist || '');
        return libSortDir === 'desc' ? -r : r;
      });
    } else if (libSortField === 'year') {
      list.sort(function (a, b) {
        var ya = parseInt(a.year, 10) || 0;
        var yb = parseInt(b.year, 10) || 0;
        return libSortDir === 'desc' ? (yb - ya) : (ya - yb);
      });
    }
    if (key !== 'playlists') {
      if (libFilterMode === 'fav') {
        list = list.filter(function (t) { return t.fav; });
      } else if (libFilterMode === 'downloaded') {
        list = list.filter(function (t) { return !!(t.hasAudio || t.idbKey || t.size || blobUrls[t.id]); });
      }
    }

    if (key === 'all') {
      body.innerHTML = renderTrackRows(list);
      bindTrackActions(body);
    } else if (key === 'favorites') {
      var favs = list.filter(function (t) { return t.fav; });
      body.innerHTML = favs.length ? renderTrackRows(favs) : '<div class="empty-state-center"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 20.6l-1.45-1.32C5.4 14.66 2 11.58 2 7.8 2 4.72 4.42 2.3 7.5 2.3c1.74 0 3.41.81 4.5 2.09A5.99 5.99 0 0116.5 2.3C19.58 2.3 22 4.72 22 7.8c0 3.78-3.4 6.86-8.55 11.49L12 20.6z"/></svg><p>Нажми на сердечко рядом с треком, чтобы добавить его в любимые.</p></div>';
      bindTrackActions(body);
    } else if (key === 'playlists') {
      if (navHeader) navHeader.classList.remove('in-open-playlist');
      var plList = state.playlists.slice();
      if (libFilterMode === 'nonempty') {
        plList = plList.filter(function (p) { return Array.isArray(p.tracks) && p.tracks.length > 0; });
      } else if (libFilterMode === 'empty') {
        plList = plList.filter(function (p) { return !Array.isArray(p.tracks) || p.tracks.length === 0; });
      }
      if (libSortField === 'title') {
        plList.sort(function (a, b) {
          var r = _ruCollator.compare(a.name || '', b.name || '');
          return libSortDir === 'desc' ? -r : r;
        });
      } else if (libSortField === 'date') {
        plList = plList.map(function (pl, i) { return { pl: pl, ts: _getPlaylistTimestamp(pl, i) }; })
          .sort(function (a, b) { return libSortDir === 'desc' ? (b.ts - a.ts) : (a.ts - b.ts); })
          .map(function (x) { return x.pl; });
      } else if (libSortField === 'count' || libSortField === 'artist' || libSortField === 'year') {
        plList.sort(function (a, b) {
          var ca = Array.isArray(a.tracks) ? a.tracks.length : 0;
          var cb = Array.isArray(b.tracks) ? b.tracks.length : 0;
          return libSortDir === 'desc' ? (cb - ca) : (ca - cb);
        });
      }
      if (!plList.length) {
        var emptyMsg = state.playlists.length
          ? 'По этому фильтру плейлистов нет.'
          : 'Плейлистов пока нет. Нажми «+» в правом верхнем углу, чтобы создать первый.';
        body.innerHTML = '<div class="empty-state-center"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 6h10M4 11h10M4 16h6M17 15V6l4-1"/><circle cx="15" cy="16" r="2.1"/></svg><p>' + emptyMsg + '</p></div>';
      } else {
        var glowPalette = ['rgba(52,199,89,0.45)', 'rgba(250,45,72,0.42)', 'rgba(10,132,255,0.42)', 'rgba(191,90,242,0.42)', 'rgba(255,159,10,0.42)'];
        var noteIcon = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 3v11.5a3.5 3.5 0 11-2-3.16V6.8l-8 1.6v8.1a3.5 3.5 0 11-2-3.16V6.2c0-.72.5-1.35 1.2-1.5l9.5-1.9A1.2 1.2 0 0119 3z"/></svg>';
        if (libViewMode === 'list') {
          var chev = '<svg class="pl-list-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>';
          body.innerHTML = '<div class="pl-list-view">' + plList.map(function (pl) {
            var ids = Array.isArray(pl.tracks) ? pl.tracks : [];
            var firstTr = ids.length ? _findTrackById(ids[0]) : null;
            var thumb = (firstTr && firstTr.cover) ? '<img src="' + safeImgSrc(firstTr.cover) + '" alt="" loading="lazy" decoding="async">' : noteIcon;
            var cnt = ids.length;
            return '<button type="button" class="pl-list-row" data-pl-id="' + escapeHtml(pl.id) + '">' +
              '<div class="pl-list-thumb">' + thumb + '</div>' +
              '<div class="pl-list-meta">' +
                '<div class="pl-list-title">' + escapeHtml(pl.name) + '</div>' +
                '<div class="pl-list-sub">' + pluralTracks(cnt) + '</div>' +
              '</div>' + chev +
            '</button>';
          }).join('') + '</div>';
        } else {
          var gfSvgDefs = '<svg width="0" height="0" style="position:absolute;pointer-events:none" aria-hidden="true"><defs><linearGradient id="gfBackGrad" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="rgba(110,112,126,0.58)"/><stop offset="100%" stop-color="rgba(34,35,42,0.72)"/></linearGradient></defs></svg>';
          var gfBackPath = 'M 18 4 C 8 4 0 12 0 22 L 0 144 C 0 156 10 166 22 166 L 178 166 C 190 166 200 156 200 144 L 200 50 C 200 38 190 28 178 28 L 116 28 C 102 28 94 20 86 12 C 78 6 70 4 58 4 Z';
          body.innerHTML = gfSvgDefs + '<div class="pl-folder-grid">' + plList.map(function (pl, pIdx) {
            var ids = Array.isArray(pl.tracks) ? pl.tracks : [];
            var plTracks = ids.map(function (id) { return _findTrackById(id); }).filter(Boolean);
            var covers = plTracks.slice(0, 3);
            var cL = covers[1], cC = covers[0], cR = covers[2];
            var peek = function (tr, cls) {
              if (!tr) return '';
              var inner = tr.cover ? '<img src="' + safeImgSrc(tr.cover) + '" alt="" loading="lazy" decoding="async">' : noteIcon;
              return '<div class="gf-peek-card ' + cls + '">' + inner + '</div>';
            };
            var hasPeek = covers.length > 0;
            var glow;
            if (pl.glow) {
              glow = pl.glow;
            } else if (typeof pl.colorIdx === 'number') {
              glow = glowPalette[Math.abs(pl.colorIdx) % glowPalette.length];
            } else {
              var _h = 0, _sid = String(pl.id || pl.name || '');
              for (var _hi = 0; _hi < _sid.length; _hi++) _h = ((_h * 31) + _sid.charCodeAt(_hi)) | 0;
              glow = glowPalette[Math.abs(_h) % glowPalette.length];
            }
            var cnt = ids.length;
            return '<button type="button" class="pl-folder glass-folder" data-pl-id="' + escapeHtml(pl.id) + '" style="--pl-glow:' + safeCssColor(glow, glowPalette[0]) + '">' +
              '<div class="gf-wrap">' +
                '<svg class="gf-back" viewBox="0 0 200 168" preserveAspectRatio="none" aria-hidden="true"><path d="' + gfBackPath + '"/></svg>' +
                (hasPeek ? '<div class="gf-peek">' + peek(cL, 'p-left') + peek(cR, 'p-right') + peek(cC, 'p-center') + '</div>' : '') +
                '<div class="gf-front">' +
                  '<div class="gf-front-glow"></div>' +
                  '<div class="gf-title">' + escapeHtml(pl.name) + '</div>' +
                  '<div class="gf-count">' + pluralTracks(cnt) + '</div>' +
                '</div>' +
              '</div>' +
            '</button>';
          }).join('') + '</div>';
          body.querySelectorAll('.pl-folder.glass-folder').forEach(function (card) {
            var setSpot = function (e) {
              var r = card.getBoundingClientRect();
              var x = ((e.clientX - r.left) / Math.max(1, r.width)) * 100;
              var y = ((e.clientY - r.top) / Math.max(1, r.height)) * 100;
              card.style.setProperty('--gx', x.toFixed(1) + '%');
              card.style.setProperty('--gy', y.toFixed(1) + '%');
            };
            card.addEventListener('pointerdown', function (e) { card.classList.add('is-pressed'); setSpot(e); });
            card.addEventListener('pointermove', function (e) { if (card.classList.contains('is-pressed')) setSpot(e); });
            ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (ev) {
              card.addEventListener(ev, function () { card.classList.remove('is-pressed'); });
            });
          });
        }
        window._renderOpenPlaylist = function (plId) {
          var pl = state.playlists.find(function (x) { return x.id === plId; });
          if (!pl) { renderLibSub('playlists'); return; }
          window._currentOpenPlId = pl.id;
          var ids = Array.isArray(pl.tracks) ? pl.tracks : [];
          var trs = ids.map(function (id) { return _findTrackById(id); }).filter(Boolean);
          document.getElementById('navCompactTitle').textContent = pl.name;
          var lt = document.getElementById('libSubTitle');
          if (lt) lt.textContent = pl.name;
          var listHtml = trs.length
            ? renderTrackRows(trs)
            : '<div class="empty-state-center"><p>В плейлисте «' + escapeHtml(pl.name) + '» пока нет треков. Нажми «+» в правом верхнем углу, чтобы добавить.</p></div>';
          body.classList.toggle('lib-grid-view', libViewMode === 'grid');
          body.innerHTML = listHtml;
          bindTrackActions(body);
          if (navHeader) navHeader.classList.add('in-open-playlist');
        };
        body.querySelectorAll('[data-pl-id]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            window._renderOpenPlaylist(btn.dataset.plId);
          });
        });
      }
    } else if (key === 'artists') {
      var _chevSvg = '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>';
      var _personSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c0-3.5 3.1-5.8 7-5.8s7 2.3 7 5.8"/></svg>';
      if (window._currentOpenAlbum) {
        window._renderAlbumDetail(body, window._currentOpenAlbum);
        return;
      }
      if (window._currentOpenArtist) {
        window._renderArtistDetail(body, window._currentOpenArtist);
        return;
      }
      var artists = getNormalizedArtists(list);
      if (libSortField === 'title' || libSortField === 'artist') {
        artists.sort(function (a, b) {
          var r = _ruCollator.compare(a.name, b.name);
          return libSortDir === 'desc' ? -r : r;
        });
      }
      body.innerHTML = artists.length
        ? '<div class="lib-rows">' + artists.map(function (ar) {
            var thumb = ar.cover ? '<img src="' + safeImgSrc(ar.cover) + '" alt="" loading="lazy" decoding="async">' : _personSvg;
            var albCnt = Object.keys(ar.albums).length;
            var sub = pluralTracks(ar.tracks.length) + (albCnt ? ' · ' + albCnt + ' альб.' : '');
            return '<button type="button" class="lib-card" data-artist-open="' + escapeHtml(ar.key) + '">' +
              '<span class="lib-card-meta-wrap"><span class="lib-card-thumb is-round">' + thumb + '</span>' +
              '<span class="lib-card-txt"><span class="lib-name">' + escapeHtml(ar.name) + '</span><span class="lib-card-sub">' + sub + '</span></span></span>' +
              _chevSvg + '</button>';
          }).join('') + '</div>'
        : '<div class="empty-state-center"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="8" r="3.6"/><path d="M5 20a7 7 0 0 1 14 0"/></svg><p>Исполнители появятся из ID3-тегов после добавления треков.</p></div>';
      body.querySelectorAll('[data-artist-open]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          window._currentOpenArtist = btn.dataset.artistOpen;
          window._libNavStack = ['artists'];
          renderLibSub('artists');
          window.scrollTo({ top: 0 });
        });
      });
    } else if (key === 'albums') {
      if (window._currentOpenAlbum) {
        window._renderAlbumDetail(body, window._currentOpenAlbum);
        return;
      }
      var _chevAlb = '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>';
      var _discAlb = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.6"/></svg>';
      var albums = getNormalizedAlbums(list);
      if (libSortField === 'title') {
        albums.sort(function (a, b) { var r = _ruCollator.compare(a.name, b.name); return libSortDir === 'desc' ? -r : r; });
      } else if (libSortField === 'artist') {
        albums.sort(function (a, b) { var r = _ruCollator.compare(a.artist, b.artist); return libSortDir === 'desc' ? -r : r; });
      } else if (libSortField === 'year') {
        albums.sort(function (a, b) { var ya = parseInt(a.year, 10) || 0, yb = parseInt(b.year, 10) || 0; return libSortDir === 'desc' ? (yb - ya) : (ya - yb); });
      }
      body.innerHTML = albums.length
        ? '<div class="lib-rows">' + albums.map(function (al) {
            var thumb = al.cover ? '<img src="' + safeImgSrc(al.cover) + '" alt="" loading="lazy" decoding="async">' : _discAlb;
            var sub = escapeHtml(al.artist) + (al.year ? ' · ' + escapeHtml(al.year) : '') + ' · ' + pluralTracks(al.tracks.length);
            return '<button type="button" class="lib-card" data-album-open="' + escapeHtml(al.key) + '">' +
              '<span class="lib-card-meta-wrap"><span class="lib-card-thumb">' + thumb + '</span>' +
              '<span class="lib-card-txt"><span class="lib-name">' + escapeHtml(al.name) + '</span><span class="lib-card-sub">' + sub + '</span></span></span>' +
              _chevAlb + '</button>';
          }).join('') + '</div>'
        : '<div class="empty-state-center"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="4" y="9" width="16" height="12" rx="3"/><path d="M7 6h10M9 3h6"/></svg><p>Альбомы появятся из ID3-тегов или при редактировании трека.</p></div>';
      body.querySelectorAll('[data-album-open]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          window._currentOpenAlbum = btn.dataset.albumOpen;
          window._libNavStack = ['albums'];
          renderLibSub('albums');
          window.scrollTo({ top: 0 });
        });
      });
    } else if (key === 'categories') {
      if (window._currentOpenCategory) {
        var catObj = getUnifiedCategories().find(function (c) { return c.key === window._currentOpenCategory; });
        var catName = catObj ? catObj.name : window._currentOpenCategory;
        var catTracks = catObj ? catObj.tracks : [];
        document.getElementById('libSubTitle').textContent = catName;
        var ctCompact = document.getElementById('navCompactTitle'); if (ctCompact) ctCompact.textContent = catName;
        var _pSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="7,5 7,19 19,12"/></svg>';
        var _sSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>';
        var actionsHtml = catTracks.length
          ? '<div class="entity-hero"><div class="entity-meta">' + pluralTracks(catTracks.length) + '</div>' +
            '<div class="entity-actions">' +
              '<button type="button" class="entity-btn primary" id="catPlayAll">' + _pSvg + '<span>Слушать</span></button>' +
              '<button type="button" class="entity-btn" id="catShuffleAll">' + _sSvg + '<span>Перемешать</span></button>' +
            '</div></div>'
          : '';
        body.innerHTML = catTracks.length
          ? actionsHtml + renderTrackRows(catTracks)
          : '<div class="empty-state-center"><p>В категории «' + escapeHtml(catName) + '» пока нет композиций.</p></div>';
        bindTrackActions(body);
        var cp = document.getElementById('catPlayAll'); if (cp) cp.addEventListener('click', function () { isShuffle = false; if (catTracks[0]) playTrackById(catTracks[0].id); });
        var cs = document.getElementById('catShuffleAll'); if (cs) cs.addEventListener('click', function () { isShuffle = true; if (catTracks.length) playTrackById(catTracks[Math.floor(Math.random() * catTracks.length)].id); });
        return;
      }
      var _chevCat = '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>';
      var cats = getUnifiedCategories();
      body.innerHTML = cats.length
        ? '<div class="lib-rows">' + cats.map(function (ct) {
            return '<button type="button" class="lib-card" data-cat-open="' + escapeHtml(ct.key) + '">' +
              '<span class="lib-name">' + escapeHtml(ct.name) + '</span>' +
              '<span class="lib-count">' + ct.count + '</span>' + _chevCat + '</button>';
          }).join('') + '</div>'
        : '<div class="empty-state-center"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M20.5 13.5l-7 7a2 2 0 0 1-2.8 0L3 12.8V4h8.8l8.7 8.7a2 2 0 0 1 0 .8z"/><circle cx="7.5" cy="8.5" r="1.3"/></svg><p>Категории появятся после добавления треков с жанрами или категориями.</p></div>';
      body.querySelectorAll('[data-cat-open]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          window._currentOpenCategory = btn.dataset.catOpen;
          window._libNavStack = ['categories'];
          renderLibSub('categories');
          window.scrollTo({ top: 0 });
        });
      });
    }
  }

  window._renderArtistDetail = function (body, artistKey) {
    var ar = getNormalizedArtists().find(function (x) { return x.key === artistKey; });
    if (!ar) { window._currentOpenArtist = null; renderLibSub('artists'); return; }
    var lt = document.getElementById('libSubTitle'); if (lt) lt.textContent = ar.name;
    var ct = document.getElementById('navCompactTitle'); if (ct) ct.textContent = ar.name;
    var _pSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="7,5 7,19 19,12"/></svg>';
    var _sSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>';
    var _personSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="8.5" r="3.5"/><path d="M5 20c0-3.5 3.1-5.8 7-5.8s7 2.3 7 5.8"/></svg>';
    var _discSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.6"/></svg>';
    var arAlbums = getNormalizedAlbums(ar.tracks);
    var heroHtml = '<div class="entity-hero is-artist">' +
      '<div class="entity-cover is-round">' + (ar.cover ? '<img src="' + safeImgSrc(ar.cover) + '" alt="" decoding="async">' : _personSvg) + '</div>' +
      '<div class="entity-title">' + escapeHtml(ar.name) + '</div>' +
      '<div class="entity-meta">' + pluralTracks(ar.tracks.length) + (arAlbums.length ? ' · ' + arAlbums.length + ' альб.' : '') + '</div>' +
      '<div class="entity-actions">' +
        '<button type="button" class="entity-btn primary" id="arPlayAll">' + _pSvg + '<span>Слушать</span></button>' +
        '<button type="button" class="entity-btn" id="arShuffleAll">' + _sSvg + '<span>Перемешать</span></button>' +
      '</div></div>';
    var albStrip = arAlbums.length
      ? '<div class="entity-sec-title">Альбомы</div><div class="entity-album-strip">' + arAlbums.map(function (al) {
          return '<button type="button" class="entity-album-card" data-ar-album="' + escapeHtml(al.key) + '">' +
            '<div class="entity-album-art">' + (al.cover ? '<img src="' + safeImgSrc(al.cover) + '" alt="" loading="lazy">' : _discSvg) + '</div>' +
            '<div class="entity-album-name">' + escapeHtml(al.name) + '</div>' +
            '<div class="entity-album-meta">' + (al.year ? escapeHtml(al.year) + ' · ' : '') + pluralTracks(al.tracks.length) + '</div>' +
          '</button>';
        }).join('') + '</div>'
      : '';
    var tracksHtml = '<div class="entity-sec-title">Композиции</div>' + renderTrackRows(ar.tracks);
    body.classList.remove('lib-grid-view');
    body.innerHTML = heroHtml + albStrip + tracksHtml;
    bindTrackActions(body);
    var pa = document.getElementById('arPlayAll'); if (pa) pa.addEventListener('click', function () { isShuffle = false; if (ar.tracks[0]) playTrackById(ar.tracks[0].id); });
    var sa = document.getElementById('arShuffleAll'); if (sa) sa.addEventListener('click', function () { isShuffle = true; if (ar.tracks.length) playTrackById(ar.tracks[Math.floor(Math.random() * ar.tracks.length)].id); });
    body.querySelectorAll('[data-ar-album]').forEach(function (b) {
      b.addEventListener('click', function () {
        window._currentOpenAlbum = b.dataset.arAlbum;
        window._libNavStack = ['artists', 'artist-detail'];
        renderLibSub('artists');
        window.scrollTo({ top: 0 });
      });
    });
  };
  window._renderAlbumDetail = function (body, albumKey) {
    var al = getNormalizedAlbums().find(function (x) { return x.key === albumKey; });
    if (!al) { window._currentOpenAlbum = null; renderLibSub(activeLibSection || 'albums'); return; }
    var lt = document.getElementById('libSubTitle'); if (lt) lt.textContent = al.name;
    var ct = document.getElementById('navCompactTitle'); if (ct) ct.textContent = al.name;
    var _pSvg = '<svg viewBox="0 0 24 24" fill="currentColor"><polygon points="7,5 7,19 19,12"/></svg>';
    var _sSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>';
    var _discSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.6"/></svg>';
    var heroHtml = '<div class="entity-hero">' +
      '<div class="entity-cover">' + (al.cover ? '<img src="' + safeImgSrc(al.cover) + '" alt="" decoding="async">' : _discSvg) + '</div>' +
      '<div class="entity-title">' + escapeHtml(al.name) + '</div>' +
      '<div class="entity-sub">' + escapeHtml(al.artist) + '</div>' +
      '<div class="entity-meta">' + (al.year ? escapeHtml(al.year) + ' · ' : '') + pluralTracks(al.tracks.length) + '</div>' +
      '<div class="entity-actions">' +
        '<button type="button" class="entity-btn primary" id="alPlayAll">' + _pSvg + '<span>Слушать</span></button>' +
        '<button type="button" class="entity-btn" id="alShuffleAll">' + _sSvg + '<span>Перемешать</span></button>' +
      '</div></div>';
    body.classList.remove('lib-grid-view');
    body.innerHTML = heroHtml + renderTrackRows(al.tracks);
    bindTrackActions(body);
    var pa = document.getElementById('alPlayAll'); if (pa) pa.addEventListener('click', function () { isShuffle = false; if (al.tracks[0]) playTrackById(al.tracks[0].id); });
    var sa = document.getElementById('alShuffleAll'); if (sa) sa.addEventListener('click', function () { isShuffle = true; if (al.tracks.length) playTrackById(al.tracks[Math.floor(Math.random() * al.tracks.length)].id); });
  };

  var searchSubTitles = {
    all: 'Все треки',
    recent: 'Недавно слушали',
    favorites: 'Избранное',
    added: 'Недавно добавлено',
    top: 'Топ прослушиваний',
    old: 'Давно не слушал',
    nocover: 'Без обложки',
    nolyrics: 'Без текста песни',
    noartist: 'Без исполнителя',
    noalbum: 'Без альбома'
  };
  function getSearchSubTitle(key) {
    if (!key) return 'Подборка';
    if (key.indexOf('cat:') === 0) return key.slice(4);
    if (key.indexOf('artist:') === 0) return key.slice(7);
    if (key.indexOf('album:') === 0) return key.slice(6);
    return searchSubTitles[key] || libTitles[key] || 'Подборка';
  }
  function filterSearchSubTracks(key) {
    var all = state.tracks.slice();
    if (!key || key === 'all') return all;
    if (key === 'favorites') return all.filter(function (t) { return t.fav; });
    if (key === 'nocover') return all.filter(function (t) { return !t.cover; });
    if (key === 'nolyrics') return all.filter(function (t) { return !t.lyrics || !String(t.lyrics).trim(); });
    if (key === 'noartist') return all.filter(function (t) { var a = _normMetaKey(t.artist); return !a || a === 'неизвестен' || a === 'unknown artist'; });
    if (key === 'noalbum') return all.filter(function (t) { return !String(t.album || '').trim(); });
    if (key === 'added') return _sortByAddedDesc(all);
    if (key === 'recent') return all.filter(function (t) { return t.lastPlayed; }).sort(function (a, b) { return (b.lastPlayed || 0) - (a.lastPlayed || 0); });
    if (key === 'top') return all.filter(function (t) { return (t.plays || 0) > 0; }).sort(function (a, b) { return (b.plays || 0) - (a.plays || 0); });
    if (key === 'old') return all.filter(function (t) { return !t.lastPlayed; }).concat(all.filter(function (t) { return t.lastPlayed; }).sort(function (a, b) { return (a.lastPlayed || 0) - (b.lastPlayed || 0); }));
    if (key.indexOf('artist:') === 0) {
      var _an = _normSearch(key.slice(7));
      return all.filter(function (t) { return _normSearch(t.artist) === _an; });
    }
    if (key.indexOf('album:') === 0) {
      var _al = _normSearch(key.slice(6));
      return all.filter(function (t) { return _normSearch(t.album) === _al; });
    }
    if (key.indexOf('cat:') === 0) {
      var ck = _normMetaKey(key.slice(4));
      var foundCat = getUnifiedCategories().find(function (c) { return c.key === ck; });
      if (foundCat) return foundCat.tracks.slice();
      return all.filter(function (t) {
        return _normMetaKey(t.category) === ck || _normMetaKey(t.genre) === ck;
      });
    }
    return all;
  }

  function openSearchSub(key) {
    activeSearchSub = key;
    document.getElementById('searchMain').style.display = 'none';
    document.getElementById('searchSub').classList.add('active');
    syncHeader('searchSub', getSearchSubTitle(key));
    window.scrollTo({ top: 0 });
    renderSearchSub(key);
    _scheduleVisibleCoverHydration();
  }

  function renderSearchSub(key) {
    var title = getSearchSubTitle(key);
    document.getElementById('searchSubTitle').textContent = title;
    var body = document.getElementById('searchSubBody');
    var list = filterSearchSubTracks(key);
    if (!list.length) {
      var hint = key && key.indexOf('cat:') === 0
        ? 'В категории «' + escapeHtml(title) + '» пока нет треков. Добавь категорию в редактировании трека.'
        : 'В подборке «' + escapeHtml(title) + '» пока нет треков.';
      body.innerHTML = '<div class="empty-state-center"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M9 12h6"/></svg><p>' + hint + '</p></div>';
      return;
    }
    body.innerHTML = renderTrackRows(list);
    bindTrackActions(body);
  }

  function _normSearch(s) {
    return String(s || '').toLowerCase().replace(/ё/g, 'е').trim();
  }
  var _searchNormCache = typeof WeakMap === 'function' ? new WeakMap() : null;
  function _getTrackSearchEntry(t) {
    var key = (t.title || '') + '\0' + (t.artist || '') + '\0' + (t.album || '') + '\0' + (t.genre || '') + '\0' + (t.category || '') + '\0' + (t.lyrics ? String(t.lyrics).length : 0);
    if (_searchNormCache) {
      var cached = _searchNormCache.get(t);
      if (cached && cached.key === key) return cached;
    }
    var entry = {
      key: key,
      artist: _normSearch(t.artist),
      album: _normSearch(t.album),
      meta: _normSearch([t.title, t.artist, t.album, t.genre, t.category].filter(Boolean).join(' ')),
      lyrics: t.lyrics ? _normSearch(t.lyrics) : ''
    };
    if (_searchNormCache) _searchNormCache.set(t, entry);
    return entry;
  }
  function _matchesAllTokens(hay, tokens) {
    for (var i = 0; i < tokens.length; i++) {
      if (hay.indexOf(tokens[i]) === -1) return false;
    }
    return true;
  }
  function renderDynamicSearchCategories() {
    var box = document.getElementById('searchDynBrowse');
    if (!box) return;
    var list = getUnifiedCategories().slice(0, 12);

    var tileGrads = [
      'linear-gradient(135deg,#e3265d 0%,#6c112a 100%)',
      'linear-gradient(135deg,#f47c2a 0%,#a93e0e 100%)',
      'linear-gradient(135deg,#8d4bed 0%,#44208b 100%)',
      'linear-gradient(135deg,#33aef2 0%,#125891 100%)',
      'linear-gradient(135deg,#00c7be 0%,#0b5d69 100%)',
      'linear-gradient(135deg,#30d158 0%,#146b31 100%)',
      'linear-gradient(135deg,#ff453a 0%,#8f1c16 100%)',
      'linear-gradient(135deg,#5e5ce6 0%,#282680 100%)'
    ];
    if (!list.length) {
      box.innerHTML = '<div class="empty-card" style="grid-column:1/-1">Категории появятся после добавления треков с жанрами или категориями.</div>';
      return;
    }
    box.innerHTML = list.map(function (item, idx) {
      return '<button type="button" class="browse-tile" data-browse="cat:' + escapeHtml(item.name) + '" style="background:' + tileGrads[idx % tileGrads.length] + '">' +
        '<span class="browse-tile-title">' + escapeHtml(item.name) + '</span>' +
        '<span class="browse-tile-count">' + pluralTracks(item.count) + '</span>' +
      '</button>';
    }).join('');
  }

  function renderSearchResults() {
    var input = document.getElementById('searchInput');
    var res = document.getElementById('searchResults');
    var grid = document.getElementById('genreGrid');
    if (!input || !res || !grid) return;

    var rawQ = input.value.trim();
    var q = _normSearch(rawQ);
    if (!q) {
      res.style.display = 'none';
      grid.style.display = '';
      return;
    }
    grid.style.display = 'none';
    res.style.display = '';

    var tokens = q.split(/\s+/).filter(Boolean);
    var scope = window._searchScope || 'all';

    var plHits = state.playlists.filter(function (pl) {
      return _matchesAllTokens(_normSearch(pl.name), tokens);
    }).slice(0, 12);

    var artistMap = {};
    var albumMap = {};
    var trackHits = [];
    var lyricHits = [];

    for (var i = 0; i < state.tracks.length; i++) {
      var t = state.tracks[i];
      var _se = _getTrackSearchEntry(t);
      var nArtist = _se.artist;
      var nAlbum = _se.album;
      var nMeta = _se.meta;

      if (t.artist && _matchesAllTokens(nArtist, tokens)) {
        if (!artistMap[t.artist]) artistMap[t.artist] = { name: t.artist, count: 0, cover: t.cover || '' };
        artistMap[t.artist].count++;
      }
      if (t.album && _matchesAllTokens(nAlbum, tokens)) {
        var albKey = t.album + '||' + (t.artist || '');
        if (!albumMap[albKey]) albumMap[albKey] = { name: t.album, artist: t.artist || '', count: 0, cover: t.cover || '' };
        albumMap[albKey].count++;
      }
      if (_matchesAllTokens(nMeta, tokens)) {
        trackHits.push(t);
      } else if (_se.lyrics && _matchesAllTokens(_se.lyrics, tokens)) {
        var lines = String(t.lyrics).split(/\r?\n/);
        var matchedLine = '';
        for (var li = 0; li < lines.length; li++) {
          var cleanLine = lines[li].replace(/\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]/g, '').trim();
          if (cleanLine && _matchesAllTokens(_normSearch(cleanLine), tokens)) { matchedLine = cleanLine; break; }
        }
        lyricHits.push({ track: t, line: matchedLine });
      }
    }

    var artistHits = Object.keys(artistMap).map(function (k) { return artistMap[k]; }).slice(0, 12);
    var albumHits = Object.keys(albumMap).map(function (k) { return albumMap[k]; }).slice(0, 12);
    var totalHits = plHits.length + artistHits.length + albumHits.length + trackHits.length + lyricHits.length;

    if (!totalHits) {
      res.innerHTML = '<div class="empty-card">Ничего не найдено по запросу «' + escapeHtml(rawQ) + '».</div>';
      return;
    }

    var scopes = [
      { id: 'all', label: 'Всё', n: totalHits },
      { id: 'tracks', label: 'Треки', n: trackHits.length },
      { id: 'artists', label: 'Исполнители', n: artistHits.length },
      { id: 'playlists', label: 'Плейлисты', n: plHits.length },
      { id: 'albums', label: 'Альбомы', n: albumHits.length },
      { id: 'lyrics', label: 'Текст', n: lyricHits.length }
    ].filter(function (s) { return s.id === 'all' || s.n > 0 || s.id === scope; });

    var chipsHtml = '<div class="search-scope-row">' +
      scopes.map(function (s) {
        return '<button type="button" class="home-chip-v2' + (scope === s.id ? ' active' : '') + '" data-sc="' + s.id + '">' +
          escapeHtml(s.label) + ' <span class="sc-num">' + s.n + '</span></button>';
      }).join('') +
    '</div>';

    var out = chipsHtml;
    var discSvg = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5.5"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/></svg>';
    var chevSvg = '<svg class="sq-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>';

    if ((scope === 'all' || scope === 'playlists') && plHits.length) {
      out += '<div class="home-sec-head" style="margin-top:8px"><h2>Плейлисты</h2></div><div class="home-grp-list">' +
        plHits.map(function (pl) {
          return '<div class="home-grp-row" data-open-pl="' + escapeHtml(pl.id) + '">' +
            '<div class="home-grp-art" style="background:linear-gradient(135deg,#fa2d48,#5e5ce6);display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:15px">♫</div>' +
            '<div class="home-grp-meta"><div class="home-grp-title">' + escapeHtml(pl.name) + '</div><div class="home-grp-artist">' + pluralTracks((pl.tracks || []).length) + '</div></div>' +
            chevSvg +
          '</div>';
        }).join('') + '</div>';
    }

    if ((scope === 'all' || scope === 'artists') && artistHits.length) {
      out += '<div class="home-sec-head" style="margin-top:14px"><h2>Исполнители</h2></div><div class="home-grp-list">' +
        artistHits.map(function (a) {
          var cov = a.cover ? '<img src="' + safeImgSrc(a.cover) + '" alt="" loading="lazy" decoding="async">' : discSvg;
          return '<div class="home-grp-row" data-open-artist="' + escapeHtml(a.name) + '">' +
            '<div class="home-grp-art" style="border-radius:999px;overflow:hidden">' + cov + '</div>' +
            '<div class="home-grp-meta"><div class="home-grp-title">' + escapeHtml(a.name) + '</div><div class="home-grp-artist">' + pluralTracks(a.count) + '</div></div>' +
            chevSvg +
          '</div>';
        }).join('') + '</div>';
    }

    if ((scope === 'all' || scope === 'albums') && albumHits.length) {
      out += '<div class="home-sec-head" style="margin-top:14px"><h2>Альбомы</h2></div><div class="home-grp-list">' +
        albumHits.map(function (al) {
          var cov = al.cover ? '<img src="' + safeImgSrc(al.cover) + '" alt="" loading="lazy" decoding="async">' : discSvg;
          return '<div class="home-grp-row" data-open-album="' + escapeHtml(al.name) + '">' +
            '<div class="home-grp-art">' + cov + '</div>' +
            '<div class="home-grp-meta"><div class="home-grp-title">' + escapeHtml(al.name) + '</div><div class="home-grp-artist">' + escapeHtml(al.artist || 'Сборник') + ' · ' + pluralTracks(al.count) + '</div></div>' +
            chevSvg +
          '</div>';
        }).join('') + '</div>';
    }

    if ((scope === 'all' || scope === 'tracks') && trackHits.length) {
      var shownTracks = trackHits.slice(0, scope === 'tracks' ? 80 : 30);
      out += '<div class="home-sec-head" style="margin-top:14px"><h2>Треки' + (trackHits.length > shownTracks.length ? ' (' + shownTracks.length + ' из ' + trackHits.length + ')' : '') + '</h2></div>' +
        renderTrackRows(shownTracks);
    }

    if ((scope === 'all' || scope === 'lyrics') && lyricHits.length) {
      out += '<div class="home-sec-head" style="margin-top:14px"><h2>Совпадения в тексте</h2></div><div class="home-grp-list">' +
        lyricHits.slice(0, 20).map(function (lh) {
          var t = lh.track;
          var cov = t.cover ? '<img src="' + safeImgSrc(t.cover) + '" alt="" loading="lazy" decoding="async">' : discSvg;
          return '<div class="home-grp-row" data-play-id="' + t.id + '">' +
            '<div class="home-grp-art">' + cov + '</div>' +
            '<div class="home-grp-meta"><div class="home-grp-title">' + escapeHtml(t.title) + '</div><div class="home-grp-artist">' + escapeHtml(lh.line || t.artist) + '</div></div>' +
          '</div>';
        }).join('') + '</div>';
    }

    res.innerHTML = out;
    bindTrackActions(res);

    res.querySelectorAll('[data-sc]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        window._searchScope = btn.dataset.sc;
        renderSearchResults();
      });
    });
    res.querySelectorAll('[data-open-pl]').forEach(function (el) {
      el.addEventListener('click', function () {
        showTab('library');
        var libIdx = btns.findIndex(function (b) { return b.dataset.tab === 'library'; });
        if (libIdx >= 0) tabMotion.select(libIdx);
        window._currentOpenPlId = el.dataset.openPl;
        openLibSub('playlists');
      });
    });
    res.querySelectorAll('[data-open-artist]').forEach(function (el) {
      el.addEventListener('click', function () {
        openSearchSub('artist:' + el.dataset.openArtist);
      });
    });
    res.querySelectorAll('[data-open-album]').forEach(function (el) {
      el.addEventListener('click', function () {
        openSearchSub('album:' + el.dataset.openAlbum);
      });
    });
    res.querySelectorAll('.home-grp-row[data-play-id]').forEach(function (el) {
      el.addEventListener('click', function () {
        playTrackById(el.dataset.playId);
      });
    });
  }

  function pickAudioFiles() {
    document.getElementById('hiddenAudioPicker').click();
  }


  /* === Real Offline MP3 Compression (Web Audio + Web Worker + optional ./lame.min.js) === */
  var _lameProbePromise = null;
  function _checkLameAvailable() {
    if (typeof window !== 'undefined' && window.lamejs && window.lamejs.Mp3Encoder) {
      return Promise.resolve('main');
    }
    if (_lameProbePromise) return _lameProbePromise;
    _lameProbePromise = (async function () {
      try {
        if (!/^https?:$/.test(location.protocol)) return null;
        var res = await fetch('./lame.min.js', { method: 'HEAD', cache: 'no-cache' });
        return (res && res.ok) ? 'worker' : null;
      } catch (_) {
        return null;
      }
    })();
    return _lameProbePromise;
  }

  function _floatToInt16(f32) {
    var out = new Int16Array(f32.length);
    for (var i = 0; i < f32.length; i++) {
      var s = f32[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      out[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    return out;
  }

  async function compressAudioToMp3(file, bitrateKbps, onProgress) {
    var mode = await _checkLameAvailable();
    if (!mode) {
      return { ok: false, reason: 'missing_lamejs', file: file };
    }
    var Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return { ok: false, reason: 'no_webaudio', file: file };

    var ac = null;
    try {
      var rawAb = await file.arrayBuffer();
      ac = new Ctx();
      var audioBuf = await ac.decodeAudioData(rawAb.slice(0));
      var numCh = Math.min(2, audioBuf.numberOfChannels || 1);
      var sampleRate = audioBuf.sampleRate || 44100;
      var left = _floatToInt16(audioBuf.getChannelData(0));
      var right = numCh === 2 ? _floatToInt16(audioBuf.getChannelData(1)) : null;

      if (mode === 'worker' && typeof Worker !== 'undefined') {
        var lameUrl = new URL('./lame.min.js', location.href).href;
        var workerCode = [
          "importScripts(" + JSON.stringify(lameUrl) + ");",
          "self.onmessage = function(e) {",
          "  try {",
          "    var d = e.data;",
          "    var enc = new lamejs.Mp3Encoder(d.channels, d.sampleRate, d.bitrate);",
          "    var block = 1152;",
          "    var chunks = [];",
          "    var left = new Int16Array(d.left);",
          "    var right = d.right ? new Int16Array(d.right) : null;",
          "    var total = left.length;",
          "    for (var i = 0; i < total; i += block) {",
          "      var lc = left.subarray(i, i + block);",
          "      var buf = right ? enc.encodeBuffer(lc, right.subarray(i, i + block)) : enc.encodeBuffer(lc);",
          "      if (buf && buf.length > 0) chunks.push(buf);",
          "      if (i % (block * 64) === 0) self.postMessage({ type: 'progress', pct: Math.min(99, Math.round((i / total) * 100)) });",
          "    }",
          "    var tail = enc.flush();",
          "    if (tail && tail.length > 0) chunks.push(tail);",
          "    var blob = new Blob(chunks, { type: 'audio/mpeg' });",
          "    self.postMessage({ type: 'done', blob: blob });",
          "  } catch (err) {",
          "    self.postMessage({ type: 'error', message: String(err && err.message || err) });",
          "  }",
          "};"
        ].join('\n');
        var wBlob = new Blob([workerCode], { type: 'text/javascript' });
        var wUrl = URL.createObjectURL(wBlob);
        var blob = await new Promise(function (resolve, reject) {
          var w = new Worker(wUrl);
          w.onmessage = function (ev) {
            var m = ev.data || {};
            if (m.type === 'progress' && onProgress) onProgress(m.pct);
            else if (m.type === 'done') { w.terminate(); URL.revokeObjectURL(wUrl); resolve(m.blob); }
            else if (m.type === 'error') { w.terminate(); URL.revokeObjectURL(wUrl); reject(new Error(m.message)); }
          };
          w.onerror = function (err) { w.terminate(); URL.revokeObjectURL(wUrl); reject(err); };
          var transfer = right ? [left.buffer, right.buffer] : [left.buffer];
          w.postMessage({ channels: numCh, sampleRate: sampleRate, bitrate: bitrateKbps, left: left.buffer, right: right ? right.buffer : null }, transfer);
        });
        if (blob && blob.size > 0 && blob.size < file.size) {
          var mp3Name = file.name.replace(/\.[^.]+$/, '') + '.mp3';
          return { ok: true, file: new File([blob], mp3Name, { type: 'audio/mpeg' }), before: file.size, after: blob.size };
        }
        return { ok: false, reason: 'not_smaller', file: file };
      }

      var enc = new window.lamejs.Mp3Encoder(numCh, sampleRate, bitrateKbps);
      var block = 1152, chunks = [];
      for (var i = 0; i < left.length; i += block) {
        var lc = left.subarray(i, i + block);
        var buf = right ? enc.encodeBuffer(lc, right.subarray(i, i + block)) : enc.encodeBuffer(lc);
        if (buf && buf.length > 0) chunks.push(buf);
      }
      var tail = enc.flush();
      if (tail && tail.length > 0) chunks.push(tail);
      var outBlob = new Blob(chunks, { type: 'audio/mpeg' });
      if (outBlob.size > 0 && outBlob.size < file.size) {
        var outName = file.name.replace(/\.[^.]+$/, '') + '.mp3';
        return { ok: true, file: new File([outBlob], outName, { type: 'audio/mpeg' }), before: file.size, after: outBlob.size };
      }
      return { ok: false, reason: 'not_smaller', file: file };
    } catch (err) {
      return { ok: false, reason: 'error', error: err, file: file };
    } finally {
      if (ac && ac.close) try { await ac.close(); } catch (_) {}
    }
  }
  window.musicaCompressAudio = compressAudioToMp3;

  document.getElementById('hiddenAudioPicker').addEventListener('change', async function (e) {
    var files = Array.prototype.slice.call(e.target.files || []);
    if (!files.length) return;
    try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch (_) {}
    var _progEl = document.getElementById('addMusicProgress');
    var _okCnt = 0, _errCnt = 0, _errReasons = [];
    var _updProg = function (done, total, lastMsg) {
      if (!_progEl) return;
      var pct = total ? Math.round((done / total) * 100) : 0;
      _progEl.style.display = 'block';
      _progEl.innerHTML = '<div>' + escapeHtml(lastMsg || ('Импорт: ' + done + ' из ' + total)) + ' · Добавлено: ' + _okCnt + (_errCnt ? ' · Ошибок: ' + _errCnt : '') + '</div>' +
        '<div class="add-music-progress-bar"><div class="add-music-progress-fill" style="width:' + pct + '%"></div></div>' +
        (_errReasons.length ? '<div style="margin-top:6px;font-size:12px;color:#ff453a">' + escapeHtml(_errReasons.slice(0, 3).join('; ')) + '</div>' : '');
    };
    _updProg(0, files.length, 'Подготовка импорта…');
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var fallback = parseFileName(f.name);
      var ext = (f.name.split('.').pop() || '').toLowerCase();
      var tags = {};
      try {
        tags = (ext === 'm4a' || ext === 'aac' || ext === 'mp4') ? await readM4ATags(f) : await readID3(f);
      } catch (_) {}
      if (safeGetStorage('musica_v14_auto_compress') === '1' && f.size > 6 * 1024 * 1024) {
        var _br = parseInt(safeGetStorage('musica_v14_bitrate') || '128', 10) || 128;
        toast('Сжатие (' + _br + ' кбит/с): ' + f.name + '…');
        var _cr = await compressAudioToMp3(f, _br, function (pct) {
          if (pct % 25 === 0) toast('Сжатие ' + pct + '%…');
        });
        if (_cr && _cr.ok) {
          f = _cr.file;
          toast('Сжато: ' + (_cr.before / 1048576).toFixed(1) + ' → ' + (_cr.after / 1048576).toFixed(1) + ' МБ');
        } else if (_cr && _cr.reason === 'missing_lamejs') {
          toast('Добавьте lame.min.js для сжатия — сохранён оригинал');
        }
      }
      var tid = 't_' + Date.now() + '_' + i + '_' + Math.random().toString(36).slice(2, 6);
      // Audio is stored in IndexedDB and loaded lazily via ensureTrackBlobUrl() to avoid pinning RAM on iOS/Safari
      var coverUrl = '';
      if (tags.coverBlob) {
        coverUrl = await blobToCoverDataUrl(tags.coverBlob, 600) || '';
        if (coverUrl) await idbPutRecord('covers', { id: tid, dataUrl: coverUrl });
      }
      var _fileSha256 = '';
      try {
        var ab = await f.arrayBuffer();
        _fileSha256 = await _computeSha256Hex(ab);
        await idbPutRecord('audio', { id: tid, buffer: ab, mime: f.type || 'audio/mpeg', name: f.name, size: f.size || ab.byteLength });
        _audioMemAvailable.add(tid);
      } catch (_) {}
      var trObj = {
        id: tid,
        title: tags.title || fallback.title,
        artist: tags.artist || fallback.artist,
        album: tags.album || '',
        year: tags.year || '',
        genre: tags.genre || '',
        category: '',
        size: f.size || 0,
        sha256: _fileSha256 || '',
        addedAt: Date.now() + i,
        fav: false
      };
      if (coverUrl) trObj.cover = coverUrl;
      state.tracks.push(trObj);
      _okCnt++;
      _updProg(i + 1, files.length, 'Импортировано: ' + (i + 1) + ' из ' + files.length);
    }
    saveStore();
    renderAll();
    renderMpState();
    toast('Сохранено офлайн: ' + _okCnt);
    if (!_errCnt && typeof closeAddMusicSheet === 'function') closeAddMusicSheet();
    e.target.value = '';
  });

  /* Wire DOM events */
  document.querySelectorAll('#view-library .lib-card').forEach(function (btn) {
    btn.addEventListener('click', function () { openLibSub(btn.dataset.lib); });
  });
  var _gg = document.getElementById('genreGrid');
  if (_gg) _gg.addEventListener('click', function (e) {
    var tile = e.target.closest('.browse-tile, .sq-row');
    if (tile && tile.dataset.browse) openSearchSub(tile.dataset.browse);
  });
  document.getElementById('morphLeftBack').addEventListener('click', function () {
    if (activeTab === 'library' && window._currentOpenAlbum) {
      window._currentOpenAlbum = null;
      if (activeLibSection === 'artists' && window._currentOpenArtist) {
        renderLibSub('artists');
      } else {
        renderLibSub(activeLibSection || 'albums');
      }
      window.scrollTo({ top: 0 });
      return;
    }
    if (activeTab === 'library' && activeLibSection === 'artists' && window._currentOpenArtist) {
      window._currentOpenArtist = null;
      renderLibSub('artists');
      window.scrollTo({ top: 0 });
      return;
    }
    if (activeTab === 'library' && activeLibSection === 'categories' && window._currentOpenCategory) {
      window._currentOpenCategory = null;
      renderLibSub('categories');
      window.scrollTo({ top: 0 });
      return;
    }
    if (activeTab === 'library' && activeLibSection === 'playlists' && window._currentOpenPlId) {
      window._currentOpenPlId = null;
      if (navHeader) navHeader.classList.remove('in-open-playlist');
      document.getElementById('navCompactTitle').textContent = 'Плейлисты';
      renderLibSub('playlists');
      return;
    }
    if (activeTab === 'library' && activeLibSection) {
      activeLibSection = null;
      window._currentOpenPlId = null;
      if (navHeader) navHeader.classList.remove('lib-no-add', 'in-open-playlist');
      document.getElementById('libSub').classList.remove('active');
      document.getElementById('libMain').style.display = '';
      syncHeader('library', 'Медиатека');
    } else if (activeTab === 'search' && activeSearchSub) {
      activeSearchSub = null;
      document.getElementById('searchSub').classList.remove('active');
      document.getElementById('searchMain').style.display = '';
      syncHeader('search', 'Поиск');
    }
  });

  document.getElementById('shuffleAllBtn').addEventListener('click', function () { if (!state.tracks.length) { openAddMusicSheet(); return; } var rnd = state.tracks[Math.floor(Math.random() * state.tracks.length)]; playTrackById(rnd.id); toast('Перемешано'); });
  document.getElementById('openAddFromLib').addEventListener('click', openAddMusicSheet);
  document.getElementById('btnSearchAdd').addEventListener('click', openAddMusicSheet);

  /* === Add Music Sheet Controller === */
  var addMusicBackdrop = document.getElementById('addMusicBackdrop');
  var addMusicSheet = document.getElementById('addMusicSheet');
  var addMusicDoneBtn = document.getElementById('addMusicDoneBtn');
  var addPickFilesBtn = document.getElementById('addPickFilesBtn');
  var addUrlInput = document.getElementById('addUrlInput');
  var addUrlSubmitBtn = document.getElementById('addUrlSubmitBtn');
  var _addOfflineEnabled = safeGetStorage('musica_v14_add_offline') !== '0';
  var _addSwInited = false;

  function openAddMusicSheet() {
    if (!addMusicSheet || !addMusicBackdrop) { pickAudioFiles(); return; }
    addMusicBackdrop.classList.add('open');
    addMusicSheet.classList.add('open');
    if (addMusicDoneBtn && !_mountedSubGlass.has(addMusicDoneBtn)) {
      _mountedSubGlass.add(addMusicDoneBtn);
      try { mount(addMusicDoneBtn); } catch (e) {}
    }
    requestAnimationFrame(function () {
      if (typeof wakeGlassFor === 'function') { try { wakeGlassFor(addMusicSheet); } catch (e) {} }
    });
    setTimeout(function () {
      if (addMusicSheet.classList.contains('open') && typeof wakeGlassFor === 'function') {
        try { wakeGlassFor(addMusicSheet); } catch (e) {}
      }
    }, 340);
    if (!_addSwInited) {
      _addSwInited = true;
      var swEl = document.getElementById('swAddSaveOffline');
      if (swEl) {
        var fill = swEl.querySelector('[data-lg-fill]');
        var pill = swEl.querySelector('[data-lg-thumb]');
        swEl.setAttribute('aria-checked', String(_addOfflineEnabled));
        if (fill) fill.style.opacity = _addOfflineEnabled ? '1' : '0';
        if (pill) {
          pill.style.width = '37px';
          pill.style.height = '24px';
          pill.style.transform = _addOfflineEnabled ? 'translate3d(24px, 2px, 0)' : 'translate3d(2px, 2px, 0)';
        }
        try {
          if (api && typeof api.SwitchMotion === 'function' && fill && pill) {
            var swAdd = new api.SwitchMotion(engine, { control: swEl, fill: fill, pill: pill }, _addOfflineEnabled, function (next) {
              _addOfflineEnabled = !!next;
              swEl.setAttribute('aria-checked', String(_addOfflineEnabled));
              safeSetStorage('musica_v14_add_offline', _addOfflineEnabled ? '1' : '0');
            });
            swAdd.layout();
            if (typeof _switchMotionRefs !== 'undefined') _switchMotionRefs.push(swAdd);
            requestAnimationFrame(function () {
              try { swAdd.layout(); if (typeof swAdd.warm === 'function') swAdd.warm(); } catch (e) {}
            });
          } else {
            swEl.addEventListener('click', function () {
              _addOfflineEnabled = !_addOfflineEnabled;
              swEl.setAttribute('aria-checked', String(_addOfflineEnabled));
              if (fill) fill.style.opacity = _addOfflineEnabled ? '1' : '0';
              if (pill) pill.style.transform = _addOfflineEnabled ? 'translate3d(24px, 2px, 0)' : 'translate3d(2px, 2px, 0)';
              safeSetStorage('musica_v14_add_offline', _addOfflineEnabled ? '1' : '0');
            });
          }
        } catch (e) {}
      }
    }
    try { if (engine && engine.invalidate) engine.invalidate(); if (engine && engine.wake) engine.wake(); } catch (e) {}
  }

  function closeAddMusicSheet() {
    if (addMusicBackdrop) addMusicBackdrop.classList.remove('open');
    if (addMusicSheet) addMusicSheet.classList.remove('open');
  }

  async function addTrackFromUrl() {
    if (!addUrlInput) return;
    var raw = String(addUrlInput.value || '').trim();
    if (!raw) { toast('Вставь прямую ссылку на аудио'); addUrlInput.focus(); return; }
    if (!/^https?:\/\//i.test(raw)) { toast('Ссылка должна начинаться с https:// или http://'); return; }
    if (/(youtube\.com|youtu\.be|spotify\.com|music\.apple\.com)/i.test(raw)) {
      toast('YouTube, Spotify и Apple Music не поддерживаются');
      return;
    }
    var fname = '';
    try {
      var uObj = new URL(raw);
      fname = decodeURIComponent(uObj.pathname.split('/').pop() || '');
    } catch (e) {}
    var fallback = parseFileName(fname || 'Online Track');
    var tid = 't_' + Date.now() + '_u_' + Math.random().toString(36).slice(2, 6);
    var savedOffline = false;
    if (_addOfflineEnabled) {
      toast('Загрузка для офлайна…');
      try {
        var resp = await fetch(raw);
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        var ab = await resp.arrayBuffer();
        var mime = resp.headers.get('content-type') || 'audio/mpeg';
        var ok = await idbPutRecord('audio', { id: tid, buffer: ab, mime: mime, name: fname || (tid + '.mp3'), size: ab.byteLength });
        if (ok) {
          _audioMemAvailable.add(tid);
          try { _setBlobUrl(tid, URL.createObjectURL(new Blob([ab], { type: mime }))); } catch (_) {}
          savedOffline = true;
        }
      } catch (err) {
        savedOffline = false;
      }
    }
    var trObj = {
      id: tid,
      title: fallback.title || 'Аудио по ссылке',
      artist: fallback.artist || 'Из сети',
      album: '',
      genre: '',
      category: '',
      addedAt: Date.now(),
      fav: false,
      streamUrl: raw
    };
    state.tracks.push(trObj);
    saveStore();
    renderAll();
    renderMpState();
    addUrlInput.value = '';
    if (_addOfflineEnabled && savedOffline) toast('Сохранено офлайн: ' + trObj.title);
    else if (_addOfflineEnabled && !savedOffline) toast('Добавлено онлайн (CORS ограничил скачивание)');
    else toast('Добавлено по ссылке (требуется интернет)');
  }

  if (addMusicBackdrop) addMusicBackdrop.addEventListener('click', closeAddMusicSheet);
  if (addMusicDoneBtn) addMusicDoneBtn.addEventListener('click', closeAddMusicSheet);
  if (addPickFilesBtn) addPickFilesBtn.addEventListener('click', function () {
    pickAudioFiles();
  });
  if (addUrlSubmitBtn) addUrlSubmitBtn.addEventListener('click', addTrackFromUrl);
  if (addUrlInput) addUrlInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); addTrackFromUrl(); }
  });

  if (addMusicSheet) {
    var _amDragActive = false, _amStartY = 0, _amStartT = 0, _amCurDy = 0, _amPtrId = null;
    function _resetAddDragStyle() {
      addMusicSheet.classList.remove('is-dragging');
      if (addMusicBackdrop) addMusicBackdrop.classList.remove('is-dragging');
      addMusicSheet.style.transform = '';
      if (addMusicBackdrop) addMusicBackdrop.style.opacity = '';
    }
    addMusicSheet.addEventListener('pointerdown', function (e) {
      if (!addMusicSheet.classList.contains('open')) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('input, button, [data-lg-switch]')) return;
      _amDragActive = true;
      _amPtrId = e.pointerId;
      _amStartY = e.clientY;
      _amStartT = performance.now();
      _amCurDy = 0;
      addMusicSheet.classList.add('is-dragging');
      if (addMusicBackdrop) addMusicBackdrop.classList.add('is-dragging');
      try { addMusicSheet.setPointerCapture(e.pointerId); } catch (err) {}
    });
    addMusicSheet.addEventListener('pointermove', function (e) {
      if (!_amDragActive || _amPtrId !== e.pointerId) return;
      var dy = e.clientY - _amStartY;
      _amCurDy = dy;
      var shift = dy > 0 ? dy : dy * 0.16;
      addMusicSheet.style.transform = 'translate3d(0, ' + shift.toFixed(1) + 'px, 0)';
      if (addMusicBackdrop) {
        var fade = Math.max(0, Math.min(1, 1 - Math.max(0, dy) / 320));
        addMusicBackdrop.style.opacity = fade.toFixed(3);
      }
      if (dy > 4) e.preventDefault();
    });
    ['pointerup', 'pointercancel'].forEach(function (ev) {
      addMusicSheet.addEventListener(ev, function (e) {
        if (!_amDragActive || _amPtrId !== e.pointerId) return;
        _amDragActive = false;
        _amPtrId = null;
        try { addMusicSheet.releasePointerCapture(e.pointerId); } catch (err) {}
        var dt = Math.max(16, performance.now() - _amStartT);
        var vel = _amCurDy / dt;
        var shouldClose = _amCurDy > 88 || (_amCurDy > 36 && vel > 0.45);
        _resetAddDragStyle();
        if (shouldClose) closeAddMusicSheet();
      });
    });
  }


  /* === Shared WebGL Liquid Glass Helper for Modals & Popovers === */
  var _mountedPolishGlass = new WeakSet();
  function ensureRealGlass(el, radius, isInteractive) {
    if (!el || !api || typeof api.glass !== 'function') return;
    if (_mountedPolishGlass.has(el)) return;
    _mountedPolishGlass.add(el);
    var interactive = (isInteractive === true);
    try {
      var g = api.glass(el, {
        radius: radius,
        material: 'headerFrost',
        appearance: currentTheme(),
        interactive: false
      });
      glassHandles.push({ el: el, handle: g, radius: radius });
      if (el.classList && (el.classList.contains('lg-pop-menu') || el.classList.contains('ctx-menu'))) {
        _syncMenuGlassFallback(el);
        requestAnimationFrame(function () { _syncMenuGlassFallback(el); });
        setTimeout(function () { _syncMenuGlassFallback(el); }, 220);
      }
    } catch (e) {}
  }
  function wakeGlassFor(el) {
    trackDrive(el, 480);
    try {
      if (engine && engine.invalidate) engine.invalidate();
    } catch (e) {}
    try { if (engine && engine.wake) engine.wake(); } catch (e) {}
    requestAnimationFrame(function () {
      try { if (engine && engine.invalidate) engine.invalidate(); } catch (e) {}
      try { if (engine && engine.wake) engine.wake(); } catch (e) {}
    });
  }

  var libFilterMode = safeGetStorage('musica_v14_filter_mode', 'all');
  var libViewMode = safeGetStorage('musica_v14_view_mode', 'list');
  var libSortField = safeGetStorage('musica_v14_sort_field', 'date');
  var libSortDir = safeGetStorage('musica_v14_sort_dir', 'desc');

  /* === Create Playlist / Category Real WebGL Glass Modal === */
  var plModalOverlay = document.getElementById('plModalOverlay');
  var plModalCard = document.getElementById('plModalCard');
  var plModalTitle = document.getElementById('plModalTitle');
  var plModalSub = document.getElementById('plModalSub');
  var plModalInput = document.getElementById('plModalInput');
  var plModalErr = document.getElementById('plModalErr');
  var plModalCancel = document.getElementById('plModalCancel');
  var plModalCreate = document.getElementById('plModalCreate');
  var _plModalMode = 'playlist';
  var _plRenameTargetId = null;

  function openCreatePlaylistModal(mode) {
    if (!plModalOverlay || !plModalInput) return;
    _plModalMode = (mode === 'category' || mode === 'rename') ? mode : 'playlist';
    if (_plModalMode === 'rename') {
      var _rpl = state.playlists.find(function (x) { return x.id === _plRenameTargetId; });
      if (plModalTitle) plModalTitle.textContent = 'Переименовать плейлист';
      if (plModalSub) plModalSub.textContent = 'Введи новое название';
      if (plModalCreate) plModalCreate.innerHTML = '<span>Сохранить</span>';
      plModalInput.placeholder = 'Название плейлиста';
      plModalInput.value = _rpl ? _rpl.name : '';
    } else if (_plModalMode === 'category') {
      if (plModalTitle) plModalTitle.textContent = 'Новая категория';
      if (plModalSub) plModalSub.textContent = 'Название жанра или тега для фильтра';
      if (plModalCreate) plModalCreate.innerHTML = '<span>Создать</span>';
      plModalInput.placeholder = 'Например: Лоу-фай, Спорт';
      plModalInput.value = '';
    } else {
      if (plModalTitle) plModalTitle.textContent = 'Новый плейлист';
      if (plModalSub) plModalSub.textContent = 'Придумай название для подборки';
      if (plModalCreate) plModalCreate.innerHTML = '<span>Создать</span>';
      plModalInput.placeholder = 'Название плейлиста';
      plModalInput.value = 'Новый плейлист';
    }
    plModalErr.textContent = '';
    ensureRealGlass(plModalCard, 26, false);
    ensureRealGlass(plModalCancel, 'capsule', true);
    ensureRealGlass(plModalCreate, 'capsule', true);
    plModalOverlay.classList.add('open');
    plModalOverlay.setAttribute('aria-hidden', 'false');
    wakeGlassFor(plModalCard);
    setTimeout(function () {
      plModalInput.focus();
      if (_plModalMode === 'playlist' || _plModalMode === 'rename') plModalInput.select();
    }, 60);
  }
  function closeCreatePlaylistModal() {
    if (!plModalOverlay) return;
    plModalOverlay.classList.remove('open');
    plModalOverlay.setAttribute('aria-hidden', 'true');
  }
  function submitCreatePlaylistModal() {
    var name = (plModalInput && plModalInput.value ? plModalInput.value : '').trim();
    if (!name) {
      if (plModalErr) plModalErr.textContent = _plModalMode === 'category' ? 'Введи название категории' : 'Введи название плейлиста';
      if (plModalInput) plModalInput.focus();
      return;
    }
    if (_plModalMode === 'rename') {
      var _targetPl = state.playlists.find(function (x) { return x.id === _plRenameTargetId; });
      if (_targetPl) {
        _targetPl.name = name;
        saveStore();
        renderAll();
        closeCreatePlaylistModal();
        if (typeof window._renderOpenPlaylist === 'function') window._renderOpenPlaylist(_targetPl.id);
        toast('Переименовано в «' + name + '»');
      }
      return;
    }
    if (_plModalMode === 'category') {
      if (!Array.isArray(state.customCategories)) state.customCategories = [];
      if (state.customCategories.indexOf(name) === -1) state.customCategories.push(name);
      saveStore();
      renderAll();
      if (activeLibSection) renderLibSub(activeLibSection);
      closeCreatePlaylistModal();
      toast('Категория «' + name + '» добавлена');
      return;
    }
    state.playlists.push({ id: 'pl_' + Date.now(), name: name, tracks: [], colorIdx: state.playlists.length % 5 });
    saveStore();
    renderAll();
    if (activeLibSection === 'playlists') renderLibSub('playlists');
    closeCreatePlaylistModal();
    toast('Плейлист «' + name + '» создан');
  }
  if (plModalCancel) plModalCancel.addEventListener('click', closeCreatePlaylistModal);
  if (plModalCreate) plModalCreate.addEventListener('click', submitCreatePlaylistModal);
  if (plModalOverlay) {
    plModalOverlay.addEventListener('click', function (e) {
      if (e.target === plModalOverlay) closeCreatePlaylistModal();
    });
  }
  if (plModalInput) {
    plModalInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') submitCreatePlaylistModal();
      else if (e.key === 'Escape') closeCreatePlaylistModal();
    });
    plModalInput.addEventListener('input', function () {
      if (plModalErr) plModalErr.textContent = '';
    });
  }


  /* === Step 3 Helpers: Playlist Track Picker, Rename & Delete Confirm === */
  var plPickerOverlay = document.getElementById('plPickerOverlay');
  var plPickerCard = document.getElementById('plPickerCard');
  var plPickerList = document.getElementById('plPickerList');
  var plPickerDone = document.getElementById('plPickerDone');
  var plDeleteOverlay = document.getElementById('plDeleteOverlay');
  var plDeleteCard = document.getElementById('plDeleteCard');
  var plDeleteSub = document.getElementById('plDeleteSub');
  var plDeleteCancel = document.getElementById('plDeleteCancel');
  var plDeleteConfirm = document.getElementById('plDeleteConfirm');
  var _activePickerPlId = null;
  var _pendingDeletePlId = null;

  window._openPlRename = function (plId) {
    _plRenameTargetId = plId;
    openCreatePlaylistModal('rename');
  };
  var plPickerSearch = document.getElementById('plPickerSearch');
  function renderPlPickerRows(pl, q) {
    if (!plPickerList) return;
    var query = String(q || '').trim().toLowerCase();
    var rows = state.tracks.filter(function (t) {
      if (!query) return true;
      return String(t.title || '').toLowerCase().indexOf(query) !== -1 ||
             String(t.artist || '').toLowerCase().indexOf(query) !== -1 ||
             String(t.album || '').toLowerCase().indexOf(query) !== -1;
    });
    if (!state.tracks.length) {
      plPickerList.innerHTML = '<div class="empty-state-center" style="padding:18px 8px"><p>В медиатеке пока нет треков. Сначала добавь аудиофайлы.</p></div>';
      return;
    }
    if (!rows.length) {
      plPickerList.innerHTML = '<div class="empty-state-center" style="padding:18px 8px"><p>Ничего не найдено по запросу «' + escapeHtml(q) + '».</p></div>';
      return;
    }
    plPickerList.innerHTML = rows.map(function (t) {
      var isIn = pl.tracks.indexOf(t.id) !== -1;
      return '<button type="button" class="pl-picker-row' + (isIn ? ' is-in' : '') + '" data-pick-tid="' + escapeHtml(t.id) + '">' +
        '<div class="pl-picker-meta">' +
          '<div class="pl-picker-title">' + escapeHtml(t.title || 'Без названия') + '</div>' +
          '<div class="pl-picker-sub">' + escapeHtml(t.artist || 'Неизвестный автор') + '</div>' +
        '</div>' +
        '<span class="pl-picker-chk">' + (isIn ? '✓' : '') + '</span>' +
      '</button>';
    }).join('');
    plPickerList.querySelectorAll('[data-pick-tid]').forEach(function (row) {
      row.addEventListener('click', function () {
        var tid = row.dataset.pickTid;
        var idx = pl.tracks.indexOf(tid);
        if (idx === -1) {
          pl.tracks.push(tid);
          row.classList.add('is-in');
          row.querySelector('.pl-picker-chk').textContent = '✓';
        } else {
          pl.tracks.splice(idx, 1);
          row.classList.remove('is-in');
          row.querySelector('.pl-picker-chk').textContent = '';
        }
        saveStore();
        renderAll();
      });
    });
  }
  if (plPickerSearch) {
    plPickerSearch.addEventListener('input', function () {
      var pl = state.playlists.find(function (x) { return x.id === _activePickerPlId; });
      if (pl) renderPlPickerRows(pl, plPickerSearch.value);
    });
  }
  window._openPlPicker = function (plId) {
    var pl = state.playlists.find(function (x) { return x.id === plId; });
    if (!pl || !plPickerOverlay || !plPickerList) return;
    _activePickerPlId = plId;
    if (!Array.isArray(pl.tracks)) pl.tracks = [];
    if (plPickerSearch) plPickerSearch.value = '';
    renderPlPickerRows(pl, '');
    ensureRealGlass(plPickerCard, 26, false);
    ensureRealGlass(document.getElementById('plPickerSearchWrap'), 'capsule', true);
    ensureRealGlass(plPickerDone, 'capsule', true);
    plPickerOverlay.classList.add('open');
    plPickerOverlay.setAttribute('aria-hidden', 'false');
    wakeGlassFor(plPickerCard);
  };
  function closePlPicker() {
    if (!plPickerOverlay) return;
    plPickerOverlay.classList.remove('open');
    plPickerOverlay.setAttribute('aria-hidden', 'true');
    if (_activePickerPlId && typeof window._renderOpenPlaylist === 'function') {
      window._renderOpenPlaylist(_activePickerPlId);
    }
  }
  if (plPickerDone) plPickerDone.addEventListener('click', closePlPicker);
  if (plPickerOverlay) plPickerOverlay.addEventListener('click', function (e) { if (e.target === plPickerOverlay) closePlPicker(); });

  window._openPlDelete = function (plId) {
    var pl = state.playlists.find(function (x) { return x.id === plId; });
    if (!pl || !plDeleteOverlay) return;
    _pendingDeletePlId = plId;
    if (plDeleteSub) plDeleteSub.textContent = '«' + pl.name + '» будет удалён. Треки останутся в медиатеке.';
    ensureRealGlass(plDeleteCard, 26, false);
    ensureRealGlass(plDeleteCancel, 'capsule', true);
    ensureRealGlass(plDeleteConfirm, 'capsule', true);
    plDeleteOverlay.classList.add('open');
    plDeleteOverlay.setAttribute('aria-hidden', 'false');
    wakeGlassFor(plDeleteCard);
  };
  function closePlDelete() {
    if (!plDeleteOverlay) return;
    plDeleteOverlay.classList.remove('open');
    plDeleteOverlay.setAttribute('aria-hidden', 'true');
  }
  if (plDeleteCancel) plDeleteCancel.addEventListener('click', closePlDelete);
  if (plDeleteOverlay) plDeleteOverlay.addEventListener('click', function (e) { if (e.target === plDeleteOverlay) closePlDelete(); });
  if (plDeleteConfirm) plDeleteConfirm.addEventListener('click', function () {
    if (_pendingDeletePlId) {
      state.playlists = state.playlists.filter(function (x) { return x.id !== _pendingDeletePlId; });
      saveStore();
      renderAll();
      window._currentOpenPlId = null;
      _pendingDeletePlId = null;
      closePlDelete();
      document.getElementById('navCompactTitle').textContent = 'Плейлисты';
      renderLibSub('playlists');
      toast('Плейлист удалён');
    }
  });

  /* === Popover Helpers === */
  var libMoreOverlay = document.getElementById('libMoreOverlay');
  var libMoreMenu = document.getElementById('libMoreMenu');
  var libFilterOverlay = document.getElementById('libFilterOverlay');
  var libFilterMenu = document.getElementById('libFilterMenu');
  function closeAllLibPopovers() {
    [libMoreOverlay, libFilterOverlay].forEach(function (ov) {
      if (ov) {
        ov.classList.remove('open');
        ov.setAttribute('aria-hidden', 'true');
      }
    });
  }
  function closeLibMoreMenu() {
    if (libMoreOverlay) {
      libMoreOverlay.classList.remove('open');
      libMoreOverlay.setAttribute('aria-hidden', 'true');
    }
  }
  function syncLibSortMenus() {
    if (libMoreMenu) {
      libMoreMenu.querySelectorAll('.lg-pop-item[data-view]').forEach(function (btn) {
        btn.classList.toggle('active', btn.dataset.view === libViewMode);
      });
      libMoreMenu.querySelectorAll('.lg-pop-item[data-sort]').forEach(function (btn) {
        btn.classList.toggle('active', btn.dataset.sort === libSortField);
      });
      var isPlList = (activeLibSection === 'playlists' && !window._currentOpenPlId);
      var rArt = document.getElementById('sortRowArtist');
      var rYear = document.getElementById('sortRowYear');
      var rCnt = document.getElementById('sortRowCount');
      var lDate = document.getElementById('sortLblDate');
      if (rArt) rArt.style.display = isPlList ? 'none' : '';
      if (rYear) rYear.style.display = isPlList ? 'none' : '';
      if (rCnt) rCnt.style.display = isPlList ? '' : 'none';
      if (lDate) lDate.textContent = isPlList ? 'Дата создания' : 'Дата добавления';
      var st = document.getElementById('sortSubTitle');
      var sd = document.getElementById('sortSubDate');
      var sa = document.getElementById('sortSubArtist');
      var sy = document.getElementById('sortSubYear');
      var sc = document.getElementById('sortSubCount');
      if (st) st.textContent = (libSortField === 'title') ? (libSortDir === 'asc' ? 'А–Я' : 'Я–А') : '';
      if (sd) sd.textContent = (libSortField === 'date') ? (libSortDir === 'desc' ? 'Сначала новые' : 'Сначала старые') : '';
      if (sa) sa.textContent = (libSortField === 'artist') ? (libSortDir === 'asc' ? 'А–Я' : 'Я–А') : '';
      if (sy) sy.textContent = (libSortField === 'year') ? (libSortDir === 'desc' ? 'Сначала новые' : 'Сначала старые') : '';
      if (sc) sc.textContent = (libSortField === 'count') ? (libSortDir === 'desc' ? 'Сначала больше' : 'Сначала меньше') : '';
    }
  }
  function renderLibFilterItems() {
    var wrap = document.getElementById('libFilterItems');
    if (!wrap) return;
    var allLabel = 'Все';
    if (activeLibSection === 'all') allLabel = 'Все песни';
    else if (activeLibSection === 'albums') allLabel = 'Все альбомы';
    else if (activeLibSection === 'artists') allLabel = 'Все исполнители';
    else if (activeLibSection === 'favorites') allLabel = 'Всё избранное';
    else if (activeLibSection === 'categories') allLabel = 'Все категории';
    else if (activeLibSection === 'playlists') allLabel = 'Все плейлисты';

    var icoAll = '<svg class="lm-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
    var icoFav = '<svg class="lm-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20.6l-1.45-1.32C5.4 14.66 2 11.58 2 7.8 2 4.72 4.42 2.3 7.5 2.3c1.74 0 3.41.81 4.5 2.09A5.99 5.99 0 0116.5 2.3C19.58 2.3 22 4.72 22 7.8c0 3.78-3.4 6.86-8.55 11.49L12 20.6z"/></svg>';
    var icoDl  = '<svg class="lm-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v7M8.8 12.2L12 15.4l3.2-3.2"/></svg>';

    var opts = [
      { key: 'all', label: allLabel, ico: icoAll }
    ];
    if (activeLibSection === 'playlists') {
      opts.push({ key: 'nonempty', label: 'С треками', ico: '<svg class="lm-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M4 6h12M4 12h12M4 18h8M19 14v6M16 17h6"/></svg>' });
      opts.push({ key: 'empty', label: 'Пустые', ico: icoDl });
    } else {
      if (activeLibSection !== 'favorites') opts.push({ key: 'fav', label: 'Избранное', ico: icoFav });
      opts.push({ key: 'downloaded', label: 'Загруженные', ico: icoDl });
    }

    wrap.innerHTML = opts.map(function (o) {
      var active = libFilterMode === o.key ? ' active' : '';
      return '<button type="button" class="lg-pop-item has-icon' + active + '" data-fmode="' + o.key + '" role="menuitem">' +
        '<span class="lm-left">' + o.ico + '<span>' + escapeHtml(o.label) + '</span></span>' +
        '<span class="lm-check">✓</span>' +
      '</button>';
    }).join('');
    wrap.querySelectorAll('[data-fmode]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        libFilterMode = btn.dataset.fmode;
        safeSetStorage('musica_v14_filter_mode', libFilterMode);
        if (activeLibSection) renderLibSub(activeLibSection);
        closeAllLibPopovers();
      });
    });
  }
  // Pre-mount WebGL Liquid Glass on popup menus so first open renders immediately without flash
  requestAnimationFrame(function () {
    [libMoreMenu, libFilterMenu, document.getElementById('plCtxMenu')].forEach(function (el) {
      if (el) ensureRealGlass(el, 24, false);
    });
    try {
      if (engine && engine.invalidate) engine.invalidate();
      if (engine && engine.wake) engine.wake();
    } catch (e) {}
  });
  function openLibMoreMenu() {
    if (!libMoreOverlay || !libMoreMenu) return;
    closeAllLibPopovers();
    syncLibSortMenus();
    var _plActs = document.getElementById('plOpenMoreActions');
    if (_plActs) _plActs.style.display = (activeLibSection === 'playlists' && window._currentOpenPlId) ? '' : 'none';
    ensureRealGlass(libMoreMenu, 24, false);
    wakeGlassFor(libMoreMenu);
    libMoreOverlay.classList.add('open');
    libMoreOverlay.setAttribute('aria-hidden', 'false');
  }
  function openLibFilterMenu() {
    if (!libFilterOverlay || !libFilterMenu) return;
    closeAllLibPopovers();
    renderLibFilterItems();
    var _fAnchor = document.getElementById('libSubFilterBtn');
    if (_fAnchor && _fAnchor.getBoundingClientRect) {
      var _fr = _fAnchor.getBoundingClientRect();
      if (_fr.width > 0 && _fr.height > 0) {
        var _right = Math.max(12, Math.round(window.innerWidth - _fr.right));
        var _top = Math.round(_fr.bottom + 8);
        libFilterMenu.style.right = _right + 'px';
        libFilterMenu.style.top = _top + 'px';
      } else {
        libFilterMenu.style.right = '';
        libFilterMenu.style.top = '';
      }
    }
    ensureRealGlass(libFilterMenu, 24, false);
    wakeGlassFor(libFilterMenu);
    libFilterOverlay.classList.add('open');
    libFilterOverlay.setAttribute('aria-hidden', 'false');
  }

  [libMoreOverlay, libFilterOverlay].forEach(function (ov) {
    if (!ov) return;
    ov.addEventListener('click', function (e) {
      if (e.target === ov) closeAllLibPopovers();
    });
  });

  if (libMoreMenu) {
    var _pmAdd = document.getElementById('pmAddTracks');
    if (_pmAdd) _pmAdd.addEventListener('click', function () {
      closeAllLibPopovers();
      if (window._currentOpenPlId && typeof window._openPlPicker === 'function') window._openPlPicker(window._currentOpenPlId);
    });
    var _pmRen = document.getElementById('pmRenamePl');
    if (_pmRen) _pmRen.addEventListener('click', function () {
      closeAllLibPopovers();
      if (window._currentOpenPlId && typeof window._openPlRename === 'function') window._openPlRename(window._currentOpenPlId);
    });
    var _pmDel = document.getElementById('pmDeletePl');
    if (_pmDel) _pmDel.addEventListener('click', function () {
      closeAllLibPopovers();
      if (window._currentOpenPlId && typeof window._openPlDelete === 'function') window._openPlDelete(window._currentOpenPlId);
    });
    libMoreMenu.querySelectorAll('.lg-pop-item[data-view]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        libViewMode = btn.dataset.view;
        safeSetStorage('musica_v14_view_mode', libViewMode);
        syncLibSortMenus();
        if (activeLibSection) renderLibSub(activeLibSection);
        closeAllLibPopovers();
      });
    });
    libMoreMenu.querySelectorAll('.lg-pop-item[data-sort]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var field = btn.dataset.sort;
        if (libSortField === field) {
          libSortDir = (libSortDir === 'asc') ? 'desc' : 'asc';
        } else {
          libSortField = field;
          libSortDir = (field === 'date' || field === 'year') ? 'desc' : 'asc';
        }
        sortAsc = (libSortDir === 'asc');
        safeSetStorage('musica_v14_sort_field', libSortField);
        safeSetStorage('musica_v14_sort_dir', libSortDir);
        syncLibSortMenus();
        if (activeLibSection) renderLibSub(activeLibSection);
        closeAllLibPopovers();
      });
    });
  }

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      closeAllLibPopovers();
      closeCreatePlaylistModal();
    }
  });

  document.getElementById('libSubAction').addEventListener('click', function () {
    if (activeLibSection === 'playlists' && window._currentOpenPlId) {
      if (typeof window._openPlPicker === 'function') window._openPlPicker(window._currentOpenPlId);
    } else if (activeLibSection === 'playlists') {
      openCreatePlaylistModal('playlist');
    }
  });
  document.getElementById('libSubFilterBtn').addEventListener('click', function () {
    if (libFilterOverlay && libFilterOverlay.classList.contains('open')) {
      closeAllLibPopovers();
    } else {
      openLibFilterMenu();
    }
  });
  var _toggleMoreMenu = function () {
    if (libMoreOverlay && libMoreOverlay.classList.contains('open')) {
      closeAllLibPopovers();
    } else {
      openLibMoreMenu();
    }
  };
  document.getElementById('morphRightMore').addEventListener('click', _toggleMoreMenu);

  var lgSearchBox = document.getElementById('lgSearchBox');
  var lgSearchInput = document.getElementById('searchInput');
  var lgSearchCancel = document.getElementById('lgSearchCancel');
  function forceGlassNow() {
    try { if (api.refreshGlass) api.refreshGlass(); } catch (e) {}
      try { if (engine && engine.invalidate) engine.invalidate(); } catch (e) {}
    try { if (engine && engine.wake) engine.wake(); } catch (e) {}
    try { if (engine && typeof engine.draw === 'function') engine.draw(); } catch (e) {}
  }

  var _searchDriveStops = [];
  var _searchDriveTimer = 0;
  function driveSearchMorph(ms) {
    clearTimeout(_searchDriveTimer);
    if (_searchDriveStops.length) {
      _searchDriveStops.forEach(function (fn) { try { fn(); } catch (e) {} });
      _searchDriveStops = [];
    }
    if (engine && typeof engine.drive === 'function') {
      [document.getElementById('lgSearchPill'), lgSearchCancel].forEach(function (el) {
        var _s = trackDrive(el, ms || 380); if (_s) _searchDriveStops.push(_s);
      });
    }
    try { if (engine && engine.invalidate) engine.invalidate(); } catch (e) {}
    try { if (engine && engine.wake) engine.wake(); } catch (e) {}
    _searchDriveTimer = setTimeout(function () {
      _searchDriveStops.forEach(function (fn) { try { fn(); } catch (e) {} });
      _searchDriveStops = [];
      try { if (engine && engine.invalidate) engine.invalidate(); } catch (e) {}
    }, ms || 380);
  }
  function openSearchFocus() {
    ensureSearchGlass();
    if (!lgSearchBox.classList.contains('is-focused')) {
      driveSearchMorph(400);
      lgSearchBox.classList.add('is-focused');
      requestAnimationFrame(function () {
        try { if (engine && engine.invalidate) engine.invalidate(); } catch (e) {}
      });
      pulseMorphGlass(380);
    }
  }
  lgSearchInput.addEventListener('focus', openSearchFocus);
  lgSearchInput.addEventListener('click', function () { openSearchFocus(); try { lgSearchInput.focus(); } catch (e) {} });
  var _searchDebounceTimer = null;
  lgSearchInput.addEventListener('input', function () {
    if (_searchDebounceTimer) clearTimeout(_searchDebounceTimer);
    if (!lgSearchInput.value.trim()) { renderSearchResults(); return; }
    _searchDebounceTimer = setTimeout(renderSearchResults, 140);
  });
  lgSearchCancel.addEventListener('click', function () {
    driveSearchMorph(400);
    lgSearchInput.value = '';
    lgSearchInput.blur();
    lgSearchBox.classList.remove('is-focused');
    renderSearchResults();
    pulseMorphGlass(380);
  });

  var _winResizeRaf = 0;
  window.addEventListener('resize', function () {
    if (_winResizeRaf) return;
    _winResizeRaf = requestAnimationFrame(function () {
      _winResizeRaf = 0;
      if (document.visibilityState !== 'visible') return;
      try { tabMotion.layout(btns, copies); } catch (e) {}
      try { if (api && typeof api.refreshGlass === 'function') api.refreshGlass(); } catch (e) {}
    });
  }, { passive: true });

  // Sync glass bounds 1:1 with iOS visualViewport (on-screen keyboard open/close)
  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    var _vvResizeTimer = 0;
    var _vvLastH = window.visualViewport.height;
    var onVisualViewportChange = function () {
      var h = window.visualViewport.height;
      if (Math.abs(h - _vvLastH) < 1) return;
      _vvLastH = h;
      clearTimeout(_vvResizeTimer);
      _vvResizeTimer = setTimeout(function () {
        requestAnimationFrame(function () {
          if (document.visibilityState !== 'visible' || (engine && engine.contextLost)) return;
          try { if (typeof tabMotion !== 'undefined' && tabMotion && tabMotion.layout) tabMotion.layout(btns, copies); } catch (e) {}
          try { if (api && typeof api.refreshGlass === 'function') api.refreshGlass(); } catch (e) {}
          try { if (engine && typeof engine.invalidate === 'function') engine.invalidate(); } catch (e) {}
          try { if (engine && typeof engine.wake === 'function') engine.wake(); } catch (e) {}
        });
      }, 75);
    };
    window.visualViewport.addEventListener('resize', onVisualViewportChange, { passive: true });
    window.visualViewport.addEventListener('scroll', onVisualViewportChange, { passive: true });
  }

  // Warm up glass when returning from background or iOS bfcache (coalesced)
  var _lastWarmResumeAt = 0;
  var _warmResumeRaf = 0;
  function warmGlassOnResume() {
    if (document.visibilityState === 'hidden') return;
    var now = Date.now();
    if (now - _lastWarmResumeAt < 180 || _warmResumeRaf) return;
    _lastWarmResumeAt = now;
    _warmResumeRaf = requestAnimationFrame(function () {
      _warmResumeRaf = 0;
      if (document.visibilityState !== 'visible') return;
      try { if (engine && typeof engine.invalidate === 'function') engine.invalidate(); } catch (e) {}
      try { if (engine && typeof engine.wake === 'function') engine.wake(); } catch (e) {}
      try {
        if (api && typeof api.glassDrawn === 'function') {
          var p = api.glassDrawn();
          if (p && typeof p.then === 'function') {
            p.then(function () { syncWebGLFallbackState(); });
          } else {
            syncWebGLFallbackState();
          }
        }
      } catch (e) {}
    });
  }
  window.addEventListener('pageshow', warmGlassOnResume, { passive: true });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') warmGlassOnResume();
  }, { passive: true });

  if (!safeGetStorage('musica_v16_12_auto_default')) {
    safeSetStorage('musica_v16_12_auto_default', '1');
    safeSetStorage('musica_v14_theme', 'auto');
  }
  var themeMode = safeGetStorage('musica_v14_theme') || 'auto';
  if (themeMode === 'system') themeMode = 'auto';
  var extraTabOn = safeGetStorage('musica_v14_extra_tab') === '1';

  function syncSystemChrome(resolved) {
    var bg = resolved === 'light' ? '#f4f4f7' : '#000000';
    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.style.colorScheme = resolved;
    document.documentElement.style.backgroundColor = bg;
    if (document.body) document.body.style.backgroundColor = bg;
    var metaTheme = document.getElementById('metaThemeColor');
    if (metaTheme) metaTheme.setAttribute('content', bg);
    var metaBar = document.getElementById('metaStatusBar');
    if (metaBar) metaBar.setAttribute('content', resolved === 'light' ? 'default' : 'black-translucent');
    try { api.setGlassBackdrop(bg); } catch (e) {}
  }

  var _themeTimer = 0;
  function commitResolvedTheme(resolved) {
    window.__lgSnapTheme = true;
    syncSystemChrome(resolved);
    glassHandles.forEach(function (item) {
      try {
        if (item.handle && item.handle.update) {
          var _mat = item.isHeaderOrb ? 'headerOrb' : 'headerFrost';
          item.handle.update({ appearance: resolved, material: _mat, radius: item.radius });
        }
      } catch (e) {}
    });
    try { if (engine && engine.invalidate) engine.invalidate(); } catch (e) {}
    try { if (engine && engine.wake) engine.wake(); } catch (e) {}
    requestAnimationFrame(function () {
      try { if (engine && engine.invalidate) engine.invalidate(); } catch (e) {}
      requestAnimationFrame(function () {
        window.__lgSnapTheme = false;
      });
    });
  }

  function applyThemeMode(mode, immediate) {
    themeMode = mode;
    safeSetStorage('musica_v14_theme', mode);
    var resolved = mode === 'auto'
      ? (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
      : mode;
    clearTimeout(_themeTimer);
    if (document.documentElement.getAttribute('data-theme') === resolved) {
      syncSystemChrome(resolved);
      return;
    }
    syncSystemChrome(resolved);
    if (immediate) {
      commitResolvedTheme(resolved);
      return;
    }
    requestAnimationFrame(function () {
      commitResolvedTheme(resolved);
    });
  }

  // Sync system status bar immediately on load and react live to iOS Dark/Light changes in Auto mode
  syncSystemChrome(currentTheme());
  var _mqLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)');
  if (_mqLight) {
    var _onSysTheme = function () {
      if (themeMode === 'auto') applyThemeMode('auto', true);
    };
    if (_mqLight.addEventListener) _mqLight.addEventListener('change', _onSysTheme);
    else if (_mqLight.addListener) _mqLight.addListener(_onSysTheme);
  }

  // Lazy-mount Settings sheet controls on first open (exact real size, zero 0x0 SDF)
  var settingsInited = false;
  var settingsSheet = document.getElementById('settingsSheet');
  var settingsBackdrop = document.getElementById('settingsBackdrop');

  function initSettingsControls() {
    if (settingsInited) return;
    settingsInited = true;

    var _sCloseBtn = document.getElementById('settingsCloseBtn');
    if (_sCloseBtn && !_mountedSubGlass.has(_sCloseBtn)) {
      _mountedSubGlass.add(_sCloseBtn);
      try { mount(_sCloseBtn); } catch (e) {}
    }

    // 1. Apple iOS Оформление card (Светлое / Тёмное + Автоматически switch)
    var apOpts = Array.prototype.slice.call(document.querySelectorAll('#iosAppearCard [data-ap-theme]'));
    function syncThemeCards(mode) {
      var resolved = mode === 'auto'
        ? ((window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark')
        : mode;
      apOpts.forEach(function (btn) {
        btn.classList.toggle('is-selected', btn.dataset.apTheme === resolved);
      });
      if (window._swAppearAutoCtrl && typeof window._swAppearAutoCtrl.set === 'function') {
        window._swAppearAutoCtrl.set(mode === 'auto');
      }
      var _swEl = document.getElementById('swAppearAuto');
      if (_swEl) _swEl.setAttribute('aria-checked', String(mode === 'auto'));
    }
    apOpts.forEach(function (btn) {
      btn.addEventListener('click', function () {
        var target = btn.dataset.apTheme;
        syncThemeCards(target);
        applyThemeMode(target);
      });
    });
    syncThemeCards(themeMode);

    function wireSwitch(id, initial, onChange) {
      var control = document.getElementById(id);
      if (!control) return;
      var fill = control.querySelector('[data-lg-fill]');
      var pill = control.querySelector('[data-lg-thumb]');
      if (!fill || !pill) return;
      var isOn = !!initial;
      control.setAttribute('aria-checked', String(isOn));
      fill.style.opacity = isOn ? '1' : '0';
      pill.style.width = '37px';
      pill.style.height = '24px';
      pill.style.transform = isOn ? 'translate3d(24px, 2px, 0)' : 'translate3d(2px, 2px, 0)';
      try {
        var sw = new api.SwitchMotion(engine, { control: control, fill: fill, pill: pill }, isOn, function (next) {
          control.setAttribute('aria-checked', String(!!next));
          onChange(!!next);
        });
        sw.layout();
        _switchMotionRefs.push(sw);
        if (typeof sw.warm === 'function') sw.warm();
        return sw;
      } catch (e) {
        console.warn('SwitchMotion error:', e);
        fill.style.opacity = isOn ? '1' : '0';
        control.addEventListener('click', function () {
          isOn = !isOn;
          fill.style.opacity = isOn ? '1' : '0';
          control.setAttribute('aria-checked', String(isOn));
          onChange(isOn);
        });
      }
    }

    window._swAppearAutoCtrl = wireSwitch('swAppearAuto', themeMode === 'auto', function (on) {
      if (on) {
        syncThemeCards('auto');
        applyThemeMode('auto');
      } else {
        var cur = currentTheme();
        syncThemeCards(cur);
        applyThemeMode(cur);
      }
    });
    wireSwitch('swCoverTint', safeGetStorage('musica_v14_cover_tint') !== '0', function (on) {
      safeSetStorage('musica_v14_cover_tint', on ? '1' : '0');
      toast('Подсветка под обложку: ' + (on ? 'Вкл' : 'Выкл'));
    });
    var _brRow = document.getElementById('sBitrateRow');
    if (_brRow) _brRow.style.display = (safeGetStorage('musica_v14_auto_compress') === '1') ? '' : 'none';
    wireSwitch('swAutoCompress', safeGetStorage('musica_v14_auto_compress') === '1', function (on) {
      safeSetStorage('musica_v14_auto_compress', on ? '1' : '0');
      if (_brRow) _brRow.style.display = on ? '' : 'none';
      if (on) {
        _checkLameAvailable().then(function (ok) {
          if (ok) toast('Автосжатие (> 6 МБ): Вкл');
          else toast('Автосжатие Вкл (нужен файл lame.min.js в папке)');
        });
      } else {
        toast('Автосжатие: Выкл');
      }
    });
    wireSwitch('swResetSpeed', safeGetStorage('musica_v14_reset_speed') === '1', function (on) {
      safeSetStorage('musica_v14_reset_speed', on ? '1' : '0');
      toast('Сброс скорости: ' + (on ? 'Вкл' : 'Выкл'));
    });
    var _cfRow = document.getElementById('sCrossfadeSecRow');
    if (_cfRow) _cfRow.style.display = crossfadeEnabled ? '' : 'none';
    wireSwitch('swCrossfade', crossfadeEnabled, function (on) {
      crossfadeEnabled = on;
      if (_cfRow) _cfRow.style.display = on ? '' : 'none';
      safeSetStorage('musica_v14_crossfade', on ? '1' : '0');
      if (on) ensureWebAudioEq();
      if (!on && _masterGain && _audioCtx) _masterGain.gain.setTargetAtTime(1, _audioCtx.currentTime, 0.05);
      toast('Crossfade (' + crossfadeSec + ' сек): ' + (on ? 'Вкл' : 'Выкл'));
    });
    var sCfSel = document.getElementById('sCrossfadeSecSelect');
    if (sCfSel) {
      sCfSel.value = String(crossfadeSec);
      sCfSel.addEventListener('change', function () {
        crossfadeSec = Math.max(1, Math.min(12, parseFloat(sCfSel.value) || 3));
        safeSetStorage('musica_v14_crossfade_sec', String(crossfadeSec));
        toast('Crossfade: ' + crossfadeSec + ' сек');
      });
    }

    // Accent swatches
    var DEFAULT_ACCENT = '#fa2d48';
    function applyAccent(hex) {
      var col = hex || DEFAULT_ACCENT;
      document.documentElement.style.setProperty('--m-accent', col);
      document.documentElement.style.setProperty('--accent', col);
      safeSetStorage('musica_v14_accent', col);
      document.querySelectorAll('#settingsSwatches .s-swatch[data-accent]').forEach(function (sw) {
        sw.classList.toggle('is-selected', sw.dataset.accent.toLowerCase() === col.toLowerCase());
      });
      var av = document.getElementById('sAccentVal');
      if (av) av.textContent = col.toLowerCase() === DEFAULT_ACCENT ? 'Стандартный' : col.toUpperCase();
    }
    applyAccent(safeGetStorage('musica_v14_accent') || DEFAULT_ACCENT);
    document.querySelectorAll('#settingsSwatches .s-swatch[data-accent]').forEach(function (sw) {
      sw.addEventListener('click', function () { applyAccent(sw.dataset.accent); });
    });
    document.getElementById('sCustomAccent').addEventListener('input', function (e) { applyAccent(e.target.value); });
    document.getElementById('sResetAccentBtn').addEventListener('click', function () {
      applyAccent(DEFAULT_ACCENT);
      toast('Акцент сброшен');
    });

    // Selects
    var etSel = document.getElementById('sExtraTabSelect');
    etSel.value = safeGetStorage('musica_v14_extra_tab_val') || 'none';
    etSel.addEventListener('change', function () {
      safeSetStorage('musica_v14_extra_tab_val', etSel.value);
      applyExtraTab(etSel.value);
      toast('4-я вкладка: ' + etSel.options[etSel.selectedIndex].text);
    });


    var brSel = document.getElementById('sBitrateSelect');
    if (brSel) {
      brSel.value = safeGetStorage('musica_v14_bitrate') || '128';
      brSel.addEventListener('change', function () {
        safeSetStorage('musica_v14_bitrate', brSel.value);
        toast('Битрейт сжатия: ' + brSel.value + ' кбит/с');
      });
    }

    function _syncSelVal(selId, valId) {
      var s = document.getElementById(selId);
      var v = document.getElementById(valId);
      if (s && v && s.options && s.selectedIndex >= 0) v.textContent = s.options[s.selectedIndex].textContent;
    }
    _syncSelVal('sCrossfadeSecSelect', 'sCrossfadeSecVal');
    _syncSelVal('sExtraTabSelect', 'sExtraTabVal');
    _syncSelVal('sBitrateSelect', 'sBitrateVal');
    ['sCrossfadeSecSelect', 'sExtraTabSelect', 'sBitrateSelect'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('change', function () {
        _syncSelVal('sCrossfadeSecSelect', 'sCrossfadeSecVal');
        _syncSelVal('sExtraTabSelect', 'sExtraTabVal');
        _syncSelVal('sBitrateSelect', 'sBitrateVal');
      });
    });

    // Enhanced Duplicates Finder (v1.7: Exact vs Potential matching)
    function _findDuplicateGroups(tracks) {
      var exactGroups = [], potentialGroups = [], assigned = new Set();
      var arr = Array.isArray(tracks) ? tracks : [];
      var byHash = Object.create(null);
      arr.forEach(function (t) {
        if (!t || !t.sha256) return;
        var hash = String(t.sha256).toLowerCase();
        if (!/^[a-f0-9]{64}$/.test(hash)) return;
        if (!byHash[hash]) byHash[hash] = [];
        byHash[hash].push(t);
      });
      Object.keys(byHash).forEach(function (hash) {
        if (byHash[hash].length > 1) {
          exactGroups.push({ reason: 'Идентичные файлы: совпадает SHA-256', items: byHash[hash] });
          byHash[hash].forEach(function (t) { assigned.add(t.id); });
        }
      });
      var byMeta = Object.create(null);
      arr.forEach(function (t) {
        if (!t || assigned.has(t.id)) return;
        var title = _normMetaKey(t.title), artist = _normMetaKey(t.artist);
        if (!title || !artist) return;
        var key = title + '|' + artist;
        if (!byMeta[key]) byMeta[key] = [];
        byMeta[key].push(t);
      });
      Object.keys(byMeta).forEach(function (key) {
        var group = byMeta[key];
        if (group.length < 2) return;
        var allSizeKnown = group.every(function (t) { return Number(t.size) > 0; });
        var allDurationKnown = group.every(function (t) { return Number(t.duration) > 0; });
        var sameSize = allSizeKnown && group.every(function (t) { return Number(t.size) === Number(group[0].size); });
        var sameDuration = allDurationKnown && group.every(function (t) { return Math.abs(Number(t.duration) - Number(group[0].duration)) <= 1; });
        potentialGroups.push({
          reason: sameSize && sameDuration
            ? 'Совпадают название, исполнитель, размер и длительность; SHA-256 не подтверждён'
            : 'Совпадают название и исполнитель; размер или длительность различаются либо отсутствуют',
          items: group
        });
      });
      return { exact: exactGroups, potential: potentialGroups };
    }
    window.__musicaFindDuplicates = _findDuplicateGroups;

    async function _deleteDuplicateTrackIds(ids) {
      var list = Array.isArray(ids) ? ids.filter(Boolean) : [];
      if (!list.length) return;
      var idSet = new Set(list);
      var nextTracks = state.tracks.filter(function (x) { return !idSet.has(x.id); });
      var nextPlaylists = state.playlists.map(function (pl) {
        var copy = Object.assign({}, pl);
        if (Array.isArray(copy.tracks)) copy.tracks = copy.tracks.filter(function (x) { return !idSet.has(x); });
        return copy;
      });
      var audioSnapshot = [], coverSnapshot = [];
      for (var si = 0; si < list.length; si++) {
        var audioRec = await idbGetRecord('audio', list[si]);
        var coverRec = await idbGetRecord('covers', list[si]);
        if (audioRec) audioSnapshot.push(audioRec);
        if (coverRec) coverSnapshot.push(coverRec);
      }
      if (!await _idbDeleteIdsAtomic(list)) { toast('Не удалось удалить файлы из хранилища. Медиатека не изменена.'); return; }
      var nextState = Object.assign({}, state, { tracks: nextTracks, playlists: nextPlaylists });
      if (!safeSetStorage(STORE_KEY, JSON.stringify(nextState))) {
        var restored = await _idbPutRecordsAtomic({ audio: audioSnapshot, covers: coverSnapshot });
        toast(restored ? 'Не удалось сохранить изменения. Удалённые файлы возвращены.' : 'Ошибка сохранения и отката. Проверьте резервную копию.');
        return;
      }
      state = nextState;
      if (currentTrackId && idSet.has(currentTrackId)) {
        currentTrackId = state.tracks[0] ? state.tracks[0].id : null;
        if (!currentTrackId && audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); isPlaying = false; }
      }
      list.forEach(function (id) {
        try { if (blobUrls[id]) { URL.revokeObjectURL(blobUrls[id]); delete blobUrls[id]; } } catch (_) {}
        _audioMemAvailable.delete(id);
      });
      _invalidateLibCache(); renderAll(); updateSettingsStats(); toast('Удалено файлов: ' + list.length);
    }

    function _renderDupSection(title, cls, groups) {
      if (!groups.length) return '';
      return '<div style="font-size:12px;font-weight:700;opacity:0.75;margin:6px 2px 2px">' + escapeHtml(title) + ' (' + groups.length + ')</div>' +
        groups.map(function (g, gi) {
          var head = escapeHtml((g.items[0].title || 'Без названия') + ' — ' + (g.items[0].artist || 'Неизвестен'));
          var extraIds = g.items.slice(1).map(function (it) { return it.id; }).join(',');
          return '<div class="dup-group"><div style="display:flex;align-items:center;justify-content:space-between;gap:8px">' +
            '<div class="dup-group-head">' + head + ' (' + g.items.length + ')</div>' +
            (extraIds ? '<button type="button" class="dup-act" data-dup-sel-group="' + escapeHtml(extraIds) + '" style="flex-shrink:0">Выбрать копии</button>' : '') +
            '</div>' +
            '<div style="font-size:11px;opacity:0.62;margin:-3px 0 6px">' + escapeHtml(g.reason) + '</div>' +
            g.items.map(function (t, ti) {
              var sz = t.size ? (t.size / 1048576).toFixed(2) + ' МБ' : 'размер неизв.';
              var dur = t.duration ? fmtTime(t.duration) : '—:—';
              var hashTag = t.sha256 ? (' · #' + escapeHtml(String(t.sha256).slice(0, 6))) : '';
              return '<div class="dup-row">' +
                '<input type="checkbox" class="dup-chk" data-dup-chk="' + escapeHtml(t.id) + '" data-dup-kind="' + escapeHtml(cls) + '" data-dup-idx="' + ti + '" aria-label="Выбрать" style="width:18px;height:18px;flex-shrink:0;margin-right:4px">' +
                '<div class="dup-row-info"><div class="dup-row-title">' + escapeHtml(t.title || 'Без названия') + '</div>' +
                '<div class="dup-row-meta">' + escapeHtml(t.album || 'Без альбома') + ' · ' + dur + ' · ' + sz + hashTag + '</div></div>' +
                '<button type="button" class="dup-act" data-dup-play="' + escapeHtml(t.id) + '">Слушать</button>' +
                '<button type="button" class="dup-act del" data-dup-del="' + escapeHtml(t.id) + '">Удалить</button>' +
              '</div>';
            }).join('') + '</div>';
        }).join('');
    }

    function _openDuplicatesModal() {
      var ov = document.getElementById('dupModalOverlay');
      var listEl = document.getElementById('dupList');
      if (!ov || !listEl) return;
      var found = _findDuplicateGroups(state.tracks);
      if (!found.exact.length && !found.potential.length) {
        listEl.innerHTML = '<div class="empty-state-center" style="min-height:110px"><p>Точных и потенциальных дубликатов не найдено.</p></div>';
      } else {
        var toolbar = '<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;margin:0 0 8px">' +
          '<span id="dupSelCount" style="font-size:12px;opacity:0.78">Выбрано: 0</span>' +
          '<div style="display:flex;flex-wrap:wrap;gap:6px">' +
          '<button type="button" class="dup-act" id="dupSelExactBtn">Выбрать точные копии</button>' +
          '<button type="button" class="dup-act" id="dupClearSelBtn">Снять</button>' +
          '<button type="button" class="dup-act del" id="dupDelSelBtn" disabled>Удалить выбранные</button>' +
          '</div></div>';
        listEl.innerHTML = toolbar +
          _renderDupSection('Точные совпадения', 'exact', found.exact) +
          _renderDupSection('Потенциальные совпадения', 'potential', found.potential);

        var syncSelUi = function () {
          var chks = listEl.querySelectorAll('[data-dup-chk]:checked');
          var cntEl = document.getElementById('dupSelCount');
          var delBtn = document.getElementById('dupDelSelBtn');
          if (cntEl) cntEl.textContent = 'Выбрано: ' + chks.length;
          if (delBtn) delBtn.disabled = chks.length === 0;
        };
        listEl.querySelectorAll('[data-dup-chk]').forEach(function (chk) {
          chk.addEventListener('change', syncSelUi);
        });
        listEl.querySelectorAll('[data-dup-sel-group]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var ids = String(btn.dataset.dupSelGroup || '').split(',').filter(Boolean);
            ids.forEach(function (id) {
              var el = listEl.querySelector('[data-dup-chk="' + id.replace(/"/g, '') + '"]');
              if (el) el.checked = true;
            });
            syncSelUi();
          });
        });
        var selExactBtn = document.getElementById('dupSelExactBtn');
        if (selExactBtn) {
          selExactBtn.addEventListener('click', function () {
            listEl.querySelectorAll('[data-dup-chk][data-dup-kind="exact"]').forEach(function (el) {
              if (el.dataset.dupIdx !== '0') el.checked = true;
            });
            syncSelUi();
          });
        }
        var clrBtn = document.getElementById('dupClearSelBtn');
        if (clrBtn) {
          clrBtn.addEventListener('click', function () {
            listEl.querySelectorAll('[data-dup-chk]').forEach(function (el) { el.checked = false; });
            syncSelUi();
          });
        }
        var delSelBtn = document.getElementById('dupDelSelBtn');
        if (delSelBtn) {
          delSelBtn.addEventListener('click', async function () {
            var selectedIds = [];
            listEl.querySelectorAll('[data-dup-chk]:checked').forEach(function (el) {
              if (el.dataset.dupChk) selectedIds.push(el.dataset.dupChk);
            });
            if (!selectedIds.length) return;
            await _deleteDuplicateTrackIds(selectedIds);
            _openDuplicatesModal();
          });
        }
        listEl.querySelectorAll('[data-dup-play]').forEach(function (b) {
          b.addEventListener('click', function () { playTrackById(b.dataset.dupPlay); });
        });
        listEl.querySelectorAll('[data-dup-del]').forEach(function (b) {
          b.addEventListener('click', async function () {
            await _deleteDuplicateTrackIds([b.dataset.dupDel]);
            _openDuplicatesModal();
          });
        });
      }
      ov.classList.add('open');
      ov.setAttribute('aria-hidden', 'false');
    }
    var _dupBtn = document.getElementById('sFindDupBtn');
    if (_dupBtn) _dupBtn.addEventListener('click', _openDuplicatesModal);
    var _dupClose = document.getElementById('dupModalClose');
    if (_dupClose) _dupClose.addEventListener('click', function () {
      var ov = document.getElementById('dupModalOverlay');
      if (ov) { ov.classList.remove('open'); ov.setAttribute('aria-hidden', 'true'); }
    });

    // Diagnostics Modal
    var _diagBtn = document.getElementById('sDiagnosticsBtn');
    if (_diagBtn) _diagBtn.addEventListener('click', async function () {
      var ov = document.getElementById('diagModalOverlay');
      var box = document.getElementById('diagStatsBox');
      if (!ov || !box) return;
      var estTxt = 'Недоступно';
      try {
        if (navigator.storage && navigator.storage.estimate) {
          var est = await navigator.storage.estimate();
          estTxt = ((est.usage || 0) / 1048576).toFixed(1) + ' / ' + ((est.quota || 0) / 1048576).toFixed(0) + ' МБ';
        }
      } catch (_) {}
      var swTxt = ('serviceWorker' in navigator && navigator.serviceWorker.controller) ? 'Активен' : 'Неактивен';
      box.innerHTML =
        '<div class="modal-stat-row"><span>Версия приложения</span><span>1.7 Liquid Glass</span></div>' +
        '<div class="modal-stat-row"><span>Графический движок</span><span>WebGL2 HQ</span></div>' +
        '<div class="modal-stat-row"><span>Состояние подключения</span><span>' + (navigator.onLine ? 'Онлайн' : 'Офлайн') + '</span></div>' +
        '<div class="modal-stat-row"><span>Service Worker</span><span>' + swTxt + '</span></div>' +
        '<div class="modal-stat-row"><span>Хранилище браузера</span><span>' + estTxt + '</span></div>' +
        '<div class="modal-stat-row"><span>Записей аудио (память)</span><span>' + _audioMemAvailable.size + '</span></div>';
      ov.classList.add('open');
      ov.setAttribute('aria-hidden', 'false');
    });
    var _diagClose = document.getElementById('diagModalClose');
    if (_diagClose) _diagClose.addEventListener('click', function () {
      var ov = document.getElementById('diagModalOverlay');
      if (ov) { ov.classList.remove('open'); ov.setAttribute('aria-hidden', 'true'); }
    });

    // Split Backup Export / Validated Import
    function _abToB64(ab) {
      var bytes = new Uint8Array(ab);
      var bin = '';
      var chunk = 0x8000;
      for (var i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(bin);
    }
    function _b64ToAb(b64) {
      var bin = atob(b64);
      var len = bin.length;
      var bytes = new Uint8Array(len);
      for (var i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
      return bytes.buffer;
    }
    function _downloadJson(obj, filename) {
      var blob = new Blob([JSON.stringify(obj)], { type: 'application/json' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 1500);
    }
    var _BACKUP_SETTING_KEYS = [
      'musica_v14_theme', 'musica_v14_accent', 'musica_v14_cover_tint',
      'musica_v14_reset_speed', 'musica_v14_crossfade', 'musica_v14_crossfade_sec',
      'musica_v14_extra_tab_val', 'musica_v14_auto_compress', 'musica_v14_bitrate',
      'musica_v14_add_offline', 'musica_v14_shuffle', 'musica_v14_repeat',
      'musica_v14_eq_preset', 'musica_v14_plays', 'musica_v14_view_mode',
      'musica_v14_sort_field', 'musica_v14_sort_dir', 'musica_v14_filter_mode'
    ];
    function _collectBackupSettings() {
      var out = {};
      _BACKUP_SETTING_KEYS.forEach(function (k) {
        var v = safeGetStorage(k);
        if (v !== null && v !== undefined && v !== '') out[k] = v;
      });
      return out;
    }
    function _applyBackupSettings(settingsObj) {
      if (!settingsObj || typeof settingsObj !== 'object') return;
      _BACKUP_SETTING_KEYS.forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(settingsObj, k) && settingsObj[k] != null) {
          safeSetStorage(k, String(settingsObj[k]));
        }
      });
    }
    async function _sha256Hex(ab) {
      if (!window.crypto || !crypto.subtle) return '';
      var digest = await crypto.subtle.digest('SHA-256', ab);
      return Array.from(new Uint8Array(digest)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    }
    function _decodeCoverDataUrl(dataUrl) {
      if (typeof dataUrl !== 'string' || !/^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(dataUrl)) throw new Error('Некорректный формат обложки');
      var b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
      if (!b64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 === 1) throw new Error('Повреждены данные обложки');
      return _b64ToAb(b64);
    }
    async function _validateBackupObject(parsed) {
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Файл не содержит объект JSON');
      if (parsed.app && parsed.app !== 'MUSICA') throw new Error('Это резервная копия другого приложения');
      var srcState = parsed.state && typeof parsed.state === 'object' ? parsed.state : parsed;
      if (!Array.isArray(srcState.tracks)) throw new Error('В копии отсутствует список треков');
      var trackIds = new Set();
      for (var ti = 0; ti < srcState.tracks.length; ti++) {
        var tr = srcState.tracks[ti];
        if (!tr || typeof tr !== 'object' || tr.id == null || String(tr.id).trim() === '') throw new Error('Повреждена запись трека #' + (ti + 1));
        var id = String(tr.id);
        if (trackIds.has(id)) throw new Error('Повторяющийся ID трека: ' + id);
        trackIds.add(id);
      }
      if (srcState.playlists != null && !Array.isArray(srcState.playlists)) throw new Error('Некорректный список плейлистов');
      var audioProvided = Array.isArray(parsed.audio), coversProvided = Array.isArray(parsed.covers);
      var backupType = parsed.type === 'full' || parsed.type === 'metadata' ? parsed.type : (audioProvided ? 'full' : 'metadata');
      if (backupType === 'full' && !audioProvided) throw new Error('Полная копия не содержит аудиоданные');
      var audio = [], audioIds = new Set();
      if (audioProvided) for (var ai = 0; ai < parsed.audio.length; ai++) {
        var ar = parsed.audio[ai];
        if (!ar || ar.id == null || typeof ar.data !== 'string' || !ar.data) throw new Error('Повреждена аудиозапись #' + (ai + 1));
        var aid = String(ar.id);
        if (!trackIds.has(aid)) throw new Error('Аудиофайл не связан с треком: ' + aid);
        if (audioIds.has(aid)) throw new Error('Повторяющийся аудиофайл: ' + aid);
        audioIds.add(aid);
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(ar.data) || ar.data.length % 4 === 1) throw new Error('Некорректный Base64 аудио: ' + aid);
        var ab; try { ab = _b64ToAb(ar.data); } catch (_) { throw new Error('Не удалось декодировать аудио: ' + aid); }
        if (ar.size != null && Number(ar.size) !== ab.byteLength) throw new Error('Размер аудио не совпадает: ' + aid);
        if (ar.sha256) { var ah = await _sha256Hex(ab); if (!ah || ah.toLowerCase() !== String(ar.sha256).toLowerCase()) throw new Error('Контрольная сумма аудио не совпадает: ' + aid); }
        audio.push({ id: ar.id, buffer: ab, mime: ar.mime || 'audio/mpeg', name: ar.name || (aid + '.mp3'), size: ab.byteLength });
      }
      var covers = [], coverIds = new Set();
      if (coversProvided) for (var ci = 0; ci < parsed.covers.length; ci++) {
        var cv = parsed.covers[ci];
        if (!cv || cv.id == null || typeof cv.dataUrl !== 'string') throw new Error('Повреждена обложка #' + (ci + 1));
        var cid = String(cv.id); if (!trackIds.has(cid)) continue;
        if (coverIds.has(cid)) throw new Error('Повторяющаяся обложка: ' + cid);
        coverIds.add(cid);
        var cb = _decodeCoverDataUrl(cv.dataUrl);
        if (cv.sha256) { var ch = await _sha256Hex(cb); if (!ch || ch.toLowerCase() !== String(cv.sha256).toLowerCase()) throw new Error('Контрольная сумма обложки не совпадает: ' + cid); }
        covers.push({ id: cv.id, dataUrl: cv.dataUrl });
      }
      return {
        app: parsed.app || 'MUSICA', version: String(parsed.version || 'legacy'), type: backupType,
        state: { tracks: srcState.tracks, playlists: Array.isArray(srcState.playlists) ? srcState.playlists : [], customCategories: Array.isArray(srcState.customCategories) ? srcState.customCategories : [] },
        settings: parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings) ? parsed.settings : null,
        covers: covers, coversProvided: coversProvided, audio: audio, audioProvided: audioProvided
      };
    }
    async function _buildBackupPayload(includeAudio) {
      var coverRecords = await idbGetAllRecordsStrict('covers');
      var payload = {
        app: 'MUSICA', version: '1.7', type: includeAudio ? 'full' : 'metadata', exportedAt: new Date().toISOString(),
        state: { tracks: state.tracks, playlists: state.playlists, customCategories: Array.isArray(state.customCategories) ? state.customCategories : [] },
        settings: _collectBackupSettings(), covers: []
      };
      for (var ci = 0; ci < coverRecords.length; ci++) {
        var cv = coverRecords[ci]; if (!cv || !cv.id || !cv.dataUrl) continue;
        var cb = _decodeCoverDataUrl(cv.dataUrl);
        payload.covers.push({ id: cv.id, dataUrl: cv.dataUrl, sha256: await _sha256Hex(cb) || undefined });
      }
      if (includeAudio) {
        payload.audio = [];
        var audioRecords = await idbGetAllRecordsStrict('audio');
        var audioMap = new Map(audioRecords.map(function (r) { return [String(r.id), r]; }));
        for (var ti = 0; ti < state.tracks.length; ti++) {
          var track = state.tracks[ti], rec = audioMap.get(String(track.id));
          if (!rec) throw new Error('В IndexedDB отсутствует аудиофайл: ' + (track.title || track.id));
          var ab = rec.buffer;
          if (ab instanceof Blob) ab = await ab.arrayBuffer();
          if (ArrayBuffer.isView(ab)) ab = ab.buffer.slice(ab.byteOffset, ab.byteOffset + ab.byteLength);
          if (!(ab instanceof ArrayBuffer)) throw new Error('Некорректные аудиоданные: ' + track.id);
          payload.audio.push({ id: rec.id, mime: rec.mime || 'audio/mpeg', name: rec.name || (rec.id + '.mp3'), size: ab.byteLength, data: _abToB64(ab), sha256: await _sha256Hex(ab) || undefined });
        }
      }
      return payload;
    }
    async function _restoreBackupSafely(b) {
      var oldState = state;
      var oldAudio = await idbGetAllRecordsStrict('audio');
      var oldCovers = await idbGetAllRecordsStrict('covers');
      var oldSettings = {}; _BACKUP_SETTING_KEYS.forEach(function (k) { oldSettings[k] = safeGetStorage(k); });
      var trackIds = new Set(b.state.tracks.map(function (t) { return String(t.id); }));
      var replacements = {};
      if (b.type === 'full') { replacements.audio = b.audio; replacements.covers = b.coversProvided ? b.covers : []; }
      else if (b.coversProvided) replacements.covers = b.covers;
      if (Object.keys(replacements).length && !await _idbReplaceStoresAtomic(replacements)) throw new Error('Ошибка записи IndexedDB. Исходная библиотека не изменена.');
      if (b.type !== 'full') {
        var curAudio = await idbGetAllRecordsStrict('audio');
        var orphanAudio = curAudio.filter(function (r) { return r && r.id && !trackIds.has(String(r.id)); }).map(function (r) { return r.id; });
        var curCovers = b.coversProvided ? [] : await idbGetAllRecordsStrict('covers');
        var orphanCovers = curCovers.filter(function (r) { return r && r.id && !trackIds.has(String(r.id)); }).map(function (r) { return r.id; });
        if ((orphanAudio.length || orphanCovers.length) && !await _idbDeleteIdsAtomic(orphanAudio.concat(orphanCovers))) {
          await _idbReplaceStoresAtomic({ audio: oldAudio, covers: oldCovers });
          throw new Error('Не удалось очистить устаревшие файлы. Предыдущие данные возвращены.');
        }
      }
      var nextState = Object.assign({}, state, { tracks: b.state.tracks, playlists: b.state.playlists, customCategories: b.state.customCategories });
      if (!safeSetStorage(STORE_KEY, JSON.stringify(nextState))) {
        await _idbReplaceStoresAtomic({ audio: oldAudio, covers: oldCovers });
        throw new Error('Не удалось сохранить состояние. Предыдущие хранилища возвращены.');
      }
      if (b.settings) {
        var settingsOk = true;
        _BACKUP_SETTING_KEYS.forEach(function (k) { if (Object.prototype.hasOwnProperty.call(b.settings, k) && b.settings[k] != null && !safeSetStorage(k, String(b.settings[k]))) settingsOk = false; });
        if (!settingsOk) {
          await _idbReplaceStoresAtomic({ audio: oldAudio, covers: oldCovers });
          safeSetStorage(STORE_KEY, JSON.stringify(oldState));
          _BACKUP_SETTING_KEYS.forEach(function (k) { if (oldSettings[k] == null) { try { localStorage.removeItem(k); } catch (_) {} } else safeSetStorage(k, oldSettings[k]); });
          throw new Error('Не удалось сохранить настройки. Предыдущая библиотека возвращена.');
        }
      }
      state = nextState; _invalidateLibCache();
      Object.keys(blobUrls).forEach(function (k) { try { URL.revokeObjectURL(blobUrls[k]); } catch (_) {} });
      blobUrls = {}; _blobUrlOrder.length = 0; _audioMemAvailable.clear();
      if (b.type === 'full') b.audio.forEach(function (r) { _audioMemAvailable.add(r.id); });
      renderAll(); updateSettingsStats();
    }

    document.getElementById('sExportMetaBackupBtn').addEventListener('click', async function () {
      try {
        var payload = await _buildBackupPayload(false);
        _downloadJson(payload, 'musica_v1.7_backup.json');
        toast('Копия медиатеки сохранена');
      } catch (err) {
        toast('Ошибка экспорта: ' + (err && err.message ? err.message : 'не удалось прочитать данные'));
      }
    });
    document.getElementById('sExportFullBackupBtn').addEventListener('click', async function () {
      try {
        var payload = await _buildBackupPayload(true);
        _downloadJson(payload, 'musica_v1.7_full_backup.json');
        toast('Полная резервная копия сохранена');
      } catch (err) {
        toast('Полная копия не создана: ' + (err && err.message ? err.message : 'ошибка чтения данных'));
      }
    });

    var _pendingBackup = null;
    document.getElementById('sImportBackupBtn').addEventListener('click', function () {
      document.getElementById('sBackupFileInput').click();
    });
    document.getElementById('sBackupFileInput').addEventListener('change', function (e) {
      var f = e.target.files && e.target.files[0];
      if (!f) return;
      var reader = new FileReader();
      reader.onload = async function () {
        try {
          var parsed = JSON.parse(String(reader.result));
          var validated = await _validateBackupObject(parsed);
          var audioBytes = validated.audio.reduce(function (acc, a) {
            return acc + (a && a.size ? a.size : Math.round(((a && a.data) || '').length * 0.75));
          }, 0);
          var warnSpace = '';
          try {
            if (navigator.storage && navigator.storage.estimate && audioBytes > 0) {
              var est = await navigator.storage.estimate();
              var avail = (est.quota || 0) - (est.usage || 0);
              if (avail > 0 && audioBytes > avail * 0.9) warnSpace = 'Внимание: может не хватить свободного места!';
            }
          } catch (_) {}
          _pendingBackup = validated;
          var ov = document.getElementById('backupConfirmOverlay');
          var stBox = document.getElementById('backupConfirmStats');
          if (stBox) {
            stBox.innerHTML =
              '<div class="modal-stat-row"><span>Тип копии</span><span>' + (validated.type === 'full' ? 'Полная (с аудио и обложками)' : 'Метаданные медиатеки') + '</span></div>' +
              '<div class="modal-stat-row"><span>Версия файла</span><span>' + escapeHtml(validated.version) + '</span></div>' +
              '<div class="modal-stat-row"><span>Треков</span><span>' + validated.state.tracks.length + '</span></div>' +
              '<div class="modal-stat-row"><span>Плейлистов</span><span>' + validated.state.playlists.length + '</span></div>' +
              '<div class="modal-stat-row"><span>Обложек (IDB)</span><span>' + (validated.coversProvided ? validated.covers.length : 'не включены') + '</span></div>' +
              (validated.type === 'full' ? '<div class="modal-stat-row"><span>Аудиофайлов</span><span>' + validated.audio.length + ' (' + (audioBytes / 1048576).toFixed(1) + ' МБ)</span></div>' : '<div style="font-size:11px;opacity:.72;margin-top:6px">Локальное аудио с совпадающими ID треков сохранится; файлы без соответствующих треков будут удалены.</div>') +
              (warnSpace ? '<div style="color:#ff453a;font-size:12px;margin-top:4px">' + warnSpace + '</div>' : '');
          }
          if (ov) { ov.classList.add('open'); ov.setAttribute('aria-hidden', 'false'); }
        } catch (err) {
          toast('Ошибка проверки файла: ' + (err && err.message ? err.message : 'неверный формат'));
        }
      };
      reader.readAsText(f);
      e.target.value = '';
    });
    var _bkCancel = document.getElementById('backupConfirmCancel');
    if (_bkCancel) _bkCancel.addEventListener('click', function () {
      _pendingBackup = null;
      var ov = document.getElementById('backupConfirmOverlay');
      if (ov) { ov.classList.remove('open'); ov.setAttribute('aria-hidden', 'true'); }
    });
    var _bkOk = document.getElementById('backupConfirmOk');
    if (_bkOk) _bkOk.addEventListener('click', async function () {
      if (!_pendingBackup) return;
      var b = _pendingBackup; _pendingBackup = null;
      var ov = document.getElementById('backupConfirmOverlay');
      if (ov) { ov.classList.remove('open'); ov.setAttribute('aria-hidden', 'true'); }
      try {
        await _restoreBackupSafely(b);
        toast('Резервная копия восстановлена');
      } catch (err) {
        toast('Восстановление отменено: ' + (err && err.message ? err.message : 'ошибка'));
      }
    });
  }

  var _segMotionRef = null;
  var _switchMotionRefs = [];
  var _segBtnsRef = null;
  var _segLastW = 0;
  var _segLastH = 0;
  var _segLastIdx = -1;
  var _settingsControlsWarmed = false;
  function relayoutSettingsSeg() {}

  function updateSettingsStats() {
    var sv = document.getElementById('sStorageVal');
    if (sv) sv.textContent = state.tracks.length + ' шт.';
    var ns = document.getElementById('sNetStatusVal');
    if (ns) ns.textContent = navigator.onLine ? 'Онлайн' : 'Офлайн';
    var pv = document.getElementById('sStatPlaysVal');
    if (pv) pv.textContent = String(parseInt(safeGetStorage('musica_v14_plays') || '0', 10));
    var av = document.getElementById('sStatArtistVal');
    if (av) {
      var playsMap = {};
      var best = '—', maxP = 0;
      state.tracks.forEach(function (t) {
        var name = String(t.artist || '').trim() || 'Неизвестен';
        var p = parseInt(t.plays, 10) || 0;
        playsMap[name] = (playsMap[name] || 0) + p;
        if (playsMap[name] > maxP) { maxP = playsMap[name]; best = name; }
      });
      av.textContent = maxP > 0 ? best : 'Нет прослушиваний';
    }
  }

  function openSettings() {
    updateSettingsStats();
    document.body.classList.add('settings-open');
    var _bgShell = document.querySelector('.app-shell');
    var _bgDock = document.querySelector('.tabbar-dock');
    if (_bgShell) _bgShell.setAttribute('data-lg-ignore', '');
    if (_bgDock) _bgDock.setAttribute('data-lg-ignore', '');
    settingsBackdrop.classList.add('open');
    settingsSheet.classList.add('open');
    initSettingsControls();
    var _sBody = document.getElementById('settingsBody');
    var _sBlur = document.getElementById('settingsBlurBar');
    if (_sBody && _sBlur) {
      if (!_sBody._blurWired) {
        _sBody._blurWired = true;
        _sBody.addEventListener('scroll', function () {
          var o = Math.max(0, Math.min(1, _sBody.scrollTop / 42));
          _sBlur.style.opacity = o.toFixed(3);
          settingsSheet.classList.toggle('is-scrolled', _sBody.scrollTop > 6);
          settingsSheet.classList.toggle('has-compact-title', _sBody.scrollTop > 26);
        }, { passive: true });
      }
      _sBlur.style.opacity = Math.max(0, Math.min(1, _sBody.scrollTop / 42)).toFixed(3);
      settingsSheet.classList.toggle('is-scrolled', _sBody.scrollTop > 6);
      settingsSheet.classList.toggle('has-compact-title', _sBody.scrollTop > 26);
    }
    var _needFirstWarm = !_settingsControlsWarmed;
    if (_needFirstWarm || _segLastW === 0) {
      relayoutSettingsSeg(false);
    }
    requestAnimationFrame(function () {
      if (typeof wakeGlassFor === 'function') { try { wakeGlassFor(settingsSheet); } catch (e) {} }
      else {
        try { if (engine && engine.invalidate) engine.invalidate(); } catch (e) {}
        try { if (engine && engine.wake) engine.wake(); } catch (e) {}
      }
    });
    setTimeout(function () {
      if (settingsSheet.classList.contains('open') && typeof wakeGlassFor === 'function') {
        try { wakeGlassFor(settingsSheet); } catch (e) {}
      }
    }, 360);
    if (!_settingsControlsWarmed) {
      if (window._settingsWarmTimer) clearTimeout(window._settingsWarmTimer);
      window._settingsWarmTimer = setTimeout(function () {
        try {
          _settingsControlsWarmed = true;
          relayoutSettingsSeg(false);
          _switchMotionRefs.forEach(function (sw) {
            if (sw && typeof sw.layout === 'function') sw.layout();
            if (sw && typeof sw.warm === 'function') sw.warm();
          });
          if (engine && engine.invalidate) engine.invalidate();
          if (engine && engine.wake) engine.wake();
        } catch (e) {}
      }, 360);
    }
  }
  function closeSettings() {
    document.body.classList.remove('settings-open');
    var _bgShellC = document.querySelector('.app-shell');
    var _bgDockC = document.querySelector('.tabbar-dock');
    if (_bgShellC) _bgShellC.removeAttribute('data-lg-ignore');
    if (_bgDockC) _bgDockC.removeAttribute('data-lg-ignore');
    settingsBackdrop.classList.remove('open');
    settingsSheet.classList.remove('open');
    if (typeof _releaseStuckGlassGlow === 'function') _releaseStuckGlassGlow();
    /* Keep WebGL2 surfaces warm without forcing full sheet canvas blink on close */
  }

  if (settingsSheet) attachSheetSwipe(settingsSheet, closeSettings, settingsBackdrop);

  // Replace toast stub on gear button with real Settings sheet open
  var oldGear = document.getElementById('btnHomeSettings');
  var newGear = oldGear.cloneNode(true);
  oldGear.parentNode.replaceChild(newGear, oldGear);
  newGear.addEventListener('click', openSettings);

  document.getElementById('settingsCloseBtn').addEventListener('click', closeSettings);
  settingsBackdrop.addEventListener('click', closeSettings);
  document.getElementById('clearLocalTracksBtn').addEventListener('click', function () {
    var ov = document.getElementById('clearConfirmOverlay');
    var box = document.getElementById('clearConfirmStats');
    var totalBytes = state.tracks.reduce(function (acc, t) { return acc + (t.size || 0); }, 0);
    if (box) {
      box.innerHTML =
        '<div class="modal-stat-row"><span>Треков</span><span>' + state.tracks.length + '</span></div>' +
        '<div class="modal-stat-row"><span>Плейлистов</span><span>' + state.playlists.length + '</span></div>' +
        '<div class="modal-stat-row"><span>Примерный объём файлов</span><span>' + (totalBytes / 1048576).toFixed(1) + ' МБ</span></div>';
    }
    if (ov) { ov.classList.add('open'); ov.setAttribute('aria-hidden', 'false'); }
  });
  var _clrCancel = document.getElementById('clearConfirmCancel');
  if (_clrCancel) _clrCancel.addEventListener('click', function () {
    var ov = document.getElementById('clearConfirmOverlay');
    if (ov) { ov.classList.remove('open'); ov.setAttribute('aria-hidden', 'true'); }
  });
  var _clrOk = document.getElementById('clearConfirmOk');
  if (_clrOk) _clrOk.addEventListener('click', async function () {
    var ov = document.getElementById('clearConfirmOverlay');
    if (ov) { ov.classList.remove('open'); ov.setAttribute('aria-hidden', 'true'); }
    state.tracks = [];
    state.playlists = [];
    currentTrackId = null;
    isPlaying = false;
    if (audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); }
    Object.keys(blobUrls).forEach(function (k) { try { URL.revokeObjectURL(blobUrls[k]); } catch (_) {} });
    blobUrls = {}; _blobUrlOrder.length = 0;
    _audioMemAvailable.clear();
    await Promise.all([idbClearStore('audio'), idbClearStore('covers')]);
    saveStore();
    renderAll();
    updateSettingsStats();
    closeSettings();
    toast('Медиатека очищена');
  });

  var _savedAcc = safeGetStorage('musica_v14_accent'); if (_savedAcc) { document.documentElement.style.setProperty('--m-accent', _savedAcc); document.documentElement.style.setProperty('--accent', _savedAcc); }
  applyThemeMode(themeMode, true);


  /* Matte glass ('headerFrost' / 'headerOrb') is now the sole standard */

  /* === WebGL Pre-Warm on Load (fixes cold-start low FPS & first-tap lag) === */
  (function warmUpLiquidGlass() {
    var ticks = 0;
    function step() {
      ticks++;
      try {
        if (engine && engine.invalidate) engine.invalidate();
        if (engine && engine.wake) engine.wake();
        if (engine && typeof engine.draw === 'function') engine.draw();
      } catch (e) {}
      if (ticks < 2) {
        requestAnimationFrame(step);
      } else {
        document.documentElement.classList.remove('is-booting');
      }
    }
    requestAnimationFrame(step);
  })();


  /* === Immediate scroll-lock when dragging floating glass controls + root pull-down bounce lock (iOS WKWebView safe) === */
  var _lgDragLock = false;
  var _rootTouchStartY = 0;
  var _inInnerScroller = false;
  var _lgDragSel = '#morphLeftBack, #hdrHomePill, #hdrLibPill, #hdrLibSubPill, #hdrSearchPill, #morphRightMore, #navHeader .m-orb, #navHeader .m-pill, #navHeader .m-slot, #tabBar, #miniPlayer, #colTabBtn, #colMiniPill, #colSearchBtn, #lgSearchCancel, .lg-orb, .lg-group, .lg-group-btn, .tabbtn, .mp-btn, .ps-btn, .ps-play, .pl-modal-btn';
  var _innerScrollSel = '.sub-sheet-body, .settings-body, .player-sheet, .add-music-sheet, .pl-picker-list, .ctx-menu, .lib-popover';
  document.addEventListener('touchstart', function (e) {
    var tgt = e.target;
    _rootTouchStartY = (e.touches && e.touches.length) ? e.touches[0].clientY : 0;
    _inInnerScroller = !!(tgt && typeof tgt.closest === 'function' && tgt.closest(_innerScrollSel));
    if (tgt && typeof tgt.closest === 'function' && tgt.closest(_lgDragSel)) {
      _lgDragLock = true;
    }
  }, { passive: true, capture: true });
  document.addEventListener('touchmove', function (e) {
    if (_lgDragLock && e.cancelable) {
      e.preventDefault();
      return;
    }
    if (!_inInnerScroller && e.touches && e.touches.length === 1 && e.cancelable) {
      var curY = e.touches[0].clientY;
      var sy = window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
      if (sy <= 0 && curY > _rootTouchStartY) {
        e.preventDefault();
      }
    }
  }, { passive: false, capture: true });
  ['touchend', 'touchcancel', 'pointerup', 'pointercancel'].forEach(function (ev) {
    document.addEventListener(ev, function () { _lgDragLock = false; _inInnerScroller = false; }, { passive: true, capture: true });
  });
  var _activeGlassPtrId = null;
  document.addEventListener('pointerdown', function (e) {
    if (e.target && typeof e.target.closest === 'function' && e.target.closest(_lgDragSel)) {
      _activeGlassPtrId = e.pointerId;
    }
  }, { passive: true, capture: true });
  function _releaseStuckGlassGlow() { _activeGlassPtrId = null; }
  ['touchend', 'touchcancel'].forEach(function (ev) {
    document.addEventListener(ev, function (e) {
      if (!e.touches || e.touches.length === 0) _releaseStuckGlassGlow();
    }, { passive: true, capture: true });
  });
  document.addEventListener('pointerup', function () {
    _releaseStuckGlassGlow();
    _activeGlassPtrId = null;
  }, { passive: true, capture: true });
  document.addEventListener('pointercancel', function () {
    _releaseStuckGlassGlow();
    _activeGlassPtrId = null;
  }, { passive: true, capture: true });
  window.addEventListener('blur', function () {
    _lgDragLock = false;
    _inInnerScroller = false;
    _releaseStuckGlassGlow();
    _activeGlassPtrId = null;
  });


  /* === Playlist Folder Long-Press Context Menu === */
  var plCtxOverlay = document.getElementById('plCtxOverlay');
  var plCtxMenu = document.getElementById('plCtxMenu');
  var plCtxTitle = document.getElementById('plCtxTitle');
  var _ctxPlId = null;
  var _plLpTimer = 0;
  var _plLpFired = false;

  function openPlCtxMenu(plId) {
    var pl = state.playlists.find(function (x) { return x.id === plId; });
    if (!pl || !plCtxOverlay || !plCtxMenu) return;
    _ctxPlId = plId;
    if (plCtxTitle) plCtxTitle.textContent = pl.name || 'Плейлист';
    ensureRealGlass(plCtxMenu, 24, false);
    plCtxOverlay.classList.add('open');
    plCtxOverlay.setAttribute('aria-hidden', 'false');
    wakeGlassFor(plCtxMenu);
  }
  function closePlCtxMenu() {
    if (!plCtxOverlay) return;
    plCtxOverlay.classList.remove('open');
    plCtxOverlay.setAttribute('aria-hidden', 'true');
  }
  if (plCtxOverlay) {
    plCtxOverlay.addEventListener('click', function (e) { if (e.target === plCtxOverlay) closePlCtxMenu(); });
  }
  var _pcOpen = document.getElementById('plCtxOpen');
  if (_pcOpen) _pcOpen.addEventListener('click', function () {
    var id = _ctxPlId; closePlCtxMenu();
    if (id && typeof window._renderOpenPlaylist === 'function') window._renderOpenPlaylist(id);
  });
  var _pcAdd = document.getElementById('plCtxAdd');
  if (_pcAdd) _pcAdd.addEventListener('click', function () {
    var id = _ctxPlId; closePlCtxMenu();
    if (id && typeof window._openPlPicker === 'function') window._openPlPicker(id);
  });
  var _pcRen = document.getElementById('plCtxRename');
  if (_pcRen) _pcRen.addEventListener('click', function () {
    var id = _ctxPlId; closePlCtxMenu();
    if (id && typeof window._openPlRename === 'function') window._openPlRename(id);
  });
  var _pcDel = document.getElementById('plCtxDelete');
  if (_pcDel) _pcDel.addEventListener('click', function () {
    var id = _ctxPlId; closePlCtxMenu();
    if (id && typeof window._openPlDelete === 'function') window._openPlDelete(id);
  });

  // Delegate long-press on any playlist folder or list row ([data-pl-id])
  var _plStartX = 0, _plStartY = 0;
  document.addEventListener('touchstart', function (e) {
    var btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-pl-id]') : null;
    if (!btn || !e.touches || e.touches.length !== 1) return;
    _plLpFired = false;
    _plStartX = e.touches[0].clientX;
    _plStartY = e.touches[0].clientY;
    var pid = btn.dataset.plId;
    clearTimeout(_plLpTimer);
    _plLpTimer = setTimeout(function () {
      _plLpFired = true;
      if (navigator.vibrate) try { navigator.vibrate(14); } catch (err) {}
      openPlCtxMenu(pid);
    }, 480);
  }, { passive: true });
  document.addEventListener('touchmove', function (e) {
    if (!_plLpTimer || !e.touches || !e.touches.length) return;
    if (Math.abs(e.touches[0].clientX - _plStartX) > 10 || Math.abs(e.touches[0].clientY - _plStartY) > 10) {
      clearTimeout(_plLpTimer);
      _plLpTimer = 0;
    }
  }, { passive: true });
  ['touchend', 'touchcancel'].forEach(function (ev) {
    document.addEventListener(ev, function () {
      clearTimeout(_plLpTimer);
      _plLpTimer = 0;
    }, { passive: true });
  });
  document.addEventListener('contextmenu', function (e) {
    var btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-pl-id]') : null;
    if (btn) {
      e.preventDefault();
      openPlCtxMenu(btn.dataset.plId);
    }
  });
  document.addEventListener('click', function (e) {
    if (_plLpFired) {
      var btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('[data-pl-id]') : null;
      if (btn) {
        e.preventDefault();
        e.stopPropagation();
        _plLpFired = false;
      }
    }
  }, true);

  /* === Interactive iOS Edge Swipe Back (UiUiSpring velocity-aware pop / snap-back) === */
  var _esActive = false, _esDragging = false, _esStartX = 0, _esStartY = 0, _esLastX = 0, _esLastT = 0, _esVelX = 0, _esTarget = null, _esDx = 0, _esCancelSpring = null;
  var _esSpring = window.UiUiSpring.fromResponse(0.30, 0.88);
  function _getSwipeTarget() {
    if (activeTab === 'library' && activeLibSection) return document.getElementById('libSub');
    if (activeTab === 'search' && activeSearchSub) return document.getElementById('searchSub');
    return null;
  }
  document.addEventListener('touchstart', function (e) {
    if (_esCancelSpring) { _esCancelSpring(); _esCancelSpring = null; }
    _esActive = false; _esDragging = false; _esTarget = null; _esDx = 0; _esVelX = 0;
    if (!e.touches || e.touches.length !== 1) return;
    var et = e.target;
    if (et && et.closest && et.closest('input, textarea, select, [role="slider"], .ps-seek, .lg-slider, .ctx-menu')) return;
    var tx = e.touches[0].clientX;
    var tgt = _getSwipeTarget();
    if (tgt && tx <= 40) {
      _esActive = true;
      _esStartX = _esLastX = tx;
      _esStartY = e.touches[0].clientY;
      _esLastT = performance.now();
      _esTarget = tgt;
    }
  }, { passive: true, capture: true });
  document.addEventListener('touchmove', function (e) {
    if (!_esActive || !_esTarget || !e.touches || !e.touches.length) return;
    var now = performance.now();
    var tx = e.touches[0].clientX;
    var dx = tx - _esStartX;
    var dy = e.touches[0].clientY - _esStartY;
    if (!_esDragging) {
      if (Math.abs(dy) > 14 && Math.abs(dy) > Math.abs(dx)) {
        _esActive = false; _esTarget = null; return;
      }
      if (dx > 8) {
        _esDragging = true;
        _esTarget.style.transition = 'none';
        _esTarget.style.willChange = 'transform';
        _esTarget.style.boxShadow = '-16px 0 36px rgba(0, 0, 0, 0.35)';
      }
    }
    if (_esDragging) {
      if (e.cancelable) e.preventDefault();
      var dtSec = Math.max(0.004, (now - _esLastT) / 1000);
      var instV = (tx - _esLastX) / dtSec; // px/s
      _esVelX = _esVelX * 0.35 + instV * 0.65;
      _esDx = Math.max(0, dx);
      _esTarget.style.transform = 'translate3d(' + _esDx.toFixed(1) + 'px, 0, 0)';
      _esLastX = tx;
      _esLastT = now;
    }
  }, { passive: false, capture: true });
  ['touchend', 'touchcancel'].forEach(function (ev) {
    document.addEventListener(ev, function () {
      if (!_esActive || !_esTarget) { _esActive = false; _esDragging = false; return; }
      var tgt = _esTarget;
      var dx = _esDx;
      var staleMs = performance.now() - _esLastT;
      var vPxSec = staleMs > 90 ? 0 : Math.max(-1800, Math.min(3400, _esVelX));
      var wasDrag = _esDragging;
      _esActive = false; _esDragging = false; _esTarget = null; _esDx = 0; _esVelX = 0;
      if (!wasDrag) return;

      var w = window.innerWidth || 390;
      var shouldPop = (dx > Math.min(110, w * 0.28)) || (vPxSec > 480 && dx > 36);
      tgt.style.transition = 'none';
      if (shouldPop) {
        _esCancelSpring = window.UiUiSpring.animate({
          from: dx,
          to: w,
          velocity: Math.max(vPxSec, 400),
          spring: _esSpring,
          onUpdate: function (val) {
            tgt.style.transform = 'translate3d(' + val.toFixed(1) + 'px, 0, 0)';
          },
          onDone: function () {
            _esCancelSpring = null;
            if (navHeader) navHeader.classList.add('hdr-no-anim');
            var backBtn = document.getElementById('morphLeftBack');
            if (backBtn) backBtn.click();
            tgt.style.transition = 'none';
            tgt.style.transform = '';
            tgt.style.boxShadow = '';
            tgt.style.willChange = '';
            requestAnimationFrame(function () {
              requestAnimationFrame(function () {
                if (navHeader) navHeader.classList.remove('hdr-no-anim');
                tgt.style.transition = '';
              });
            });
          }
        });
      } else {
        _esCancelSpring = window.UiUiSpring.animate({
          from: dx,
          to: 0,
          velocity: vPxSec,
          spring: _esSpring,
          onUpdate: function (val) {
            tgt.style.transform = 'translate3d(' + val.toFixed(1) + 'px, 0, 0)';
          },
          onDone: function () {
            _esCancelSpring = null;
            tgt.style.transition = '';
            tgt.style.transform = '';
            tgt.style.boxShadow = '';
            tgt.style.willChange = '';
          }
        });
      }
    }, { passive: true, capture: true });
  });

  /* === Lab Track Context Menu (long-press / •••) === */
  var ctxOverlay = document.getElementById('ctxOverlay');
  var ctxTrackId = null;
  var _lpTimer = 0;

  function openTrackContextMenu(tid) {
    var tr = _findTrackById(tid);
    if (!tr || !ctxOverlay) return;
    ctxTrackId = tid;
    var art = document.getElementById('ctxArt');
    art.innerHTML = tr.cover
      ? '<img src="' + safeImgSrc(tr.cover) + '" alt="" decoding="async">'
      : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M19 3v11.5a3.5 3.5 0 11-2-3.16V6.8l-8 1.6v8.1a3.5 3.5 0 11-2-3.16V6.2c0-.72.5-1.35 1.2-1.5l9.5-1.9A1.2 1.2 0 0119 3z"/></svg>';
    document.getElementById('ctxTitle').textContent = tr.title || 'Без названия';
    document.getElementById('ctxSub').textContent = (tr.artist || 'Неизвестен') + (tr.album ? ' · ' + tr.album : '');
    document.getElementById('ctxFavLabel').textContent = tr.fav ? 'Убрать из избранного' : 'В избранное';
    ensureCtxGlass();
    var _orbOpen = document.getElementById('ctxCloseBtn'); if (_orbOpen) _orbOpen.hidden = true;
    var _srcRow = document.querySelector('.track-row[data-tid="' + tid + '"], .track-row[data-id="' + tid + '"], [data-track-id="' + tid + '"]');
    // Mirror exact cover artwork from source row if tr.cover wasn't already populated
    if (_srcRow && ctxArt && !tr.cover) {
      var _rowArt = _srcRow.querySelector('.track-art, .t-art, .art, .track-cover, .cover');
      if (_rowArt) {
        var _rowImg = _rowArt.querySelector('img');
        if (_rowImg && _rowImg.src) {
          ctxArt.innerHTML = '<img src="' + safeImgSrc(_rowImg.src) + '" alt="" decoding="async">';
        } else if (_rowArt.innerHTML && _rowArt.innerHTML.trim()) {
          ctxArt.innerHTML = _rowArt.innerHTML;
          if (_rowArt.style && _rowArt.style.background) ctxArt.style.background = _rowArt.style.background;
        }
      }
    }
    var _ctxStack = document.getElementById('ctxStack') || ctxOverlay.querySelector('.ctx-stack');
    if (_srcRow && _ctxStack && !(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)) {
      var _sr = _srcRow.getBoundingClientRect();
      _ctxStack.style.transition = 'none';
      _ctxStack.style.opacity = '0.2';
      _ctxStack.style.transform = 'none';
      ctxOverlay.classList.add('open'); document.documentElement.classList.add('ctx-open'); document.body.classList.add('ctx-open');
      var _stRect = _ctxStack.getBoundingClientRect();
      var _originX = Math.max(0, Math.min(_stRect.width, (_sr.left + _sr.width / 2) - _stRect.left));
      var _originY = Math.max(0, Math.min(_stRect.height, (_sr.top + _sr.height / 2) - _stRect.top));
      var _dy = (_sr.top + _sr.height / 2) - (_stRect.top + _stRect.height * 0.25);
      _dy = Math.max(-220, Math.min(220, _dy));
      _ctxStack.style.transformOrigin = _originX.toFixed(1) + 'px ' + _originY.toFixed(1) + 'px';
      _ctxStack.style.transform = 'translate3d(0, ' + _dy.toFixed(1) + 'px, 0) scale(0.86)';
      void _ctxStack.offsetWidth;
      _ctxStack.style.transition = '';
      _ctxStack.style.opacity = '1';
      _ctxStack.style.transform = 'translate3d(0, 0, 0) scale(1)';
      setTimeout(function () {
        _ctxStack.style.transform = '';
        _ctxStack.style.opacity = '';
        _ctxStack.style.transformOrigin = '';
        ensureCtxGlass();
      }, 320);
    } else {
      ctxOverlay.classList.add('open'); document.documentElement.classList.add('ctx-open'); document.body.classList.add('ctx-open');
    }
    if (window.UiUiFeedback) window.UiUiFeedback.impact('medium');
    trackDrive(document.getElementById('ctxStack'), 480);
    try { if (engine && engine.invalidate) engine.invalidate(); } catch (e) {}
    try { if (engine && engine.wake) engine.wake(); } catch (e) {}
  }
  var _ctxGlassMounted = false;
  function _syncMenuGlassFallback(el) {
    if (!el) return;
    var c = el.querySelector('[data-lg-layer] canvas');
    var ok = !!(c && c.width > 0 && c.height > 0 && el.hasAttribute('data-lg-surface'));
    el.classList.toggle('lg-menu-fallback', !ok);
  }
  function ensureCtxGlass() {
    var mat = 'headerFrost';
    var th = currentTheme();
    var prev = ctxOverlay ? ctxOverlay.querySelector('.ctx-preview') : null;
    var menu = ctxOverlay ? ctxOverlay.querySelector('.ctx-menu') : null;
    if (!_ctxGlassMounted) {
      _ctxGlassMounted = true;
      if (prev) {
        var gPrev = api.glass(prev, { radius: 24, material: mat, appearance: th, interactive: false });
        glassHandles.push({ el: prev, handle: gPrev, radius: 24 });
      }
      if (menu) {
        var gMenu = api.glass(menu, { radius: 24, material: mat, appearance: th, interactive: false });
        glassHandles.push({ el: menu, handle: gMenu, radius: 24 });
      }
    }
    [prev, menu].forEach(function (el) {
      if (!el) return;
      _syncMenuGlassFallback(el);
      requestAnimationFrame(function () { _syncMenuGlassFallback(el); });
      setTimeout(function () {
        _syncMenuGlassFallback(el);
        for (var i = 0; i < glassHandles.length; i++) {
          var it = glassHandles[i];
          if (it && it.handle && it.el === el) {
            try { it.handle.update({ radius: 24, material: 'headerFrost', appearance: currentTheme(), interactive: false }); } catch (e) {}
          }
        }
      }, 220);
    });
  }
  function closeTrackContextMenu() {
    if (ctxOverlay) ctxOverlay.classList.remove('open'); document.documentElement.classList.remove('ctx-open'); document.body.classList.remove('ctx-open');
    var _orbClose = document.getElementById('ctxCloseBtn'); if (_orbClose) _orbClose.hidden = true;
    ctxTrackId = null;
    releaseAllDrives();
  }
  if (ctxOverlay) {
    ctxOverlay.addEventListener('click', function (e) {
      if (!e.target || !e.target.closest || !e.target.closest('.ctx-preview, .ctx-menu')) {
        closeTrackContextMenu();
      }
    });
    ctxOverlay.addEventListener('touchmove', function (e) {
      if (ctxOverlay.classList.contains('open') && e.cancelable) {
        e.preventDefault();
      }
    }, { passive: false });
    ctxOverlay.addEventListener('wheel', function (e) {
      if (ctxOverlay.classList.contains('open') && e.cancelable) {
        e.preventDefault();
      }
    }, { passive: false });
    // UiUi ActionScrubbingHandoff: scrub across context menu rows in one continuous gesture
    var _scrubActive = false;
    var _scrubItem = null;
    function _clearScrub() {
      if (_scrubItem) {
        _scrubItem.classList.remove('is-scrub-active');
        _scrubItem = null;
      }
    }
    ctxOverlay.addEventListener('touchmove', function (e) {
      if (!ctxOverlay.classList.contains('open') || !e.touches || !e.touches.length) return;
      var t = e.touches[0];
      var hit = document.elementFromPoint(t.clientX, t.clientY);
      var item = hit && hit.closest ? hit.closest('.ctx-item') : null;
      if (item !== _scrubItem) {
        _clearScrub();
        if (item) {
          _scrubActive = true;
          _scrubItem = item;
          item.classList.add('is-scrub-active');
          if (window.UiUiFeedback) window.UiUiFeedback.selection();
        }
      }
    }, { passive: true });
    ctxOverlay.addEventListener('touchend', function () {
      if (_scrubActive && _scrubItem) {
        var target = _scrubItem;
        _clearScrub();
        _scrubActive = false;
        target.click();
      } else {
        _clearScrub();
        _scrubActive = false;
      }
    }, { passive: true });
  }
  var ctxCloseBtn = document.getElementById('ctxCloseBtn');
  if (ctxCloseBtn) ctxCloseBtn.addEventListener('click', closeTrackContextMenu);

  document.getElementById('ctxPlayNext').addEventListener('click', function () {
    var tr = _findTrackById(ctxTrackId);
    closeTrackContextMenu();
    if (!tr) return;
    var curIdx = state.tracks.findIndex(function (x) { return x.id === currentTrackId; });
    var tIdx = state.tracks.findIndex(function (x) { return x.id === tr.id; });
    if (tIdx >= 0 && curIdx >= 0 && tIdx !== curIdx + 1) {
      state.tracks.splice(tIdx, 1);
      var newCur = state.tracks.findIndex(function (x) { return x.id === currentTrackId; });
      state.tracks.splice(newCur + 1, 0, tr);
      saveStore();
    }
    toast('Будет играть следующим');
  });
  document.getElementById('ctxFav').addEventListener('click', function () {
    var tr = _findTrackById(ctxTrackId);
    closeTrackContextMenu();
    if (!tr) return;
    tr.fav = !tr.fav;
    saveStore(); renderAll(); renderPlayerSheet();
    toast(tr.fav ? 'Добавлено в любимые' : 'Убрано из любимых');
  });
  var _ctxSim = document.getElementById('ctxSimilar'); if (_ctxSim) _ctxSim.addEventListener('click', function () { if (ctxTrackId) _showSimilarForTrack(ctxTrackId); });
  document.getElementById('ctxEdit').addEventListener('click', function () {
    var id = ctxTrackId;
    closeTrackContextMenu();
    if (id && typeof openEditSheet === 'function') {
      openPlayer();
      setTimeout(function () { openEditSheet(id); }, 120);
    }
  });
  document.getElementById('ctxShare').addEventListener('click', function () {
    var id = ctxTrackId;
    closeTrackContextMenu();
    if (id) shareTrackFile(id, false);
  });
  document.getElementById('ctxDelete').addEventListener('click', function () {
    var id = ctxTrackId;
    closeTrackContextMenu();
    if (!id) return;
    state.tracks = state.tracks.filter(function (x) { return x.id !== id; });
    try { if (blobUrls[id]) { URL.revokeObjectURL(blobUrls[id]); delete blobUrls[id]; } } catch (e) {}
    idbDelRecord('audio', id);
    idbDelRecord('covers', id);
    if (currentTrackId === id) {
      currentTrackId = state.tracks[0] ? state.tracks[0].id : null;
      if (!currentTrackId && audioEl) { audioEl.pause(); audioEl.removeAttribute('src'); isPlaying = false; }
    }
    saveStore(); renderAll(); renderMpState(); renderPlayerSheet();
    toast('Трек удалён');
  });

  // Delegated long-press (420ms) on any track row + tap on ••• button
  document.addEventListener('touchstart', function (e) {
    var row = e.target && e.target.closest ? e.target.closest('.track-row[data-tid], .home-n-row[data-play-id]') : null;
    if (!row || e.target.closest('button')) return;
    var tid = row.dataset.tid || row.dataset.playId;
    if (!tid) return;
    clearTimeout(_lpTimer);
    _lpTimer = setTimeout(function () {
      openTrackContextMenu(tid);
      if (navigator.vibrate) try { navigator.vibrate(14); } catch (_) {}
    }, 420);
  }, { passive: true });
  ['touchmove', 'touchend', 'touchcancel'].forEach(function (ev) {
    document.addEventListener(ev, function () { clearTimeout(_lpTimer); }, { passive: true });
  });
  document.addEventListener('click', function (e) {
    var moreBtn = e.target && e.target.closest ? e.target.closest('.home-n-more[data-fav-id], .track-more-btn[data-ctx-id], [data-ctx-id]') : null;
    if (!moreBtn) return;
    e.stopPropagation();
    e.preventDefault();
    var id = moreBtn.dataset.ctxId || moreBtn.dataset.favId;
    if (id) openTrackContextMenu(id);
  }, true);
  document.addEventListener('contextmenu', function (e) {
    var row = e.target && e.target.closest ? e.target.closest('.track-row[data-tid], .home-n-row[data-play-id]') : null;
    if (!row) return;
    e.preventDefault();
    openTrackContextMenu(row.dataset.tid || row.dataset.playId);
  });

  // === iOS Safari Native App Cleanup: prevent browser zoom, loupe & UI selection ===
  (function () {
    function isEditableTarget(el) {
      if (!el || !el.closest) return false;
      var hit = el.closest('input, textarea, select, [contenteditable="true"]');
      if (!hit) return false;
      if (hit.tagName === 'INPUT') {
        var t = (hit.type || 'text').toLowerCase();
        return t === 'text' || t === 'search' || t === 'url' || t === 'email' || t === 'number' || t === 'password' || t === 'tel';
      }
      return true;
    }
    document.addEventListener('gesturestart', function (e) { e.preventDefault(); }, { passive: false });
    document.addEventListener('gesturechange', function (e) { e.preventDefault(); }, { passive: false });
    document.addEventListener('selectstart', function (e) {
      if (!isEditableTarget(e.target)) e.preventDefault();
    }, true);
    document.addEventListener('contextmenu', function (e) {
      if (!isEditableTarget(e.target)) e.preventDefault();
    });
  })();

  renderAll();

  // Reveal UI smoothly on the first painted frame, then hydrate IDB covers after paint.
  requestAnimationFrame(function () {
    document.documentElement.classList.remove('is-booting');
    // Let the 120ms reveal fade finish cleanly before touching IndexedDB
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(function () { hydrateFromIDB(); }, { timeout: 220 });
    } else {
      setTimeout(hydrateFromIDB, 140);
    }
    try { if (engine && engine.invalidate) engine.invalidate(); } catch (e) {}
    try { if (engine && engine.wake) engine.wake(); } catch (e) {}
    try {
      if (api && typeof api.glassDrawn === 'function') {
        var drawnP = api.glassDrawn();
        if (drawnP && typeof drawnP.then === 'function') {
          drawnP.then(function () {
            if (!syncWebGLFallbackState()) {
              setTimeout(function () {
                if (engine && !engine.hasDrawn) document.documentElement.classList.add('no-webgl-glass');
              }, 350);
            }
          });
        } else {
          syncWebGLFallbackState();
        }
      } else {
        document.documentElement.classList.add('no-webgl-glass');
      }
    } catch (e) {
      document.documentElement.classList.add('no-webgl-glass');
    }
    // Safety net: if WebGL2 never drew a frame after boot, switch cleanly to CSS fallback
    setTimeout(function () {
      if (!engine || engine.contextLost || !engine.hasDrawn) {
        document.documentElement.classList.add('no-webgl-glass');
      }
    }, 1200);
  });

  // Defer non-critical glass/UI pre-warming until the main thread is idle.
  var runIdleWarm = function () {
    try { ensureToastGlass(); } catch (e) {}
    try { ensureSearchGlass(); } catch (e) {}
    try { if (typeof tabMotion !== 'undefined' && tabMotion && typeof tabMotion.warm === 'function') tabMotion.warm(); } catch (e) {}
    try { initSettingsControls(); } catch (e) {}
    try { relayoutSettingsSeg(); } catch (e) {}
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(runIdleWarm, { timeout: 320 });
  } else {
    setTimeout(runIdleWarm, 180);
  }

  /* === MUSICA v16.19: UiUi Runtime Interaction Pack === */

  // 1. Unified UiUiFeedback (Impact / Selection / Notification)
  window.UiUiFeedback = {
    _vib: function (pattern) {
      try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) {}
    },
    impact: function (style) {
      var p = style === 'heavy' ? 14 : (style === 'medium' ? 10 : 6);
      this._vib(p);
    },
    selection: function () {
      this._vib(5);
    },
    notification: function (type) {
      if (type === 'error') this._vib([12, 40, 18]);
      else if (type === 'warning') this._vib([10, 35, 10]);
      else this._vib([8, 28, 12]);
    }
  };

  // 2. FlexInteraction: rubber-band directional press/drag squash & stretch
  (function initUiUiFlex() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var FLEX_SEL = '.lg-orb, .pl-folder-card, .ps-btn, .ps-play';
    var active = null;
    function clampRubber(v, max) {
      var s = v < 0 ? -1 : 1;
      var a = Math.abs(v);
      return s * (1 - 1 / (a / max + 1)) * max;
    }
    document.addEventListener('pointerdown', function (e) {
      if (e.button && e.button !== 0) return;
      var el = e.target && e.target.closest ? e.target.closest(FLEX_SEL) : null;
      if (!el || (el.closest && el.closest('#navHeader, .sub-sheet-head, .settings-head, .add-music-head, .lg-search-row, #lgSearchPill, #lgSearchCancel, #tabBar, #miniPlayer, #miniPlayerDock, #collapsedDock, #colTabBtn, #colMiniPill, #colSearchBtn'))) return;
      if (active && active.cancel) active.cancel();
      active = {
        el: el,
        sx: e.clientX,
        sy: e.clientY,
        tx: 0,
        ty: 0,
        cancel: null
      };
      el.classList.add('uiui-flex-active');
      el.style.transform = 'scale(0.965)';
    }, { passive: true });
    document.addEventListener('pointermove', function (e) {
      if (!active) return;
      var dx = clampRubber(e.clientX - active.sx, 14);
      var dy = clampRubber(e.clientY - active.sy, 14);
      active.tx = dx;
      active.ty = dy;
      var mag = Math.min(1, Math.hypot(dx, dy) / 14);
      var sx = 0.965 + mag * 0.045 * (Math.abs(dx) / (Math.abs(dx) + Math.abs(dy) + 0.001));
      var sy = 0.965 + mag * 0.045 * (Math.abs(dy) / (Math.abs(dx) + Math.abs(dy) + 0.001));
      active.el.style.transform = 'translate3d(' + (dx * 0.55).toFixed(1) + 'px, ' + (dy * 0.55).toFixed(1) + 'px, 0) scale(' + sx.toFixed(3) + ', ' + sy.toFixed(3) + ')';
    }, { passive: true });
    function releaseFlex() {
      if (!active) return;
      var cur = active;
      active = null;
      var startX = cur.tx * 0.55;
      var startY = cur.ty * 0.55;
      if (window.UiUiSpring && typeof window.UiUiSpring.animate === 'function') {
        cur.cancel = window.UiUiSpring.animate({
          from: 1,
          to: 0,
          velocity: 0,
          spring: window.UiUiSpring.fromResponse(0.28, 0.72),
          onUpdate: function (p) {
            var sc = 1 - 0.035 * p;
            cur.el.style.transform = 'translate3d(' + (startX * p).toFixed(1) + 'px, ' + (startY * p).toFixed(1) + 'px, 0) scale(' + sc.toFixed(3) + ')';
          },
          onDone: function () {
            cur.el.classList.remove('uiui-flex-active');
            cur.el.style.transform = '';
          }
        });
      } else {
        cur.el.classList.remove('uiui-flex-active');
        cur.el.style.transform = '';
      }
    }
    document.addEventListener('pointerup', releaseFlex, { passive: true });
    document.addEventListener('pointercancel', releaseFlex, { passive: true });
  })();

  // 3. PassthroughScrollInteraction: forward vertical drag over sticky header into active list
  (function initPassthroughScroll() {
    var header = document.querySelector('.header-row.is-sticky');
    if (!header) return;
    var active = false, lastY = 0;
    header.addEventListener('touchstart', function (e) {
      if (!e.touches || e.touches.length !== 1) return;
      if (e.target && e.target.closest && e.target.closest('button, a, input, #morphLeftBack, #hdrHomePill, #hdrLibPill, #hdrLibSubPill, #hdrSearchPill, #morphRightMore, .m-orb, .m-pill, .m-slot, .lg-orb, .lg-group, .lg-group-btn')) return;
      active = true;
      lastY = e.touches[0].clientY;
    }, { passive: true });
    header.addEventListener('touchmove', function (e) {
      if (_lgDragLock || !active || !e.touches || !e.touches.length) return;
      var y = e.touches[0].clientY;
      var dy = lastY - y;
      lastY = y;
      if (Math.abs(dy) < 0.5) return;
      var scroller = document.querySelector('.tab-view.active, .lib-sub.open, .search-sub.open');
      if (scroller && scroller.scrollHeight > scroller.clientHeight) {
        scroller.scrollTop += dy;
      } else {
        window.scrollBy(0, dy);
      }
    }, { passive: true });
    header.addEventListener('touchend', function () { active = false; }, { passive: true });
    header.addEventListener('touchcancel', function () { active = false; }, { passive: true });
  })();

  // 4. LiquidMorphAnimation: anchor popover transform-origin to tapped trigger button
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('#morphRightMore, #hdrHomePill, #hdrLibPill, #hdrLibSubPill, #hdrSearchPill, [aria-haspopup="menu"]') : null;
    if (!btn) return;
    var rect = btn.getBoundingClientRect();
    var vw = window.innerWidth || 390;
    var xPct = Math.round(Math.max(10, Math.min(95, ((rect.left + rect.width / 2) / vw) * 100)));
    document.querySelectorAll('.lib-popover').forEach(function (pop) {
      pop.style.setProperty('--morph-origin', xPct + '% 0%');
    });
  }, true);


  

})();

