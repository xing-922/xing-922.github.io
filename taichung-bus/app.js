'use strict';

/* 台中公車追蹤 — 搜尋任意路線即時到站（無快捷路線，只留搜尋）
   資料：臺中市政府交通局 eBus GraphQL（官方網站前端使用的公開端點，免金鑰）
   路線目錄 routes 的 id 是 route(xno:) 用的內部編號，name 是顯示名，
   兩者常不同（如 86E=id861、68=id681、黃1=id2501），搜尋以 name 對照 id。
   App 開著時每 10 秒抓一次，畫面倒數每秒更新；到站只標分鐘不標秒。 */

var GRAPHQL_URL = 'https://citybus.taichung.gov.tw/ebus/graphql';
var DEFAULT_ROUTE = '303'; // 沒上次路線時的預設 id（不顯示快捷 UI）
var LAST_ROUTE_KEY = 'lastRoute'; // 存 id（舊版存的數字值相容，當 id 用）
var LAST_ROUTE_NAME_KEY = 'lastRouteName';
var CATALOG_KEY = 'routesCatalog';

/* 路線 id 正規化：xno 為數字，只接受 1–6 位數字，去掉前導零。 */
function normalizeRoute(value) {
  var text = String(value == null ? '' : value).trim();
  if (!/^\d{1,6}$/.test(text)) return null;
  var normalized = String(parseInt(text, 10));
  return normalized === '0' ? null : normalized;
}

/* 顯示名對照鍵：去空白、英文大小寫不分（86e / 86 E / 黃 1 都對到）。 */
function normalizeRouteName(value) {
  return String(value == null ? '' : value).replace(/\s+/g, '').toUpperCase();
}

function loadLastRoute() {
  try {
    return normalizeRoute(localStorage.getItem(LAST_ROUTE_KEY)) || DEFAULT_ROUTE;
  } catch (e) {
    return DEFAULT_ROUTE;
  }
}

function loadLastRouteName(routeId) {
  try {
    var name = localStorage.getItem(LAST_ROUTE_NAME_KEY);
    if (name) return name;
  } catch (e) { /* ignore */ }
  return routeId;
}

function saveLastRoute(routeId, routeName) {
  try {
    localStorage.setItem(LAST_ROUTE_KEY, routeId);
    if (routeName) localStorage.setItem(LAST_ROUTE_NAME_KEY, routeName);
  } catch (e) { /* ignore */ }
}

/* 路線目錄快取：啟動先用快取，抓到新目錄再更新。 */
function loadCatalogCache() {
  try {
    var parsed = JSON.parse(localStorage.getItem(CATALOG_KEY) || 'null');
    if (parsed && Array.isArray(parsed.routes)) return parsed.routes;
  } catch (e) { /* ignore */ }
  return [];
}

function saveCatalogCache(routes) {
  try {
    localStorage.setItem(CATALOG_KEY,
      JSON.stringify({ fetchedAt: Date.now(), routes: routes }));
  } catch (e) { /* ignore */ }
}
var FETCH_INTERVAL_MS = 10000;

var initialRoute = loadLastRoute();
var state = {
  route: initialRoute, // 內部 id（route(xno:) 用）
  routeName: loadLastRouteName(initialRoute), // 顯示名（標題/搜尋框用）
  catalog: loadCatalogCache(), // [{id, name, departure, destination}]
  candidates: [], // 搜尋候選清單（多筆相符時顯示可點選）
  lastValidRoute: null, // 最近一次確認存在的路線 id，搜到不存在路線時退回
  lastValidRouteName: '',
  routeNotice: '',
  direction: 1, // 1 去程, 2 回程
  search: '',
  data: null, // { '303': {name, departure, destination, dirs:{1:[stop],2:[stop]}} }
  fetchedAt: 0,
  fetching: false,
  foreground: true,
  lastError: false,
  favorites: loadFavorites(),
  page: 'fav' // 'fav' 我的站牌（預設） / 'search' 搜尋路線
};

/* ---------- native bridge / fetch ---------- */

var fetchSeq = 0;
var fetchCallbacks = {};

window.__nativeFetchResult = function (id, ok, status, body) {
  var cb = fetchCallbacks[id];
  delete fetchCallbacks[id];
  if (cb) cb(ok, status, body);
};

