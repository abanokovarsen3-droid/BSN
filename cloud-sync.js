/* MUSICA v1.8 — Cloud Sync (Yandex Disk REST API) + Integrated Online Search (Internet Archive) + Direct URL Import */
(function () {
  'use strict';

  var CFG_KEY = 'musica_v18_cloud_cfg';
  var QUEUE_KEY = 'musica_v18_upload_queue';
  var STORE_KEY = 'musica_v14_step1_store';
  var IDB_NAME = 'musica_v14_db';
  var IDB_VER = 3;
  var YANDEX_API = 'https://cloud-api.yandex.net/v1/disk/resources';
  var AUDIO_EXT_RE = /\.(mp3|m4a|flac|wav|ogg|aac|opus)$/i;

  var DEFAULT_CFG = {
    provider: 'yandex',
    token: '',
    folder: '/MUSICA',
    proxyUrl: '',
    autoSyncOnLoad: true,
    autoUpload: true,
    autoRestoreDeleted: true,
    lastSyncAt: 0,
    lastStatus: 'Не подключено'
  };

  var _syncBusy = false;
  var _searchBusy = false;
  var _searchMode = 'local'; // 'local' | 'online'
  var _searchTimer = null;
  var _searchAbort = null;

  function loadCfg() {
    try {
      var raw = localStorage.getItem(CFG_KEY);
      if (!raw) return Object.assign({}, DEFAULT_CFG);
      return Object.assign({}, DEFAULT_CFG, JSON.parse(raw));
    } catch (_) {
      return Object.assign({}, DEFAULT_CFG);
    }
  }

  function saveCfg(cfg) {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (_) {}
  }

  function normalizeFolder(p) {
    var s = String(p || '/MUSICA').trim();
    if (!s) s = '/MUSICA';
    if (s[0] !== '/') s = '/' + s;
    s = s.replace(/\/+/g, '/').replace(/\/$/, '');
    return s || '/MUSICA';
  }

  function proxiedUrl(url, cfg) {
    var p = String((cfg && cfg.proxyUrl) || '').trim();
    if (!p) return url;
    if (p.indexOf('{url}') !== -1) return p.replace('{url}', encodeURIComponent(url));
    return p.replace(/\/$/, '') + '/' + url;
  }

  function showToast(msg) {
    var el = document.getElementById('mcToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'mcToast';
      el.className = 'mc-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.classList.add('is-show');
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.classList.remove('is-show'); }, 3000);
  }

  function fmtBytes(n) {
    if (!n || !isFinite(n)) return '0 Б';
    var u = ['Б', 'КБ', 'МБ', 'ГБ'];
    var i = 0;
    var v = n;
    while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
    return v.toFixed(i === 0 ? 0 : 1) + ' ' + u[i];
  }

  function sanitizeFileName(name) {
    return String(name || 'track.mp3')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'track.mp3';
  }

  function parseArtistTitle(fileName) {
    var base = String(fileName || '').replace(AUDIO_EXT_RE, '').replace(/_/g, ' ').trim();
    var parts = base.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) {
      return { artist: parts[0].trim(), title: parts.slice(1).join(' - ').trim() };
    }
    return { artist: 'Неизвестный исполнитель', title: base || 'Без названия' };
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function escapeAttr(s) { return escapeHtml(s); }

  async function sha256Hex(ab) {
    if (!window.crypto || !crypto.subtle) return '';
    try {
      var hash = await crypto.subtle.digest('SHA-256', ab);
      return Array.from(new Uint8Array(hash)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    } catch (_) {
      return '';
    }
  }

  function openIDB() {
    return new Promise(function (resolve) {
      if (!('indexedDB' in window)) return resolve(null);
      try {
        var req = indexedDB.open(IDB_NAME, IDB_VER);
        req.onupgradeneeded = function (e) {
          var db = e.target.result;
          if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('covers')) db.createObjectStore('covers', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
        };
        req.onsuccess = function () { resolve(req.result); };
        req.onerror = function () { resolve(null); };
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function idbGetAll(store) {
    var db = await openIDB();
    if (!db) return [];
    return new Promise(function (resolve) {
      try {
        var req = db.transaction(store, 'readonly').objectStore(store).getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { resolve([]); };
      } catch (_) { resolve([]); }
    });
  }

  async function idbGetKeys(store) {
    var db = await openIDB();
    if (!db) return [];
    return new Promise(function (resolve) {
      try {
        var req = db.transaction(store, 'readonly').objectStore(store).getAllKeys();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { resolve([]); };
      } catch (_) { resolve([]); }
    });
  }

  async function idbPut(store, record) {
    var db = await openIDB();
    if (!db) return false;
    return new Promise(function (resolve) {
      try {
        var tx = db.transaction(store, 'readwrite');
        tx.objectStore(store).put(record);
        tx.oncomplete = function () { resolve(true); };
        tx.onerror = function () { resolve(false); };
        tx.onabort = function () { resolve(false); };
      } catch (_) { resolve(false); }
    });
  }

  function loadStore() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      var obj = raw ? JSON.parse(raw) : {};
      if (!Array.isArray(obj.tracks)) obj.tracks = [];
      if (!Array.isArray(obj.playlists)) obj.playlists = [];
      return obj;
    } catch (_) {
      return { tracks: [], playlists: [] };
    }
  }

  function saveStore(obj) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(obj));
      return true;
    } catch (_) {
      return false;
    }
  }

  function loadQueue() {
    try {
      var arr = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
      return Array.isArray(arr) ? arr : [];
    } catch (_) {
      return [];
    }
  }

  function saveQueue(arr) {
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(arr)); } catch (_) {}
  }

  function enqueueUpload(trackId) {
    if (!trackId) return;
    var q = loadQueue();
    if (q.indexOf(trackId) === -1) {
      q.push(trackId);
      saveQueue(q);
    }
  }

  /* ── Storage Persistence & Quota ─────────────────────────────── */
  async function requestPersistence() {
    var persisted = false;
    try {
      if (navigator.storage && typeof navigator.storage.persisted === 'function') {
        persisted = await navigator.storage.persisted();
        if (!persisted && typeof navigator.storage.persist === 'function') {
          persisted = await navigator.storage.persist();
        }
      }
    } catch (_) {}
    updateStorageUI(persisted);
    return persisted;
  }

  async function updateStorageUI(persistedFlag) {
    var el = document.getElementById('mcStorageInfo');
    var bar = document.getElementById('mcStorageBar');
    if (!el) return;
    try {
      if (!navigator.storage || typeof navigator.storage.estimate !== 'function') {
        el.textContent = 'Браузер не сообщает размер хранилища';
        return;
      }
      var est = await navigator.storage.estimate();
      var used = est.usage || 0;
      var quota = est.quota || 0;
      var pct = quota > 0 ? Math.min(100, Math.max(2, (used / quota) * 100)) : 0;
      var isP = typeof persistedFlag === 'boolean' ? persistedFlag : (navigator.storage.persisted ? await navigator.storage.persisted() : false);
      el.textContent = fmtBytes(used) + ' из ' + fmtBytes(quota) + ' · ' + (isP ? 'Защита активна' : 'Обычный кэш');
      if (bar) bar.style.width = pct.toFixed(1) + '%';
    } catch (_) {
      el.textContent = 'Не удалось определить квоту';
    }
  }

  /* ── Yandex Disk REST API ────────────────────────────────────── */
  async function yandexFetch(url, opts, cfg) {
    var headers = Object.assign({}, (opts && opts.headers) || {});
    if (cfg && cfg.token) headers.Authorization = 'OAuth ' + cfg.token.trim();
    return fetch(proxiedUrl(url, cfg), Object.assign({}, opts || {}, { headers: headers }));
  }

  async function yandexEnsureFolder(folder, cfg) {
    var norm = normalizeFolder(folder);
    var res = await yandexFetch(YANDEX_API + '?path=' + encodeURIComponent(norm) + '&limit=1000', { method: 'GET' }, cfg);
    if (res.status === 200) return res.json();
    if (res.status === 404) {
      var mk = await yandexFetch(YANDEX_API + '?path=' + encodeURIComponent(norm), { method: 'PUT' }, cfg);
      if (mk.status === 201 || mk.status === 409) {
        var r2 = await yandexFetch(YANDEX_API + '?path=' + encodeURIComponent(norm) + '&limit=1000', { method: 'GET' }, cfg);
        if (r2.ok) return r2.json();
      }
      throw new Error('Не удалось создать папку ' + norm + ' (HTTP ' + mk.status + ')');
    }
    if (res.status === 401) throw new Error('Неверный OAuth-токен Яндекса');
    throw new Error('Ошибка Яндекс Диска: HTTP ' + res.status);
  }

  async function yandexGetDownloadHref(remotePath, cfg) {
    var res = await yandexFetch(YANDEX_API + '/download?path=' + encodeURIComponent(remotePath), { method: 'GET' }, cfg);
    if (!res.ok) throw new Error('Не удалось получить ссылку на скачивание (HTTP ' + res.status + ')');
    var data = await res.json();
    return data.href;
  }

  async function yandexUploadBlob(remotePath, blob, cfg) {
    var res = await yandexFetch(YANDEX_API + '/upload?path=' + encodeURIComponent(remotePath) + '&overwrite=true', { method: 'GET' }, cfg);
    if (!res.ok) throw new Error('Не удалось получить URL загрузки (HTTP ' + res.status + ')');
    var data = await res.json();
    if (!data || !data.href) throw new Error('Пустой URL загрузки от Яндекса');
    var putRes = await fetch(proxiedUrl(data.href, cfg), { method: 'PUT', body: blob });
    if (!putRes.ok && putRes.status !== 201 && putRes.status !== 202) {
      throw new Error('Ошибка загрузки файла (HTTP ' + putRes.status + ')');
    }
    return true;
  }

  function remoteNameForTrack(tr, audioRec) {
    if (tr && tr.cloudName) return tr.cloudName;
    if (audioRec && audioRec.name && AUDIO_EXT_RE.test(audioRec.name)) return sanitizeFileName(audioRec.name);
    var base = ((tr && tr.artist) ? tr.artist + ' - ' : '') + ((tr && tr.title) || 'track');
    return sanitizeFileName(base + '.mp3');
  }

  function setStatus(text) {
    var el = document.getElementById('mcSyncStatus');
    if (el) el.textContent = text;
  }

  async function syncWithYandex(opts) {
    opts = opts || {};
    var cfg = loadCfg();
    if (!cfg.token || !cfg.token.trim()) {
      setStatus('Укажите OAuth-токен Яндекса');
      if (!opts.silent) showToast('Сначала добавьте OAuth-токен в настройках облака');
      return { ok: false, reason: 'no_token' };
    }
    if (_syncBusy) return { ok: false, reason: 'busy' };
    if (!navigator.onLine) {
      setStatus('Офлайн — синхронизация отложена');
      return { ok: false, reason: 'offline' };
    }

    _syncBusy = true;
    setStatus('Подключение к Яндекс Диску…');
    var folder = normalizeFolder(cfg.folder);
    var uploaded = 0;
    var restored = 0;
    var errors = 0;

    try {
      var dir = await yandexEnsureFolder(folder, cfg);
      var items = (dir && dir._embedded && Array.isArray(dir._embedded.items)) ? dir._embedded.items : [];
      var cloudAudioMap = {};
      var manifestItem = null;

      items.forEach(function (it) {
        if (it.type !== 'file') return;
        if (it.name === 'library.json') manifestItem = it;
        else if (AUDIO_EXT_RE.test(it.name)) cloudAudioMap[it.name.toLowerCase()] = it;
      });

      var store = loadStore();
      var localAudioKeys = new Set(await idbGetKeys('audio'));
      var localAudioAll = await idbGetAll('audio');
      var localAudioById = {};
      localAudioAll.forEach(function (rec) { localAudioById[rec.id] = rec; });

      var remoteManifest = null;
      if (manifestItem) {
        try {
          var mHref = await yandexGetDownloadHref(folder + '/library.json', cfg);
          var mResp = await fetch(proxiedUrl(mHref, cfg));
          if (mResp.ok) remoteManifest = await mResp.json();
        } catch (_) {}
      }

      if (opts.forceRestore || cfg.autoRestoreDeleted) {
        var knownLocalIds = new Set(store.tracks.map(function (t) { return t.id; }));
        var knownLocalSha = new Set(store.tracks.map(function (t) { return t.sha256; }).filter(Boolean));
        var knownCloudNames = new Set(store.tracks.map(function (t) { return (t.cloudName || '').toLowerCase(); }).filter(Boolean));

        if (remoteManifest && Array.isArray(remoteManifest.tracks)) {
          remoteManifest.tracks.forEach(function (rt) {
            if (!rt || !rt.id) return;
            if (!knownLocalIds.has(rt.id) && !(rt.sha256 && knownLocalSha.has(rt.sha256))) {
              store.tracks.push(rt);
              knownLocalIds.add(rt.id);
              if (rt.sha256) knownLocalSha.add(rt.sha256);
              if (rt.cloudName) knownCloudNames.add(rt.cloudName.toLowerCase());
            }
          });
          if (Array.isArray(remoteManifest.playlists) && store.playlists.length === 0 && remoteManifest.playlists.length > 0) {
            store.playlists = remoteManifest.playlists;
          }
        }

        for (var i = 0; i < store.tracks.length; i++) {
          var tr = store.tracks[i];
          if (localAudioKeys.has(tr.id)) continue;
          var cname = (tr.cloudName || remoteNameForTrack(tr, null)).toLowerCase();
          var cItem = cloudAudioMap[cname];
          if (!cItem) {
            var keys = Object.keys(cloudAudioMap);
            for (var k = 0; k < keys.length; k++) {
              var cand = cloudAudioMap[keys[k]];
              if (tr.size && cand.size && Math.abs(cand.size - tr.size) < 128) { cItem = cand; break; }
            }
          }
          if (!cItem) continue;
          try {
            setStatus('Восстановление: ' + (tr.title || cItem.name));
            var dHref = await yandexGetDownloadHref(cItem.path || (folder + '/' + cItem.name), cfg);
            var dResp = await fetch(proxiedUrl(dHref, cfg));
            if (!dResp.ok) throw new Error('HTTP ' + dResp.status);
            var buf = await dResp.arrayBuffer();
            var sha = tr.sha256 || await sha256Hex(buf);
            await idbPut('audio', { id: tr.id, buffer: buf, mime: dResp.headers.get('content-type') || 'audio/mpeg', name: cItem.name, size: buf.byteLength });
            tr.cloudName = cItem.name;
            tr.cloudSyncedAt = Date.now();
            tr.size = tr.size || buf.byteLength;
            tr.sha256 = sha;
            localAudioKeys.add(tr.id);
            knownCloudNames.add(cItem.name.toLowerCase());
            restored++;
          } catch (_) { errors++; }
        }

        var cloudKeys = Object.keys(cloudAudioMap);
        for (var j = 0; j < cloudKeys.length; j++) {
          var fItem = cloudAudioMap[cloudKeys[j]];
          if (knownCloudNames.has(fItem.name.toLowerCase())) continue;
          var dup = store.tracks.some(function (t) {
            return (t.cloudName && t.cloudName.toLowerCase() === fItem.name.toLowerCase()) ||
              (t.size && fItem.size && t.size === fItem.size);
          });
          if (dup) continue;
          try {
            setStatus('Загрузка из облака: ' + fItem.name);
            var fHref = await yandexGetDownloadHref(fItem.path || (folder + '/' + fItem.name), cfg);
            var fResp = await fetch(proxiedUrl(fHref, cfg));
            if (!fResp.ok) throw new Error('HTTP ' + fResp.status);
            var fBuf = await fResp.arrayBuffer();
            var fSha = await sha256Hex(fBuf);
            if (fSha && knownLocalSha.has(fSha)) continue;
            var meta = parseArtistTitle(fItem.name);
            var newId = 'yd_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
            await idbPut('audio', { id: newId, buffer: fBuf, mime: fResp.headers.get('content-type') || 'audio/mpeg', name: fItem.name, size: fBuf.byteLength });
            store.tracks.push({
              id: newId, title: meta.title, artist: meta.artist, album: 'Яндекс Диск',
              year: '', genre: '', category: '', size: fBuf.byteLength, sha256: fSha,
              cloudName: fItem.name, cloudSyncedAt: Date.now(), addedAt: Date.now(), fav: false
            });
            knownLocalIds.add(newId);
            if (fSha) knownLocalSha.add(fSha);
            knownCloudNames.add(fItem.name.toLowerCase());
            restored++;
          } catch (_) { errors++; }
        }
      }

      if (cfg.autoUpload || opts.forceUpload) {
        var queue = loadQueue();
        var nextQueue = [];
        for (var tIdx = 0; tIdx < store.tracks.length; tIdx++) {
          var lt = store.tracks[tIdx];
          var rec = localAudioById[lt.id];
          if (!rec || (!rec.buffer && !rec.blob)) continue;
          var targetName = remoteNameForTrack(lt, rec);
          var existsInCloud = !!cloudAudioMap[targetName.toLowerCase()];
          if (existsInCloud && lt.cloudSyncedAt) continue;
          if (existsInCloud) {
            lt.cloudName = cloudAudioMap[targetName.toLowerCase()].name;
            lt.cloudSyncedAt = Date.now();
            continue;
          }
          try {
            setStatus('Выгрузка: ' + (lt.title || targetName));
            var blob = rec.blob || new Blob([rec.buffer], { type: rec.mime || 'audio/mpeg' });
            await yandexUploadBlob(folder + '/' + targetName, blob, cfg);
            lt.cloudName = targetName;
            lt.cloudSyncedAt = Date.now();
            cloudAudioMap[targetName.toLowerCase()] = { name: targetName, size: blob.size };
            uploaded++;
          } catch (_) {
            errors++;
            if (nextQueue.indexOf(lt.id) === -1) nextQueue.push(lt.id);
          }
        }
        queue.forEach(function (qid) {
          if (nextQueue.indexOf(qid) === -1 && !store.tracks.some(function (x) { return x.id === qid && x.cloudSyncedAt; })) {
            nextQueue.push(qid);
          }
        });
        saveQueue(nextQueue);
      }

      saveStore(store);
      try {
        var manifestPayload = JSON.stringify({ version: '1.8', updatedAt: Date.now(), tracks: store.tracks, playlists: store.playlists || [] });
        await yandexUploadBlob(folder + '/library.json', new Blob([manifestPayload], { type: 'application/json' }), cfg);
      } catch (_) {}

      cfg.lastSyncAt = Date.now();
      cfg.lastStatus = 'Готово · ↑' + uploaded + ' ↓' + restored + (errors ? ' · ошибок: ' + errors : '');
      saveCfg(cfg);
      setStatus(cfg.lastStatus);
      updateStorageUI();

      if (restored > 0) {
        showToast('Восстановлено из облака: ' + restored);
        setTimeout(function () { window.location.reload(); }, 900);
      } else if (!opts.silent) {
        showToast('Синхронизация завершена (↑' + uploaded + ' ↓' + restored + ')');
      }
      return { ok: true, uploaded: uploaded, restored: restored, errors: errors };
    } catch (err) {
      var msg = (err && err.message) ? err.message : 'Ошибка синхронизации';
      cfg.lastStatus = 'Ошибка: ' + msg;
      saveCfg(cfg);
      setStatus(cfg.lastStatus);
      if (!opts.silent) showToast(msg);
      return { ok: false, error: msg };
    } finally {
      _syncBusy = false;
    }
  }

  /* ── Online Track Search (Audius full tracks + iTunes JSONP fallback) ── */
  var AUDIUS_HOSTS = [
    'https://api.audius.co',
    'https://discoveryprovider.audius.co'
  ];

  async function searchAudius(query, signal) {
    var q = String(query || '').trim();
    if (!q) return [];
    var lastErr = null;
    for (var i = 0; i < AUDIUS_HOSTS.length; i++) {
      var host = AUDIUS_HOSTS[i];
      var api = host + '/v1/tracks/search?query=' + encodeURIComponent(q) + '&app_name=MUSICA';
      try {
        var res = await fetch(proxiedUrl(api, loadCfg()), { signal: signal });
        if (!res.ok) { lastErr = new Error('HTTP ' + res.status); continue; }
        var data = await res.json();
        var items = (data && Array.isArray(data.data)) ? data.data : [];
        return items.slice(0, 15).map(function (t) {
          var art = (t.artwork && (t.artwork['480x480'] || t.artwork['150x150'] || t.artwork['1000x1000'])) || '';
          return {
            source: 'audius',
            id: t.id,
            title: t.title || 'Без названия',
            artist: (t.user && (t.user.name || t.user.handle)) || 'Audius Artist',
            album: 'Audius',
            year: t.release_date ? String(t.release_date).slice(0, 4) : '',
            duration: Number(t.duration || 0),
            cover: art,
            streamUrl: host + '/v1/tracks/' + encodeURIComponent(t.id) + '/stream?app_name=MUSICA',
            isFull: true
          };
        });
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
        lastErr = e;
      }
    }
    throw lastErr || new Error('Audius недоступен');
  }

  function searchItunesJsonp(query) {
    return new Promise(function (resolve, reject) {
      var cbName = '_musicaItunesCb_' + Date.now() + '_' + Math.floor(Math.random() * 1e5);
      var script = document.createElement('script');
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error('Таймаут iTunes'));
      }, 7000);

      function cleanup() {
        clearTimeout(timer);
        try { delete window[cbName]; } catch (_) { window[cbName] = undefined; }
        if (script.parentNode) script.parentNode.removeChild(script);
      }

      window[cbName] = function (data) {
        if (done) return;
        done = true;
        cleanup();
        var list = (data && Array.isArray(data.results)) ? data.results : [];
        resolve(list.map(function (t) {
          var cover = (t.artworkUrl100 || '').replace('100x100bb', '400x400bb');
          return {
            source: 'itunes',
            id: String(t.trackId || ''),
            title: t.trackName || 'Без названия',
            artist: t.artistName || '',
            album: t.collectionName || '',
            year: t.releaseDate ? String(t.releaseDate).slice(0, 4) : '',
            duration: t.trackTimeMillis ? Math.round(t.trackTimeMillis / 1000) : 0,
            cover: cover,
            streamUrl: t.previewUrl || '',
            isFull: false
          };
        }));
      };

      script.onerror = function () {
        if (done) return;
        done = true;
        cleanup();
        reject(new Error('iTunes недоступен'));
      };

      script.src = 'https://itunes.apple.com/search?term=' + encodeURIComponent(query) +
        '&media=music&entity=song&limit=12&callback=' + encodeURIComponent(cbName);
      document.head.appendChild(script);
    });
  }

  function fmtDur(sec) {
    if (!sec || !isFinite(sec)) return '';
    var m = Math.floor(sec / 60);
    var s = Math.floor(sec % 60);
    return m + ':' + String(s).padStart(2, '0');
  }

  async function importTrackFromUrl(url, metaOverride) {
    var cleanUrl = String(url || '').trim();
    if (!/^https?:\/\//i.test(cleanUrl)) {
      showToast('Введите корректную HTTPS-ссылку на аудиофайл');
      return false;
    }
    showToast('Скачиваю трек…');
    try {
      var res = await fetch(cleanUrl);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      var buf = await res.arrayBuffer();
      if (!buf || buf.byteLength < 1024) throw new Error('Файл пуст или заблокирован');
      var rawName = decodeURIComponent((cleanUrl.split('?')[0].split('/').pop() || 'track.mp3'));
      if (!AUDIO_EXT_RE.test(rawName)) rawName += '.mp3';
      var parsed = parseArtistTitle(rawName);
      var sha = await sha256Hex(buf);
      var id = 'url_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);

      await idbPut('audio', {
        id: id,
        buffer: buf,
        mime: res.headers.get('content-type') || 'audio/mpeg',
        name: sanitizeFileName(rawName),
        size: buf.byteLength
      });

      var store = loadStore();
      var title = (metaOverride && metaOverride.title) || parsed.title;
      var artist = (metaOverride && metaOverride.artist) || parsed.artist;
      if (Array.isArray(artist)) artist = artist.join(', ');

      store.tracks.push({
        id: id,
        title: String(title || 'Без названия'),
        artist: String(artist || 'Неизвестный исполнитель'),
        album: (metaOverride && metaOverride.album) || 'Онлайн-загрузка',
        year: (metaOverride && metaOverride.year) || '',
        genre: '', category: '',
        size: buf.byteLength,
        sha256: sha,
        cloudName: sanitizeFileName((artist ? artist + ' - ' : '') + title + '.mp3'),
        addedAt: Date.now(),
        fav: false
      });
      saveStore(store);
      enqueueUpload(id);
      requestPersistence();
      showToast('Сохранено офлайн: ' + title);

      var cfg = loadCfg();
      if (cfg.token && cfg.autoUpload && navigator.onLine) {
        syncWithYandex({ silent: true, forceUpload: true });
      }
      setTimeout(function () { window.location.reload(); }, 700);
      return true;
    } catch (e) {
      showToast('Не удалось скачать: ' + ((e && e.message) || 'CORS/ошибка сети'));
      return false;
    }
  }

  /* ── Integrated Search Tab (#view-search) ────────────────────── */
  function setSearchMode(mode, triggerSearch) {
    _searchMode = mode === 'online' ? 'online' : 'local';
    var tabs = document.querySelectorAll('#mcSearchModeBar .mc-seg-btn');
    tabs.forEach(function (b) { b.classList.toggle('is-active', b.getAttribute('data-mode') === _searchMode); });

    var input = document.getElementById('searchInput');
    var grid = document.getElementById('genreGrid');
    var localRes = document.getElementById('searchResults');
    var onlineRes = document.getElementById('mcOnlineResults');
    if (!input || !grid || !localRes || !onlineRes) return;
    var searchMainEl = document.getElementById('searchMain');
    if (searchMainEl) searchMainEl.classList.toggle('is-online-search', _searchMode === 'online');

    input.placeholder = _searchMode === 'online'
      ? 'Поиск треков (Audius / iTunes)'
      : 'Исполнители и песни';

    var q = input.value.trim();
    if (_searchMode === 'online') {
      localRes.style.display = 'none';
      grid.style.display = 'none';
      onlineRes.style.display = 'block';
      if (q) {
        if (triggerSearch !== false) runInlineOnlineSearch(q);
      } else {
        renderOnlineEmpty('Введите название трека или исполнителя — поиск полных треков в Audius и каталоге iTunes.');
      }
    } else {
      onlineRes.style.display = 'none';
      if (q) {
        grid.style.display = 'none';
        localRes.style.display = '';
        input.dispatchEvent(new Event('input', { bubbles: true }));
      } else {
        localRes.style.display = 'none';
        grid.style.display = '';
      }
    }
  }

  function renderOnlineEmpty(msg) {
    var box = document.getElementById('mcOnlineResults');
    if (!box) return;
    box.innerHTML = '<div class="empty-card">' + escapeHtml(msg) + '</div>';
  }

  async function runInlineOnlineSearch(rawQ) {
    var q = String(rawQ || '').trim();
    var box = document.getElementById('mcOnlineResults');
    if (!box) return;
    if (!q) {
      renderOnlineEmpty('Введите название трека или исполнителя — поиск полных треков в Audius и каталоге iTunes.');
      return;
    }

    if (_searchAbort) {
      try { _searchAbort.abort(); } catch (_) {}
    }
    _searchAbort = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    _searchBusy = true;
    box.innerHTML = '<div class="empty-card">Ищем «' + escapeHtml(q) + '»…</div>';

    var audiusItems = [];
    var itunesItems = [];
    var errNotes = [];

    try {
      var results = await Promise.allSettled([
        searchAudius(q, _searchAbort ? _searchAbort.signal : undefined),
        searchItunesJsonp(q)
      ]);
      if (_searchMode !== 'online') return;

      if (results[0].status === 'fulfilled') audiusItems = results[0].value || [];
      else if (results[0].reason && results[0].reason.name !== 'AbortError') errNotes.push('Audius');

      if (results[1].status === 'fulfilled') itunesItems = results[1].value || [];
      else errNotes.push('iTunes');

      if (!audiusItems.length && !itunesItems.length) {
        if (errNotes.length) {
          renderOnlineEmpty('Нет связи с каталогами (' + errNotes.join(', ') + '). Проверьте интернет/VPN или укажите CORS-прокси в Настройках → Облако.');
        } else {
          renderOnlineEmpty('По запросу «' + q + '» ничего не найдено.');
        }
        return;
      }

      var htmlParts = [];
      if (audiusItems.length) {
        htmlParts.push('<h2 class="search-cat-heading" style="margin:4px 4px 10px">Полные треки · Audius</h2>');
        htmlParts.push('<div class="mc-res-card" style="margin-bottom:18px">' + audiusItems.map(function (d, idx) {
          var dur = fmtDur(d.duration);
          var thumb = d.cover
            ? '<img src="' + escapeAttr(d.cover) + '" alt="" style="width:42px;height:42px;border-radius:9px;object-fit:cover;flex-shrink:0">'
            : '<div style="width:42px;height:42px;border-radius:9px;background:var(--chip);flex-shrink:0"></div>';
          return '<div class="mc-res-row">' +
            thumb +
            '  <div class="mc-res-info">' +
            '    <div class="mc-res-title">' + escapeHtml(d.title) + '</div>' +
            '    <div class="mc-res-meta">' + escapeHtml(d.artist) + (dur ? ' · ' + dur : '') + '</div>' +
            '  </div>' +
            '  <button type="button" class="mc-btn-pill mc-dl-btn" data-src="audius" data-idx="' + idx + '">Скачать</button>' +
            '</div>';
        }).join('') + '</div>');
      }

      if (itunesItems.length) {
        htmlParts.push('<h2 class="search-cat-heading" style="margin:4px 4px 10px">Каталог · превью 30 сек</h2>');
        htmlParts.push('<div class="mc-res-card">' + itunesItems.map(function (d, idx) {
          var thumb = d.cover
            ? '<img src="' + escapeAttr(d.cover) + '" alt="" style="width:42px;height:42px;border-radius:9px;object-fit:cover;flex-shrink:0">'
            : '<div style="width:42px;height:42px;border-radius:9px;background:var(--chip);flex-shrink:0"></div>';
          return '<div class="mc-res-row">' +
            thumb +
            '  <div class="mc-res-info">' +
            '    <div class="mc-res-title">' + escapeHtml(d.title) + '</div>' +
            '    <div class="mc-res-meta">' + escapeHtml(d.artist) + (d.album ? ' · ' + escapeHtml(d.album) : '') + '</div>' +
            '  </div>' +
            (d.streamUrl
              ? '<button type="button" class="mc-btn-pill is-soft mc-prev-btn" data-idx="' + idx + '">Слушать</button>'
              : '') +
            '</div>';
        }).join('') + '</div>');
      }

      box.innerHTML = htmlParts.join('');

      box.querySelectorAll('.mc-dl-btn').forEach(function (btn) {
        btn.addEventListener('click', async function () {
          var item = audiusItems[Number(btn.getAttribute('data-idx'))];
          if (!item || !item.streamUrl) return;
          btn.disabled = true;
          btn.textContent = '…';
          var ok = await importTrackFromUrl(item.streamUrl, {
            title: item.title,
            artist: item.artist,
            album: item.album,
            year: item.year
          });
          btn.textContent = ok ? 'Готово' : 'Повтор';
          if (!ok) btn.disabled = false;
        });
      });

      var previewEl = window._mcPreviewAudio || (window._mcPreviewAudio = new Audio());
      box.querySelectorAll('.mc-prev-btn').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var item = itunesItems[Number(btn.getAttribute('data-idx'))];
          if (!item || !item.streamUrl) return;
          if (previewEl.src === item.streamUrl && !previewEl.paused) {
            previewEl.pause();
            btn.textContent = 'Слушать';
            return;
          }
          box.querySelectorAll('.mc-prev-btn').forEach(function (b) { b.textContent = 'Слушать'; });
          previewEl.src = item.streamUrl;
          previewEl.play().then(function () {
            btn.textContent = 'Пауза';
          }).catch(function () {
            showToast('Не удалось воспроизвести превью');
          });
          previewEl.onended = function () { btn.textContent = 'Слушать'; };
        });
      });
    } finally {
      _searchBusy = false;
    }
  }

  function injectIntegratedSearch() {
    var searchMain = document.getElementById('searchMain');
    var searchBox = document.getElementById('lgSearchBox');
    var input = document.getElementById('searchInput');
    var grid = document.getElementById('genreGrid');
    if (!searchMain || !searchBox || !input || !grid) return;
    if (document.getElementById('mcSearchModeBar')) return;

    // 1. Segmented mode switch right below the search pill
    var modeBar = document.createElement('div');
    modeBar.id = 'mcSearchModeBar';
    modeBar.className = 'mc-seg';
    modeBar.innerHTML =
      '<button type="button" class="mc-seg-btn is-active" data-mode="local">В медиатеке</button>' +
      '<button type="button" class="mc-seg-btn" data-mode="online">Онлайн</button>';
    searchBox.insertAdjacentElement('afterend', modeBar);

    modeBar.querySelectorAll('.mc-seg-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        setSearchMode(btn.getAttribute('data-mode'));
      });
    });

    // 2. Inline online results container inside #searchMain
    var onlineResults = document.createElement('div');
    onlineResults.id = 'mcOnlineResults';
    onlineResults.className = 'mc-online-list';
    onlineResults.style.display = 'none';
    searchMain.appendChild(onlineResults);

    // 4. Hook #searchInput for online search mode (debounced + Enter)
    input.addEventListener('input', function () {
      if (_searchMode !== 'online') return;
      clearTimeout(_searchTimer);
      var q = input.value.trim();
      if (!q) {
        renderOnlineEmpty('Введите название трека или исполнителя — поиск полных треков в Audius и каталоге iTunes.');
        return;
      }
      _searchTimer = setTimeout(function () {
        if (_searchMode === 'online') runInlineOnlineSearch(q);
      }, 420);
    });

    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && _searchMode === 'online') {
        e.preventDefault();
        clearTimeout(_searchTimer);
        runInlineOnlineSearch(input.value.trim());
      }
    });

    // 5. Hook cancel button (#lgSearchCancel)
    var cancelBtn = document.getElementById('lgSearchCancel');
    if (cancelBtn) {
      cancelBtn.addEventListener('click', function () {
        clearTimeout(_searchTimer);
        if (_searchMode === 'online') {
          onlineResults.style.display = 'none';
          grid.style.display = '';
          _searchMode = 'local';
          searchMain.classList.remove('is-online-search');
          modeBar.querySelectorAll('.mc-seg-btn').forEach(function (b) {
            b.classList.toggle('is-active', b.getAttribute('data-mode') === 'local');
          });
          input.placeholder = 'Исполнители и песни';
        }
      });
    }
  }

  function openSearchOnlineTab() {
    // Close settings if open
    var closeBtn = document.getElementById('settingsCloseBtn');
    if (closeBtn) closeBtn.click();
    // Switch to Search tab
    var searchTabBtn = document.querySelector('[data-tab="search"]');
    if (searchTabBtn) searchTabBtn.click();
    setTimeout(function () {
      setSearchMode('online', false);
      var inp = document.getElementById('searchInput');
      if (inp) inp.focus();
    }, 120);
  }

  /* ── Inject Settings UI ──────────────────────────────────────── */
  function injectSettingsSection() {
    var body = document.getElementById('settingsBody');
    if (!body || document.getElementById('mcCloudSection')) return;

    var cfg = loadCfg();
    var wrapper = document.createElement('div');
    wrapper.id = 'mcCloudSection';
    wrapper.innerHTML = [
      '<div class="settings-group-label">Облако · Яндекс Диск</div>',
      '<div class="settings-card">',
      '  <div class="mc-input-row">',
      '    <span class="mc-input-label">OAuth-токен Яндекс Диска</span>',
      '    <input type="password" class="mc-input" id="mcTokenInput" placeholder="y0_AgAAAA..." autocomplete="off" value="' + escapeAttr(cfg.token) + '">',
      '  </div>',
      '  <div class="mc-input-row">',
      '    <div class="mc-input-grid">',
      '      <div class="mc-field-wrap">',
      '        <span class="mc-input-label">Папка на Диске</span>',
      '        <input type="text" class="mc-input" id="mcFolderInput" placeholder="/MUSICA" value="' + escapeAttr(cfg.folder) + '">',
      '      </div>',
      '      <div class="mc-field-wrap">',
      '        <span class="mc-input-label">CORS-прокси (опц.)</span>',
      '        <input type="text" class="mc-input" id="mcProxyInput" placeholder="https://..." value="' + escapeAttr(cfg.proxyUrl) + '">',
      '      </div>',
      '    </div>',
      '  </div>',
      '  <div class="settings-row mc-row-sep">',
      '    <div class="settings-row-left">',
      '      <span class="settings-ico" style="color:#64d2ff"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg></span>',
      '      <span>Автосинхронизация</span>',
      '    </div>',
      '    <label class="mc-switch"><input type="checkbox" id="mcAutoSync"' + (cfg.autoSyncOnLoad ? ' checked' : '') + '><span class="mc-switch-track"></span></label>',
      '  </div>',
      '  <div class="settings-row mc-row-sep">',
      '    <div class="settings-row-left">',
      '      <span class="settings-ico" style="color:#30d158"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 16V4M7 9l5-5 5 5M4 20h16"/></svg></span>',
      '      <span>Автовыгрузка новых</span>',
      '    </div>',
      '    <label class="mc-switch"><input type="checkbox" id="mcAutoUpload"' + (cfg.autoUpload ? ' checked' : '') + '><span class="mc-switch-track"></span></label>',
      '  </div>',
      '  <div class="settings-row mc-row-sep">',
      '    <div class="settings-row-left">',
      '      <span class="settings-ico" style="color:#0a84ff"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 4v12M7 11l5 5 5-5M4 20h16"/></svg></span>',
      '      <span>Возвращать удалённые</span>',
      '    </div>',
      '    <label class="mc-switch"><input type="checkbox" id="mcAutoRestore"' + (cfg.autoRestoreDeleted ? ' checked' : '') + '><span class="mc-switch-track"></span></label>',
      '  </div>',
      '  <div class="settings-row mc-row-sep">',
      '    <div class="settings-row-left">',
      '      <span class="settings-ico" style="color:#98989f"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 2.5"/></svg></span>',
      '      <span>Статус</span>',
      '    </div>',
      '    <span class="row-val" id="mcSyncStatus">' + escapeHtml(cfg.lastStatus || 'Не подключено') + '</span>',
      '  </div>',
      '  <button type="button" class="settings-row-action" id="mcSyncNowBtn">',
      '    <div class="settings-row-left">',
      '      <span class="settings-ico" style="color:#fa2d48"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 0 1-15.36 6.36M3 12a9 9 0 0 1 15.36-6.36"/><path d="M21 3v6h-6M3 21v-6h6"/></svg></span>',
      '      <span>Синхронизировать сейчас</span>',
      '    </div>',
      '    <svg class="settings-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>',
      '  </button>',
      '  <button type="button" class="settings-row-action" id="mcRestoreBtn">',
      '    <div class="settings-row-left">',
      '      <span class="settings-ico" style="color:#64d2ff"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 17v1a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1"/><path d="M7 11l5 5 5-5M12 4v12"/></svg></span>',
      '      <span>Восстановить всё из облака</span>',
      '    </div>',
      '    <svg class="settings-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>',
      '  </button>',
      '  <button type="button" class="settings-row-action" id="mcOpenSearchBtn">',
      '    <div class="settings-row-left">',
      '      <span class="settings-ico" style="color:#ff9f0a"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/></svg></span>',
      '      <span>Онлайн-поиск треков</span>',
      '    </div>',
      '    <svg class="settings-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>',
      '  </button>',
      '</div>',
      '<div class="settings-card" style="margin-top:10px">',
      '  <div class="mc-storage-row">',
      '    <div class="mc-storage-head"><span>Хранилище IndexedDB</span><span class="mc-storage-val" id="mcStorageInfo">Проверка…</span></div>',
      '    <div class="mc-progress"><div class="mc-progress-fill" id="mcStorageBar" style="width:0%"></div></div>',
      '  </div>',
      '</div>',
      '<div class="add-music-caption" style="margin:6px 14px 12px">Удаление трека в плеере убирает его только с телефона — при синхронизации он вернётся с Яндекс Диска.</div>'
    ].join('');

    var labels = body.querySelectorAll('.settings-group-label');
    var target = null;
    labels.forEach(function (el) {
      if (el.textContent && el.textContent.indexOf('О приложении') !== -1) target = el;
    });
    if (target) body.insertBefore(wrapper, target);
    else body.appendChild(wrapper);

    function persistInputs() {
      var c = loadCfg();
      c.token = (document.getElementById('mcTokenInput').value || '').trim();
      c.folder = normalizeFolder(document.getElementById('mcFolderInput').value || '/MUSICA');
      c.proxyUrl = (document.getElementById('mcProxyInput').value || '').trim();
      c.autoSyncOnLoad = !!document.getElementById('mcAutoSync').checked;
      c.autoUpload = !!document.getElementById('mcAutoUpload').checked;
      c.autoRestoreDeleted = !!document.getElementById('mcAutoRestore').checked;
      saveCfg(c);
    }
    ['mcTokenInput', 'mcFolderInput', 'mcProxyInput', 'mcAutoSync', 'mcAutoUpload', 'mcAutoRestore'].forEach(function (id) {
      var node = document.getElementById(id);
      if (node) node.addEventListener('change', persistInputs);
    });
    document.getElementById('mcSyncNowBtn').addEventListener('click', function () {
      persistInputs();
      syncWithYandex({ silent: false });
    });
    document.getElementById('mcRestoreBtn').addEventListener('click', function () {
      persistInputs();
      syncWithYandex({ silent: false, forceRestore: true });
    });
    document.getElementById('mcOpenSearchBtn').addEventListener('click', openSearchOnlineTab);
    updateStorageUI();
  }

  /* ── Init (deferred off critical startup frame) ──────────────── */
  function runWhenIdle(fn, fallbackMs) {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(fn, { timeout: fallbackMs || 600 });
    } else {
      setTimeout(fn, Math.min(fallbackMs || 300, 350));
    }
  }

  function init() {
    // Keep Search tab responsive immediately after first paint, defer Settings & Storage API
    runWhenIdle(function () {
      injectIntegratedSearch();
      injectSettingsSection();
    }, 300);

    // Request storage persistence & quota only after startup settles
    setTimeout(function () {
      runWhenIdle(requestPersistence, 1000);
    }, 900);

    window.addEventListener('online', function () {
      var cfg = loadCfg();
      if (cfg.token && (cfg.autoSyncOnLoad || loadQueue().length > 0)) {
        syncWithYandex({ silent: true });
      }
    });

    setTimeout(function () {
      var cfg = loadCfg();
      if (cfg.token && cfg.autoSyncOnLoad && navigator.onLine) {
        runWhenIdle(function () { syncWithYandex({ silent: true }); }, 1500);
      }
    }, 3000);
  }

  window.MusicaCloud = {
    sync: syncWithYandex,
    openSearch: openSearchOnlineTab,
    setSearchMode: setSearchMode,
    importUrl: importTrackFromUrl,
    requestPersistence: requestPersistence,
    updateStorageUI: updateStorageUI
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