function nativeFetch(url, method, bodyText) {
  return new Promise(function (resolve, reject) {
    if (window.AndroidBridge && AndroidBridge.fetchAsync) {
      var id = 'f' + (++fetchSeq);
      var timer = setTimeout(function () {
        delete fetchCallbacks[id];
        reject(new Error('timeout'));
      }, 12000);
      fetchCallbacks[id] = function (ok, status, body) {
        clearTimeout(timer);
        if (ok) resolve(body);
        else reject(new Error('HTTP ' + status));
      };
      AndroidBridge.fetchAsync(id, url, method, bodyText || '');
    } else {
      // Browser fallback (CORS is open on this endpoint).
      fetch(url, {
        method: method,
        headers: { 'Content-Type': 'application/json' },
        body: bodyText || undefined
      }).then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.text();
      }).then(resolve, reject);
    }
  });
}

function isOnline() {
  if (window.AndroidBridge && AndroidBridge.isOnline) {
    try { return AndroidBridge.isOnline(); } catch (e) { /* fall through */ }
  }
  return navigator.onLine !== false;
}

/* ---------- favorites (native storage shared with widget) ---------- */

function loadFavorites() {
  try {
    if (window.AndroidBridge && AndroidBridge.getFavorites) {
      return JSON.parse(AndroidBridge.getFavorites() || '[]');
    }
  } catch (e) { /* fall through */ }
  try {
    return JSON.parse(localStorage.getItem('favorites') || '[]');
  } catch (e) {
    return [];
  }
}

function saveFavorites() {
  var json = JSON.stringify(state.favorites);
  try {
    if (window.AndroidBridge && AndroidBridge.setFavorites) {
      AndroidBridge.setFavorites(json); // also triggers widget update
      return;
    }
  } catch (e) { /* fall through */ }
  try { localStorage.setItem('favorites', json); } catch (e) { /* ignore */ }
}

function favKey(route, goBack, sid) { return route + ':' + goBack + ':' + sid; }

function isFavorite(route, goBack, sid) {
  return state.favorites.some(function (f) {
    return favKey(f.route, f.goBack, f.sid) === favKey(route, goBack, sid);
  });
}

function toggleFavorite(route, goBack, stop) {
  var key = favKey(route, goBack, stop.sid);
  var idx = state.favorites.findIndex(function (f) {
    return favKey(f.route, f.goBack, f.sid) === key;
  });
  if (idx >= 0) {
    state.favorites.splice(idx, 1);
  } else {
    state.favorites.push({
      route: route, routeName: routeDisplayName(route),
      goBack: goBack, sid: stop.sid, stopName: stop.name
    });
  }
  saveFavorites();
  renderAll();
}

/* ---------- 路線目錄（name 對照 id） ---------- */

function catalogById(id) {
  for (var i = 0; i < state.catalog.length; i++) {
    if (state.catalog[i].id === id) return state.catalog[i];
  }
  return null;
}

/* id 的顯示名：目錄優先，其次目前路線顯示名，最後退回 id 本身。 */
function routeDisplayName(id) {
  var entry = catalogById(id);
  if (entry) return entry.name;
  if (id === state.route && state.routeName) return state.routeName;
  return id;
}

/* 依顯示名找相符路線：完全相符 > 開頭相符 > 包含，緊湊排序。 */
function findRouteMatches(text) {
  var key = normalizeRouteName(text);
  if (!key) return [];
  var scored = [];
  state.catalog.forEach(function (entry) {
    var nameKey = normalizeRouteName(entry.name);
    var score = nameKey === key ? 0
      : nameKey.indexOf(key) === 0 ? 1
      : nameKey.indexOf(key) >= 0 ? 2 : -1;
    if (score >= 0) scored.push({ entry: entry, score: score });
  });
  scored.sort(function (a, b) {
    return a.score - b.score ||
      a.entry.name.length - b.entry.name.length ||
      (a.entry.name < b.entry.name ? -1 : 1);
  });
  return scored.map(function (s) { return s.entry; });
}

function exactRouteMatches(text) {
  var key = normalizeRouteName(text);
  return state.catalog.filter(function (entry) {
    return normalizeRouteName(entry.name) === key;
  });
}

function parseCatalog(json) {
  var root = JSON.parse(json);
  var edges = root.data && root.data.routes && root.data.routes.edges;
  if (!Array.isArray(edges)) throw new Error('no routes');
  var routes = [];
  edges.forEach(function (edge) {
    var node = edge && edge.node;
    var id = node && normalizeRoute(node.id);
    if (id && node.name) {
      routes.push({
        id: id, name: String(node.name),
        departure: node.departure || '', destination: node.destination || ''
      });
    }
  });
  if (!routes.length) throw new Error('empty routes');
  return routes;
}

/* 舊資料相容：舊收藏/lastRoute 只有 route 數字（當時把輸入當 xno）。
   若該數字不是目錄裡的 id、卻剛好是某條路線的顯示名（如 68→id681），
   遷移到正確 id 並補 routeName；其餘當 id 原樣保留。 */
function migrateLegacyRouteId(value) {
  var id = normalizeRoute(value);
  if (!id || !state.catalog.length || catalogById(id)) return null;
  var exact = exactRouteMatches(id);
  return exact.length === 1 ? exact[0] : null;
}

function applyCatalog(routes) {
  state.catalog = routes;
  var routeChanged = false;
  var migrated = migrateLegacyRouteId(state.route);
  if (migrated) {
    state.route = migrated.id;
    state.routeName = migrated.name;
    routeChanged = true;
  } else {
    var entry = catalogById(state.route);
    if (entry) state.routeName = entry.name;
  }
  var favChanged = false;
  state.favorites.forEach(function (fav) {
    var favEntry = migrateLegacyRouteId(fav.route);
    if (favEntry) {
      fav.route = favEntry.id;
      fav.routeName = favEntry.name;
      favChanged = true;
    } else if (!fav.routeName) {
      var byId = catalogById(normalizeRoute(fav.route));
      if (byId) { fav.routeName = byId.name; favChanged = true; }
    }
  });
  if (favChanged) saveFavorites();
  syncRouteUI();
  renderAll();
  if (routeChanged || favChanged) fetchData(false);
}

/* 啟動抓目錄；抓不到就用 localStorage 快取，再不行搜尋退回數字直查。 */
function fetchCatalog() {
  var query = '{ routes(lang: "zh") { edges { node {' +
    ' id name departure destination } } } }';
  return nativeFetch(GRAPHQL_URL, 'POST', JSON.stringify({ query: query }))
    .then(function (text) {
      var routes = parseCatalog(text);
      saveCatalogCache(routes);
      applyCatalog(routes);
    })
    .catch(function () {
      if (state.catalog.length) applyCatalog(state.catalog);
    });
}

/* ---------- data ---------- */

/* 只抓目前路線＋收藏涉及的路線，去重後回傳。 */
function routesToFetch() {
  var seen = {};
  var routes = [];
  [state.route].concat(state.favorites.map(function (f) { return f.route; }))
    .forEach(function (route) {
      var normalized = normalizeRoute(route);
      if (normalized && !seen[normalized]) {
        seen[normalized] = true;
        routes.push(normalized);
      }
    });
  return routes;
}

function buildQuery(routes) {
  var parts = routes.map(function (route, i) {
    return 'r' + i + ': route(xno: ' + route + ', lang: "zh") {' +
      ' name departure destination' +
      ' stations { edges { goBack sid orderNo node { id name } } }' +
      ' estimateTimes { edges { node { sid goBack comeTime comeBusId' +
      ' etas { busId etaTime isLast } } } } }';
  });
  return '{ ' + parts.join(' ') + ' }';
}

/* 不存在／停駛路線的防呆：GraphQL 回 null、test 假資料、
   或完全沒有站牌，都視為查無此路線，不當正常資料顯示。 */
function isInvalidRouteData(r) {
  if (!r) return true;
  var label = [r.name, r.departure, r.destination].join(' ');
  if (/test/i.test(label)) return true;
  var edges = (r.stations && r.stations.edges) || [];
  return edges.length === 0;
}

function parseData(json, routes) {
  var root = JSON.parse(json);
  if (!root.data) throw new Error('no data');
  var result = {};
  var invalidRoutes = [];
  routes.forEach(function (route, i) {
    var r = root.data['r' + i];
    if (isInvalidRouteData(r)) {
      invalidRoutes.push(route);
      return;
    }
    var etaByKey = {};
    ((r.estimateTimes && r.estimateTimes.edges) || []).forEach(function (edge) {
      var node = edge.node;
      etaByKey[node.goBack + ':' + node.sid] = node;
    });
    var dirs = { 1: [], 2: [] };
    ((r.stations && r.stations.edges) || []).forEach(function (edge) {
      if (!dirs[edge.goBack]) return;
      var etaNode = etaByKey[edge.goBack + ':' + edge.sid] || null;
      dirs[edge.goBack].push({
        sid: edge.sid,
        orderNo: edge.orderNo,
        name: edge.node.name,
        comeTime: etaNode ? (etaNode.comeTime || '') : '',
        comeBusId: etaNode ? (etaNode.comeBusId || '') : '',
        etas: etaNode ? (etaNode.etas || []) : []
      });
    });
    dirs[1].sort(function (a, b) { return a.orderNo - b.orderNo; });
    dirs[2].sort(function (a, b) { return a.orderNo - b.orderNo; });
    result[route] = {
      name: r.name, departure: r.departure, destination: r.destination, dirs: dirs
    };
  });
  return { data: result, invalidRoutes: invalidRoutes };
}

var fetchQueued = false;
function fetchData(isManual) {
  if (state.fetching) { fetchQueued = true; return Promise.resolve(); }
  state.fetching = true;
  setRefreshBusy(true);
  var routes = routesToFetch();
  var requestedRoute = state.route;
  var requestedName = state.routeName;
  var body = JSON.stringify({ query: buildQuery(routes) });

  function attempt() {
    return nativeFetch(GRAPHQL_URL, 'POST', body).then(function (text) {
      var parsed = parseData(text, routes);
      // 合併舊資料：退回上一條路線或收藏路線暫時查不到時仍有畫面可看，
      // 只保留本次抓取與退回路線，避免快取無限長大。
      var merged = {};
      routes.concat(state.lastValidRoute ? [state.lastValidRoute] : [])
        .forEach(function (route) {
          if (parsed.data[route]) merged[route] = parsed.data[route];
          else if (state.data && state.data[route] &&
                   parsed.invalidRoutes.indexOf(route) < 0) {
            merged[route] = state.data[route];
          }
        });
      state.data = merged;
      state.fetchedAt = Date.now();
      state.lastError = false;
      if (parsed.invalidRoutes.indexOf(requestedRoute) >= 0) {
        state.routeNotice = '找不到路線 ' + requestedName +
          '，可能不存在或已停駛。';
        if (state.lastValidRoute && state.lastValidRoute !== requestedRoute &&
            state.route === requestedRoute) {
          state.route = state.lastValidRoute;
          state.routeName = state.lastValidRouteName ||
            routeDisplayName(state.route);
          saveLastRoute(state.route, state.routeName);
          syncRouteUI();
        }
      } else if (parsed.data[requestedRoute]) {
        state.lastValidRoute = requestedRoute;
        state.lastValidRouteName = routeDisplayName(requestedRoute);
        if (parsed.data[requestedRoute].name) {
          state.lastValidRouteName = parsed.data[requestedRoute].name;
        }
        state.routeNotice = '';
        if (state.route === requestedRoute) {
          state.routeName = state.lastValidRouteName;
          saveLastRoute(requestedRoute, state.routeName);
          syncRouteUI();
        }
      }
    });
  }

  // The source server occasionally drops a response; retry once.
  return attempt().catch(function () {
    return new Promise(function (resolve) { setTimeout(resolve, 1500); })
      .then(attempt);
  }).then(function () {
    renderAll();
  }).catch(function () {
    state.lastError = true;
    renderAll(); // keep last good data visible
  }).then(function () {
    state.fetching = false;
    setRefreshBusy(false);
    updateStatus();
    if (fetchQueued) { fetchQueued = false; fetchData(false); }
  });
}

/* 以 id 切換路線（搜尋對照、候選點選、widget 跳轉共用）。 */
function switchRouteById(id, name) {
  var route = normalizeRoute(id);
  if (!route) return false;
  state.route = route;
  state.routeName = name || routeDisplayName(route);
  state.routeNotice = '';
  state.candidates = [];
  syncRouteUI();
  renderCandidates();
  renderStops();
  fetchData(false);
  return true;
}

/* 搜尋送出：先以顯示名對照目錄（86E→861、黃1→2501、68→681），
   完全相符一筆直接切換；多筆或只有部分相符顯示候選清單點選；
   目錄沒有且輸入為數字時退回數字直查（目錄抓不到時也走這條）。 */
function switchRoute(value) {
  var text = String(value == null ? '' : value).trim();
  if (!text) {
    state.routeNotice = '請輸入路線，例如 86E、70A、黃1。';
    renderStops();
    return false;
  }
  var exact = exactRouteMatches(text);
  if (exact.length === 1) return switchRouteById(exact[0].id, exact[0].name);
  if (exact.length > 1) {
    state.candidates = exact;
    state.routeNotice = '有多條「' + text + '」，請點選一條：';
    renderCandidates();
    renderStops();
    return false;
  }
  var matches = findRouteMatches(text);
  if (matches.length) {
    state.candidates = matches.slice(0, 8);
    state.routeNotice = '找不到完全相符的「' + text + '」，你是不是要找：';
    renderCandidates();
    renderStops();
    return false;
  }
  var route = normalizeRoute(text);
  if (route) return switchRouteById(route, route);
  state.routeNotice = state.catalog.length
    ? '找不到路線 ' + text + '，請確認名稱，例如 86E、70A、黃1。'
    : '路線目錄還沒載入，請稍後再搜，或先輸入數字路線。';
  renderStops();
  return false;
}

function syncRouteUI() {
  var routeInput = $('route-search-input');
  if (routeInput && document.activeElement !== routeInput) {
    routeInput.value = state.routeName;
  }
}

/* 搜尋候選清單：顯示名＋起訖站，緊湊列，點選切換。 */
function renderCandidates() {
  var list = $('route-candidates');
  if (!list) return;
  list.hidden = !state.candidates.length;
  list.innerHTML = state.candidates.map(function (entry) {
    return '<li><button type="button" class="route-candidate"' +
      ' data-candidate-id="' + escapeHtml(entry.id) + '"' +
      ' data-candidate-name="' + escapeHtml(entry.name) + '">' +
      '<span class="route-candidate-name">' + escapeHtml(entry.name) + '</span>' +
      '<span class="route-candidate-dir">' +
        escapeHtml(entry.departure) + ' → ' + escapeHtml(entry.destination) +
      '</span></button></li>';
  }).join('');
}

/* ---------- rendering ---------- */

function $(id) { return document.getElementById(id); }

function escapeHtml(text) {
  return String(text == null ? '' : text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function timeText(millis) {
  var d = new Date(millis);
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  return pad(d.getHours()) + ':' + pad(d.getMinutes());
}

/* ETA display with 1-second local countdown between fetches. */
function etaDisplay(stop) {
  if (!stop) return { main: '—', sub: '', cls: 'none' };
  if (stop.etas && stop.etas.length > 0) {
    var first = stop.etas[0];
    var elapsedSec = state.fetchedAt ? (Date.now() - state.fetchedAt) / 1000 : 0;
    var leftSec = Math.round(first.etaTime * 60 - elapsedSec);
    var plate = stop.comeBusId || first.busId || '';
    var subParts = [];
    if (plate) subParts.push(plate);
    if (first.isLast) subParts.push('末班車');
    if (stop.etas.length > 1) {
      subParts.push('下一班 ' + stop.etas[1].etaTime + ' 分');
    }
    if (leftSec <= 30) {
      return { main: '即將進站', sub: subParts.join('・'), cls: 'soon' };
    }
    return {
      main: Math.ceil(leftSec / 60) + ' 分',
      sub: subParts.join('・'),
      cls: leftSec <= 120 ? 'soon' : ''
    };
  }
  if (stop.comeTime) {
    return { main: stop.comeTime + ' 發車', sub: stop.comeBusId || '', cls: 'none' };
  }
  return { main: '未發車', sub: '', cls: 'none' };
}

function findStop(route, goBack, sid) {
  if (!state.data || !state.data[route]) return null;
  var stops = state.data[route].dirs[goBack] || [];
  for (var i = 0; i < stops.length; i++) {
    if (stops[i].sid === sid) return stops[i];
  }
  return null;
}

function directionLabel(route, goBack) {
  if (!state.data || !state.data[route]) return goBack === 1 ? '去程' : '回程';
  var r = state.data[route];
  return '往' + (goBack === 1 ? r.destination : r.departure);
}

function renderFavorites() {
  var list = $('fav-list');
  $('fav-empty').hidden = state.favorites.length > 0;
  list.innerHTML = state.favorites.map(function (fav) {
    var stop = findStop(fav.route, fav.goBack, fav.sid);
    var eta = etaDisplay(stop);
    return '<li class="list-row stop-row">' +
      '<div class="list-body stop-main">' +
        '<p class="list-title stop-name">' +
          '<span class="badge badge-info">' +
            escapeHtml(fav.routeName || routeDisplayName(fav.route)) + '</span> ' +
          escapeHtml(fav.stopName) + '</p>' +
        '<p class="list-description stop-sub">' +
          escapeHtml(directionLabel(fav.route, fav.goBack)) + '</p>' +
      '</div>' +
      '<div class="eta-box">' +
        '<div class="eta-main ' + eta.cls + '" data-eta-fav="' +
          escapeHtml(favKey(fav.route, fav.goBack, fav.sid)) + '">' +
          escapeHtml(eta.main) + '</div>' +
        '<div class="eta-sub">' + escapeHtml(eta.sub) + '</div>' +
      '</div>' +
      '<button type="button" class="btn btn-quiet btn-square fav-btn" aria-pressed="true"' +
        ' aria-label="取消收藏" data-unfav="' +
        escapeHtml(favKey(fav.route, fav.goBack, fav.sid)) + '">★</button>' +
    '</li>';
  }).join('');
}

function renderStops() {
  var routeData = state.data && state.data[state.route];
  $('route-title').textContent = routeData
    ? state.routeName + '　' + routeData.departure + ' → ' + routeData.destination
    : state.routeName + (state.routeNotice ? '　查無此路線' : '　載入中…');
  var notice = $('route-notice');
  if (notice) {
    notice.hidden = !state.routeNotice;
    notice.textContent = state.routeNotice;
  }
  if (routeData) {
    $('dir-go-label').textContent = '往' + routeData.destination;
    $('dir-back-label').textContent = '往' + routeData.departure;
  }
  var stops = routeData ? (routeData.dirs[state.direction] || []) : [];
  var keyword = state.search.trim();
  var visible = keyword
    ? stops.filter(function (s) { return s.name.indexOf(keyword) >= 0; })
    : stops;
  $('stop-loading').hidden = !!routeData || !!state.routeNotice;
  $('stop-empty').hidden = !((routeData && visible.length === 0) ||
    (!routeData && !!state.routeNotice));
  $('stop-empty').textContent = !routeData && state.routeNotice
    ? state.routeNotice
    : '找不到符合的站牌。';
  $('stop-list').innerHTML = visible.map(function (stop) {
    var eta = etaDisplay(stop);
    var fav = isFavorite(state.route, state.direction, stop.sid);
    return '<li class="list-row stop-row' +
      (highlightStop && highlightStop.route === state.route &&
       highlightStop.goBack === state.direction &&
       highlightStop.sid === stop.sid ? ' stop-highlight' : '') +
      '" data-stop-sid="' + stop.sid + '">' +
      '<div class="list-body stop-main">' +
        '<p class="list-title stop-name">' + escapeHtml(stop.name) + '</p>' +
        (eta.sub ? '<p class="list-description stop-sub">' + escapeHtml(eta.sub) + '</p>' : '') +
      '</div>' +
      '<div class="eta-box">' +
        '<div class="eta-main ' + eta.cls + '" data-eta-stop="' + stop.sid + '">' +
          escapeHtml(eta.main) + '</div>' +
      '</div>' +
      '<button type="button" class="btn btn-quiet btn-square fav-btn"' +
        ' aria-pressed="' + fav + '" aria-label="' + (fav ? '取消收藏' : '收藏站牌') + '"' +
        ' data-fav-sid="' + stop.sid + '">' + (fav ? '★' : '☆') + '</button>' +
    '</li>';
  }).join('');
}

/* Per-second tick: update only ETA texts so search input keeps focus. */
function tickCountdown() {
  document.querySelectorAll('[data-eta-stop]').forEach(function (el) {
    var stop = findStop(state.route, state.direction, Number(el.getAttribute('data-eta-stop')));
    var eta = etaDisplay(stop);
    el.textContent = eta.main;
    el.className = 'eta-main ' + eta.cls;
  });
  document.querySelectorAll('[data-eta-fav]').forEach(function (el) {
    var parts = el.getAttribute('data-eta-fav').split(':');
    var stop = findStop(parts[0], Number(parts[1]), Number(parts[2]));
    var eta = etaDisplay(stop);
    el.textContent = eta.main;
    el.className = 'eta-main ' + eta.cls;
  });
  updateStatus();
}

function updateStatus() {
  var line = $('status-line');
  var online = isOnline();
  line.classList.toggle('offline', !online || state.lastError);
  if (state.lastError) {
    line.innerHTML = '<span class="dot"></span>連不上網路／抓不到資料' +
      (state.fetchedAt ? '・上次更新 ' + timeText(state.fetchedAt) : '');
  } else if (state.fetchedAt) {
    line.innerHTML = '<span class="dot"></span>即時資料・更新於 ' +
      timeText(state.fetchedAt);
  } else {
    line.innerHTML = '<span class="dot"></span>' + (online ? '連線中…' : '目前沒有網路');
  }
  $('error-banner').hidden = !state.lastError;
}

function renderAll() {
  renderFavorites();
  renderStops();
  updateStatus();
  applyPendingOpenStop();
}

/* Widget row tap: jump to that route/direction and scroll to the stop. */
var pendingOpenStop = null;
var highlightStop = null;
window.__openStop = function (route, goBack, sid) {
  var normalized = normalizeRoute(route); // route 為 id，舊收藏數字相容
  if (!normalized) return;
  route = normalized;
  var migrated = migrateLegacyRouteId(route);
  if (migrated) route = migrated.id;
  pendingOpenStop = { route: route, goBack: goBack === 2 ? 2 : 1, sid: sid };
  switchPage('search'); // widget 跳站切到搜尋頁顯示該路線
  state.route = route;
  state.routeName = routeDisplayName(route);
  state.routeNotice = '';
  state.candidates = [];
  state.direction = pendingOpenStop.goBack;
  state.search = '';
  var searchInput = $('search-input');
  if (searchInput) searchInput.value = '';
  syncRouteUI();
  document.querySelectorAll('input[name="direction"]').forEach(function (el) {
    el.checked = Number(el.value) === state.direction;
  });
  renderStops();
  applyPendingOpenStop();
  fetchData(false); // 任意收藏路線可能尚未抓取
};

function applyPendingOpenStop() {
  if (!pendingOpenStop || !state.data) return;
  var target = pendingOpenStop;
  if (state.route !== target.route || state.direction !== target.goBack) return;
  var el = document.querySelector(
    '#stop-list [data-stop-sid="' + target.sid + '"]');
  if (!el) return;
  pendingOpenStop = null;
  highlightStop = target;
  el.classList.add('stop-highlight');
  // Jump straight to the stop in the route list (not the favorites card
  // at the top). Re-scroll a few times: data re-renders replace the list
  // and can cancel a smooth scroll / reset position.
  function jump() {
    var node = document.querySelector(
      '#stop-list [data-stop-sid="' + target.sid + '"]');
    if (node) node.scrollIntoView({ block: 'center', behavior: 'auto' });
  }
  jump();
  setTimeout(jump, 150);
  setTimeout(jump, 500);
  setTimeout(jump, 1100);
  setTimeout(function () {
    if (highlightStop === target) highlightStop = null;
    document.querySelectorAll('.stop-highlight').forEach(function (node) {
      node.classList.remove('stop-highlight');
    });
  }, 3000);
}

function setRefreshBusy(busy) {
  var btn = $('refresh-btn');
  btn.setAttribute('aria-busy', busy ? 'true' : 'false');
  btn.disabled = busy;
}

/* ---------- 分頁切換（不重抓資料） ---------- */
function switchPage(page) {
  state.page = page === 'search' ? 'search' : 'fav';
  var favPage = $('page-fav'), searchPage = $('page-search');
  if (favPage) favPage.hidden = state.page !== 'fav';
  if (searchPage) searchPage.hidden = state.page !== 'search';
  [['tab-fav', 'fav'], ['tab-search', 'search']].forEach(function (pair) {
    var tab = $(pair[0]);
    if (!tab) return;
    var active = state.page === pair[1];
    if (tab.classList) tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  });
}
window.__switchPage = switchPage;

/* ---------- events ---------- */

$('tab-fav').addEventListener('click', function () { switchPage('fav'); });
$('tab-search').addEventListener('click', function () { switchPage('search'); });

$('refresh-btn').addEventListener('click', function () {
  fetchData(true); // immediate manual refresh
});

$('route-search-form').addEventListener('submit', function (event) {
  event.preventDefault(); // 搜尋按鈕與 Enter 都走這裡
  switchRoute($('route-search-input').value);
});

/* 打字時即時顯示候選（最多 8 筆）；清空或與目前路線相同就收起。 */
$('route-search-input').addEventListener('input', function (event) {
  var text = event.target.value.trim();
  state.candidates = text && normalizeRouteName(text) !==
    normalizeRouteName(state.routeName)
    ? findRouteMatches(text).slice(0, 8) : [];
  renderCandidates();
});

$('direction-segmented').addEventListener('change', function (event) {
  state.direction = Number(event.target.value);
  renderStops();
});

$('search-input').addEventListener('input', function (event) {
  state.search = event.target.value;
  renderStops();
});

document.addEventListener('click', function (event) {
  var candidateBtn = event.target.closest('[data-candidate-id]');
  if (candidateBtn) {
    switchRouteById(candidateBtn.getAttribute('data-candidate-id'),
      candidateBtn.getAttribute('data-candidate-name'));
    return;
  }
  var favBtn = event.target.closest('[data-fav-sid]');
  if (favBtn) {
    var stop = findStop(state.route, state.direction,
      Number(favBtn.getAttribute('data-fav-sid')));
    if (stop) toggleFavorite(state.route, state.direction, stop);
    return;
  }
  var unfavBtn = event.target.closest('[data-unfav]');
  if (unfavBtn) {
    var key = unfavBtn.getAttribute('data-unfav');
    state.favorites = state.favorites.filter(function (f) {
      return favKey(f.route, f.goBack, f.sid) !== key;
    });
    saveFavorites();
    renderAll();
  }
});

var widgetToggle = $('widget-auto-toggle');
if (window.AndroidBridge && AndroidBridge.getWidgetAutoRefresh) {
  try { widgetToggle.checked = AndroidBridge.getWidgetAutoRefresh(); } catch (e) { /* keep default */ }
}
widgetToggle.addEventListener('change', function () {
  if (window.AndroidBridge && AndroidBridge.setWidgetAutoRefresh) {
    AndroidBridge.setWidgetAutoRefresh(widgetToggle.checked);
  }
});

function setForeground(foreground) {
  var wasBackground = !state.foreground;
  state.foreground = foreground;
  if (foreground && wasBackground) fetchData(false); // refresh right away on return
}
document.addEventListener('visibilitychange', function () {
  setForeground(!document.hidden);
});
window.addEventListener('app-background', function () { setForeground(false); });
window.addEventListener('app-foreground', function () { setForeground(true); });
window.addEventListener('online', function () { updateStatus(); fetchData(false); });
window.addEventListener('offline', updateStatus);

/* ---------- loops: 10s fetch, 1s countdown ---------- */

setInterval(function () {
  if (state.foreground) fetchData(false);
}, FETCH_INTERVAL_MS);

setInterval(function () {
  if (state.foreground) tickCountdown();
}, 1000);

switchPage('fav');
syncRouteUI();
renderAll();
fetchCatalog();
fetchData(false);
