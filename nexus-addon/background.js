// The `browser.*` polyfill is loaded by the service-worker entry
// (background-sw.js) via a static import before this module runs, so `browser`
// is defined here on both Chrome (polyfilled) and Firefox (native). Tests import
// this file directly with a stubbed `browser`, skipping the polyfill entirely.

import { SCOPED_KEYS, withoutSecrets } from './storage-keys.js';

// Multi-universe support: each universe (`s0`, `nf`, ...) is its own game host
// with its own session. gameUrlFor() replaces the old hardcoded GAME_URL.
const gameUrlFor = (universeKey) => `https://${universeKey}.nexuslegacy.space`;

// ponytail: a module-level flag instead of threading a `universe` param through
// every processor function signature and ~80 storage call sites. Only ever
// changes between top-level entry points (scrape(), or a message handler that
// independently fetches a fresh token) — never mid-scrape — so a plain module
// var is safe and avoids a huge signature-threading refactor. Set from the
// winning token's universeKey claim wherever getToken() is called.
let currentUniverse = 's0';
// Universe of the enqueue()'d function currently running. The storage helpers
// prefer it over currentUniverse so a UI call or a game-tab intercept from
// another universe that flips currentUniverse mid-run cannot redirect a
// processor's writes to the wrong `${universe}__` keys — with two game tabs
// open (s0 + beta) that happened every few seconds.
let queueUniverse = null;
const nsPrefix = universe => `${universe ?? queueUniverse ?? currentUniverse}__`;

// Namespaced storage helpers: every scraped report/aggregate/dedup/archive key
// (the canonical list lives in storage-keys.js, shared with the dashboard side)
// gets prefixed with the active universe so data from different game sessions
// never mixes in flat storage.local keys. Business logic (processors, rebuild,
// etc.) is unchanged — it still reads/writes plain key names like
// `stored.totals`; only the get/set call sites swap to go through these.
async function nsGet(keys, universe) {
  const p = nsPrefix(universe);
  const raw = await browser.storage.local.get(keys.map(k => p + k));
  const out = {};
  for (const k of keys) out[k] = raw[p + k];
  return out;
}
async function nsSet(obj, universe) {
  const p = nsPrefix(universe);
  const prefixed = {};
  for (const [k, v] of Object.entries(obj)) prefixed[p + k] = v;
  return browser.storage.local.set(prefixed);
}
async function nsRemove(keys, universe) {
  const p = nsPrefix(universe);
  return browser.storage.local.remove(keys.map(k => p + k));
}

const REPORTS_PATH = '/api/fleet/survey-reports';
const PIRATES_PATH = '/api/fleet/pirate-reports';
const PVP_PATH = '/api/fleet/reports';   // player-vs-player combat reports
const SPY_PATH = '/api/fleet/spy-reports';
const CAMP_SCOUT_PATH = '/api/fleet/camp-scout-reports';
const PIRATE_CAMPS_PATH = '/api/fleet/pirate-camps';
const WORMHOLES_PATH = '/api/fleet/wormholes';
const MISSIONS_PATH = '/api/fleet/missions';
const RESEARCH_PATH = '/api/research';
const MINING_PATH = '/api/fleet/mining-reports';
const PATROL_PATH = '/api/fleet/patrol-reports';
const EXPEDITION_PATH = '/api/fleet/expedition-reports';
const WORMHOLE_PATH = '/api/fleet/wormhole-runs';
// xeno_survey (ruins survey) results aren't a fleet report — they arrive as a
// system message with subject "Xeno Survey Complete", body text like "Your
// science team finished the xeno survey. 0 fragments recovered, plus an
// artifact for your collection." No structured loot/moon/zone data at all.
const XENO_MESSAGES_PATH = '/api/messages/system';
const SYSTEM_DEBRIS_PATH = '/api/fleet/system-debris';
const INTEL_KEEP = 200;
const ALARM = 'nexus-scrape';
const INTERVAL_MIN = 15;
// Bump this when stored data shape changes; add a MIGRATIONS entry for it.
const SCHEMA_VERSION = 13;

const DEFAULT_RECORDS_CAP = 5000;
// Resolve the stored records_cap into a slice length. A stored 0 means
// "unlimited" (Infinity) — JSON storage cannot persist Infinity, so 0 is the
// on-disk sentinel. Missing/null falls back to the default cap.
function resolveRecordsCap(stored) {
  if (stored === 0) return Infinity;
  return stored ?? DEFAULT_RECORDS_CAP;
}

// ── Setup ──────────────────────────────────────────────────────────────────

browser.runtime.onInstalled.addListener(async details => {
  browser.alarms.create(ALARM, { periodInMinutes: INTERVAL_MIN });
  armLiveSearch();   // re-arm if a live search was left enabled
  // Snapshot existing data before the new version touches it.
  if (details.reason === 'update') {
    await browser.storage.local.set({ whatsnew_pending: browser.runtime.getManifest().version });
    try {
      await backupToDownloads(`pre-update-${details.previousVersion || 'unknown'}`);
    } catch (err) {
      console.warn('[NexusAccounting] Pre-update backup failed:', err);
    }
  }
  await scrape();
});

// Firefox does not reliably persist alarms across restarts; onInstalled alone
// left the addon with no scheduled scrape until the next update.
browser.runtime.onStartup.addListener(() => {
  browser.alarms.create(ALARM, { periodInMinutes: INTERVAL_MIN });
  armLiveSearch();
});

browser.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === ALARM) scrape();
  if (alarm.name === LS_ALARM) liveSearchScanAll();
});

// ── Asteroid live search ───────────────────────────────────────────────────
// Scans the N nearest systems with asteroid fields every 5 minutes (background
// alarm, runs regardless of focus) and fires a system notification when a field
// newly matches the saved filter. Mirrors tabs/asteroids.js scan(), API-only.
// /api/galaxy/field-index (one call, per system+fieldType totals) picks the
// systems and skips any whose totals can't match; only those left get the
// per-system /planets call for per-field data.
const LS_ALARM = 'nexus-livesearch';
const LS_INTERVAL_MIN = 5;
const LS_MAX_SYSTEMS = 150;            // cap so a background scan finishes inside the SW budget
const LS_REQ_DELAY_MS = 40;            // polite spacing between API calls
const LS_ABORT_AFTER_ERRORS = 6;       // bail the scan after this many consecutive API failures

// One live search per universe: config, seen ids and last matches live under
// `${universe}__live_search*`, like the other scoped keys. One alarm scans
// every universe whose search is on. `universe` is the in-game tab's own
// universe, else the dashboard's pick.
const lsUniverse = async universe =>
  universe || (await browser.storage.local.get('selected_universe')).selected_universe || 's0';

// Universes with a live search turned on. Also moves a pre-per-universe
// global `live_search` config to its universe's key, once.
async function liveSearchUniverses() {
  const { live_search: legacy, universes } = await browser.storage.local.get(['live_search', 'universes']);
  if (legacy) {
    await nsSet({ live_search: legacy }, legacy.universe || 's0');
    await browser.storage.local.remove(['live_search', 'live_search_seen', 'live_search_last_matches', 'live_search_last_at']);
  }
  const keys = (universes || UNIVERSE_FALLBACK).map(u => u.key);
  const cfgs = await browser.storage.local.get(keys.map(k => `${k}__live_search`));
  return keys.filter(k => cfgs[`${k}__live_search`]?.enabled);
}

async function armLiveSearch() {
  if ((await liveSearchUniverses()).length) browser.alarms.create(LS_ALARM, { periodInMinutes: LS_INTERVAL_MIN });
  else browser.alarms.clear(LS_ALARM);
}

async function setLiveSearch(config, universe) {
  const u = await lsUniverse(universe);
  await nsSet({ live_search: config }, u);
  await armLiveSearch();
  if (config && config.enabled) {
    // Config (filter/planet) may have changed — reset seen so matches re-notify.
    await nsSet({ live_search_seen: [] }, u);
    liveSearchScan(u);   // run one immediately so the user isn't waiting 5 min
  }
  return { ok: true };
}

async function stopLiveSearch(universe) {
  const u = await lsUniverse(universe);
  const { live_search } = await nsGet(['live_search'], u);
  await nsSet({ live_search: { ...(live_search || {}), enabled: false } }, u);
  await armLiveSearch();
  return { ok: true };
}

async function liveSearchScanAll() {
  for (const u of await liveSearchUniverses()) await liveSearchScan(u);
}

function fieldMatches(f, cfg) {
  const leftPct = f.totalResources ? (f.remainingResources / f.totalResources) * 100 : null;
  if (cfg.types?.length && !cfg.types.includes(f.fieldType)) return false;
  if (cfg.zones?.length && !cfg.zones.includes(f.zone)) return false;
  if (cfg.multMin != null && !((f.richness ?? -Infinity) >= cfg.multMin)) return false;
  if (cfg.qtyMin != null && !((f.remainingResources ?? -Infinity) >= cfg.qtyMin)) return false;
  if (cfg.leftMin != null && !((leftPct ?? -Infinity) >= cfg.leftMin)) return false;
  return true;
}

// Can any field behind this field-index row pass the filter? Necessary
// conditions only (no field beats the row's max richness or total remaining);
// leftMin has no bound from the totals, so it is checked per field later.
function indexRowCouldMatch(r, cfg) {
  if (cfg.types?.length && !cfg.types.includes(r.fieldType)) return false;
  if (cfg.zones?.length && !cfg.zones.includes(r.securityZone)) return false;
  if (cfg.multMin != null && !(r.maxRichness >= cfg.multMin)) return false;
  if (cfg.qtyMin != null && !(r.totalRemaining >= cfg.qtyMin)) return false;
  return true;
}

// One scan per universe at a time: a filter edit, the alarm and the immediate
// scan on start used to overlap, doubling calls on the same budget. A request
// that comes in mid-scan reruns once after it, so the latest config wins.
const lsRunning = new Map();   // universe → { rerun }
async function liveSearchScan(universe) {
  const running = lsRunning.get(universe);
  if (running) { running.rerun = true; return; }
  const state = { rerun: false };
  lsRunning.set(universe, state);
  try {
    do { state.rerun = false; await liveSearchScanOnce(universe); } while (state.rerun);
  } finally {
    lsRunning.delete(universe);
  }
}

async function liveSearchScanOnce(universe) {
  const { live_search: cfg } = await nsGet(['live_search'], universe);
  if (!cfg || !cfg.enabled || cfg.planetId == null) return;
  const fail = msg => nsSet({ live_search_last_error: `${msg} (${new Date().toLocaleTimeString()})` }, universe);
  const { token, universeKey } = await getToken(universe) || {};
  if (!token) return fail(`Not logged in to ${universe}.`);
  currentUniverse = universeKey;

  try {
    const planets = (await getPlanets(universeKey)).planets || [];
    const planet = planets.find(p => p.id === cfg.planetId);
    if (!planet || planet.systemId == null) {
      return fail('The saved planet is not one of yours in this universe: pick it again in the Asteroids tab.');
    }
    const map = await apiFetch('/api/galaxy/map', token, { polite: true });
    const src = (map.systems || []).find(s => s.id === planet.systemId);
    if (!src) return fail('The saved planet\'s system is not on the galaxy map.');
    const index = (await apiFetch('/api/galaxy/field-index', token, { polite: true })).systems || [];

    // field-index rows → one entry per system, with its per-type rows.
    const bySys = new Map();
    for (const r of index) {
      if (r.systemId === src.id) continue;
      const e = bySys.get(r.systemId) || bySys.set(r.systemId, {
        id: r.systemId, name: r.systemName, zone: r.securityZone || 'unknown',
        d: Math.hypot(r.systemX - src.x, r.systemY - src.y), rows: [],
      }).get(r.systemId);
      e.rows.push(r);
    }
    const want = Math.max(1, Math.min(LS_MAX_SYSTEMS, cfg.near || 25));
    const targets = [...bySys.values()]
      .sort((a, b) => a.d - b.d)
      .slice(0, want)
      .filter(e => e.rows.some(r => indexRowCouldMatch(r, cfg)));

    const matches = [];
    let errStreak = 0;
    let lastErr = null;
    for (const sys of targets) {
      let data;
      try { data = await apiFetch(`/api/galaxy/systems/${sys.id}/planets`, token, { polite: true }); }
      catch (e) {
        lastErr = e;
        // A run of failures means the scan is blind, not that nothing matches:
        // keep the previous results rather than save an empty list.
        if (++errStreak >= LS_ABORT_AFTER_ERRORS) throw e;
        continue;
      }
      errStreak = 0;
      for (const f of (data.asteroidFields || [])) {
        if (fieldMatches({ ...f, zone: sys.zone }, cfg)) {
          matches.push({
            id: f.id,
            name: f.name || `#${f.id}`,
            system: sys.name || `#${sys.id}`,
            systemId: sys.id,
            type: f.fieldType || '—',
            mult: f.richness ?? null,
            remaining: f.remainingResources ?? null,
            leftPct: f.totalResources ? Math.round((f.remainingResources / f.totalResources) * 100) : null,
            zone: sys.zone,
            controllerName: f.controllerName || null,
          });
        }
      }
      await new Promise(r => setTimeout(r, LS_REQ_DELAY_MS));   // be polite to the game API
    }

    const { live_search_seen } = await nsGet(['live_search_seen'], universe);
    const seen = new Set(live_search_seen || []);
    const fresh = matches.filter(m => !seen.has(m.id));
    // Keep the full current match list + timestamp for the on-click results window.
    await nsSet({
      live_search_seen: matches.map(m => m.id),
      live_search_last_matches: matches,
      live_search_last_at: Date.now(),
      live_search_last_error: lastErr ? `some systems failed: ${lastErr.message}` : null,
    }, universe);

    if (fresh.length) {
      const top = fresh[0];
      browser.notifications.create(`${LS_ALARM}|${universe}|${Date.now()}`, {
        type: 'basic',
        iconUrl: browser.runtime.getURL('icons/icon128.png'),
        title: `🪨 Asteroid match (${universe})`,
        message: fresh.length === 1
          ? `${top.name} (${top.type}) in ${top.system} matches your live search.`
          : `${fresh.length} new fields match your live search — incl. ${top.name} in ${top.system}.`,
      });
    }
  } catch (err) {
    console.warn('[NexusAccounting] Live search failed:', err);
    await fail(err.message);
  }
}

// Clicking a live-search notification focuses (or opens) the game tab of the
// universe it came from (in the id: `${LS_ALARM}|universe|time`) and asks its
// content script to show the draggable matches window.
browser.notifications?.onClicked?.addListener(async id => {
  if (!id.startsWith(LS_ALARM)) return;
  browser.notifications.clear(id);
  const universe = id.split('|')[1] || currentUniverse;
  const tabs = await browser.tabs.query({ url: `*://${universe}.nexuslegacy.space/*` });
  if (tabs.length) {
    const t = tabs[0];
    await browser.tabs.update(t.id, { active: true });
    if (t.windowId != null) browser.windows.update(t.windowId, { focused: true });
    browser.tabs.sendMessage(t.id, { type: 'SHOW_LS_RESULTS' }).catch(() => {});
  } else {
    // No game tab open — flag it so the content script shows the panel on load.
    await browser.storage.local.set({ live_search_open_panel: universe });
    browser.tabs.create({ url: `${gameUrlFor(universe)}/` });
  }
});

browser.action.onClicked.addListener(() => {
  browser.tabs.create({ url: browser.runtime.getURL('dashboard.html') });
});

browser.runtime.onMessage.addListener((msg, sender) => {
  // The in-game sidebar (sidebar-inject.js) works on its own tab's universe;
  // the dashboard (no game tab) follows its picker — see getToken().
  const u = hostUniverse(sender?.tab?.url && new URL(sender.tab.url).hostname) || undefined;
  if (msg.type === 'SCRAPE_NOW') return scrape().then(() => ({ ok: true }));
  if (msg.type === 'GET_FLEET') return getFleet(msg.planetId);
  if (msg.type === 'GET_SHIP_DEFS') return getShipDefs(u);
  if (msg.type === 'GET_UNIVERSES') return getUniverses();
  if (msg.type === 'GET_PLANET_SHIPS') return getPlanetShips(msg.planetId, u);
  if (msg.type === 'GET_MISSIONS') return apiGet('/api/fleet/missions', u);
  if (msg.type === 'GET_XENO_MOON') return apiGet(`/api/xeno/moons/${msg.moonId}`, u);
  if (msg.type === 'REFRESH_DEBRIS') return refreshDebris();
  if (msg.type === 'GET_FUEL_ESTIMATE') {
    // POST: routed through the game tab (same-origin) — a Bearer POST from the
    // extension carries an Origin header the server 500s on.
    return gamePost('/api/fleet/fuel-estimate', msg.body, u).then(r => (r && r.ok) ? r.data : r);
  }
  if (msg.type === 'GET_SURVEY_COOLDOWNS') return apiGet('/api/fleet/survey-cooldowns');
  if (msg.type === 'GET_SURVEY_REPORTS') return apiGet('/api/fleet/survey-reports');
  if (msg.type === 'SEND_MINE') {
    // mineUntilFull: keep mining past the usual 10 cycles until the hold is
    // full or the field runs dry. Server treats it as optional.
    return gamePost('/api/fleet/mine', {
      sourcePlanetId: msg.sourcePlanetId, targetFieldId: msg.targetFieldId,
      ships: msg.ships, miningDuration: msg.miningDuration,
      // Always sent by the game's own dialog. Suspected cause of "Cannot find
      // context with specified id" on sends with a ship skin equipped.
      hangarAssignments: {},
      mineUntilFull: !!msg.mineUntilFull,
      ...(msg.attachLeader ? { attachLeader: true } : {}),
    }, u);
  }
  if (msg.type === 'SEND_SURVEY') {
    return gamePost('/api/fleet/survey', {
      sourcePlanetId: msg.sourcePlanetId, targetSystemId: msg.targetSystemId, ships: msg.ships,
    });
  }
  if (msg.type === 'SEND_INVESTIGATE') {
    return gamePost('/api/fleet/investigate', {
      sourcePlanetId: msg.sourcePlanetId, reportId: msg.reportId, ships: msg.ships,
      hangarAssignments: {}, // always sent by the game's dialog, as on SEND_MINE
      ...(msg.attachLeader ? { attachLeader: true } : {}),
    });
  }
  if (msg.type === 'COLLECT_DEBRIS') {
    return gamePost('/api/fleet/collect-debris', {
      sourcePlanetId: msg.sourcePlanetId, debrisId: msg.debrisId, ships: msg.ships,
    });
  }
  if (msg.type === 'COLLECT_SALVAGE') {
    return gamePost('/api/fleet/collect-salvage', {
      sourcePlanetId: msg.sourcePlanetId, reportId: msg.reportId, ships: msg.ships,
    });
  }
  if (msg.type === 'SEND_EXPEDITION') {
    return gamePost('/api/fleet/expedition', {
      sourcePlanetId: msg.sourcePlanetId, ships: msg.ships, zone: msg.zone, depth: msg.depth,
      ...(msg.attachLeader ? { attachLeader: true } : {}),
    });
  }
  if (msg.type === 'SEND_XENO_SURVEY') {
    return gamePost('/api/fleet/xeno-survey', {
      sourcePlanetId: msg.sourcePlanetId, targetMoonId: msg.targetMoonId, ships: msg.ships,
      hangarAssignments: {}, // always sent by the game's dialog, as on SEND_MINE
    });
  }
  if (msg.type === 'GET_PLANETS') return getPlanets(u);
  if (msg.type === 'GET_LEADER_AVAILABILITY') return leaderAvailability(msg.sourcePlanetId, u);
  // ── Stations ──
  if (msg.type === 'GET_ALLIANCE_STATIONS') return apiGet('/api/alliances/station-storage');
  if (msg.type === 'GET_STATION_INDEX') return apiGet('/api/galaxy/station-index');
  if (msg.type === 'GET_STATION_DETAIL') return apiGet(`/api/stations/${msg.stationId}`);
  if (msg.type === 'GET_STATION_LOG') return getStationLog(msg.stationId, msg.pages);
  if (msg.type === 'SEND_STATION_TRANSFER') return sendStationTransfer(msg);
  if (msg.type === 'SEND_STATION_DEFENSE') return sendStationDefense(msg);
  if (msg.type === 'REBUILD_AGGREGATES') return enqueue(rebuildAggregates).then(() => ({ ok: true }));
  if (msg.type === 'PURGE_OLD') return enqueue(() => purgeOldData(msg.days ?? 3)).then(() => ({ ok: true }));
  if (msg.type === 'BACKUP_NOW') return backupToDownloads(msg.reason || 'manual').then(() => ({ ok: true })).catch(e => ({ error: e.message }));
  if (msg.type === 'GET_ARMS') return apiGet('/api/galaxy/arms');
  if (msg.type === 'GET_GALAXY_MAP') return apiGet('/api/galaxy/map');
  if (msg.type === 'GET_PLANET_INDEX') return apiGet('/api/galaxy/planet-index?catalog=1');
  if (msg.type === 'GET_SYSTEM_PLANETS') return apiGet(`/api/galaxy/systems/${msg.systemId}/planets`);
  if (msg.type === 'GET_ARM_SECTORS') return apiGet(`/api/galaxy/arms/${msg.armId}/sectors`);
  if (msg.type === 'GET_FIELD_INDEX') return apiGet('/api/galaxy/field-index');
  if (msg.type === 'GET_PLAYER_ALLIANCE_TAG') return getPlayerAllianceTag(msg.name);
  if (msg.type === 'GET_AUTH_ME') return apiGet('/api/auth/me', u);
  if (msg.type === 'GET_SYSTEM_COORDS') return getSystemCoords(msg.names || [], msg.ids || [], u);
  if (msg.type === 'GET_ALLIANCE') return getAlliance();
  if (msg.type === 'SHARE_SPY_INTEL') return shareSpyIntel(msg.reportIds);
  if (msg.type === 'SYNC_SPY_INTEL') return syncSpyIntel();
  if (msg.type === 'CREATE_INTEL_INDEX') return createIntelIndex();
  // The game grew its own combat simulator; ours calls it rather than keeping a
  // second engine in step with the server's balance patches. Bootstrap is a
  // plain GET (ship defs, own research/leadership profile, pirate zones,
  // planetary-defense keys); simulate is a POST, so it goes through a game tab
  // like every other POST — a Bearer POST straight from the extension trips an
  // Origin 500 server-side.
  if (msg.type === 'SIM_BOOTSTRAP') return apiGet('/api/combat-simulator/bootstrap');
  // { stats: { attack_bonus: 0.12, … } }: your bonuses as fractions, to fill a defender by hand.
  if (msg.type === 'SIM_OWN_STATS') return apiGet('/api/command-center/stats');
  if (msg.type === 'SIM_RUN') return simulateCombat(msg.attacker, msg.defender);
  if (msg.type === 'GET_PLAYER_RANK') return getPlayerRanks(msg.name);
  if (msg.type === 'GET_RESOURCES') return getResources();
  if (msg.type === 'GET_HUBS') return apiGet('/api/market/hubs');
  if (msg.type === 'GET_MARKET_ORDERS') return getOrders('/api/market/orders');
  if (msg.type === 'GET_ALLIANCE_ORDERS') return getOrders('/api/alliance-trade/orders');
  if (msg.type === 'START_RESEARCH') return startResearch(msg.researchId, msg.planetId, msg.useFragments);
  if (msg.type === 'SET_LIVE_SEARCH') return setLiveSearch(msg.config, u);
  if (msg.type === 'STOP_LIVE_SEARCH') return stopLiveSearch(u);
});

// Launch a research on a planet: POST /api/research/{id}/start { planetId }.
// (Endpoint mirrors the game client.) Refreshes stored state on success so the
// dashboard reflects the new active research.
async function startResearch(researchId, planetId, useFragments = false) {
  const { token, universeKey } = await getToken() || {};
  if (!token) return { error: 'Not logged in to Nexus Legacy.' };
  currentUniverse = universeKey;
  if (researchId == null || planetId == null) return { error: 'Missing research or planet id.' };
  try {
    const body = { planetId };
    if (useFragments) body.useFragments = true;
    const r = await fetch(`${gameUrlFor(currentUniverse)}/api/research/${researchId}/start`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      let m = `${r.status}`;
      try { const j = await r.json(); m = j.message || j.error || m; } catch { /* non-JSON */ }
      return { error: `Start failed: ${m}` };
    }
    const data = await r.json().catch(() => ({}));
    await scrape();   // pick up the new active research
    return { ok: true, data };
  } catch (e) {
    return { error: e.message };
  }
}

// The highest-level Research Lab building in a planet response, or null.
// `buildings` sits at the response wrapper level (a sibling of `planet`), so
// pass the whole response; scan every array field for the research_lab entry.
function findResearchLab(resp) {
  let best = null;
  for (const v of Object.values(resp || {})) {
    if (!Array.isArray(v)) continue;
    for (const b of v) {
      if (b?.definition?.key === 'research_lab' || b?.key === 'research_lab') {
        if (!best || (b.level || 0) > (best.level || 0)) best = b;
      }
    }
  }
  return best;
}

// Total stored resources + production rates across all your planets, plus
// research-planner inputs: highest research-lab level (+ its definition and the
// host planet's build-speed), the count of planets (= parallel research slots),
// and any in-progress lab upgrade end time.
async function getResources() {
  const { token, universeKey } = await getToken() || {};
  if (!token) return { error: 'Not logged in to Nexus Legacy.' };
  currentUniverse = universeKey;
  try {
    const data = await apiFetch('/api/planets', token);
    const planets = data.planets || [];
    const keys = ['ore', 'silicates', 'hydrogen', 'alloys',
      'oreRate', 'silicatesRate', 'hydrogenRate', 'alloysRate'];
    const tot = Object.fromEntries(keys.map(k => [k, 0]));
    let labLevel = 0, labDef = null, buildSpeedMult = 1, labUpgradeEndsAt = null;
    const researchPlanets = [];   // { id, name, mult } — one research slot each
    for (const p of planets) {
      const d = await apiFetch(`/api/planets/${p.id}`, token);
      const pl = d.planet || d;
      for (const k of keys) tot[k] += pl[k] || 0;
      const lab = findResearchLab(d);
      if (lab && (lab.level || 0) > labLevel) {
        labLevel = lab.level || 0;
        labDef = lab.definition || null;
        buildSpeedMult = d.buildSpeedMult || 1;
        labUpgradeEndsAt = lab.isUpgrading ? (lab.upgradeEndsAt || null) : null;
      }
      // Research speed is per-planet; actual time = nextResearchTime × this mult.
      try {
        const r = await apiFetch(`/api/research?planetId=${p.id}`, token);
        researchPlanets.push({ id: p.id, name: p.name || `Planet #${p.id}`, mult: r.researchSpeedMult || 1 });
      } catch { /* skip this planet's slot */ }
    }
    tot.labLevel = labLevel;
    tot.labDef = labDef;
    tot.buildSpeedMult = buildSpeedMult;
    tot.labUpgradeEndsAt = labUpgradeEndsAt;
    tot.planetCount = planets.length;
    tot.researchPlanets = researchPlanets;
    tot.planetSpeeds = researchPlanets.map(rp => rp.mult);
    return tot;
  } catch (err) {
    return { error: err.message };
  }
}

// Your alliance tag + member ids, so the finder can flag alliance-owned
// planets it scans.
async function getAlliance() {
  const { token, universeKey } = await getToken() || {};
  if (!token) return { error: 'Not logged in to Nexus Legacy.' };
  currentUniverse = universeKey;
  try {
    const data = await apiFetch('/api/alliances/my', token);
    const a = data.alliance || {};
    const members = a.members || [];
    return {
      tag: a.tag || null,
      name: a.name || null,
      // From the game-session token, not the alliance payload — /api/alliances/my
      // has no universe field. Without this the shared-intel universe guard has
      // nothing to compare against and silently passes everything.
      universeKey: universeKey || null,
      memberIds: members.map(m => m.userId).filter(x => x != null),
    };
  } catch (err) {
    return { error: err.message };
  }
}

// ── Spy intel sharing ───────────────────────────────────────────────────────
// Share spy reports with your alliance via a private Discord channel. The
// alliance's own channel membership IS the access control — only people in the
// channel see the intel, so there's no auth code and no game secret to manage.
//   Share: upload the payload as a JSON attachment to the channel (bot POST).
//   Sync:  read recent messages, fetch our attachments, merge into local intel.
//          A tag guard drops any payload not from your alliance, so a mis-set
//          channel can't leak another alliance's intel into your simulator.
const SHARE_SPY_VERSION = 1;
const INTEL_FILENAME = /^nexus-spy-intel.*\.json$/i;

// Everything here runs on the webhook id+token in the URL — no Authorization
// header anywhere, which is what keeps us clear of Discord's edge rule that
// rejects `Authorization: Bot …` from a browser User-Agent (403 code 40333).
// Three webhook endpoints need no auth at all:
//   POST   /webhooks/{id}/{token}?wait=true          → returns the created message
//   GET    /webhooks/{id}/{token}/messages/{msgId}   → a message this webhook sent
//   PATCH  /webhooks/{id}/{token}/messages/{msgId}   → edit one
// There is NO endpoint to enumerate a webhook's messages, so we keep our own
// index: one webhook message whose content lists the ids of every intel post.
// Its id is a second shared constant, handed out with the webhook URL.
const WEBHOOK_RE = /^https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+$/;
const SNOWFLAKE_RE = /^\d{17,20}$/;

async function discordCreds() {
  const { discord_webhook_url, discord_index_message_id } =
    await browser.storage.local.get(['discord_webhook_url', 'discord_index_message_id']);
  return { webhook: discord_webhook_url, indexId: discord_index_message_id };
}

// The index message's content. Kept plain-text and human-readable so an
// alliance member can eyeball it in Discord. Capped well under Discord's
// 2000-char message limit: 19-char snowflake + separator ≈ 20 chars, so 90 ids
// leaves comfortable headroom for the header. Oldest ids fall off first, which
// matches the old "last 50 messages" behaviour.
const INTEL_INDEX_HEADER = 'NEXUS-INTEL-INDEX v1';
const INTEL_INDEX_MAX = 90;

function formatIntelIndex(ids) {
  const clean = [];
  for (const id of (ids || [])) {
    const s = String(id);
    if (SNOWFLAKE_RE.test(s) && !clean.includes(s)) clean.push(s);
  }
  return `${INTEL_INDEX_HEADER}\n${clean.slice(-INTEL_INDEX_MAX).join(' ')}`;
}

// Tolerant on purpose: a member editing the message by hand, or a stray line
// Discord wrapped, must not wipe the alliance's index. Anything that is not a
// snowflake is ignored rather than treated as corruption.
function parseIntelIndex(content) {
  if (typeof content !== 'string') return [];
  const out = [];
  for (const tok of content.split(/\s+/)) {
    if (SNOWFLAKE_RE.test(tok) && !out.includes(tok)) out.push(tok);
  }
  return out;
}

// Dedup spy reports by id (newest created_at wins), tag imports with their
// source, and cap at INTEL_KEEP. Pure, so a Discord sync's merge is testable
// without a live round-trip. Returns { merged, added } (added = new ids).
function mergeSpyReports(base, incoming, sharedBy) {
  const byId = {};
  for (const r of (base || [])) byId[r.id] = r;
  const newIds = [];
  for (const r of (incoming || [])) {
    if (r == null || r.id == null) continue;
    const existing = byId[r.id];
    if (!existing || (r.created_at || '').localeCompare(existing.created_at || '') > 0) {
      byId[r.id] = sharedBy ? { ...r, shared_by: r.shared_by || sharedBy } : r;
      if (!existing) newIds.push(r.id);
    }
  }
  const merged = capIntel(byId);
  // Count only the new ids that survived the cap. capIntel drops the oldest
  // past INTEL_KEEP, so counting them before it told a user syncing an
  // alliance with more than INTEL_KEEP pooled reports "+60" when the store had
  // grown by none of them.
  const kept = new Set(merged.map(r => r.id));
  return { merged, added: newIds.filter(id => kept.has(id)).length };
}

// Which reports a share posts: the named ids (the Shared Intel tab's
// per-report button), or the whole pool when none are given — minus anything
// already in the alliance index. Pure so both filters are testable without a
// live Discord round-trip.
//
// Two ways a report is already in the alliance index, and both are dropped on
// both paths: `shared_at` is stamped on the reports we post ourselves, and
// `shared_by` means a Sync pulled it out of that very channel. Posting either
// again only adds a duplicate index entry that every ally then re-downloads.
// The named path is guarded too — the per-report button is one stray
// double-click away from the same duplicate.
//
// Both marks ride on the report object, so they survive an export/import and
// travel with the payload; there is no side list to fall out of sync with the
// pool, and capIntel retires a mark with the report it belongs to.
//
// A whole-pool share therefore posts only our OWN unshared scans. After a Sync
// the pool holds every ally's reports too, and re-posting those round-trips the
// whole alliance's intel through the index on every share — five members
// sharing daily fill the 90-entry index with near-identical copies and every
// Sync re-downloads them all.
function selectReportsToShare(stored, reportIds) {
  const named = Array.isArray(reportIds) && reportIds.length;
  const want = named ? new Set(reportIds) : null;
  return (stored || []).filter(r => r && !r.shared_by && !r.shared_at
    && (!named || want.has(r.id)));
}

// Discord answers a refusal with {message, code} — surface both, because
// "Missing Access" (bot not in the channel) and "Missing Permissions" (in it,
// but cannot post or attach) need completely different fixes, and a bare 403
// tells the user neither.
async function discordError(res) {
  let detail = '';
  try {
    const body = await res.json();
    if (body && body.message) detail = ` — ${body.message}${body.code ? ` (code ${body.code})` : ''}`;
  } catch { /* non-JSON body, status alone will have to do */ }
  const hint = res.status === 403 ? ' The webhook exists but cannot post here — check the channel still allows it.'
    : res.status === 401 ? ' The webhook URL is wrong or the webhook was deleted and recreated.'
      : res.status === 404 ? ' Webhook or index message not found — it was deleted, or the index message ID is wrong.'
        : res.status === 429 ? ' Rate-limited by Discord; wait and retry.' : '';
  return `Discord ${res.status}${detail}.${hint}`;
}

async function shareSpyIntel(reportIds) {
  const [me, alliance] = await Promise.all([
    apiGet('/api/auth/me'),
    getAlliance(),
  ]);
  if (me.error) return { error: me.error };
  if (alliance.error) return { error: alliance.error };
  // Only after getAlliance(): nsGet resolves its `${currentUniverse}__` prefix
  // at call time, and getAlliance() is what sets currentUniverse from the
  // session token. Read it in parallel and a service worker that just
  // restarted still holds the 's0' default, so an `nf` player's share reads an
  // empty pool and reports "no spy reports to share yet". syncSpyIntel already
  // sequences it this way.
  const stored = await nsGet(['spy_reports']);
  const reports = selectReportsToShare(stored.spy_reports, reportIds);
  if (!reports.length) {
    // "Already shared" and "nothing to share" need different fixes, so say
    // which one it is.
    const named = Array.isArray(reportIds) && reportIds.length;
    const pool = stored.spy_reports || [];
    const known = named ? pool.some(r => r && reportIds.includes(r.id)) : pool.length > 0;
    if (!known) {
      return { error: named
        ? 'That report is no longer in local storage.'
        : 'No spy reports to share yet — scan a target first.' };
    }
    return { error: named
      ? 'That report is already in the alliance index — either you shared it, or it came from an ally.'
      : 'Every report in your pool is already shared with your alliance.' };
  }

  const { webhook, indexId } = await discordCreds();
  if (!webhook) return { error: 'Set your alliance webhook URL first (Shared Intel → Alliance sharing).' };
  if (!WEBHOOK_RE.test(webhook)) {
    return { error: 'That does not look like a Discord webhook URL — it should read https://discord.com/api/webhooks/<id>/<token>.' };
  }
  if (!SNOWFLAKE_RE.test(String(indexId || ''))) {
    return { error: 'Set the alliance index message ID first, or press "Create index message" if you are setting the alliance up.' };
  }

  const author = me.user || me;
  const username = author.username || author.name || null;
  const sharedAt = new Date().toISOString();
  // The reports go out already stamped, so an ally who later hands the batch
  // back (a re-import, a restored backup) carries the mark with it rather than
  // relying on our local bookkeeping.
  const posted = reports.map(r => ({ ...r, shared_at: sharedAt }));
  const payload = {
    nexus_shared_spy_intel: SHARE_SPY_VERSION,
    shared_at: sharedAt,
    author: { id: author.id ?? author.userId ?? null, username },
    alliance: { tag: alliance.tag, name: alliance.name },
    // From the session token via getAlliance — /api/auth/me carries no
    // universe field, so reading it off `me` always yielded null and left
    // every shared payload unstamped.
    universe_key: alliance.universeKey ?? null,
    spy_reports: posted,
  };

  // Upload the payload as a JSON attachment to the alliance's Discord channel.
  let messageId;
  try {
    const fd = new FormData();
    const filename = `nexus-spy-intel-${alliance.tag || 'x'}-${Date.now()}.json`;
    const what = reports.length === 1
      ? `${reports[0].target_name || 'a target'}${reports[0].target_user ? ` (${reports[0].target_user})` : ''}`
      : `${reports.length} report(s)`;
    fd.append('payload_json', JSON.stringify({
      content: `🛰️ Spy intel from ${username || 'a member'} — ${what}`,
    }));
    fd.append('files[0]', new Blob([JSON.stringify(payload)], { type: 'application/json' }), filename);
    // No Authorization header: the webhook URL's own token is the credential,
    // and its absence is what gets us past the edge block described above.
    // Content-Type is left unset so FormData supplies the multipart boundary.
    // `wait=true` makes Discord return the created message, which is the only
    // way to learn its id — and the id is what Sync needs to read it back.
    const res = await fetch(`${webhook}?wait=true`, { method: 'POST', body: fd });
    if (!res.ok) return { error: await discordError(res) };
    const msg = await res.json();
    if (!msg || !SNOWFLAKE_RE.test(String(msg.id || ''))) {
      return { error: 'Discord accepted the post but returned no message id, so allies will not see it. Try again.' };
    }
    messageId = String(msg.id);
  } catch (e) {
    // A CORS/NetworkError here almost always means the discord.com host
    // permission is not granted (Firefox MV3 makes them optional).
    return { error: `Discord post failed: ${e.message}. If this says NetworkError, grant discord.com access in about:addons → Nexus Accounting → Permissions.` };
  }

  // Deliberately outside the upload's try: the intel IS posted by here, so a
  // NetworkError thrown inside appendToIntelIndex must not come back as
  // "Discord post failed" — that reads as "nothing was posted" and pushes the
  // user into the one retry that double-posts.
  const idx = await appendToIntelIndex(webhook, indexId, messageId)
    .catch(e => ({ error: `${e.message}.` }));
  if (idx.error) {
    // Not recorded as shared: allies cannot see a batch that never made the
    // index, so the user has to be able to share it again.
    return { error: `Posted, but the shared index could not be updated: ${idx.error} Allies will not see this batch until someone shares again.` };
  }

  // Only now is the batch really shared: stamp our own copies. Re-read the
  // pool rather than reusing the one read above — a Sync may have merged into
  // it while the upload was in flight, and writing the stale copy back would
  // drop what it pulled in.
  const done = new Set(posted.map(r => r.id));
  const { spy_reports } = await nsGet(['spy_reports']);
  await nsSet({
    spy_reports: (spy_reports || []).map(r => (r && done.has(r.id) ? { ...r, shared_at: sharedAt } : r)),
  });

  return { ok: true, count: reports.length, alliance: { tag: alliance.tag, name: alliance.name } };
}

// Read-modify-write the index message, retrying on a lost update. Discord
// offers no If-Match/ETag on webhook messages, so two members sharing at the
// same instant can clobber each other; re-reading and re-appending closes the
// window to the round-trip itself. After the retries we report failure rather
// than silently dropping the id.
async function appendToIntelIndex(webhook, indexId, messageId, attempts = 3) {
  for (let i = 0; i < attempts; i++) {
    const res = await fetch(`${webhook}/messages/${indexId}`);
    if (!res.ok) return { error: await discordError(res) };
    const current = parseIntelIndex((await res.json()).content);
    if (current.includes(messageId)) return { ok: true };
    const patch = await fetch(`${webhook}/messages/${indexId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: formatIntelIndex([...current, messageId]) }),
    });
    if (patch.ok) {
      // Confirm our id survived — another member's concurrent PATCH may have
      // landed between our read and our write.
      const check = await fetch(`${webhook}/messages/${indexId}`);
      if (check.ok && parseIntelIndex((await check.json()).content).includes(messageId)) return { ok: true };
      continue;
    }
    if (patch.status !== 429) return { error: await discordError(patch) };
    await new Promise(r => setTimeout(r, 1000 * (i + 1)));
  }
  return { error: 'The index message kept being rewritten by other members.' };
}

// Create the alliance's index message and return its id, so one member can
// bootstrap sharing and hand the id out with the webhook URL.
async function createIntelIndex() {
  const { webhook } = await discordCreds();
  if (!webhook) return { error: 'Set your alliance webhook URL first.' };
  if (!WEBHOOK_RE.test(webhook)) return { error: 'That does not look like a Discord webhook URL.' };
  try {
    const res = await fetch(`${webhook}?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: formatIntelIndex([]) }),
    });
    if (!res.ok) return { error: await discordError(res) };
    const msg = await res.json();
    const id = String(msg?.id || '');
    if (!SNOWFLAKE_RE.test(id)) return { error: 'Discord returned no message id.' };
    await browser.storage.local.set({ discord_index_message_id: id });
    return { ok: true, indexId: id };
  } catch (e) {
    return { error: `Could not create the index message: ${e.message}` };
  }
}

// The trust boundary for pulled intel: a payload is merged only when it is a
// payload we understand AND it is stamped for our alliance and universe. A
// mis-set channel (or a hostile one) must not be able to inject another
// alliance's scans into the simulator.
//
// A MISSING stamp is a mismatch, not a pass — guards of the form
// `p.tag && mine && differ` were bypassable by simply omitting the field,
// which is the whole attack. The exemption only ever covered payloads shared
// from earlier commits on this branch (SHARE_SPY_VERSION is still 1 and
// unreleased), so nothing real relies on it. A stamp we cannot check against
// (we don't know our own tag/universe) is still accepted — that is our gap,
// not the payload's.
// Pure so the boundary is testable without a live Discord round-trip.
// Returns null when the payload is ours to merge, or a short human reason it
// was dropped. Sync shows that reason: a silently ignored payload is
// indistinguishable from "nobody shared anything", which is the state an ally
// on an older build (or a mis-set channel) actually lands you in.
function sharedIntelReject(payload, myTag, myUniverse) {
  const p = payload || {};
  if (p.nexus_shared_spy_intel !== SHARE_SPY_VERSION || !Array.isArray(p.spy_reports)) {
    return `not a v${SHARE_SPY_VERSION} intel payload (got version ${p.nexus_shared_spy_intel ?? 'none'})`;
  }
  if (myTag && p.alliance?.tag !== myTag) {
    return `stamped for alliance ${p.alliance?.tag ?? 'nobody'}, we are ${myTag}`;
  }
  // Only a CONTRADICTING universe stamp is foreign. An absent one is not:
  // builds before the stamp was wired to the session token read it off
  // /api/auth/me, which has no universe field, so they post `universe_key:
  // null` on every share — and a real ally on such a build would silently
  // vanish from Sync. The tag above is the mandatory scope check, and it is
  // enough: an alliance is a per-universe game entity, so a tag match already
  // pins the universe. The stamp is the belt to that braces.
  if (myUniverse && p.universe_key && p.universe_key !== myUniverse) {
    return `stamped for universe ${p.universe_key}, we are ${myUniverse}`;
  }
  return null;
}

function acceptSharedIntel(payload, myTag, myUniverse) {
  return sharedIntelReject(payload, myTag, myUniverse) === null;
}

// Read the index message, fetch every intel message it lists, and merge their
// attachments into local intel. Payloads from a different alliance tag (or
// universe) are dropped — the guard against pulling foreign intel.
//
// Attachment CDN URLs are signed and expire (~24h; expired ones 404), so they
// are never stored — each sync re-reads the message, which is what makes
// Discord hand back a freshly signed URL.
// Discord rate-limits webhook message reads, and one sync is up to
// INTEL_INDEX_MAX messages plus an attachment fetch each, back to back — 429s
// are routine, not exceptional. A 429 means "come back", not "gone": treating
// it like a deleted message silently dropped most of the alliance's intel
// while still reporting a successful sync.
async function discordFetch(url, attempts = 3) {
  let res;
  for (let i = 0; i < attempts; i++) {
    res = await fetch(url);
    if (res.status !== 429) return res;
    // retry_after is fractional seconds in the JSON body; the header mirrors it.
    const body = await res.json().catch(() => null);
    const secs = Number(body?.retry_after ?? res.headers?.get?.('retry-after')) || 1;
    await new Promise(r => setTimeout(r, Math.min(secs, 10) * 1000));
  }
  return res;   // still 429 after the retries — the caller counts it as missed
}

async function syncSpyIntel() {
  const alliance = await getAlliance();
  if (alliance.error) return { error: alliance.error };
  const { webhook, indexId } = await discordCreds();
  if (!webhook || !WEBHOOK_RE.test(webhook)) return { error: 'Set your alliance webhook URL first, then Sync.' };
  if (!SNOWFLAKE_RE.test(String(indexId || ''))) return { error: 'Set the alliance index message ID first, then Sync.' };
  const myUniverse = alliance.universeKey ?? null;

  let ids;
  try {
    const res = await fetch(`${webhook}/messages/${indexId}`);
    if (!res.ok) return { error: await discordError(res) };
    ids = parseIntelIndex((await res.json()).content);
  } catch (e) {
    return { error: `Sync failed: ${e.message}` };
  }
  const collected = [];
  // Shared messages Discord would not hand over this run. A 404 is benign (the
  // message is gone, the index is just stale); anything else means this sync is
  // PARTIAL, and the caller has to say so rather than show a clean "+3 ✓".
  let failed = 0;
  // Payloads the trust boundary turned away, plus the first reason, so the UI
  // can say "3 ignored: stamped for universe nobody, we are s0" instead of
  // "nothing shared yet".
  let rejected = 0;
  let rejectNote = '';
  for (const id of ids) {
    let m;
    try {
      const res = await discordFetch(`${webhook}/messages/${id}`);
      if (!res.ok) { if (res.status !== 404) failed++; continue; }
      m = await res.json();
    } catch { failed++; continue; }
    for (const a of (m.attachments || [])) {
      if (!INTEL_FILENAME.test(a.filename || '')) continue;
      try {
        const r = await discordFetch(a.url); // freshly signed CDN URL, no auth
        if (!r.ok) { if (r.status !== 404) failed++; continue; }
        const p = await r.json();
        const why = sharedIntelReject(p, alliance.tag, myUniverse);
        if (why) { rejected++; rejectNote ||= why; continue; }
        const from = p.author?.username || 'an ally';
        for (const rep of p.spy_reports) collected.push({ ...rep, shared_by: rep.shared_by || from });
      } catch { failed++; /* unreadable/oversized attachment */ }
    }
  }
  // Failing or being turned away is not "nothing shared yet" — don't let
  // either read as empty.
  if (!collected.length) {
    return { ok: true, added: 0, total: 0, failed, rejected, rejectNote, empty: !failed && !rejected };
  }

  const { spy_reports } = await nsGet(['spy_reports']);
  const { merged, added } = mergeSpyReports(spy_reports, collected);
  await nsSet({ spy_reports: merged });
  return { ok: true, added, total: merged.length, failed, rejected, rejectNote };
}

// ── Combat simulator ────────────────────────────────────────────────────────
// Thin proxy over the game's own simulator, with GET
// /api/combat-simulator/bootstrap for the ship/defence/profile lists. Same job
// flow as the official client: POST /api/combat-simulator/jobs → { ticket },
// then poll GET /api/combat-simulator/jobs/{ticket} every 2s until
// { status: 'complete', result }. (The older synchronous /simulate still
// answers, but the client no longer calls it.)
// One side looks like:
//   { type: 'player'|'npc'|'pirate', fleet: [{ shipDefId, quantity }],
//     useOwnBonuses, attachLeadership,
//     bonuses?, pirateZone?, hangarAssignments?,          // per type
//     scoutPriorityTarget? (attacker) | scoutPriorityList? (defender),
//     planetaryDefense?: { levels, buildingHpBonus, planetaryDefenseBonus } }
// The answer carries `report` (rounds, outcome, per-side losses, debris,
// shieldAbsorbedDamage), plus `exact` and/or `summary.outcomes` depending on
// whether the server ran one battle or a distribution.
//
// The server refuses with a `code` rather than a message, and each one needs a
// different response from the user, so they are translated here instead of
// surfacing a bare 4xx.
const SIM_ERRORS = {
  CALCULATOR_UNAVAILABLE: 'The game\'s combat calculator is offline right now — try again later.',
  CALCULATOR_BUSY: 'The game\'s combat calculator is busy — try again in a moment.',
  SIMULATION_REJECTED: 'The game rejected this simulation — check the fleets and bonuses.',
};

async function simulateCombat(attacker, defender) {
  if (!attacker || !defender) return { error: 'Both sides are required.' };
  const hasFleet = side => (side.fleet || []).some(s => s && s.quantity > 0);
  // The game applies the same rule: a defender may bring planetary defence
  // instead of ships, but an attacker with nothing is not a battle.
  if (!hasFleet(attacker)) return { error: 'Add at least one attacking ship.' };
  if (!hasFleet(defender) && !defender.planetaryDefense) {
    return { error: 'Add at least one defending ship, or some planetary defence.' };
  }

  // The game answers a refusal with a `code` in the body text; pull it out
  // when it is there.
  const simError = err => {
    const code = Object.keys(SIM_ERRORS).find(c => String(err).includes(c));
    return { error: code ? SIM_ERRORS[code] : err };
  };
  const res = await gamePost('/api/combat-simulator/jobs', { attacker, defender });
  if (res && res.error) return simError(res.error);
  // gamePost wraps a success as { ok: true, data }.
  const ticket = res && res.data && res.data.ticket;
  if (typeof ticket !== 'string') return { error: 'The game did not start the calculation.' };

  // ponytail: fixed 2-minute cap; the client polls until the user aborts.
  for (let i = 0; i < 60; i++) {
    if (i) await new Promise(r => setTimeout(r, 2000));
    const job = await apiGet(`/api/combat-simulator/jobs/${encodeURIComponent(ticket)}`);
    if (job.error) return simError(job.error);
    if (job.status === 'pending') continue;
    if (job.status !== 'complete' || !job.result) return { error: 'The game\'s combat calculation failed.' };
    if (!job.result.report) return { error: 'The game answered, but with no combat report.' };
    return job.result;
  }
  return { error: 'The game\'s combat calculation timed out.' };
}

// Look up a player's per-category leaderboard ranks by exact name (finder
// rank columns). `category=` re-ranks the board; `rank` then holds that
// category's rank. One request per category.
async function getPlayerRanks(name) {
  if (!name) return { military: null, economy: null, research: null };
  const out = { military: null, economy: null, research: null };
  for (const cat of ['military', 'economy', 'research']) {
    const data = await apiGet(`/api/rankings/players?category=${cat}&search=${encodeURIComponent(name)}`);
    if (data.error) return data;
    const lb = data.leaderboard || [];
    const e = lb.find(x => x.username === name) || lb[0];
    if (e) out[cat] = e.rank;
  }
  return out;
}

// A player's current alliance tag by exact username (asteroid field outpost
// owners), via the same leaderboard search endpoint.
async function getPlayerAllianceTag(name) {
  if (!name) return { tag: null };
  const data = await apiGet(`/api/rankings/players?category=military&search=${encodeURIComponent(name)}`);
  if (data.error) return data;
  const e = (data.leaderboard || []).find(x => x.username === name);
  return { tag: e ? (e.allianceTag || null) : null };
}

function jwtRace(token) {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(payload)).race ?? null;
  } catch {
    return null;
  }
}

// All open orders from a paginated orders endpoint (public market or alliance
// trade), across every page.
async function getOrders(path) {
  const { token, universeKey } = await getToken() || {};
  if (!token) return { error: 'Not logged in to Nexus Legacy.' };
  currentUniverse = universeKey;
  try {
    const first = await apiFetch(`${path}?page=1&limit=100`, token);
    const limit = first.pagination?.limit || 100;        // server may cap below 100
    const total = first.pagination?.total ?? (first.orders || []).length;
    const orders = [...(first.orders || [])];
    const pages = Math.ceil(total / limit);
    if (pages > 1) {
      const rest = await Promise.all(
        Array.from({ length: pages - 1 }, (_, i) =>
          apiFetch(`${path}?page=${i + 2}&limit=${limit}`, token)
            .then(d => d.orders || []).catch(() => [])));
      for (const o of rest) orders.push(...o);
    }
    return { orders };
  } catch (err) {
    return { error: err.message };
  }
}

// Authenticated GET for dashboard pages (they have no cookie access of their own).
async function apiGet(path, universe) {
  const { token, universeKey } = await getToken(universe) || {};
  if (!token) return { error: 'Not logged in to Nexus Legacy.' };
  currentUniverse = universeKey;
  try {
    return await apiFetch(path, token);
  } catch (err) {
    return { error: err.message };
  }
}

// ── Error Handling ────────────────────────────────────────────────────────────

/**
 * Typed API error with status code for better error handling and logging.
 */
class NexusAPIError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'NexusAPIError';
    this.status = status;
  }
}

// ── Auth ───────────────────────────────────────────────────────────────────

// Decode a JWT's payload. Returns {} when unparseable, so callers reading any
// claim off it (exp, kind) get undefined instead of throwing.
function jwtPayload(token) {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(payload));
  } catch {
    return {};
  }
}

// exp claim (seconds since epoch). 0 when unparseable, so a token with a
// readable expiry always beats an opaque one.
function jwtExp(token) {
  return jwtPayload(token).exp ?? 0;
}

// Pick the freshest, correctly-scoped token from a set of candidates.
// Duplicate cookies (host-only vs domain-wide, or across stores) can shadow
// each other, and cookies.get tie-breaks by creation date — so after a
// re-login a stale leftover can still win. Choosing the latest exp makes the
// fresh token win. Tokens explicitly carrying a non-"game" kind (e.g. the
// account/lobby session) are filtered out — the game API rejects them with
// 401 WRONG_TOKEN_KIND, so surfacing one here just trades a clear "not
// found" warning for a confusing API error later. A missing/unparseable
// `kind` claim is not treated as disqualifying — only a *known-wrong* kind
// is excluded, so tokens from a future/older shape without the claim still
// work.
function isGameToken(t) {
  if (!t) return false;
  const kind = jwtPayload(t).kind;
  return kind == null || kind === 'game';
}

function freshestToken(tokens) {
  const candidates = [...tokens].filter(isGameToken);
  if (!candidates.length) return null;
  return candidates.sort((a, b) => jwtExp(b) - jwtExp(a))[0];
}

// Universe catalog. Public (no auth) on the lobby host, so a new universe —
// beta, a future season — shows up without an addon release. Cached in
// storage.local so getToken() and the dashboard dropdown keep working offline.
const UNIVERSE_FALLBACK = [{ key: 's0', name: 'S0' }, { key: 'nf', name: 'New Frontier' }];

async function getUniverses() {
  try {
    const r = await fetch('https://nexuslegacy.space/api/universes');
    if (!r.ok) throw new NexusAPIError(r.status, 'universes');
    const list = (await r.json()).map(u => ({ key: u.key, name: u.name }));
    if (list.length) {
      await browser.storage.local.set({ universes: list });
      return list;
    }
  } catch (err) {
    console.warn('[NexusAccounting] Universe list fetch failed:', err.message);
  }
  const { universes } = await browser.storage.local.get('universes');
  return universes || UNIVERSE_FALLBACK;
}

// Universe key of a cookie's host ('s0.nexuslegacy.space' → 's0'), or null for
// the bare/lobby domain. Fallback for a game token whose payload carries no
// universeKey claim — without it such a token defaults to s0 and its reports
// land in the s0 namespace.
function hostUniverse(host) {
  const m = /^([a-z0-9-]+)\.nexuslegacy\.space$/.exec(String(host || '').replace(/^\./, ''));
  return m ? m[1] : null;
}

// Find the game-session cookie. The server moved the per-universe session
// from a plain `nexus_token` cookie to a host-only `__Host-nexus-game`
// cookie once multi-universe support shipped (`nexus_token` now carries the
// account/lobby-level session instead, kind:"lobby", which the game API
// rejects). Both names are searched — and `kind` filtered above — so a
// server-side rename doesn't silently break auth again. The cookie can live
// outside the default store — a Firefox container tab, a private window, or
// as a partitioned (CHIPS) cookie — so search every cookie store domain-wide,
// gather every match, and return the freshest (a stale duplicate must not
// shadow a fresh re-login).
//
// Returns { token, universeKey } (or null when no usable token is found).
// universeKey comes from the winning token's `universeKey` JWT claim,
// defaulting to 's0' when missing/unparseable — preserves single-universe
// behavior for any token shape that predates multi-universe support.
async function collectTokens() {
  const NAMES = ['__Host-nexus-game', 'nexus_token'];
  const { universes } = await browser.storage.local.get('universes');
  const urls = [...(universes || UNIVERSE_FALLBACK).map(u => gameUrlFor(u.key)), 'https://nexuslegacy.space'];
  const found = new Map();   // token value → universe key of the host it came from (null = bare domain)
  const note = (value, hint) => found.set(value, found.get(value) || hint);

  const collect = async (storeId) => {
    const store = storeId ? { storeId } : {};
    for (const name of NAMES) {
      for (const url of urls) {
        try {
          const c = await browser.cookies.get({ url, name, ...store });
          if (c?.value) note(c.value, hostUniverse(new URL(url).hostname));
        } catch { /* store may not support get */ }
      }
      try {
        const all = await browser.cookies.getAll({ domain: 'nexuslegacy.space', name, ...store });
        for (const c of (all || [])) if (c.value) note(c.value, hostUniverse(c.domain));
      } catch { /* ignore */ }
    }
  };

  await collect(null);

  let storeIds = [];
  try {
    const stores = await browser.cookies.getAllCookieStores();
    storeIds = (stores || []).map(s => s.id);
    for (const s of (stores || [])) await collect(s.id);
  } catch (e) {
    console.warn('[NexusAccounting] getAllCookieStores failed:', e.message);
  }

  if (!found.size) {
    console.warn(`[NexusAccounting] Game session token not found (checked cookies: ${NAMES.join(', ')}; ` +
      `default + stores: [${storeIds.join(', ')}]). Open the game (logged in) in a normal tab, or check the ` +
      `cookie exists on s0.nexuslegacy.space.`);
  }
  return found;
}

// Universe a token belongs to: its own claim, else the host its cookie came
// from, else s0 (pre-multi-universe token shape).
function universeOf(token, hints) {
  return jwtPayload(token).universeKey || hints.get(token) || 's0';
}

// The session everything the UI triggers runs on: the universe picked in the
// dashboard (`selected_universe`), or `universe` when a caller pins one. Only
// with no pick at all does it fall back to the freshest token overall — a pick
// you're not logged into returns null rather than silently answering from
// another universe (planet lists etc. from the wrong game).
// Returns { token, universeKey } or null.
async function getToken(universe) {
  const want = universe || (await browser.storage.local.get('selected_universe')).selected_universe;
  if (want) return (await getTokens()).find(s => s.universeKey === want) || null;
  const found = await collectTokens();
  const token = freshestToken(found.keys());
  return token ? { token, universeKey: universeOf(token, found) } : null;
}

// One session per universe you are logged into (freshest token each), so a
// scrape cycle covers all of them instead of only the last universe logged
// into. Ordered by universe key for a stable cycle order.
async function getTokens() {
  const found = await collectTokens();
  const best = new Map();
  for (const t of found.keys()) {
    if (!isGameToken(t)) continue;
    const u = universeOf(t, found);
    if (!best.has(u) || jwtExp(t) > jwtExp(best.get(u))) best.set(u, t);
  }
  return [...best].sort(([a], [b]) => a.localeCompare(b)).map(([universeKey, token]) => ({ token, universeKey }));
}

// ── API ────────────────────────────────────────────────────────────────────

// Proactive rate-limit throttle. The server advertises its budget on every
// response (`RateLimit-Remaining` / `RateLimit-Reset`, policy 400/60s). Track the
// last-seen values and pause before sending once the remaining budget dips below
// the buffer (5 normally, 40 for polite/background calls), until the window
// resets — so a big scan self-paces instead of waiting to get 429'd. The
// reactive Retry-After path below still backstops.
// Each universe is its own host with its own budget, so the state is per
// universe: one shared counter let a nf2 scan stall s0 calls on nf2's window.
const rateLimits = new Map();    // universe → { remaining, resetAt (epoch ms) }
const rlFor = universe => rateLimits.get(universe) ||
  rateLimits.set(universe, { remaining: Infinity, resetAt: 0 }).get(universe);

// remaining/reset as the headers carry them (strings; reset in seconds).
function updateRateLimit(universe, remaining, reset) {
  const rl = rlFor(universe);
  const rem = parseInt(remaining, 10);
  const secs = parseFloat(reset);
  if (Number.isFinite(rem)) rl.remaining = rem;               // authoritative — corrects drift
  if (Number.isFinite(secs)) rl.resetAt = Date.now() + secs * 1000;
}

// Wait while low on budget and the window hasn't reset, then reserve one slot
// optimistically (corrected by the next response header) so parallel callers
// don't all slip through before any response updates the count.
// polite: if true, uses larger buffer (40) for background scans; if false, uses smaller buffer (5).
async function rateLimitGate(polite, universe) {
  const buffer = polite ? 40 : 5;
  const rl = rlFor(universe);
  while (rl.remaining <= buffer && Date.now() < rl.resetAt) {
    await new Promise(res => setTimeout(res, Math.min(Math.max(rl.resetAt - Date.now(), 0) + 100, 2000)));
  }
  rl.remaining--;
}

// Enhanced API fetch with robust error handling, retry logic, and optional polite mode.
// options: { polite?: boolean } - if true, uses larger rate-limit buffer for background ops
// Universes with game-config `dynamicApiEnabled` (nf2) refuse a plain call to
// ~40 galaxy/fleet endpoints with 403 DYNAMIC_API_REQUIRED; only the game's
// encoded transport gets through. apiFetch learns those paths ("<universe>
// <path with ids as :id>") from the refusal and sends them through the game
// tab, where dynamic-transport.js speaks the protocol.
// ponytail: in-memory, so a service-worker restart costs one refused call per path.
const dynamicPaths = new Set();
const dynamicKey = (universe, path) => `${universe} ${path.split('?')[0].replace(/\/\d+(?=\/|$)/g, '/:id')}`;

// GAME_FETCH in this universe's game tab (sidebar-inject.js).
async function gameTabFetch(universe, msg) {
  const tabs = await browser.tabs.query({ url: `${gameUrlFor(universe)}/*` });
  if (!tabs.length) {
    return { error: `Open the game (${universe}) in a tab: this universe only answers through the game page.` };
  }
  try {
    return await browser.tabs.sendMessage(tabs[0].id, { type: 'GAME_FETCH', ...msg }) || { error: 'No answer from the game tab.' };
  } catch (e) {
    return { error: `Game tab unreachable (reload it): ${e.message}` };
  }
}

async function apiFetch(path, token, options = {}) {
  const { polite = false } = options;
  let lastError = null;
  let delayMs = 1000;
  const maxAttempts = 4;
  // Host comes off the token itself, not currentUniverse: a scrape cycle
  // walks several universes and a UI call can flip currentUniverse in
  // between, which would otherwise send a universe's token to another
  // universe's host (401). Falls back for tokens with no claim.
  const universe = jwtPayload(token).universeKey || currentUniverse;

  // Retry on 429 (rate limit), 5xx errors, or network issues with exponential backoff.
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await rateLimitGate(polite, universe);
    if (dynamicPaths.has(dynamicKey(universe, path))) {
      const res = await gameTabFetch(universe, { method: 'GET', path, token });
      if (res.rateLimit) updateRateLimit(universe, res.rateLimit.remaining, res.rateLimit.reset);
      if (res.ok) return res.data;
      if (res.status === 429 && attempt < maxAttempts) {
        const retryAfter = parseFloat(res.retryAfter);
        await new Promise(r => setTimeout(r, Number.isFinite(retryAfter) ? retryAfter * 1000 : delayMs));
        delayMs *= 2;
        continue;
      }
      throw new NexusAPIError(res.status || 0, `API ${path} → ${res.error}`);
    }
    let r;
    try {
      r = await fetch(`${gameUrlFor(universe)}${path}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
    } catch (e) {
      // Network error (fetch failed entirely)
      if (attempt < maxAttempts) {
        lastError = e;
        await new Promise(res => setTimeout(res, delayMs));
        delayMs *= 2; // exponential backoff
        continue;
      }
      throw new NexusAPIError(0, `API ${path} → network error: ${e.message}`);
    }

    updateRateLimit(universe, r.headers.get('ratelimit-remaining'), r.headers.get('ratelimit-reset'));

    // Handle success
    if (r.ok) {
      // Parse JSON or empty response; fallback to empty object on empty body
      try {
        const text = await r.text();
        return text ? JSON.parse(text) : {};
      } catch (e) {
        throw new NexusAPIError(r.status, `API ${path} → failed to parse response: ${e.message}`);
      }
    }

    // Handle 401 Unauthorized — broadcast to any listening UI page. This module
    // only runs in the service worker (no `window`/DOM), so notifying other
    // contexts (dashboard, content scripts) has to go through runtime messaging,
    // not a same-realm DOM event.
    if (r.status === 401) {
      browser.runtime.sendMessage({ type: 'AUTH_FAILED' }).catch(() => {});
      const msg = `API ${path} → ${r.status} Unauthorized. Please log in to Nexus Legacy.`;
      throw new NexusAPIError(401, msg);
    }

    // Parse error message from response
    let errorMsg = `${r.statusText || 'Request failed with status ' + r.status}`;
    let errorCode = null;
    try {
      const errorText = await r.text();
      if (errorText) {
        const errorData = JSON.parse(errorText);
        errorMsg = errorData.message || errorData.error || errorMsg;
        errorCode = errorData.code;
      }
    } catch { /* fallback to default errorMsg */ }

    if (errorCode === 'DYNAMIC_API_REQUIRED' && !dynamicPaths.has(dynamicKey(universe, path))) {
      dynamicPaths.add(dynamicKey(universe, path));
      attempt--;   // not a failure: retry the same attempt through the game tab
      continue;
    }

    // Retry on 429 or 5xx errors
    if ((r.status === 429 || r.status >= 500) && attempt < maxAttempts) {
      lastError = new NexusAPIError(r.status, `API ${path} → ${errorMsg}`);
      const retryAfter = parseFloat(r.headers.get('Retry-After'));
      const waitTime = Number.isFinite(retryAfter) ? retryAfter * 1000 : delayMs;
      await new Promise(res => setTimeout(res, waitTime));
      delayMs *= 2; // exponential backoff
      continue;
    }

    // Non-retryable error
    throw new NexusAPIError(r.status, `API ${path} → ${errorMsg}`);
  }

  throw lastError || new NexusAPIError(0, `API ${path} → fetch failed after ${maxAttempts} attempts`);
}

// Home planet id, discovered once via /api/planets and cached.
async function getHomePlanetId(token, universe) {
  const { planet_id } = await nsGet(['planet_id'], universe);
  if (planet_id) return planet_id;
  const data = await apiFetch('/api/planets', token);
  const planets = data.planets || [];
  const home = planets.find(p => p.isHomeworld) || planets[0];
  if (!home) throw new Error('No planets found for this account');
  await nsSet({ planet_id: home.id }, universe);
  console.log(`[NexusAccounting] Home planet: ${home.name} (#${home.id})`);
  return home.id;
}

// ── Stations ───────────────────────────────────────────────────────────────
// The alliance can hold up to 200 stations, and the resource log is per
// station, 50 rows a page (`offset`; `limit`/`page` are ignored by the
// server). The dashboard only ever asks for the stations it is showing, and
// answers are cached briefly so switching filters or re-selecting a station
// doesn't re-walk the same pages.

const STATION_LOG_PAGE = 50;
const STATION_LOG_TTL = 5 * 60 * 1000;
const stationLogCache = new Map();   // stationId → { at, logs }

async function getStationLog(stationId, pages = 1) {
  const key = `${currentUniverse}:${stationId}:${pages}`;
  const hit = stationLogCache.get(key);
  if (hit && Date.now() - hit.at < STATION_LOG_TTL) return { logs: hit.logs };

  const logs = [];
  for (let i = 0; i < pages; i++) {
    const page = await apiGet(`/api/stations/${stationId}/resource-log?offset=${i * STATION_LOG_PAGE}`);
    if (page.error) return i ? { logs } : page;   // partial pages still beat nothing
    const rows = page.logs || [];
    logs.push(...rows);
    if (rows.length < STATION_LOG_PAGE) break;    // last page
  }
  stationLogCache.set(key, { at: Date.now(), logs });
  return { logs };
}

// Withdrawing and depositing are fleet missions, not instant transfers: the
// game sends haulers from one of your planets to the station and back. Both
// go through POST /api/stations/{id}/send, but the cargo field differs —
// `collectCargo` (snake_case keys, any resource) for a collect, `cargo`
// (the four basic resources only) for a supply.
const STATION_BASIC = ['ore', 'silicates', 'hydrogen', 'alloys'];

// One mission can carry several resources at once — `amounts` is
// { resourceKey: quantity }, whole units, zero/blank entries dropped.
// Returns the request body, or { error } when the ask is not sendable.
function stationTransferBody(direction, sourcePlanetId, ships, amounts) {
  const cargo = {};
  for (const [key, raw] of Object.entries(amounts || {})) {
    const qty = Math.floor(Number(raw) || 0);
    if (qty <= 0) continue;
    if (direction === 'deposit' && !STATION_BASIC.includes(key)) {
      return { error: `Only ${STATION_BASIC.join(', ')} can be shipped to a station.` };
    }
    cargo[key] = qty;
  }
  if (!Object.keys(cargo).length) return { error: 'Enter an amount above zero.' };
  return {
    sourcePlanetId,
    missionType: direction === 'withdraw' ? 'collect_station' : 'supply_station',
    ships,
    [direction === 'withdraw' ? 'collectCargo' : 'cargo']: cargo,
  };
}

// Can the leadership vessel ride along with a fleet leaving `sourcePlanetId`?
// The dialogs grey the "Attach leader" checkbox on a `false`. One GET per
// dialog open, no cache — the leader's state changes with every send.
// ponytail: status strings beyond "attached" are unverified, so the check is
// positional (docked on this planet, no mission/travel/recovery) rather than
// reading `vessel.status`.
async function leaderAvailability(sourcePlanetId, universe) {
  const r = await apiGet('/api/leadership', universe);
  if (!r || r.error) return { ok: false, reason: `Leader state unavailable: ${r ? r.error : 'no response'}` };
  const v = r.vessel;
  if (!r.enabled || !r.unlocked || !v) return { ok: false, reason: 'No leadership vessel' };
  const where = r.location && r.location.label ? r.location.label : null;
  if (v.assignedMissionId) return { ok: false, reason: `Leader is on a mission${where ? ` (${where})` : ''}` };
  if (v.travelEndsAt && new Date(v.travelEndsAt) > new Date()) return { ok: false, reason: `Leader is travelling${where ? ` to ${where}` : ''}` };
  if (v.recoveryEndsAt && new Date(v.recoveryEndsAt) > new Date()) return { ok: false, reason: 'Leader is recovering' };
  if (Number(v.currentPlanetId) !== Number(sourcePlanetId)) return { ok: false, reason: `Leader is not on this planet${where ? ` (at ${where})` : ''}` };
  return { ok: true, reason: '' };
}

// Reinforcing a station you own is the same endpoint with a deploy mission:
// `garrison_station`. The ships dock at the station, and the alliance then
// picks which of them stand as active (orbital) defence through
// PUT /api/stations/{id}/defense-roster — a separate step this addon does not
// drive, so what lands here is the garrison the roster draws from.
function sendStationDefense({ stationId, sourcePlanetId, ships, attachLeader }) {
  if (!stationId || !sourcePlanetId) return Promise.resolve({ error: 'Pick a station and a source planet.' });
  return gamePost(`/api/stations/${stationId}/send`, {
    sourcePlanetId,
    missionType: 'garrison_station',
    ships,
    ...(attachLeader ? { attachLeader: true } : {}),
  });
}

function sendStationTransfer({ stationId, direction, sourcePlanetId, ships, amounts }) {
  if (!stationId || !sourcePlanetId) return Promise.resolve({ error: 'Pick a station and a source planet.' });
  const body = stationTransferBody(direction, sourcePlanetId, ships, amounts);
  if (body.error) return Promise.resolve(body);
  return gamePost(`/api/stations/${stationId}/send`, body);
}

// ── Fuel ─────────────────────────────────────────────────────────────────────
// Hydrogen burned by a mission: fuel = Σ(fuelRate × qty) × (FUEL_K × distance + FUEL_BASE)
// Constants fitted to 14 real send-fleet costs spanning mixed fleets and
// distances (mean error ~6%). Verified accurate for survey missions.
// NOTE: m.distance from the API is NOT in the same units as galaxy-map
// coordinates — the simulator uses COORD_TO_FUEL_AU (1/57.4) to convert.
const FUEL_K    = 0.0496;
const FUEL_BASE = 3.48;

// Map a mission type to a dashboard tab key for fuel accounting.
function fuelMissionType(t) {
  const s = (t || '').toLowerCase();
  if (s.includes('patrol')) return 'patrol';
  if (s.includes('debris')) return 'debris';
  if (s.includes('xeno')) return 'xeno';   // must precede the 'survey' check below
  if (s.includes('survey') || s.includes('investigate') || s.includes('anomaly')) return 'survey';
  if (s.includes('min')) return 'mining';
  if (s.includes('raid') || s.includes('pirate') || s.includes('attack')) return 'pirate';
  if (s.includes('expedition') || s.includes('wormhole')) return 'expedition';
  return 'other';
}

function fleetFuelRate(fleetMap, ships) {
  // `ships` is keyed by numeric id; build a key→def index (fleets use keys).
  const byKey = {};
  for (const d of Object.values(ships || {})) if (d && d.key) byKey[d.key] = d;
  let rate = 0;
  for (const [key, qty] of Object.entries(fleetMap || {})) {
    const def = ships[key] || byKey[key];
    if (def) rate += (def.fuelRate || 0) * qty;
  }
  return rate;
}

// Precise fuel from a captured mission: its real fleet + real distance.
function missionFuel(mo, ships) {
  if (!mo || mo.distance == null || !(mo.fleet && mo.fleet.length)) return null;
  const fleetMap = mo.fleet.reduce((m, i) => { m[i.key] = (m[i.key] || 0) + (i.quantity || 1); return m; }, {});
  const rate = fleetFuelRate(fleetMap, ships);
  if (!rate) return null;
  return Math.round(rate * (FUEL_K * mo.distance + FUEL_BASE));
}

// Exact fuel from the game's own fuel-estimate, using the mission's real fleet
// and route. Returns null if the route/fleet is incomplete or no game tab is
// open (the POST must route through one) — caller falls back to missionFuel().
async function apiMissionFuel(m) {
  if (m.sourcePlanetId == null || m.targetSystemId == null) return null;
  const ships = (m.fleetComposition || [])
    .map(f => ({ shipDefId: f.shipDefId, quantity: f.quantity || 1 }))
    .filter(s => s.shipDefId != null && s.quantity > 0);
  if (!ships.length) return null;
  const r = await gamePost('/api/fleet/fuel-estimate', {
    sourcePlanetId: m.sourcePlanetId, targetSystemId: m.targetSystemId, ships,
  });
  const data = (r && r.ok) ? r.data : r;
  return (data && data.error == null && data.fuelCost != null) ? data.fuelCost : null;
}

// Current stationed fleet as { shipKey: usableQuantity } — for the simulator.
async function getPlanets(universe) {
  const { token, universeKey } = await getToken(universe) || {};
  if (!token) return { error: 'Not logged in to Nexus Legacy.' };
  currentUniverse = universeKey;
  try {
    const data = await apiFetch('/api/planets', token);
    const planets = (data.planets || []).map(p => ({
      id: p.id,
      name: p.name || `Planet ${p.id}`,
      isHomeworld: !!p.isHomeworld,
      systemId: p.systemId ?? p.system?.id ?? null,
      systemName: p.systemName || null,
    }));
    return { planets };
  } catch (err) {
    return { error: err.message };
  }
}

async function getFleet(planetId) {
  const { token, universeKey } = await getToken() || {};
  if (!token) return { error: 'Not logged in to Nexus Legacy.' };
  currentUniverse = universeKey;
  try {
    let targets;
    if (planetId === 'all') {
      const data = await apiFetch('/api/planets', token);
      targets = (data.planets || []).map(p => p.id);
    } else {
      targets = [planetId || await getHomePlanetId(token, universeKey)];
    }
    const fleet = {};
    for (const id of targets) {
      const data = await apiFetch(`/api/planets/${id}/fleet`, token);
      for (const f of (data.fleet || [])) {
        const key = f.definition?.key;
        const qty = (f.quantity || 0) - (f.damagedQuantity || 0);
        if (key && qty > 0) fleet[key] = (fleet[key] || 0) + qty;
      }
    }
    return { fleet };
  } catch (err) {
    return { error: err.message };
  }
}

// Full ship catalog (all types, owned or not) from the shipyard, so templates
// can include combat escorts you don't currently field. Raw shipDefId (= the
// shipyard ship id) is what the mine endpoint needs.
async function getShipDefs(universe) {
  const { token, universeKey } = await getToken(universe) || {};
  if (!token) return { error: 'Not logged in to Nexus Legacy.' };
  currentUniverse = universeKey;
  try {
    // A stored home planet can be stale, or another universe's (older builds):
    // on failure, forget it and look it up again once.
    const shipyard = async () => apiFetch(`/api/planets/${await getHomePlanetId(token, universeKey)}/shipyard`, token);
    const data = await shipyard().catch(async () => {
      await nsRemove(['planet_id'], universeKey);
      return shipyard();
    });
    const race = jwtRace(token);
    const ships = (data.ships || []).map(s => ({
      shipDefId: s.id,
      key: s.key || '',
      name: s.name || `#${s.id}`,
      cargoCapacity: s.cargoCapacity || 0,
      imageUrl: (race && s.key) ? `${gameUrlFor(currentUniverse)}/api/images/ships/${race}/${s.key}.webp` : null,
      shipClass: s.shipClass || '',
      miningCargo: s.miningCargoCapacity || 0,
      sortOrder: s.sortOrder || 0,
      attack: s.attack || 0,
      hp: s.hp || 0,
      shieldHp: s.shieldHp || 0,
      weaponType: s.weaponType || null,
      armorType: s.armorType || '',
    }));
    return { ships };
  } catch (err) {
    return { error: err.message };
  }
}

// Ships actually available on one planet, as { shipDefId: undamagedQuantity }.
async function getPlanetShips(planetId, universe) {
  const { token, universeKey } = await getToken(universe) || {};
  if (!token) return { error: 'Not logged in to Nexus Legacy.' };
  currentUniverse = universeKey;
  if (planetId == null) return { error: 'No planet selected.' };
  try {
    const data = await apiFetch(`/api/planets/${planetId}/fleet`, token);
    const available = {};
    for (const f of (data.fleet || [])) {
      const qty = (f.quantity || 0) - (f.damagedQuantity || 0);
      if (qty > 0) available[f.shipDefId] = qty;
    }
    return { available };
  } catch (err) {
    return { error: err.message };
  }
}

// fuel-estimate has its own tighter scope (40/10s, 120/min) separate from the
// global RateLimit-* budget apiFetch tracks. gamePost responses come back via
// the content script as {ok,data}/{error} with no headers relayed, so this
// gates client-side on the known caps instead of reading server state.
const FUEL_EST_TIMES = [];
async function fuelEstimateGate() {
  for (;;) {
    const now = Date.now();
    while (FUEL_EST_TIMES.length && now - FUEL_EST_TIMES[0] > 60000) FUEL_EST_TIMES.shift();
    const in10s = FUEL_EST_TIMES.filter(t => now - t <= 10000).length;
    if (FUEL_EST_TIMES.length < 120 && in10s < 40) break;
    await new Promise(res => setTimeout(res, 250));
  }
  FUEL_EST_TIMES.push(Date.now());
}

// POST a fleet action (mine / survey / investigate) through the game tab's
// content script, so the request is same-origin with the session cookie —
// identical to the game's own call. A Bearer request straight from the
// extension is rejected by the server (500).
// Galactic Highway: with the research, the server routes a fleet through the
// player's moon Jump Gates unless the request says useHighway: false, and the
// gates then go on cooldown. The game's own dialogs always send it (a "Use
// highway" box); the addon flies normally unless a caller asks. Paths: those
// the game client sends useHighway on (s0 bundle, 2026-10-28). Same rule as
// dynamic-transport.js noHighway (a content script, so not shared).
const HIGHWAY = /^\/api\/(fleet\/(mine|collect-debris|dispatch|fuel-estimate|market-deliver|market-pickup|mining-fleet-operation-estimate|field-attack|mining-fleet-defense)|moons\/\d+\/(send|dispatch)(-estimate)?|stations\/\d+\/send)(\?|$)/;
export function noHighway(path, body) {
  return body && typeof body === 'object' && !('useHighway' in body) && HIGHWAY.test(path)
    ? { ...body, useHighway: false } : body;
}

async function gamePost(path, body, universe) {
  body = noHighway(path, body);
  if ('ships' in body && !(body.ships || []).length) return { error: 'No ships selected.' };
  if (path === '/api/fleet/fuel-estimate') await fuelEstimateGate();
  const { token, universeKey } = await getToken(universe) || {};
  if (universeKey) currentUniverse = universeKey;   // getToken() may return null (no session)
  // Use native API (chrome for Chrome, browser for Firefox via polyfill)
  const api = typeof chrome !== 'undefined' && chrome.tabs ? chrome : browser;
  // Scoped to the CURRENT universe's host specifically (not a `*.nexuslegacy.space`
  // wildcard) — the content script's GAME_FETCH handler does a same-origin
  // relative fetch(path), so whichever tab we pick determines the actual API
  // host hit. If the user has both s0 and nf game tabs open, picking a
  // wildcard match could send a request for one universe's session token to
  // the other universe's host.
  const tabs = await api.tabs.query({ url: `${gameUrlFor(currentUniverse)}/*` });
  if (!tabs.length) return { error: 'Open the Nexus Legacy game in a tab first.' };

  // Preferred path: delegate to the content script which is already running in
  // the page context with the correct origin and session cookies.
  try {
    // Retry on 429, honouring Retry-After, then exponential backoff — same policy as apiFetch.
    for (let attempt = 0; ; attempt++) {
      const r = await api.tabs.sendMessage(tabs[0].id, { type: 'GAME_FETCH', method: 'POST', path, token, body });
      if (r && r.rateLimit) updateRateLimit(currentUniverse, r.rateLimit.remaining, r.rateLimit.reset);
      if (r && r.status === 429 && attempt < 4) {
        const ra = parseFloat(r.retryAfter);
        await new Promise(res => setTimeout(res, Number.isFinite(ra) ? ra * 1000 : 500 * 2 ** attempt));
        continue;
      }
      return r;
    }
  } catch (e) {
    if (!e.message || !e.message.includes('Receiving end does not exist')) {
      return { error: e.message };
    }
    // Content script not running (tab opened before extension was installed/updated,
    // or MV3 service worker woke up and lost the connection). Fall through to the
    // scripting API fallback below.
  }

  // Fallback: run the call in the tab via the scripting API (the `scripting`
  // permission + host_permissions cover this origin). It goes through
  // dynamic-transport.js, injected first (re-run guard: a no-op when already
  // there): a plain fetch is refused on universes with the dynamic API (nf2
  // answers DYNAMIC_API_REQUIRED, "Unable to establish a secure connection").
  // Cookie auth, as in the game page. Args must be JSON-serialisable.
  try {
    await api.scripting.executeScript({ target: { tabId: tabs[0].id }, files: ['dynamic-transport.js'] });
    const results = await api.scripting.executeScript({
      target: { tabId: tabs[0].id },
      func: async (fetchPath, fetchBody) => {
        let status, data;
        try {
          ({ status, data } = await globalThis.NexusTransport.call('POST', fetchPath, fetchBody));
        } catch (e) { return { error: e.message }; }
        if (status >= 200 && status < 300) return { ok: true, data: data && typeof data === 'object' ? data : {} };
        return { error: (data && (data.message || data.error)) || `${status}`, status, code: data && data.code };
      },
      args: [path, body],
    });
    return results[0]?.result ?? { error: 'Script injection returned no result.' };
  } catch (e2) {
    return { error: `Could not reach the game tab. Please reload it and try again. (${e2.message})` };
  }
}

// ── Processing queue ───────────────────────────────────────────────────────
// All storage writes go through one chain so an intercepted game response
// and a scheduled scrape can never interleave their read-modify-write cycles.

let processing = Promise.resolve();

// `universe` is captured at enqueue time (the caller's intent) and re-asserted
// when the function actually runs, since currentUniverse may have moved on.
function enqueue(fn, universe = currentUniverse) {
  processing = processing.then(async () => {
    queueUniverse = universe;
    try {
      await fn();
    } catch (err) {
      console.error('[NexusAccounting] Processing failed:', err);
      await nsSet({ last_error: err.message });
    } finally {
      queueUniverse = null;
    }
  });
  return processing;
}

// ── Report archives ─────────────────────────────────────────────────────────
// Uncapped history, sharded by month (`survey_archive_2026-06`, …) so a scrape
// only rewrites the current month instead of the whole history. The index
// tracks shard months and counts per type.

const ARCHIVE_TYPES = ['survey', 'pirate', 'mining', 'exp', 'xeno'];

// Backfills any ARCHIVE_TYPES entry missing from a stored index (e.g. a type
// added after the index was first written, like 'xeno') so every caller can
// assume idx[type] exists without checking.
async function getArchiveIndex() {
  const { archive_index } = await nsGet(['archive_index']);
  const idx = archive_index || {};
  for (const t of ARCHIVE_TYPES) if (!idx[t]) idx[t] = { months: [], count: 0 };
  return idx;
}

async function appendToArchive(type, records) {
  if (!records.length) return;
  const index = await getArchiveIndex();
  const byMonth = {};
  for (const r of records) {
    const m = (r.created_at || '').slice(0, 7) || 'unknown';
    (byMonth[m] = byMonth[m] || []).push(r);
  }
  for (const [m, recs] of Object.entries(byMonth)) {
    const key = `${type}_archive_${m}`;
    const cur = (await nsGet([key]))[key] || [];
    await nsSet({ [key]: [...recs, ...cur] });
    if (!index[type].months.includes(m)) index[type].months.push(m);
    index[type].count += recs.length;
  }
  index[type].months.sort();
  await nsSet({ archive_index: index });
}

async function loadArchive(type) {
  const index = await getArchiveIndex();
  const keys = index[type].months.map(m => `${type}_archive_${m}`);
  if (!keys.length) return [];
  const got = await nsGet(keys);
  const out = [];
  for (const k of keys) out.push(...(got[k] || []));
  return out;
}

// Drop every stored record older than `days`, keeping only the recent window,
// then recompute aggregates from what remains. Trims the monthly archive shards
// and the capped recents; empty shards are removed. Seen-id sets are left alone
// so a re-scrape doesn't re-import the purged reports.
async function purgeOldData(days = 3) {
  const cutoff = Date.now() - days * 86400000;
  const keep = r => new Date(r.created_at || 0).getTime() >= cutoff;
  const index = await getArchiveIndex();
  const patch = {};
  const remove = [];
  for (const type of ARCHIVE_TYPES) {
    const months = index[type].months || [];
    const keys = months.map(m => `${type}_archive_${m}`);
    const got = keys.length ? await nsGet(keys) : {};
    const keptMonths = [];
    let count = 0;
    for (const m of months) {
      const key = `${type}_archive_${m}`;
      const kept = (got[key] || []).filter(keep);
      if (kept.length) { patch[key] = kept; keptMonths.push(m); count += kept.length; }
      else remove.push(key);
    }
    index[type] = { months: keptMonths, count };
  }
  patch.archive_index = index;
  const recentKeys = ['recent_reports', 'pirate_recent_reports', 'mining_recent_reports', 'exp_recent_reports'];
  const recents = await nsGet(recentKeys);
  for (const k of recentKeys) if (Array.isArray(recents[k])) patch[k] = recents[k].filter(keep);
  await nsSet(patch);
  if (remove.length) await nsRemove(remove);
  await rebuildAggregates();
  return { ok: true };
}

// ── Processors ─────────────────────────────────────────────────────────────

function parseShipsLost(shipsLost) {
  const counts = {};
  for (const item of (shipsLost || [])) {
    const id = item.shipDefId;
    if (id != null) counts[id] = (counts[id] || 0) + (item.quantity || 1);
  }
  return counts;
}

// A damaged ship costs half its build cost to repair.
const REPAIR_FACTOR = 0.5;

function emptyResources() {
  return { ore: 0, silicates: 0, hydrogen: 0, alloys: 0, rare: {} };
}

// Value a tolerant ship-loss array into `into`. Items may be keyed by
// shipDefId ({ shipDefId, quantity }) or by ship key ({ key, lost }) — combat
// results (shipsDestroyed) use the latter. ships is the defId-keyed catalog.
function addLossCost(arr, ships, into, factor = 1) {
  if (!arr || !arr.length) return;
  let byKey = addLossCost._byKey;
  if (!byKey || byKey._for !== ships) {
    byKey = { _for: ships };
    for (const s of Object.values(ships)) if (s && s.key) byKey[s.key] = s;
    addLossCost._byKey = byKey;
  }
  for (const it of arr) {
    const ship = (it.shipDefId != null && ships[it.shipDefId]) || (it.key && byKey[it.key]);
    if (!ship) continue;
    const q = (it.quantity ?? it.lost ?? it.destroyed ?? 1) * factor;
    into.ore += q * (ship.costOre || 0);
    into.silicates += q * (ship.costSilicates || 0);
    into.hydrogen += q * (ship.costHydrogen || 0);
    into.alloys += q * (ship.costAlloys || 0);
    for (const [k, v] of Object.entries(ship.rareCosts || {})) {
      into.rare[k] = (into.rare[k] || 0) + q * v;
    }
  }
}
function emptyLost() {
  return { destroyed: emptyResources(), repair: emptyResources() };
}

// Add the build-cost value of a { shipDefId: qty } map into `into`, scaled by
// factor (1 for destroyed ships, REPAIR_FACTOR for damaged ones).
function addShipCost(detail, ships, into, factor) {
  for (const [defId, qty] of Object.entries(detail || {})) {
    const ship = ships[defId];
    if (!ship) continue;
    const q = qty * factor;
    into.ore += q * ship.costOre;
    into.silicates += q * ship.costSilicates;
    into.hydrogen += q * ship.costHydrogen;
    into.alloys += q * ship.costAlloys;
    for (const [k, v] of Object.entries(ship.rareCosts || {})) {
      into.rare[k] = (into.rare[k] || 0) + q * v;
    }
  }
}

// ── Security zones ──────────────────────────────────────────────────────────
// Only survey reports carry securityZone directly. For others we resolve the
// zone from the system in their location string via a cached system→zone map
// built from the galaxy map (refreshed at most once a day — it's large).

const ZONE_REFRESH_MS = 24 * 3600 * 1000;

async function getSystemZones(token, universe) {
  const { system_zones, system_zones_at, system_coords_by_id, sector_zones } =
    await nsGet(['system_zones', 'system_zones_at', 'system_coords_by_id', 'sector_zones'], universe);
  if (system_zones && system_zones_at && system_coords_by_id && sector_zones
      && Date.now() - system_zones_at < ZONE_REFRESH_MS) {
    return system_zones;
  }
  try {
    const data = await apiFetch('/api/galaxy/map', token);
    const map = {};        // name → zone
    const byId = {};       // systemId → zone
    const coordsById = {}; // systemId → {x, y}  (AU — galaxy map units = AU, verified 2026-06-22)
    const coordsByName = {};
    const sectorZones = {}; // sectorId → zone (sectors are zone-homogeneous; expeditions only carry sectorId)
    for (const s of (data.systems || [])) {
      if (s.securityZone) {
        if (s.name) map[s.name] = s.securityZone;
        if (s.id != null) byId[s.id] = s.securityZone;
        if (s.sectorId != null) sectorZones[s.sectorId] = s.securityZone;
      }
      if (s.id != null && s.x != null) {
        coordsById[s.id] = { x: s.x, y: s.y, name: s.name || null };
        if (s.name) coordsByName[s.name] = { x: s.x, y: s.y };
      }
    }
    await nsSet({
      system_zones: map, system_zone_by_id: byId, system_zones_at: Date.now(),
      system_coords_by_id: coordsById, system_coords_by_name: coordsByName,
      sector_zones: sectorZones,
    }, universe);
    return map;
  } catch {
    return system_zones || {};   // keep the stale map on failure
  }
}

async function getSystemCoords(names, ids, universe) {
  const { system_coords_by_id, system_coords_by_name } =
    await nsGet(['system_coords_by_id', 'system_coords_by_name'], universe);
  const byId = system_coords_by_id || {};
  const byName = system_coords_by_name || {};
  const result = {};
  for (const n of names) result[n] = byName[n] || null;
  for (const id of ids) result[id] = byId[id] || null;
  return result;
}

// "A12-27 / A12-27-AF1" or "A12-27-AF1" → system "A12-27".
function systemFromLocation(loc) {
  if (!loc) return null;
  const dest = loc.includes('/') ? loc.split('/').pop().trim() : loc.trim();
  const m = dest.match(/^([A-Za-z]+\d+-\d+)/);
  return m ? m[1] : null;
}

function resolveZone(systemName, zones) {
  return (systemName && zones[systemName]) || 'unknown';
}

// Pirate reports reference only a campId; pirate-camps maps that to a system,
// which the galaxy map maps to a zone. Cached so completed-raid reports (and
// the back-fill) can resolve their zone.
async function getCampZones(token, zones, universe) {
  let camps;
  try {
    camps = (await apiFetch(PIRATE_CAMPS_PATH, token)).camps || [];
  } catch {
    const { camp_zones } = await nsGet(['camp_zones'], universe);
    return camp_zones || {};
  }
  const { camp_zones } = await nsGet(['camp_zones'], universe);
  const map = { ...(camp_zones || {}) };   // keep camps that have since despawned
  for (const c of camps) {
    if (c.id != null) map[c.id] = resolveZone(c.systemName, zones);
  }
  await nsSet({ camp_zones: map }, universe);
  return map;
}

// Wormhole runs reference only a wormholeId; the wormholes endpoint maps that
// to a system → zone. Cached so completed runs (and the back-fill) resolve.
async function getWormholeZones(token, zones, universe) {
  let holes;
  try {
    holes = (await apiFetch(WORMHOLES_PATH, token)).wormholes || [];
  } catch {
    const { wormhole_zones } = await nsGet(['wormhole_zones'], universe);
    return wormhole_zones || {};
  }
  const got = await nsGet(['wormhole_zones', 'wormhole_classes'], universe);
  const map = { ...(got.wormhole_zones || {}) };       // keep wormholes that have closed
  const classes = { ...(got.wormhole_classes || {}) };
  for (const w of holes) {
    if (w.id == null) continue;
    map[w.id] = resolveZone(w.systemName, zones);
    if (w.wormholeClass) classes[w.id] = w.wormholeClass;
  }
  await nsSet({ wormhole_zones: map, wormhole_classes: classes }, universe);
  return map;
}

// One-time back-fill of the `zone` field on records stored before zones were
// tracked, using the cached system→zone map. Without this, old records read
// as 'unknown' and zone filtering shows nothing for real zones. seen_ids
// blocks re-ingestion, so the records must be patched in place.
async function backfillZones(zones, campZones = {}, wormholeZones = {}) {
  const { zones_backfilled } = await browser.storage.local.get('zones_backfilled');
  if (zones_backfilled) return;

  const recentKey = {
    survey: 'recent_reports', pirate: 'pirate_recent_reports',
    mining: 'mining_recent_reports', exp: 'exp_recent_reports', xeno: 'xeno_recent_reports',
  };
  const whId = r => r.wormhole_id ?? (String(r.location || '').match(/Wormhole #(\d+)/) || [])[1];
  const stamp = (r, type) => {
    if (r.zone) return r;
    if (type === 'survey') r.zone = resolveZone(r.system_name, zones);
    else if (type === 'mining') r.zone = resolveZone(systemFromLocation(r.location), zones);
    else if (type === 'exp') r.zone = wormholeZones[whId(r)] || resolveZone(systemFromLocation(r.location), zones);
    else if (type === 'pirate') r.zone = campZones[r.camp_id] || 'unknown';
    else r.zone = 'unknown';
    return r;
  };

  const idx = await getArchiveIndex();
  for (const type of ARCHIVE_TYPES) {
    const keys = [recentKey[type], ...idx[type].months.map(m => `${type}_archive_${m}`)];
    for (const key of keys) {
      const got = await nsGet([key]);
      if (got[key]) await nsSet({ [key]: got[key].map(r => stamp(r, type)) });
    }
  }
  await browser.storage.local.set({ zones_backfilled: true });
  console.log('[NexusAccounting] Zone back-fill complete.');
}

// Ship catalog keyed by shipDefId
function buildShipCatalog(shipyardData, race, universe) {
  const ships = {};
  for (const s of (shipyardData.ships || [])) {
    ships[s.id] = {
      key: s.key,
      name: s.name,
      imageUrl: (race && s.key) ? `${gameUrlFor(universe)}/api/images/ships/${race}/${s.key}.webp` : null,
      costOre: s.costOre || 0,
      costSilicates: s.costSilicates || 0,
      costHydrogen: s.costHydrogen || 0,
      costAlloys: s.costAlloys || 0,
      rareCosts: s.rareCosts || {},
      // Combat stats for the simulator
      hp: s.hp || 0,
      shieldHp: s.shieldHp || 0,
      attack: s.attack || 0,
      weaponType: s.weaponType || null,
      armorType: s.armorType || null,
      shipClass: s.shipClass || 'utility',
      shipSize: s.shipSize || 'small',
      sortOrder: s.sortOrder || 0,
      // Logistics
      fuelRate: s.fuelRate || 0,            // hydrogen per AU travelled
      cargoCapacity: s.cargoCapacity || 0,
    };
  }
  return ships;
}

// Alloys + exotic resources collected (beyond ore/silicates/hydrogen).
const EXTRA_RES_KEYS = ['alloys', 'cryo_ice', 'quantum_dust', 'plasma_core', 'dark_matter', 'antimatter'];
function addExtraRes(target, loot) {
  for (const k of EXTRA_RES_KEYS) { const v = loot[k] || 0; if (v) target[k] = (target[k] || 0) + v; }
}
function extrasOf(loot) {
  const o = {};
  for (const k of EXTRA_RES_KEYS) { const v = loot[k] || 0; if (v) o[k] = v; }
  return o;
}

async function processSurveyReports(reports, ships, zones = {}) {
  const stored = await nsGet([
    'seen_ids', 'totals', 'daily', 'hourly', 'resources_lost',
    'event_breakdown', 'recent_reports',
  ]);
  const { records_cap } = await browser.storage.local.get('records_cap');
  const recordsCap = resolveRecordsCap(records_cap);

  const seenIds = new Set(stored.seen_ids || []);
  const totals = stored.totals || {
    ore: 0, hydrogen: 0, silicates: 0, missions: 0, ships_lost: 0,
    first_report: null, last_report: null,
  };

  const dailyMap = {};
  for (const d of (stored.daily || [])) dailyMap[d.day] = { ...d };

  const hourlyMap = {};
  for (const h of (stored.hourly || [])) hourlyMap[h.hour] = { ...h };

  const resourcesLost = stored.resources_lost?.destroyed ? stored.resources_lost : emptyLost();

  const eventMap = {};
  for (const e of (stored.event_breakdown || [])) eventMap[e.event_type] = { ...e };

  const recentReports = [...(stored.recent_reports || [])];

  const newReports = reports.filter(r => !seenIds.has(r.id));

  for (const r of newReports) {
    // Not yet investigated — anomaly pending exploration, skip and retry next scrape.
    if (!r.investigated) continue;
    // Loot not yet collected — skip and retry next scrape.
    if (r.uncollectedLoot !== null) continue;

    seenIds.add(r.id);
    const loot = r.loot || {};
    const ore = loot.ore || 0;
    const hydrogen = loot.hydrogen || 0;
    const silicates = loot.silicates || 0;
    const nLost = (r.shipsLost || []).reduce((sum, item) => sum + (item.quantity || 1), 0);
    const lostDetail = parseShipsLost(r.shipsLost);
    const damagedDetail = parseShipsLost(r.shipsDamaged);
    const nDamaged = Object.values(damagedDetail).reduce((sum, q) => sum + q, 0);

    totals.ore += ore;
    totals.hydrogen += hydrogen;
    totals.silicates += silicates;
    totals.missions += 1;
    totals.ships_lost += nLost;
    addExtraRes(totals, loot);

    const day = r.createdAt.slice(0, 10);
    if (!dailyMap[day]) dailyMap[day] = { day, ore: 0, hydrogen: 0, silicates: 0, missions: 0, ships_lost: 0 };
    dailyMap[day].ore += ore;
    dailyMap[day].hydrogen += hydrogen;
    dailyMap[day].silicates += silicates;
    dailyMap[day].missions += 1;
    dailyMap[day].ships_lost += nLost;
    addExtraRes(dailyMap[day], loot);

    const hour = r.createdAt.slice(0, 13) + ':00';
    if (!hourlyMap[hour]) hourlyMap[hour] = { hour, ore: 0, hydrogen: 0, silicates: 0, missions: 0, ships_lost: 0 };
    hourlyMap[hour].ore += ore;
    hourlyMap[hour].hydrogen += hydrogen;
    hourlyMap[hour].silicates += silicates;
    hourlyMap[hour].missions += 1;
    hourlyMap[hour].ships_lost += nLost;
    addExtraRes(hourlyMap[hour], loot);

    const et = r.eventType || 'unknown';
    if (!eventMap[et]) eventMap[et] = { event_type: et, count: 0, ore: 0, hydrogen: 0, silicates: 0 };
    eventMap[et].count += 1;
    eventMap[et].ore += ore;
    eventMap[et].hydrogen += hydrogen;
    eventMap[et].silicates += silicates;
    addExtraRes(eventMap[et], loot);

    addShipCost(lostDetail, ships, resourcesLost.destroyed, 1);
    addShipCost(damagedDetail, ships, resourcesLost.repair, REPAIR_FACTOR);

    recentReports.unshift({
      id: r.id,
      created_at: r.createdAt,
      system_name: r.systemName,
      event_type: r.eventType,
      zone: r.securityZone || resolveZone(r.systemName, zones),
      ore, hydrogen, silicates, ...extrasOf(loot),
      ships_lost: nLost,
      ships_damaged: nDamaged,
      wormholes_detected: r.wormholesDetected || 0,
      ships_lost_detail: lostDetail,
      ships_damaged_detail: damagedDetail,
      ...(r.combatLog ? (d => ({
        combat_outcome: r.combatLog.outcome || r.outcome || null,
        debris_ore: d.ore, debris_alloys: d.alloys, debris_silicates: d.silicates,
        rounds: combatRounds(r),
        your_fleet: combatFleet(r, 'attackerFleet'), enemy_fleet: combatFleet(r, 'defenderFleet'),   // you investigate, pirates defend
      }))(combatDebris(r)) : {}),
    });
  }

  // Backfill: enrich already-stored combat surveys whose record predates the
  // combat fields (or stored a null outcome from the old top-level `r.outcome`
  // path — survey outcome is actually nested in combatLog). Patches in place,
  // never touches totals/seen, so no double-count. Idempotent + self-limiting:
  // gated on `your_fleet` (the last-added field) so records enriched by an
  // earlier build — which set combat_outcome but not the fleets — still get
  // patched, while fully-enriched records are skipped.
  // ponytail: runs every scrape but only mutates records still missing fields.
  const recentById = new Map(recentReports.map(rr => [rr.id, rr]));
  for (const r of reports) {
    if (!r.combatLog) continue;
    const rec = recentById.get(r.id);
    if (!rec || (rec.your_fleet && rec.your_fleet.length)) continue;   // re-patch records left with an empty fleet
    const d = combatDebris(r);
    rec.combat_outcome = r.combatLog.outcome || r.outcome || null;
    rec.debris_ore = d.ore; rec.debris_alloys = d.alloys; rec.debris_silicates = d.silicates;
    rec.rounds = combatRounds(r);
    rec.your_fleet = combatFleet(r, 'attackerFleet');
    rec.enemy_fleet = combatFleet(r, 'defenderFleet');
  }

  const timestamps = reports.map(r => r.createdAt).sort();
  if (timestamps.length) {
    totals.first_report = timestamps[0];
    totals.last_report = timestamps[timestamps.length - 1];
  }

  const addedSurveys = recentReports.length - (stored.recent_reports || []).length;
  await appendToArchive('survey', recentReports.slice(0, addedSurveys));

  await nsSet({
    seen_ids: [...seenIds],
    totals,
    daily: Object.values(dailyMap).sort((a, b) => a.day.localeCompare(b.day)),
    hourly: Object.values(hourlyMap).sort((a, b) => a.hour.localeCompare(b.hour)),
    resources_lost: resourcesLost,
    event_breakdown: Object.values(eventMap).sort((a, b) => b.count - a.count),
    recent_reports: recentReports.slice(0, recordsCap),
    last_scrape: new Date().toISOString(),
    last_error: null,
  });
  await browser.storage.local.set({ schema_version: SCHEMA_VERSION });

  return newReports.length;
}

async function processPirateReports(pirateReports, ships, campZones = {}) {
  const pstored = await nsGet([
    'pirate_seen_ids', 'pirate_totals', 'pirate_daily', 'pirate_resources_lost',
    'pirate_outcomes', 'pirate_debris_total', 'pirate_recent_reports', 'mission_zones',
  ]);
  const missionZones = pstored.mission_zones || {};
  const { records_cap } = await browser.storage.local.get('records_cap');
  const recordsCap = resolveRecordsCap(records_cap);

  const pirateSeen = new Set(pstored.pirate_seen_ids || []);
  const pirateTotals = pstored.pirate_totals || {
    ore: 0, hydrogen: 0, silicates: 0, raids: 0,
    ships_destroyed: 0, ships_damaged: 0, pirates_destroyed: 0,
    first_report: null, last_report: null,
  };

  const pirateDailyMap = {};
  for (const d of (pstored.pirate_daily || [])) pirateDailyMap[d.day] = { ...d };

  const pirateLost = pstored.pirate_resources_lost?.destroyed ? pstored.pirate_resources_lost : emptyLost();

  const outcomeMap = {};
  for (const o of (pstored.pirate_outcomes || [])) outcomeMap[o.outcome] = { ...o };

  const pirateDebris = pstored.pirate_debris_total || { ore: 0, alloys: 0, silicates: 0 };
  const pirateRecent = [...(pstored.pirate_recent_reports || [])];

  const newPirateReports = pirateReports.filter(r => !pirateSeen.has(r.id));

  for (const r of newPirateReports) {
    pirateSeen.add(r.id);
    const loot = r.loot || {};
    const ore = loot.ore || 0;
    const hydrogen = loot.hydrogen || 0;
    const silicates = loot.silicates || 0;

    // attackerLosses items: { shipDefId, lost, damaged, destroyed } —
    // only destroyed ships are gone for good, damaged ones survive.
    const destroyedDetail = {};
    const damagedDetail = {};
    let nDestroyed = 0, nDamaged = 0;
    for (const item of (r.attackerLosses || [])) {
      const destroyed = item.destroyed ?? item.lost ?? 0;
      const damaged = item.damaged || 0;
      nDestroyed += destroyed;
      nDamaged += damaged;
      if (item.shipDefId != null && destroyed) {
        destroyedDetail[item.shipDefId] = (destroyedDetail[item.shipDefId] || 0) + destroyed;
      }
      if (item.shipDefId != null && damaged) {
        damagedDetail[item.shipDefId] = (damagedDetail[item.shipDefId] || 0) + damaged;
      }
    }
    const piratesDestroyed = (r.pirateLosses || [])
      .reduce((sum, i) => sum + (i.destroyed ?? i.lost ?? 0), 0);

    pirateTotals.ore += ore;
    pirateTotals.hydrogen += hydrogen;
    pirateTotals.silicates += silicates;
    pirateTotals.raids += 1;
    pirateTotals.ships_destroyed += nDestroyed;
    pirateTotals.ships_damaged += nDamaged;
    pirateTotals.pirates_destroyed += piratesDestroyed;
    addExtraRes(pirateTotals, loot);

    const day = r.createdAt.slice(0, 10);
    if (!pirateDailyMap[day]) pirateDailyMap[day] = { day, ore: 0, hydrogen: 0, silicates: 0, raids: 0, ships_destroyed: 0 };
    pirateDailyMap[day].ore += ore;
    pirateDailyMap[day].hydrogen += hydrogen;
    pirateDailyMap[day].silicates += silicates;
    addExtraRes(pirateDailyMap[day], loot);
    pirateDailyMap[day].raids += 1;
    pirateDailyMap[day].ships_destroyed += nDestroyed;

    const outcome = r.outcome || 'unknown';
    if (!outcomeMap[outcome]) outcomeMap[outcome] = { outcome, count: 0, ore: 0, hydrogen: 0, silicates: 0 };
    outcomeMap[outcome].count += 1;
    outcomeMap[outcome].ore += ore;
    outcomeMap[outcome].hydrogen += hydrogen;
    outcomeMap[outcome].silicates += silicates;

    const debris = r.debris || {};
    pirateDebris.ore += debris.ore || 0;
    pirateDebris.alloys += debris.alloys || 0;
    pirateDebris.silicates += debris.silicates || 0;

    addShipCost(destroyedDetail, ships, pirateLost.destroyed, 1);
    addShipCost(damagedDetail, ships, pirateLost.repair, REPAIR_FACTOR);

    pirateRecent.unshift({
      id: r.id,
      created_at: r.createdAt,
      camp_id: r.campId,
      zone: r.securityZone || campZones[r.campId] || missionZones[r.missionId] || 'unknown',
      outcome,
      ore, hydrogen, silicates, ...extrasOf(loot),
      ships_lost: nDestroyed,
      ships_damaged: nDamaged,
      pirates_destroyed: piratesDestroyed,
      debris_ore: debris.ore || 0,
      debris_alloys: debris.alloys || 0,
      debris_silicates: debris.silicates || 0,
      ships_lost_detail: destroyedDetail,
      ships_damaged_detail: damagedDetail,
      // Fleet compositions kept so the simulator can replay this battle
      // and measure engine accuracy against the real outcome.
      attacker_fleet: (r.attackerFleet || []).map(i => ({ key: i.key, quantity: i.quantity || 1 })),
      pirate_fleet: (r.pirateFleet || []).map(i => ({ key: i.key, quantity: i.quantity || 1 })),
      rounds: combatRounds(r),
    });
  }

  const pirateTimestamps = pirateReports.map(r => r.createdAt).sort();
  if (pirateTimestamps.length) {
    pirateTotals.first_report = pirateTimestamps[0];
    pirateTotals.last_report = pirateTimestamps[pirateTimestamps.length - 1];
  }

  // Backfill: pirate records stored before the round log was captured keep their
  // fleets but no rounds, so the tab can't render them like survey/mining. Patch
  // rounds in place from the live API. Gated on a non-empty rounds array.
  // ponytail: runs every scrape but only mutates records still missing rounds.
  const pirateById = new Map(pirateRecent.map(rr => [rr.id, rr]));
  for (const r of pirateReports) {
    const rec = pirateById.get(r.id);
    if (!rec || (rec.rounds && rec.rounds.length)) continue;
    rec.rounds = combatRounds(r);
  }

  await appendToArchive('pirate', pirateRecent.slice(0, pirateRecent.length - (pstored.pirate_recent_reports || []).length));

  await nsSet({
    pirate_seen_ids: [...pirateSeen],
    pirate_totals: pirateTotals,
    pirate_daily: Object.values(pirateDailyMap).sort((a, b) => a.day.localeCompare(b.day)),
    pirate_resources_lost: pirateLost,
    pirate_outcomes: Object.values(outcomeMap).sort((a, b) => b.count - a.count),
    pirate_debris_total: pirateDebris,
    pirate_recent_reports: pirateRecent.slice(0, recordsCap),
    last_scrape: new Date().toISOString(),
    last_error: null,
  });
  await browser.storage.local.set({ schema_version: SCHEMA_VERSION });

  return newPirateReports.length;
}

// Tolerant fleet extraction: any array of { key, quantity } shaped items.
function extractFleet(arr) {
  const out = [];
  for (const i of (arr || [])) {
    if (i && typeof i.key === 'string' && (i.quantity || 0) > 0) {
      out.push({ key: i.key, quantity: i.quantity });
    }
  }
  return out;
}

// Spy reports → defender intel for the simulator (latest INTEL_KEEP kept).
// Newest-first, capped at INTEL_KEEP — the tail every intel merge shares.
// The dedup that precedes it is deliberately NOT shared: scraped API reports
// always overwrite what is stored (the server is authoritative), while shared
// intel only overwrites when it is newer. Folding those together would take a
// flag argument and read worse than the two loops do.
function capIntel(byId) {
  return Object.values(byId)
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
    .slice(0, INTEL_KEEP);
}

// Espionage v2 (2026-09): reports carry `intel` and leave the old
// buildingData/defenseData/fleetData/resourceData null. Below tier 4 a number
// comes as a {min, max} range (quantityRange, levelRange, resource values).
// Ships and levels take the top of the range (worst case for an attacker);
// resources take the bottom (loot you can count on). `quantity` is the active
// count only — damaged ships sit in damagedQuantity and are left out.
const rangeTop = v => (typeof v === 'number' ? v : v ? (v.max ?? v.min ?? null) : null);

function spyIntelFleet(ships) {
  return extractFleet((ships || []).map(s => ({ key: s.key, quantity: rangeTop(s.quantity ?? s.quantityRange) })));
}

function spyIntelLevels(items) {
  return (items || []).map(i => ({ key: i.key, name: i.name, level: rangeTop(i.level ?? i.levelRange) }));
}

function spyIntelResources(res) {
  const out = {};
  for (const [k, v] of Object.entries(res || {})) {
    const n = typeof v === 'number' ? v : v && typeof v.min === 'number' ? v.min : null;
    if (n != null) out[k.replace(/[A-Z]/g, c => '_' + c.toLowerCase())] = n; // cryoIce → cryo_ice, like the rest of the addon
  }
  return out;
}

async function processSpyReports(reports) {
  if (!reports.length) return 0;
  const { spy_reports } = await nsGet(['spy_reports']);
  const byId = {};
  for (const r of (spy_reports || [])) byId[r.id] = r;
  for (const r of reports) {
    const intel = r.intel || {};
    byId[r.id] = {
      id: r.id,
      created_at: r.createdAt,
      outcome: r.outcome,
      target_name: r.targetPlanetName || r.targetStationName || r.targetFieldName || 'unknown target',
      target_user: r.targetUsername || null,
      target_system_id:   r.targetSystemId   || null,
      target_system_name: r.targetSystemName || null,
      fleet: r.fleetData ? extractFleet(r.fleetData) : spyIntelFleet(intel.fleet && intel.fleet.ships),
      buildings: r.buildingData || spyIntelLevels(intel.buildings),
      defense: r.defenseData || (intel.defenses ? spyIntelLevels(intel.defenses) : null),
      resources: r.resourceData || spyIntelResources(intel.resources),
    };
  }
  const merged = capIntel(byId);
  await nsSet({ spy_reports: merged });
  return merged.length;
}

// Camp scout reports → pirate camp intel (shape unseen so far — parsed tolerantly).
async function processCampScoutReports(reports) {
  if (!reports.length) return 0;
  const { camp_scout_reports } = await nsGet(['camp_scout_reports']);
  const byId = {};
  for (const r of (camp_scout_reports || [])) byId[r.id] = r;
  for (const r of reports) {
    const fleet = extractFleet(r.pirateFleet) .length ? extractFleet(r.pirateFleet)
      : extractFleet(r.fleet).length ? extractFleet(r.fleet)
      : extractFleet(r.campFleet);
    byId[r.id] = {
      id: r.id,
      created_at: r.createdAt,
      camp_id: r.campId ?? null,
      fleet,
    };
  }
  const merged = capIntel(byId);
  await nsSet({ camp_scout_reports: merged });
  return merged.length;
}

// Sum numeric resource entries, ignoring internal "_"-prefixed keys
// (mining resourcesDelivered carries _cyclesDone etc.).
function numericResources(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (!k.startsWith('_') && typeof v === 'number' && v > 0) out[k] = v;
  }
  return out;
}

// Alloy cost to repair one breakdown, per drill type (game cost). The broken
// drills show up as `damagedQuantity` on the report's fleetComposition entry.
// ponytail: only known drills charged; add a key when a new drill ships.
const DRILL_MAINTENANCE_ALLOY = { miner: 15, ice_drill: 25 };

// Total alloy maintenance for a mining report = Σ damagedQuantity × cost[key].
function maintenanceAlloys(fleetComposition) {
  let a = 0;
  for (const f of (fleetComposition || [])) a += (DRILL_MAINTENANCE_ALLOY[f.shipKey] || 0) * (f.damagedQuantity || 0);
  return a;
}

// Debris a combat report generated. Pirate reports carry it at the top level
// (r.debris); survey and mining-raid reports nest it under combatLog.debris.
function combatDebris(r) {
  const d = (r && r.debris) || (r && r.combatLog && r.combatLog.debris) || {};
  return { ore: d.ore || 0, alloys: d.alloys || 0, silicates: d.silicates || 0 };
}

// Normalize a combat fleet ([{ key/name, quantity }]) for the Battles tab,
// keeping the name so enemy ships absent from your shipyard still display.
function normFleet(arr) {
  return (arr || []).map(f => ({ key: f.key || f.shipKey, name: f.name || null, quantity: f.quantity || 1 }))
    .filter(f => f.quantity > 0 && (f.key || f.name));
}
// A named combat fleet — nested under combatLog for survey/mining raids,
// top-level for pirate reports.
function combatFleet(r, name) {
  return normFleet((r.combatLog && r.combatLog[name]) || r[name]);
}

// A fleet given by shipDefId ([{ shipDefId, quantity }] — wormhole currentFleet),
// resolved to key/name via the ship catalog.
function defIdFleet(arr, ships) {
  return (arr || []).map(f => {
    const s = (ships && ships[f.shipDefId]) || {};
    return { key: s.key || null, name: s.name || `#${f.shipDefId}`, quantity: f.quantity || 1 };
  }).filter(f => f.quantity > 0);
}

// Trimmed combat encounters from a wormhole run's encounterLog — each is its own
// battle (own outcome + round log). Your fleet is the run's currentFleet.
function wormholeEncounters(r, ships) {
  const yourFleet = defIdFleet(r.currentFleet, ships);
  return (r.encounterLog || [])
    .filter(e => e && e.combat)
    .map((e, i) => ({
      title: e.title || e.type || `Encounter ${e.encounter ?? i + 1}`,
      outcome: e.outcome || null,
      lost: (e.shipsLost || []).reduce((s, x) => s + (x.quantity ?? x.lost ?? 1), 0),
      rounds: combatRounds({ rounds: e.combatRounds }),
      your_fleet: yourFleet,
    }));
}

// Trimmed round-by-round combat log for the Battles tab. Pirate reports keep
// rounds at the top level; survey/mining raids nest them under combatLog.
// Per round: damage + kills + remaining HP% for each side (attacker = you).
function combatRounds(r) {
  const raw = (r && r.rounds) || (r && r.combatRounds)
    || (r && r.combatLog && (r.combatLog.rounds || r.combatLog.combatRounds)) || [];
  const kills = e => ((e && e.shipsDestroyed) || []).map(s => ({ name: s.name || s.key, qty: s.lost || 0 }));
  return raw.map(rd => {
    const ev = {};
    for (const e of (rd.events || [])) ev[e.side] = e;
    return {
      round: rd.round,
      atk_dmg: (ev.attacker && ev.attacker.totalDamage) || 0,
      def_dmg: (ev.defender && ev.defender.totalDamage) || 0,
      atk_hp: rd.attackerHpPercent ?? null,
      def_hp: rd.defenderHpPercent ?? null,
      atk_killed: kills(ev.attacker),
      def_killed: kills(ev.defender),
    };
  });
}

const CORE_RESOURCES = ['ore', 'silicates', 'hydrogen', 'alloys'];

function addResources(target, res) {
  for (const [k, v] of Object.entries(res)) {
    if (CORE_RESOURCES.includes(k)) target[k] += v;
    else target.rare[k] = (target.rare[k] || 0) + v;
  }
}

// Player-vs-player combat reports for the battles tab. The list endpoint
// (/api/fleet/reports) omits the fleets/rounds/debris, so for each new report we
// fetch the detail (/api/fleet/reports/{id}) to store a full battle record: side
// fought on, win/loss, our real-ship losses (defense buildings have negative
// shipDefId + no build cost → excluded), opponent, both fleets, the round log, the
// debris field, and the loot (gained if we attacked, lost if we defended).
async function processPvpReports(reports, token) {
  const stored = await nsGet(['pvp_seen_ids', 'pvp_recent_reports']);
  const { records_cap } = await browser.storage.local.get('records_cap');
  const cap = resolveRecordsCap(records_cap);
  const seen = new Set(stored.pvp_seen_ids || []);
  const recent = [...(stored.pvp_recent_reports || [])];
  const CORE = ['ore', 'silicates', 'hydrogen', 'alloys'];
  const fresh = reports.filter(r => !seen.has(r.id));
  if (!fresh.length) return 0;
  let n = 0;
  for (const lite of fresh) {
    seen.add(lite.id);   // mark seen even if we skip it, so it's not reconsidered
    // /api/fleet/reports is a generic combat feed — most entries are pirate/NPC
    // encounters (no opponent profile). Keep only real player-vs-player fights.
    const liteSide = lite.currentUserBattleSide === 'defender' ? 'defender' : 'attacker';
    const liteOpp = liteSide === 'attacker' ? lite.defenderProfile : lite.attackerProfile;
    if (!liteOpp || !liteOpp.username) continue;
    let r = lite;
    if (token) {
      try { const det = await apiFetch(`/api/fleet/reports/${lite.id}`, token); if (det && det.report) r = det.report; }
      catch { /* fall back to the list record */ }
    }
    const side = r.currentUserBattleSide === 'defender' ? 'defender' : 'attacker';
    const won = (r.outcome === 'attacker_won' && side === 'attacker') ||
                (r.outcome === 'defender_won' && side === 'defender');
    const myLosses = (side === 'attacker' ? r.attackerLosses : r.defenderLosses) || [];
    const lostDetail = {}, dmgDetail = {};
    let lostN = 0, dmgN = 0;
    for (const it of myLosses) {
      const destroyed = it.destroyed ?? it.lost ?? 0, damaged = it.damaged || 0;
      lostN += destroyed; dmgN += damaged;
      if (it.shipDefId > 0) {   // real ships only (defense buildings have negative ids)
        if (destroyed) lostDetail[it.shipDefId] = (lostDetail[it.shipDefId] || 0) + destroyed;
        if (damaged) dmgDetail[it.shipDefId] = (dmgDetail[it.shipDefId] || 0) + damaged;
      }
    }
    const raw = numericResources(r.lootStolen);
    const loot = { ore: 0, silicates: 0, hydrogen: 0, alloys: 0, rare: {} };
    for (const [k, v] of Object.entries(raw)) { if (CORE.includes(k)) loot[k] = v; else loot.rare[k] = v; }
    const opp = side === 'attacker' ? r.defenderProfile : r.attackerProfile;
    const debris = r.debrisField || {};
    // The defender's fleet lists only ships; its planetary defenses live in
    // defenderDefenses.planetaryDefense — merge them so the defending side shows
    // its turrets too.
    const attackerFleet = r.attackerFleet || [];
    const defenderFleet = [
      ...(r.defenderFleet || []),
      ...((r.defenderDefenses && r.defenderDefenses.planetaryDefense) || []),
    ];
    recent.unshift({
      id: r.id, created_at: r.createdAt,
      planet: r.planetName || null,
      side, won, opponent: (opp && opp.username) || null,
      ships_lost_detail: lostDetail, ships_damaged_detail: dmgDetail, ships_lost: lostN, ships_damaged: dmgN,
      your_fleet: side === 'attacker' ? attackerFleet : defenderFleet,
      enemy_fleet: side === 'attacker' ? defenderFleet : attackerFleet,
      rounds: combatRounds(r),
      debris_ore: debris.ore || 0, debris_silicates: debris.silicates || 0, debris_alloys: debris.alloys || 0,
      loot,
    });
    n++;
  }
  recent.length = Math.min(recent.length, cap);
  await nsSet({
    pvp_seen_ids: [...seen].slice(-20000),
    pvp_recent_reports: recent,
  });
  return n;
}

// System patrol reports (hunt/guard) → one record per patrol: loot, losses,
// events. The zone comes with the report (combatLog.zone). Hunt patrols also
// send "Pirate Base Located" notices (patrol_hunt_discovery: no loot, the camp
// found) — stored with kind 'discovery', not counted as patrols.
// ponytail: every record kept, no totals/archive/records_cap like mining;
// patrols end a few times a day at most. Add the archive path if that grows.
async function processPatrolReports(reports) {
  const stored = await nsGet(['patrol_seen_ids', 'patrol_recent_reports']);
  const seen = new Set(stored.patrol_seen_ids || []);
  const recent = [...(stored.patrol_recent_reports || [])];
  const kindOf = r => (/^patrol_hunt_discovery/.test(r.eventType || '') ? 'discovery' : 'patrol');
  // Records stored before `kind` existed get it from the report again.
  const byId = new Map(recent.map(x => [x.id, x]));
  let n = 0, patched = false;
  for (const r of reports) {
    const old = byId.get(r.id);
    if (old && old.kind === undefined) { old.kind = kindOf(r); patched = true; }
    if (r.id == null || seen.has(r.id)) continue;
    seen.add(r.id);
    const loot = numericResources(r.loot);
    const log = r.combatLog || {};
    const events = log.patrolEvents || [];
    const eventTypes = {};
    for (const e of events) eventTypes[e.type || 'other'] = (eventTypes[e.type || 'other'] || 0) + 1;
    const lostDetail = parseShipsLost(r.shipsLost);
    recent.push({
      id: r.id,
      created_at: r.createdAt,
      kind: kindOf(r),
      camps: (log.patrolHuntDiscovery?.camps || []).map(c => ({ id: c.campId, name: c.campName, system: c.systemName })),
      title: r.eventTitle || '',
      mode: log.mode || null,            // hunt / guard
      zone: log.zone || 'unknown',
      coverage: log.coverage || null,
      duration_h: (r.explorationDuration || 0) / 3600,
      events: events.length,           // kept, not shown
      event_types: eventTypes,          // e.g. asteroid_field, derelict_cargo
      ore: loot.ore || 0,
      silicates: loot.silicates || 0,
      hydrogen: loot.hydrogen || 0,
      ...extrasOf(loot),
      ships_lost: Object.values(lostDetail).reduce((a, b) => a + b, 0),
      ships_lost_detail: lostDetail,
    });
    n++;
  }
  if (!n && !patched) return 0;
  recent.sort((a, b) => b.created_at.localeCompare(a.created_at));
  await nsSet({ patrol_seen_ids: [...seen], patrol_recent_reports: recent });
  return n;
}

async function processMiningReports(reports, ships, zones = {}) {
  const stored = await nsGet([
    'mining_seen_ids', 'mining_totals', 'mining_daily', 'mining_resources_lost',
    'mining_recent_reports',
  ]);
  const { records_cap } = await browser.storage.local.get('records_cap');
  const recordsCap = resolveRecordsCap(records_cap);

  const seen = new Set(stored.mining_seen_ids || []);
  const totals = stored.mining_totals || {
    ore: 0, silicates: 0, hydrogen: 0, alloys: 0, rare: {},
    deliveries: 0, cycles: 0, drill_breakdowns: 0, maintenance_alloys: 0, ships_lost: 0,
    stolen: { ore: 0, silicates: 0, hydrogen: 0, alloys: 0, rare: {} },
  };
  const dailyMap = {};
  for (const d of (stored.mining_daily || [])) dailyMap[d.day] = { ...d };
  const lost = stored.mining_resources_lost?.destroyed ? stored.mining_resources_lost : emptyLost();
  const recent = [...(stored.mining_recent_reports || [])];

  const fresh = reports.filter(r => !seen.has(r.id));

  for (const r of fresh) {
    if (seen.has(r.id)) continue; // duplicate id within one batch
    seen.add(r.id);
    const delivered = numericResources(r.resourcesDelivered);
    const stolen = numericResources(r.cargoStolen);
    const nLost = (r.shipsLost || []).reduce((sum, i) => sum + (i.quantity || 1), 0);
    const lostDetail = parseShipsLost(r.shipsLost);

    // Only 'delivery' reports count toward mining totals; 'pirate_raid' etc. are
    // kept for combat/loss tracking but aren't deliveries. Cycles come from
    // resourcesDelivered._cyclesDone; a finished delivery drops that meta, so
    // assume a full run of MAX cycles (10) when it's absent.
    const isDelivery = r.reportType === 'delivery';
    const cyc = isDelivery
      ? (typeof r.resourcesDelivered?._cyclesDone === 'number' ? r.resourcesDelivered._cyclesDone : 10)
      : 0;
    const maint = maintenanceAlloys(r.fleetComposition);

    addResources(totals.stolen, stolen);
    totals.maintenance_alloys = (totals.maintenance_alloys || 0) + maint;
    totals.ships_lost += nLost;
    if (isDelivery) {
      addResources(totals, delivered);
      totals.deliveries += 1;
      totals.cycles += cyc;
      totals.drill_breakdowns += r.drillBreakdowns || 0;
    }

    const day = r.createdAt.slice(0, 10);
    if (!dailyMap[day]) dailyMap[day] = { day, ore: 0, silicates: 0, hydrogen: 0, deliveries: 0, ships_lost: 0 };
    dailyMap[day].ships_lost += nLost;
    if (isDelivery) {
      dailyMap[day].ore += delivered.ore || 0;
      dailyMap[day].silicates += delivered.silicates || 0;
      dailyMap[day].hydrogen += delivered.hydrogen || 0;
      dailyMap[day].deliveries += 1;
      addExtraRes(dailyMap[day], delivered);
    }

    addShipCost(lostDetail, ships, lost.destroyed, 1);

    recent.unshift({
      id: r.id,
      created_at: r.createdAt,
      location: r.locationName || '—',
      planet: r.planetName || '—',
      zone: resolveZone(systemFromLocation(r.locationName), zones),
      report_type: r.reportType || 'delivery',
      source_planet_id: r.planetId ?? null,   // for the mining tab's per-row fuel estimate
      fleet: (r.fleetComposition || []).map(s => ({ shipDefId: s.shipDefId, quantity: s.quantity })),
      ore: delivered.ore || 0,
      silicates: delivered.silicates || 0,
      hydrogen: delivered.hydrogen || 0,
      ...extrasOf(delivered),
      cycles: cyc,
      drill_breakdowns: r.drillBreakdowns || 0,
      maintenance_alloys: maint,
      ships_lost: nLost,
      ships_lost_detail: lostDetail,   // shipDefId→qty, so losses can be valued per period
      stolen_total: Object.values(stolen).reduce((s, v) => s + v, 0),
      stolen,   // granular cargo the raid stole from you, valued as a loss in the battles tab
      combat_outcome: r.combatOutcome || null,
      ...(r.combatOutcome ? (d => ({
        debris_ore: d.ore, debris_alloys: d.alloys, debris_silicates: d.silicates, rounds: combatRounds(r),
        your_fleet: combatFleet(r, 'defenderFleet'), enemy_fleet: combatFleet(r, 'attackerFleet'),   // a raid: pirates attack, you defend
      }))(combatDebris(r)) : {}),
    });
  }

  // Backfill mining-raid records stored before combat detail was captured:
  // patch debris/rounds/fleets in place from the live API, never touching
  // totals/seen. Gated on your_fleet so partially-enriched records still get
  // their fleets; only raids (r.combatOutcome) are considered.
  // ponytail: runs every scrape but only mutates raids still missing fields.
  const recentById = new Map(recent.map(rr => [rr.id, rr]));
  for (const r of reports) {
    if (!r.combatOutcome) continue;
    const rec = recentById.get(r.id);
    if (!rec) continue;
    if (rec.stolen === undefined) rec.stolen = numericResources(r.cargoStolen);   // backfill granular cargo loss
    if (rec.your_fleet && rec.your_fleet.length) continue;   // combat detail already patched
    const d = combatDebris(r);
    rec.combat_outcome = r.combatOutcome;
    rec.debris_ore = d.ore; rec.debris_alloys = d.alloys; rec.debris_silicates = d.silicates;
    rec.rounds = combatRounds(r);
    rec.your_fleet = combatFleet(r, 'defenderFleet');
    rec.enemy_fleet = combatFleet(r, 'attackerFleet');
  }

  await appendToArchive('mining', recent.slice(0, recent.length - (stored.mining_recent_reports || []).length));

  await nsSet({
    mining_seen_ids: [...seen],
    mining_totals: totals,
    mining_daily: Object.values(dailyMap).sort((a, b) => a.day.localeCompare(b.day)),
    mining_resources_lost: lost,
    mining_recent_reports: recent.slice(0, recordsCap),
    last_scrape: new Date().toISOString(),
    last_error: null,
  });

  return fresh.length;
}

// Expedition reports + wormhole runs share one tab. Wormhole runs put their
// aggregate loot in `totalLoot`; expedition shape is still unobserved, so the
// other keys are kept as tolerant fallbacks.
function extractLoot(r) {
  const src = r.totalLoot || r.loot || r.resourcesGained || r.resources || r.reward || r.rewards || {};
  return numericResources(src);
}

// Ships lost count: wormhole runs use `totalShipsLost`, combat uses
// `shipsDestroyed` ({ lost }), others `shipsLost` ({ quantity }).
function extractShipsLost(r) {
  const arr = r.totalShipsLost || r.shipsDestroyed || r.shipsLost || [];
  return arr.reduce((sum, i) => sum + (i.quantity ?? i.lost ?? 1), 0);
}

async function processExpeditionReports(reports, runs, ships, zones = {}, wormholeZones = {}, wormholeClasses = {}) {
  const items = [
    ...(reports || []).map(r => ({ r, kind: 'expedition', uid: `exp-${r.id}` })),
    ...(runs || []).map(r => ({ r, kind: 'wormhole', uid: `wh-${r.id}` })),
  ];
  if (!items.length) return 0;

  const stored = await nsGet([
    'exp_seen_ids', 'exp_totals', 'expedition_totals', 'wormhole_totals', 'exp_daily', 'exp_recent_reports',
    'expedition_resources_lost', 'wormhole_resources_lost', 'mission_zones', 'sector_zones',
  ]);
  const missionZones = stored.mission_zones || {};
  const sectorZones = stored.sector_zones || {};
  const { records_cap } = await browser.storage.local.get('records_cap');
  const recordsCap = resolveRecordsCap(records_cap);

  const emptyTotals = () => ({ ore: 0, silicates: 0, hydrogen: 0, alloys: 0, rare: {}, missions: 0, ships_lost: 0 });
  const seen = new Set(stored.exp_seen_ids || []);
  const totals = stored.exp_totals || emptyTotals();   // combined, kept for the drift check + overall ops count
  const expTotals = stored.expedition_totals || emptyTotals();
  const whTotals = stored.wormhole_totals || emptyTotals();
  // Ships lost tracked separately per kind (both real: pirate_ambush/fleet_lost
  // expedition events do destroy ships, not just wormhole encounters).
  const expLost = stored.expedition_resources_lost?.destroyed ? stored.expedition_resources_lost : emptyLost();
  const whLost = stored.wormhole_resources_lost?.destroyed ? stored.wormhole_resources_lost : emptyLost();
  const dailyMap = {};
  for (const d of (stored.exp_daily || [])) dailyMap[d.day] = { ...d };
  const recent = [...(stored.exp_recent_reports || [])];

  let added = 0;
  for (const { r, kind, uid } of items) {
    if (seen.has(uid) || !r.createdAt) continue;
    // Skip runs still in progress — their totals are partial and `seen`
    // would lock the partial value in. Re-counted once completed.
    if (r.status && r.status !== 'completed') continue;
    seen.add(uid);
    added++;
    const loot = extractLoot(r);
    const destroyedArr = r.totalShipsLost || r.shipsDestroyed || r.shipsLost || [];
    const nLost = extractShipsLost(r);

    const kindTotals = kind === 'wormhole' ? whTotals : expTotals;
    addResources(totals, loot);
    addResources(kindTotals, loot);
    addLossCost(destroyedArr, ships, (kind === 'wormhole' ? whLost : expLost).destroyed, 1);
    totals.missions += 1;
    totals.ships_lost += nLost;
    kindTotals.missions += 1;
    kindTotals.ships_lost += nLost;

    const day = r.createdAt.slice(0, 10);
    if (!dailyMap[day]) dailyMap[day] = { day, ore: 0, silicates: 0, hydrogen: 0, missions: 0, ships_lost: 0 };
    dailyMap[day].ore += loot.ore || 0;
    dailyMap[day].silicates += loot.silicates || 0;
    dailyMap[day].hydrogen += loot.hydrogen || 0;
    dailyMap[day].missions += 1;
    dailyMap[day].ships_lost += nLost;

    recent.unshift({
      id: uid,
      created_at: r.createdAt,
      kind,
      wormhole_id: r.wormholeId ?? null,
      wclass: r.wormholeClass || wormholeClasses[r.wormholeId] || null,
      event: r.eventType || r.outcome || r.result || r.status || null,
      location: r.systemName || r.locationName || r.targetName ||
        (r.wormholeId != null ? `Wormhole #${r.wormholeId}` : r.sectorId != null ? `Sector #${r.sectorId}` : '—'),
      zone: wormholeZones[r.wormholeId] || sectorZones[r.sectorId] || missionZones[r.missionId]
        || resolveZone(r.systemName || systemFromLocation(r.locationName), zones),
      loot,
      ships_lost: nLost,
      ships_destroyed_raw: destroyedArr,
      ...(kind === 'wormhole' ? { encounters: wormholeEncounters(r, ships) } : {}),
    });
  }

  // Backfill: wormhole runs stored before encounter combat was captured. Patch
  // the combat encounters (outcome + rounds + your fleet) in place from the live
  // API — no totals/seen change. Gated on a non-empty encounters array.
  // ponytail: runs every scrape but only mutates completed runs still missing it.
  const expById = new Map(recent.map(rr => [rr.id, rr]));
  let patched = false;
  for (const { r, kind, uid } of items) {
    if (kind !== 'wormhole' || (r.status && r.status !== 'completed')) continue;
    const rec = expById.get(uid);
    if (!rec || (rec.encounters && rec.encounters.length)) continue;
    rec.encounters = wormholeEncounters(r, ships);
    patched = true;
  }

  if (added || patched) {
    await appendToArchive('exp', recent.slice(0, recent.length - (stored.exp_recent_reports || []).length));
    await nsSet({
      exp_seen_ids: [...seen],
      exp_totals: totals,
      expedition_totals: expTotals,
      wormhole_totals: whTotals,
      expedition_resources_lost: expLost,
      wormhole_resources_lost: whLost,
      exp_daily: Object.values(dailyMap).sort((a, b) => a.day.localeCompare(b.day)),
      exp_recent_reports: recent.slice(0, recordsCap),
      last_scrape: new Date().toISOString(),
      last_error: null,
    });
  }
  return added;
}

// Ruins survey (xeno_survey) results arrive as a system message, not a fleet
// report: subject "Xeno Survey Complete", body e.g. "Your science team
// finished the xeno survey. 0 fragments recovered, plus an artifact for your
// collection." No structured loot, and no moon/system/ships-lost data at all
// — location/zone/ships_lost are unknowable from this feed.
const XENO_FRAGMENTS_RE = /(\d+)\s*fragments?\s*recovered/i;
const XENO_ARTIFACT_RE = /plus\s+(\d+|an?)\s*artifacts?/i;

function parseXenoMessage(body) {
  const loot = {};
  const frag = XENO_FRAGMENTS_RE.exec(body || '');
  if (frag && +frag[1]) loot.precursor_fragments = +frag[1];
  const art = XENO_ARTIFACT_RE.exec(body || '');
  if (art) {
    const n = /^an?$/i.test(art[1]) ? 1 : +art[1];
    if (n) loot.artifact = n;
  }
  return loot;
}

async function processXenoReports(messages) {
  const xenoMsgs = (messages || []).filter(m => m.subject === 'Xeno Survey Complete');
  if (!xenoMsgs.length) return 0;

  const stored = await nsGet([
    'xeno_seen_ids', 'xeno_totals', 'xeno_daily', 'xeno_recent_reports',
  ]);
  const { records_cap } = await browser.storage.local.get('records_cap');
  const recordsCap = resolveRecordsCap(records_cap);

  const seen = new Set(stored.xeno_seen_ids || []);
  const totals = stored.xeno_totals || {
    ore: 0, silicates: 0, hydrogen: 0, alloys: 0, rare: {}, missions: 0, ships_lost: 0,
  };
  const dailyMap = {};
  for (const d of (stored.xeno_daily || [])) dailyMap[d.day] = { ...d };
  const recent = [...(stored.xeno_recent_reports || [])];

  let added = 0;
  for (const m of xenoMsgs) {
    const uid = `xeno-${m.id}`;
    if (seen.has(uid) || !m.createdAt) continue;
    seen.add(uid);
    added++;
    const loot = parseXenoMessage(m.body);

    addResources(totals, loot);
    totals.missions += 1;

    const day = m.createdAt.slice(0, 10);
    if (!dailyMap[day]) dailyMap[day] = { day, ore: 0, silicates: 0, hydrogen: 0, missions: 0, ships_lost: 0 };
    dailyMap[day].missions += 1;

    recent.unshift({
      id: uid,
      created_at: m.createdAt,
      event: 'ruins_survey_complete',
      location: '—',
      zone: null,
      loot,
      ships_lost: 0,
      ships_destroyed_raw: [],
    });
  }

  if (added) {
    await appendToArchive('xeno', recent.slice(0, recent.length - (stored.xeno_recent_reports || []).length));
    await nsSet({
      xeno_seen_ids: [...seen],
      xeno_totals: totals,
      xeno_daily: Object.values(dailyMap).sort((a, b) => a.day.localeCompare(b.day)),
      xeno_recent_reports: recent.slice(0, recordsCap),
    });
  }
  return added;
}

// system-debris is live state, not history. Snapshot it and treat decreases
// between snapshots as "collected by someone" (us or another player).
// Snapshot the live debris fields (with first-seen timestamps) for the
// "Live debris fields" table. Precise collection is tracked separately from
// returning collect_debris missions (processMissions).
async function processSystemDebris(debrisArr, zones = {}) {
  const stored = await nsGet(['debris_fields']);
  const prev = {};
  for (const f of (stored.debris_fields || [])) prev[f.id] = f;

  const now = new Date().toISOString();
  const next = {};
  for (const d of (debrisArr || [])) {
    const id = String(d.id ?? `${d.systemId ?? '?'}-${d.position ?? ''}`);
    next[id] = {
      id,
      debrisId: d.id ?? null,         // numeric id for collect-debris
      systemId: d.systemId ?? null,   // for the fuel estimate
      system: d.systemName || d.locationName || (d.systemId != null ? `System #${d.systemId}` : 'unknown'),
      zone: d.securityZone || resolveZone(d.systemName, zones),   // API carries it; name lookup only as fallback
      ore: d.ore || 0,
      silicates: d.silicates || 0,
      alloys: d.alloys || 0,
      first_seen: prev[id]?.first_seen || now,
      updated_at: now,
    };
  }

  await nsSet({
    debris_fields: Object.values(next),
    debris_last_check: now,
  });
}

// Live re-fetch for the Scouting tab's Refresh button / poll. Routes through
// the same processor as the scrape so the stored shape stays identical.
async function refreshDebris() {
  const json = await apiGet(SYSTEM_DEBRIS_PATH);
  if (json.error) return json;
  const universe = currentUniverse;   // set by apiGet() from the token it used
  const { system_zones } = await nsGet(['system_zones'], universe);
  await enqueue(() => processSystemDebris(json.debris || [], system_zones || {}), universe);
  return { ok: true };
}

// Active fleet missions → precise debris collection. A returning
// `collect_debris` fleet's cargo is exactly what it salvaged, so we record
// each such mission once (deduped by mission id) as a real collection, plus
// keep the in-flight runs for a live view. zoneById: systemId → zone.
async function processMissions(missions, zoneById = {}, ships = {}) {
  // Count each fleet's fuel once, when first seen in flight (a survey is two
  // missions — a scout then a heavy collection fleet — so per-report joins
  // miss the second; counting per mission catches every trip).
  if (missions && missions.length) {
    const { fuel_log, fuel_counted_ids, mission_zones, sector_zones } =
      await nsGet(['fuel_log', 'fuel_counted_ids', 'mission_zones', 'sector_zones']);
    // missionId → zone, remembered while the mission is in flight so a report
    // whose camp/wormhole has since despawned can still be zoned.
    const mz = { ...(mission_zones || {}) };
    for (const m of missions) {
      const z = zoneById[m.targetSystemId] || (sector_zones || {})[m.targetSectorId];
      if (m.id != null && z) mz[m.id] = z;
    }
    const mzKeys = Object.keys(mz);
    for (const k of mzKeys.slice(0, Math.max(0, mzKeys.length - 3000))) delete mz[k];   // integer keys iterate ascending = oldest missions first
    await nsSet({ mission_zones: mz });
    const counted = new Set(fuel_counted_ids || []);
    const flog = [...(fuel_log || [])];
    for (const m of missions) {
      if (m.id == null || counted.has(m.id)) continue;
      counted.add(m.id);
      // Prefer the game's exact fuel-estimate; fall back to the fitted formula
      // when no game tab is open or the route/fleet is incomplete.
      const fuel = (await apiMissionFuel(m)) ?? missionFuel({
        distance: m.distance,
        fleet: (m.fleetComposition || []).map(f => ({ key: f.shipKey || f.key, quantity: f.quantity || 1 })),
      }, ships) ?? 0;
      if (!fuel) continue;
      flog.unshift({
        created_at: m.departsAt || m.createdAt || new Date().toISOString(),
        type: fuelMissionType(m.missionType),
        zone: zoneById[m.targetSystemId] || 'unknown',
        fuel,
      });
    }
    const countedArr = [...counted];
    await nsSet({
      fuel_log: flog.slice(0, 4000),
      fuel_counted_ids: countedArr.slice(Math.max(0, countedArr.length - 5000)),
    });
  }

  const runs = (missions || []).filter(m => m.missionType === 'collect_debris');

  const stored = await nsGet([
    'debris_collected', 'debris_collection_log', 'debris_collection_ids',
    'debris_resources_lost', 'debris_loss_ids',
  ]);
  const { records_cap } = await browser.storage.local.get('records_cap');
  const recordsCap = resolveRecordsCap(records_cap);
  const total = stored.debris_collected || { ore: 0, silicates: 0, alloys: 0, hydrogen: 0 };
  const log = [...(stored.debris_collection_log || [])];
  const seen = new Set(stored.debris_collection_ids || []);
  const lost = stored.debris_resources_lost?.destroyed ? stored.debris_resources_lost : emptyLost();
  const lossSeen = new Set(stored.debris_loss_ids || []);

  const active = [];
  for (const m of runs) {
    const cargo = m.cargo || {};
    const amount = (cargo.ore || 0) + (cargo.silicates || 0) + (cargo.alloys || 0) + (cargo.hydrogen || 0);
    // Collection now runs in repeating ticks (cargo grows each tick, same mission
    // id); `returnDepartsAt` is set from the first tick on as a rolling ETA, so it
    // no longer means the haul is final. `raidParams.collectionComplete` does.
    const returning = m.status === 'returning' || m.returnDepartsAt != null;
    const collectionDone = m.raidParams?.collectionComplete === true || m.status === 'returning';

    active.push({
      id: m.id,
      fleet: (m.fleetComposition || []).map(f => ({ key: f.shipKey || f.key, quantity: f.quantity || 1 })),
      system: m.targetSystemName || (m.targetSystemId != null ? `System #${m.targetSystemId}` : '—'),
      system_id: m.targetSystemId ?? null,   // so the UI can mark a field already collecting
      zone: zoneById[m.targetSystemId] || 'unknown',
      status: m.status || (returning ? 'returning' : 'outbound'),
      eta: m.returnArrivesAt || m.arrivesAt || null,
      ore: cargo.ore || 0, silicates: cargo.silicates || 0,
      alloys: cargo.alloys || 0, hydrogen: cargo.hydrogen || 0,
    });

    // Ships lost if the fleet was ambushed en route — valued once per mission.
    const destroyed = m.shipsDestroyed || m.shipsLost;
    if (destroyed?.length && !lossSeen.has(m.id)) {
      lossSeen.add(m.id);
      addLossCost(destroyed, ships, lost.destroyed, 1);
    }

    // Commit once the haul is known (collection tick loop finished, non-empty cargo).
    if (collectionDone && amount > 0 && !seen.has(m.id)) {
      seen.add(m.id);
      total.ore += cargo.ore || 0;
      total.silicates += cargo.silicates || 0;
      total.hydrogen += cargo.hydrogen || 0;
      addExtraRes(total, cargo);   // alloys + rares
      log.unshift({
        id: m.id,
        collected_at: new Date().toISOString(),
        system: m.targetSystemName || (m.targetSystemId != null ? `System #${m.targetSystemId}` : '—'),
        zone: zoneById[m.targetSystemId] || 'unknown',
        ore: cargo.ore || 0, silicates: cargo.silicates || 0,
        alloys: cargo.alloys || 0, hydrogen: cargo.hydrogen || 0, ...extrasOf(cargo),
      });
    }
  }

  await nsSet({
    debris_active_runs: active,
    debris_collected: total,
    debris_collection_log: log.slice(0, recordsCap),
    debris_collection_ids: [...seen].slice(-2000),   // bounded dedup window
    debris_resources_lost: lost,
    debris_loss_ids: [...lossSeen].slice(-2000),
  });
  return log.length;
}

// ── Aggregate rebuild ──────────────────────────────────────────────────────
// Recomputes every aggregate from the stored per-report records, repairing
// drift after partial failures. Limits: history beyond the records cap is
// lost from totals, and mining alloys/rares/stolen-breakdown and mining loss
// valuation cannot be reconstructed (per-report records lack the detail).

// Destroyed ships at full cost + damaged ships at the repair factor.
function costFromDetail(record, ships, into) {
  addShipCost(record.ships_lost_detail, ships, into.destroyed, 1);
  addShipCost(record.ships_damaged_detail, ships, into.repair, REPAIR_FACTOR);
}

async function rebuildAggregates() {
  const s = await nsGet([
    'recent_reports', 'pirate_recent_reports', 'mining_recent_reports',
    'exp_recent_reports', 'xeno_recent_reports',
  ]);
  const ships = (await nsGet(['ships'])).ships || {};
  const out = {};
  // Archives hold every report ever seen; capped recents are the fallback
  // for data collected before archives existed.
  const archives = {};
  for (const t of ARCHIVE_TYPES) archives[t] = await loadArchive(t);
  const surveyRecords = archives.survey.length ? archives.survey : (s.recent_reports || []);
  const pirateRecords = archives.pirate.length ? archives.pirate : (s.pirate_recent_reports || []);
  const miningRecords = archives.mining.length ? archives.mining : (s.mining_recent_reports || []);
  const expRecords = archives.exp.length ? archives.exp : (s.exp_recent_reports || []);
  const xenoRecords = archives.xeno.length ? archives.xeno : (s.xeno_recent_reports || []);

  // Surveys
  {
    const totals = { ore: 0, hydrogen: 0, silicates: 0, missions: 0, ships_lost: 0, first_report: null, last_report: null };
    const daily = {}, hourly = {}, events = {};
    const lost = emptyLost();
    for (const r of surveyRecords) {
      totals.ore += r.ore || 0;
      totals.hydrogen += r.hydrogen || 0;
      totals.silicates += r.silicates || 0;
      totals.missions += 1;
      totals.ships_lost += r.ships_lost || 0;
      addExtraRes(totals, r);
      if (!totals.first_report || r.created_at < totals.first_report) totals.first_report = r.created_at;
      if (!totals.last_report || r.created_at > totals.last_report) totals.last_report = r.created_at;

      const day = r.created_at.slice(0, 10);
      if (!daily[day]) daily[day] = { day, ore: 0, hydrogen: 0, silicates: 0, missions: 0, ships_lost: 0 };
      daily[day].ore += r.ore || 0;
      daily[day].hydrogen += r.hydrogen || 0;
      daily[day].silicates += r.silicates || 0;
      daily[day].missions += 1;
      daily[day].ships_lost += r.ships_lost || 0;
      addExtraRes(daily[day], r);

      const hour = r.created_at.slice(0, 13) + ':00';
      if (!hourly[hour]) hourly[hour] = { hour, ore: 0, hydrogen: 0, silicates: 0, missions: 0, ships_lost: 0 };
      hourly[hour].ore += r.ore || 0;
      hourly[hour].hydrogen += r.hydrogen || 0;
      hourly[hour].silicates += r.silicates || 0;
      hourly[hour].missions += 1;
      hourly[hour].ships_lost += r.ships_lost || 0;
      addExtraRes(hourly[hour], r);

      const et = r.event_type || 'unknown';
      if (!events[et]) events[et] = { event_type: et, count: 0, ore: 0, hydrogen: 0, silicates: 0 };
      events[et].count += 1;
      events[et].ore += r.ore || 0;
      events[et].hydrogen += r.hydrogen || 0;
      events[et].silicates += r.silicates || 0;
      addExtraRes(events[et], r);

      costFromDetail(r, ships, lost);
    }
    out.totals = totals;
    out.daily = Object.values(daily).sort((a, b) => a.day.localeCompare(b.day));
    out.hourly = Object.values(hourly).sort((a, b) => a.hour.localeCompare(b.hour));
    out.event_breakdown = Object.values(events).sort((a, b) => b.count - a.count);
    out.resources_lost = lost;
  }

  // Pirates
  {
    const totals = {
      ore: 0, hydrogen: 0, silicates: 0, raids: 0,
      ships_destroyed: 0, ships_damaged: 0, pirates_destroyed: 0,
      first_report: null, last_report: null,
    };
    const daily = {}, outcomes = {};
    const lost = emptyLost();
    const debris = { ore: 0, alloys: 0, silicates: 0 };
    for (const r of pirateRecords) {
      totals.ore += r.ore || 0;
      totals.hydrogen += r.hydrogen || 0;
      totals.silicates += r.silicates || 0;
      totals.raids += 1;
      totals.ships_destroyed += r.ships_lost || 0;
      totals.ships_damaged += r.ships_damaged || 0;
      totals.pirates_destroyed += r.pirates_destroyed || 0;
      addExtraRes(totals, r);
      if (!totals.first_report || r.created_at < totals.first_report) totals.first_report = r.created_at;
      if (!totals.last_report || r.created_at > totals.last_report) totals.last_report = r.created_at;

      const day = r.created_at.slice(0, 10);
      if (!daily[day]) daily[day] = { day, ore: 0, hydrogen: 0, silicates: 0, raids: 0, ships_destroyed: 0 };
      daily[day].ore += r.ore || 0;
      daily[day].hydrogen += r.hydrogen || 0;
      daily[day].silicates += r.silicates || 0;
      addExtraRes(daily[day], r);
      daily[day].raids += 1;
      daily[day].ships_destroyed += r.ships_lost || 0;

      const o = r.outcome || 'unknown';
      if (!outcomes[o]) outcomes[o] = { outcome: o, count: 0, ore: 0, hydrogen: 0, silicates: 0 };
      outcomes[o].count += 1;
      outcomes[o].ore += r.ore || 0;
      outcomes[o].hydrogen += r.hydrogen || 0;
      outcomes[o].silicates += r.silicates || 0;

      debris.ore += r.debris_ore || 0;
      debris.alloys += r.debris_alloys || 0;
      debris.silicates += r.debris_silicates || 0;

      costFromDetail(r, ships, lost);
    }
    out.pirate_totals = totals;
    out.pirate_daily = Object.values(daily).sort((a, b) => a.day.localeCompare(b.day));
    out.pirate_outcomes = Object.values(outcomes).sort((a, b) => b.count - a.count);
    out.pirate_resources_lost = lost;
    out.pirate_debris_total = debris;
  }

  // Mining (alloys/rare/stolen breakdown and loss valuation are not rebuildable)
  {
    const totals = {
      ore: 0, silicates: 0, hydrogen: 0, alloys: 0, rare: {},
      deliveries: 0, cycles: 0, drill_breakdowns: 0, maintenance_alloys: 0, ships_lost: 0,
      stolen: { ore: 0, silicates: 0, hydrogen: 0, alloys: 0, rare: {} },
    };
    const daily = {};
    for (const r of miningRecords) {
      // Match live processing: only 'delivery' records are deliveries. Older
      // records predate report_type; treat those as deliveries (default).
      const isDelivery = (r.report_type || 'delivery') === 'delivery';
      totals.maintenance_alloys += r.maintenance_alloys || 0;
      totals.ships_lost += r.ships_lost || 0;
      totals.stolen.ore += r.stolen_total || 0; // breakdown unknown — lump into ore
      if (isDelivery) {
        totals.ore += r.ore || 0;
        totals.silicates += r.silicates || 0;
        totals.hydrogen += r.hydrogen || 0;
        totals.deliveries += 1;
        totals.cycles += r.cycles || 0;
        totals.drill_breakdowns += r.drill_breakdowns || 0;
        addExtraRes(totals, r);
      }

      const day = r.created_at.slice(0, 10);
      if (!daily[day]) daily[day] = { day, ore: 0, silicates: 0, hydrogen: 0, deliveries: 0, ships_lost: 0 };
      daily[day].ships_lost += r.ships_lost || 0;
      if (isDelivery) {
        daily[day].ore += r.ore || 0;
        daily[day].silicates += r.silicates || 0;
        daily[day].hydrogen += r.hydrogen || 0;
        addExtraRes(daily[day], r);
        daily[day].deliveries += 1;
      }
    }
    out.mining_totals = totals;
    out.mining_daily = Object.values(daily).sort((a, b) => a.day.localeCompare(b.day));
    out.mining_resources_lost = emptyLost();   // not rebuildable — records lack ship detail
  }

  // Expeditions (full loot map per record — fully rebuildable)
  {
    const emptyTotals = () => ({ ore: 0, silicates: 0, hydrogen: 0, alloys: 0, rare: {}, missions: 0, ships_lost: 0, fuel: 0 });
    const totals = emptyTotals();
    const expTotals = emptyTotals();
    const whTotals = emptyTotals();
    const expLost = emptyLost();
    const whLost = emptyLost();
    const daily = {};
    for (const r of expRecords) {
      const kindTotals = r.kind === 'wormhole' ? whTotals : expTotals;
      addResources(totals, r.loot || {});
      addResources(kindTotals, r.loot || {});
      addLossCost(r.ships_destroyed_raw, ships, (r.kind === 'wormhole' ? whLost : expLost).destroyed, 1);
      totals.missions += 1;
      totals.ships_lost += r.ships_lost || 0;
      kindTotals.missions += 1;
      kindTotals.ships_lost += r.ships_lost || 0;

      const day = r.created_at.slice(0, 10);
      if (!daily[day]) daily[day] = { day, ore: 0, silicates: 0, hydrogen: 0, missions: 0, ships_lost: 0 };
      daily[day].ore += r.loot?.ore || 0;
      daily[day].silicates += r.loot?.silicates || 0;
      daily[day].hydrogen += r.loot?.hydrogen || 0;
      daily[day].missions += 1;
      daily[day].ships_lost += r.ships_lost || 0;
    }
    out.exp_totals = totals;
    out.expedition_totals = expTotals;
    out.wormhole_totals = whTotals;
    out.expedition_resources_lost = expLost;
    out.wormhole_resources_lost = whLost;
    out.exp_daily = Object.values(daily).sort((a, b) => a.day.localeCompare(b.day));
  }

  // Xeno ruins surveys (full loot map per record — fully rebuildable)
  {
    const totals = { ore: 0, silicates: 0, hydrogen: 0, alloys: 0, rare: {}, missions: 0, ships_lost: 0 };
    const lost = emptyLost();
    const daily = {};
    for (const r of xenoRecords) {
      addResources(totals, r.loot || {});
      addLossCost(r.ships_destroyed_raw, ships, lost.destroyed, 1);
      totals.missions += 1;
      totals.ships_lost += r.ships_lost || 0;

      const day = r.created_at.slice(0, 10);
      if (!daily[day]) daily[day] = { day, ore: 0, silicates: 0, hydrogen: 0, missions: 0, ships_lost: 0 };
      daily[day].ore += r.loot?.ore || 0;
      daily[day].silicates += r.loot?.silicates || 0;
      daily[day].hydrogen += r.loot?.hydrogen || 0;
      daily[day].missions += 1;
      daily[day].ships_lost += r.ships_lost || 0;
    }
    out.xeno_totals = totals;
    out.xeno_resources_lost = lost;
    out.xeno_daily = Object.values(daily).sort((a, b) => a.day.localeCompare(b.day));
  }

  await nsSet(out);
  await nsRemove(['stats_drift']);
  console.log('[NexusAccounting] Aggregates rebuilt from stored records.');
}

// ── Backups ─────────────────────────────────────────────────────────────────
// Full storage snapshots written to Downloads/NexusAccounting/: weekly while
// scraping runs, and before every destructive operation (reset, import,
// schema-fallback wipe). Same format as the manual dashboard export.

const BACKUP_INTERVAL_MS = 7 * 24 * 3600 * 1000;

async function backupToDownloads(reason) {
  const data = withoutSecrets(await browser.storage.local.get(null));
  if (data.records_cap === Infinity) data.records_cap = 0;
  const payload = {
    nexus_accounting_backup: 1,
    exported_at: new Date().toISOString(),
    reason,
    data,
  };
  // MV3 service workers have no URL.createObjectURL, so download from a data
  // URL instead of a blob URL.
  const url = 'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(payload));
  await browser.downloads.download({
    url,
    filename: `NexusAccounting/nexus-accounting-${reason}-${new Date().toISOString().slice(0, 10)}.json`,
    conflictAction: 'uniquify',
    saveAs: false,
  });
  await browser.storage.local.set({ last_backup: new Date().toISOString() });
  console.log(`[NexusAccounting] Backup written (${reason}).`);
}

async function maybeAutoBackup() {
  const { last_backup } = await browser.storage.local.get('last_backup');
  if (last_backup && Date.now() - new Date(last_backup).getTime() < BACKUP_INTERVAL_MS) return;
  try {
    await backupToDownloads('auto');
  } catch (err) {
    console.warn('[NexusAccounting] Auto-backup failed:', err);
  }
}

// ── Drift detection ─────────────────────────────────────────────────────────
// Recompute archive-derived sums and compare with the stored totals. Only
// fields that are fully reconstructible from archives are compared, so a
// legitimate rebuild never reports drift.

async function checkDrift() {
  const s = await nsGet([
    'totals', 'pirate_totals', 'mining_totals', 'exp_totals',
  ]);
  const surveyArchive = await loadArchive('survey');
  const pirateArchive = await loadArchive('pirate');
  const miningArchive = await loadArchive('mining');
  const expArchive = await loadArchive('exp');

  const sum = (arr, field) => (arr || []).reduce((t, r) => t + (r[field] || 0), 0);
  const problems = [];

  if (s.totals && surveyArchive.length) {
    for (const f of ['ore', 'hydrogen', 'silicates', 'ships_lost']) {
      if (sum(surveyArchive, f) !== (s.totals[f] || 0)) problems.push(`surveys.${f}`);
    }
    if (surveyArchive.length !== (s.totals.missions || 0)) problems.push('surveys.missions');
  }
  if (s.pirate_totals && pirateArchive.length) {
    for (const f of ['ore', 'hydrogen', 'silicates']) {
      if (sum(pirateArchive, f) !== (s.pirate_totals[f] || 0)) problems.push(`pirates.${f}`);
    }
    if (pirateArchive.length !== (s.pirate_totals.raids || 0)) problems.push('pirates.raids');
  }
  if (s.mining_totals && miningArchive.length) {
    // Totals count 'delivery' reports only (pirate_raid records are kept for the
    // battles tab), so compare against delivery records — not the whole archive.
    const miningDeliv = miningArchive.filter(r => (r.report_type || 'delivery') === 'delivery');
    for (const f of ['ore', 'silicates', 'hydrogen']) {
      if (sum(miningDeliv, f) !== (s.mining_totals[f] || 0)) problems.push(`mining.${f}`);
    }
    if (miningDeliv.length !== (s.mining_totals.deliveries || 0)) problems.push('mining.deliveries');
  }
  if (s.exp_totals && expArchive.length) {
    if (expArchive.length !== (s.exp_totals.missions || 0)) problems.push('expeditions.missions');
  }

  if (problems.length) {
    await nsSet({
      stats_drift: { detected_at: new Date().toISOString(), fields: problems },
    });
    console.warn('[NexusAccounting] Stats drift detected:', problems.join(', '));
  } else {
    await nsRemove(['stats_drift']);
  }
}

// ── Schema migrations ───────────────────────────────────────────────────────
// When a stored data shape changes, bump SCHEMA_VERSION and add a migration
// keyed by the NEW version that transforms existing data in place. Purely
// additive changes (new keys with defaults) need no bump at all. Since report
// archives exist, a record-shape migration is usually just "transform the
// archives, then rebuildAggregates()". Data is only wiped as a last resort,
// when a migration step is missing — and the user's records cap survives even
// that.

const MIGRATIONS = {
  // v4: archives moved from one big array per type to monthly shards.
  4: async () => {
    const legacyKeys = {
      survey: ['survey_archive', 'recent_reports'],
      pirate: ['pirate_archive', 'pirate_recent_reports'],
      mining: ['mining_archive', 'mining_recent_reports'],
      exp: ['exp_archive', 'exp_recent_reports'],
    };
    for (const [type, [legacy, fallback]] of Object.entries(legacyKeys)) {
      const s = await browser.storage.local.get([legacy, fallback]);
      await appendToArchive(type, s[legacy] || s[fallback] || []);
      await browser.storage.local.remove(legacy);
    }
  },
  // v5: the wormhole/expedition parser was broken (loot lives in `totalLoot`,
  // not `loot`), so stored runs have empty loot and block re-ingest via
  // seen_ids. Drop the expedition data so it re-ingests with the fixed parser.
  5: async () => {
    const idx = await getArchiveIndex();
    const shardKeys = (idx.exp?.months || []).map(m => `exp_archive_${m}`);
    await browser.storage.local.remove([
      ...shardKeys, 'exp_seen_ids', 'exp_totals', 'exp_daily', 'exp_recent_reports',
    ]);
    if (idx.exp) {
      idx.exp = { months: [], count: 0 };
      await browser.storage.local.set({ archive_index: idx });
    }
  },
  // v6: resources_lost split into { destroyed, repair }. Rebuild recomputes the
  // new shape from the archives (mining loss stays empty — records lack detail).
  6: async () => {
    await rebuildAggregates();
  },
  // v7: fuel is now counted per launched mission into fuel_log. Clear the log
  // (early entries mis-tagged "investigate" survey fleets as "other") plus the
  // stale coords caches; system_coords_by_id/_by_name get re-populated by
  // getSystemZones() on the next galaxy map refresh, the rest rebuild from new launches.
  7: async () => {
    await browser.storage.local.remove([
      'fuel_log', 'fuel_counted_ids', 'mission_origins',
      'system_coords_by_id', 'system_coords_by_name', 'camp_coords',
      'home_system_id', 'owned_system_ids',
    ]);
  },
  // v8: PvP battle records added; early ones were list-only (no fleets/rounds/
  // debris/defenses). Clear them so they re-ingest from the detail endpoint.
  8: async () => {
    await browser.storage.local.remove(['pvp_seen_ids', 'pvp_recent_reports']);
  },
  // v9: exp_resources_lost (combined expedition+wormhole ship-loss cost) split
  // into expedition_resources_lost/wormhole_resources_lost, per-kind — real
  // expedition events (pirate_ambush, fleet_lost) destroy ships too, not just
  // wormhole encounters. Rebuild recomputes both from the archives.
  9: async () => {
    await browser.storage.local.remove('exp_resources_lost');
    await rebuildAggregates();
  },
  // v10: expedition_totals/wormhole_totals (per-kind gain totals, for the
  // Global tab's source-share split) added alongside the combined exp_totals.
  // Rebuild backfills them for reports already marked seen.
  10: async () => {
    await rebuildAggregates();
  },
  // v11: multi-universe support — scraped report/aggregate/dedup/archive data
  // (the SCOPED_KEYS list, shared with the dashboard side) is now namespaced
  // under `${universe}__` prefixed keys instead of flat keys, so a session in
  // a second universe (e.g. `nf`) doesn't mix its data into the same storage
  // as `s0`. Every universe that existed before this change was `s0`, so copy
  // every existing flat in-scope key (plus the dynamic per-month archive shard
  // keys, e.g. `survey_archive_2026-06`) to its `s0__`-prefixed counterpart.
  // Deliberately does NOT delete the old flat keys — a migration bug leaving
  // harmless unused leftovers is a much smaller risk than one that deletes
  // data. Idempotent: safe to run again (just re-copies the same values).
  11: async () => {
    const all = await browser.storage.local.get(null);
    const patch = {};
    for (const k of SCOPED_KEYS) {
      if (k in all) patch[`s0__${k}`] = all[k];
    }
    const archiveShardRe = new RegExp(`^(${ARCHIVE_TYPES.join('|')})_archive_\\d{4}-\\d{2}$`);
    for (const k of Object.keys(all)) {
      if (archiveShardRe.test(k)) patch[`s0__${k}`] = all[k];
    }
    if (Object.keys(patch).length) await browser.storage.local.set(patch);
  },
  // v12: SCOPED_KEYS grew after v11 shipped (zone/coords caches, spy_reports/
  // camp_scout_reports, fuel_log/fuel_counted_ids) — installs that already
  // crossed v11 never got those newly-scoped keys copied to their s0__ prefix,
  // since ensureSchema() only runs a version's migration once. Backfill any
  // SCOPED_KEYS key still missing its s0__ counterpart, same copy v11 did.
  // Unlike v11, only fills gaps (skips keys that already have an s0__ value)
  // so it doesn't clobber real per-universe data written since v11 ran.
  12: async () => {
    const all = await browser.storage.local.get(null);
    const patch = {};
    for (const k of SCOPED_KEYS) {
      if (k in all && !(`s0__${k}` in all)) patch[`s0__${k}`] = all[k];
    }
    if (Object.keys(patch).length) await browser.storage.local.set(patch);
  },
  // v13: per-universe scraping (a cycle now walks every logged-in universe)
  // forced planet_id, ships and the research keys into SCOPED_KEYS — with the
  // loop writing them once per universe, a global copy would just be whichever
  // universe ran last. Same gap-fill copy as v12.
  13: async () => {
    const all = await browser.storage.local.get(null);
    const patch = {};
    for (const k of SCOPED_KEYS) {
      if (k in all && !(`s0__${k}` in all)) patch[`s0__${k}`] = all[k];
    }
    if (Object.keys(patch).length) await browser.storage.local.set(patch);
  },
};

async function ensureSchema() {
  const { schema_version } = await browser.storage.local.get('schema_version');
  const from = schema_version ?? 0;
  if (from >= SCHEMA_VERSION) return;

  for (let v = from + 1; v <= SCHEMA_VERSION; v++) {
    if (MIGRATIONS[v]) {
      console.log(`[NexusAccounting] Migrating storage to schema ${v}.`);
      await MIGRATIONS[v]();
    } else if (from !== 0) {
      // No migration path from this version — snapshot, then wipe and re-scrape.
      console.log(`[NexusAccounting] No migration to schema ${v}, resetting storage.`);
      try {
        await backupToDownloads('pre-schema-wipe');
      } catch (err) {
        console.warn('[NexusAccounting] Pre-wipe backup failed:', err);
      }
      const { records_cap } = await browser.storage.local.get('records_cap');
      await browser.storage.local.clear();
      if (records_cap !== undefined) await browser.storage.local.set({ records_cap });
      break;
    }
  }
  await browser.storage.local.set({ schema_version: SCHEMA_VERSION });
}

// ── Full scrape (15-min alarm fallback + manual button) ────────────────────

async function scrape() {
  await getUniverses();   // refresh the catalog before collectTokens() reads it
  const sessions = await getTokens();
  if (!sessions.length) {
    console.warn('[NexusAccounting] No token — log in to the game first.');
    await nsSet({ last_error: 'Not logged in to Nexus Legacy.' });
    return;
  }

  await ensureSchema();
  // One pass per universe, sequentially — parallel passes would race on
  // currentUniverse, which every nsGet/nsSet below resolves at call time.
  for (const { token, universeKey } of sessions) {
    await scrapeUniverse(token, universeKey);
  }
  await maybeAutoBackup();
}

// One universe's pass. Primary entry point for the whole namespacing scheme:
// this sets currentUniverse for the pass (all processor/storage calls below
// run inside its enqueue()'d chain).
async function scrapeUniverse(token, universeKey) {
  currentUniverse = universeKey;
  try {
    const planetId = await getHomePlanetId(token, universeKey);
    const [shipyardData, reportData, pirateData, spyData, campScoutData,
           miningData, patrolData, expeditionData, wormholeData, xenoMessagesData, systemDebrisData, missionsData, researchData, pvpData, zones] = await Promise.all([
      apiFetch(`/api/planets/${planetId}/shipyard`, token).catch(() => null),   // 403s while ships are on patrol — fall back to cached catalog
      apiFetch(REPORTS_PATH, token),
      apiFetch(PIRATES_PATH, token),
      apiFetch(SPY_PATH, token),
      apiFetch(CAMP_SCOUT_PATH, token),
      apiFetch(MINING_PATH, token).catch(() => ({ reports: [] })),
      apiFetch(PATROL_PATH, token).catch(() => ({ reports: [] })),
      apiFetch(EXPEDITION_PATH, token).catch(() => ({ reports: [] })),
      apiFetch(WORMHOLE_PATH, token).catch(() => ({ runs: [] })),
      apiFetch(`${XENO_MESSAGES_PATH}?page=1`, token).catch(() => ({ notifications: [] })),
      apiFetch(SYSTEM_DEBRIS_PATH, token).catch(() => null),   // null → keep the last-known fields
      apiFetch(MISSIONS_PATH, token).catch(() => ({ missions: [] })),
      apiFetch(RESEARCH_PATH, token).catch(() => ({ research: [] })),
      apiFetch(PVP_PATH, token).catch(() => ({ reports: [] })),
      getSystemZones(token, universeKey),
    ]);

    const [campZones, wormholeZones] = await Promise.all([
      getCampZones(token, zones, universeKey),
      getWormholeZones(token, zones, universeKey),
    ]);
    const { wormhole_classes: wormholeClasses, system_zone_by_id: zoneById } =
      await nsGet(['wormhole_classes', 'system_zone_by_id'], universeKey);

    await enqueue(async () => {
      // Shipyard can 403 (e.g. ships on patrol) — reuse the last-known catalog so
      // the rest of the scrape still runs. Ship defs rarely change.
      let ships;
      if (shipyardData) {
        ships = buildShipCatalog(shipyardData, jwtRace(token), currentUniverse);
        await nsSet({ ships });
      } else {
        ships = (await nsGet(['ships'])).ships || {};
      }
      await backfillZones(zones, campZones, wormholeZones);
      await processMissions(missionsData.missions || [], zoneById || {}, ships);   // first: fills mission_zones for the report processors
      const nSurveys = await processSurveyReports(reportData.reports || [], ships, zones);
      const nPirates = await processPirateReports(pirateData.reports || [], ships, campZones);
      const nMining = await processMiningReports(miningData.reports || [], ships, zones);
      await processPatrolReports(patrolData.reports || []);
      await processExpeditionReports(expeditionData.reports || [], wormholeData.runs || [], ships, zones, wormholeZones, wormholeClasses || {});
      await processXenoReports(xenoMessagesData.notifications || []);
      if (systemDebrisData) await processSystemDebris(systemDebrisData.debris || [], zones);
      await nsSet({
        research: researchData.research || [],
        research_speed_mult: researchData.researchSpeedMult || 1,
        active_research: researchData.activeResearches || (researchData.activeResearch ? [researchData.activeResearch] : []),
      });
      await processSpyReports(spyData.reports || []);
      await processCampScoutReports(campScoutData.reports || []);
      await processPvpReports(pvpData.reports || [], token);
      await checkDrift();
      console.log(`[NexusAccounting] [${universeKey}] Scraped ${nSurveys} surveys, ${nPirates} pirate, ${nMining} mining reports.`);
    }, universeKey);
  } catch (err) {
    console.error(`[NexusAccounting] Scrape failed (${universeKey}):`, err);
    // Cached planet may be gone (recolonized) — rediscover on next scrape.
    if (err.message.includes('→ 404')) await nsRemove(['planet_id'], universeKey);
    await nsSet({ last_error: err.message });
  }
}

// ── Realtime intercept (observe + re-fetch) ────────────────────────────────
// MV3 has no response-body reading (Chrome dropped blocking webRequest;
// Firefox's StreamFilter is MV2-only), so we OBSERVE when the game itself
// calls a report endpoint and then re-fetch that same endpoint to pick up the
// new data. Works identically on Chrome and Firefox; costs one extra request
// per change. Still near-realtime — the dashboard updates seconds after you
// open a report in game.

// Wildcarded across all universe hosts rather than gameUrlFor(currentUniverse)
// — this listener is registered once at module load, but currentUniverse can
// change later in the service worker's lifetime (a different game session).
// refetchEndpoint()/getToken() below resolve which universe actually owns the
// observed request's session at re-fetch time.
const WATCHED_URLS = [
  'https://*.nexuslegacy.space/api/fleet/survey-reports*',
  'https://*.nexuslegacy.space/api/fleet/pirate-reports*',
  'https://*.nexuslegacy.space/api/fleet/reports*',   // PvP combat reports
  'https://*.nexuslegacy.space/api/fleet/spy-reports*',
  'https://*.nexuslegacy.space/api/fleet/camp-scout-reports*',
  'https://*.nexuslegacy.space/api/fleet/mining-reports*',
  'https://*.nexuslegacy.space/api/fleet/patrol-reports*',
  'https://*.nexuslegacy.space/api/fleet/expedition-reports*',
  'https://*.nexuslegacy.space/api/fleet/wormhole-runs*',
  'https://*.nexuslegacy.space/api/messages/system*',
  'https://*.nexuslegacy.space/api/fleet/system-debris*',
  'https://*.nexuslegacy.space/api/fleet/missions*',
  'https://*.nexuslegacy.space/api/research*',
  'https://*.nexuslegacy.space/api/planets/*/shipyard*',
];

// Best-effort debounce so a burst of game calls to the same endpoint triggers
// one re-fetch. Module scope resets if the service worker sleeps, which only
// risks an extra (deduped) re-fetch — harmless.
const refetchPending = new Set();

browser.webRequest.onCompleted.addListener(
  details => {
    if (details.tabId === -1) return;                       // our own re-fetches
    if (details.statusCode < 200 || details.statusCode >= 300) return;
    const { pathname: path, hostname } = new URL(details.url);
    const key = `${hostname}${path}`;
    if (refetchPending.has(key)) return;
    refetchPending.add(key);
    setTimeout(() => refetchPending.delete(key), 3000);
    refetchEndpoint(path, hostUniverse(hostname));
  },
  { urls: WATCHED_URLS }
);

// `universe` is the host the game itself called, so an open tab in one
// universe never re-fetches with another universe's session.
async function refetchEndpoint(path, universe) {
  const sessions = await getTokens();
  const session = sessions.find(s => s.universeKey === universe) || sessions[0];
  if (!session) return;
  const { token, universeKey } = session;
  let json;
  try {
    json = await apiFetch(path, token);   // host comes from the token's own claim
  } catch {
    return;
  }
  routeIntercepted(gameUrlFor(universeKey) + path, json, token, universeKey);
}

function routeIntercepted(url, json, token, universeKey) {
  enqueue(async () => {
    if (url.includes('/shipyard')) {
      await nsSet({ ships: buildShipCatalog(json, jwtRace(token), universeKey) });
      return;
    }
    if (url.includes('/spy-reports')) {
      await processSpyReports(json.reports || []);
      return;
    }
    if (url.includes('/camp-scout-reports')) {
      await processCampScoutReports(json.reports || []);
      return;
    }
    if (url.includes('/messages/system')) {
      await processXenoReports(json.notifications || []);
      return;
    }
    if (url.includes('/api/fleet/reports')) {   // PvP (distinct from *-reports)
      await processPvpReports(json.reports || [], token);
      return;
    }
    if (url.includes('/system-debris')) {
      const { system_zones } = await nsGet(['system_zones']);
      await processSystemDebris(json.debris || [], system_zones || {});
      return;
    }
    if (url.includes('/missions')) {
      const { system_zone_by_id } = await nsGet(['system_zone_by_id']);
      const { ships } = await nsGet(['ships']);
      await processMissions(json.missions || [], system_zone_by_id || {}, ships || {});
      return;
    }
    if (url.includes('/api/research')) {
      await nsSet({
        research: json.research || [],
        research_speed_mult: json.researchSpeedMult || 1,
        active_research: json.activeResearches || (json.activeResearch ? [json.activeResearch] : []),
      });
      return;
    }
    const { ships } = await nsGet(['ships']);
    const { system_zones, camp_zones, wormhole_zones, wormhole_classes } =
      await nsGet(['system_zones', 'camp_zones', 'wormhole_zones', 'wormhole_classes']);
    if (!ships) return; // no catalog yet — the next full scrape bootstraps it
    const zones = system_zones || {};
    const wz = wormhole_zones || {};
    const wc = wormhole_classes || {};
    let n = 0;
    if (url.includes('/survey-reports')) n = await processSurveyReports(json.reports || [], ships, zones);
    else if (url.includes('/pirate-reports')) n = await processPirateReports(json.reports || [], ships, camp_zones || {});
    else if (url.includes('/mining-reports')) n = await processMiningReports(json.reports || [], ships, zones);
    else if (url.includes('/patrol-reports')) n = await processPatrolReports(json.reports || []);
    else if (url.includes('/expedition-reports')) n = await processExpeditionReports(json.reports || [], [], ships, zones, wz, wc);
    else if (url.includes('/wormhole-runs')) n = await processExpeditionReports([], json.runs || [], ships, zones, wz, wc);
    if (n) console.log(`[NexusAccounting] Realtime: ${n} new reports from ${url}`);
  }, universeKey);
}

// Test-only: lets tests exercise nsGet/nsSet/migration under a non-default
// universe without needing a real cookie/token exchange.
function setCurrentUniverse(u) { currentUniverse = u; }
function getCurrentUniverse() { return currentUniverse; }

// Exposed for the node test harness (tests/processors.test.js). The service
// worker itself drives everything through the listeners registered above.
export {
  processSurveyReports, processPirateReports, processMiningReports, processPatrolReports,
  processPvpReports,
  processExpeditionReports, processSystemDebris, rebuildAggregates,
  checkDrift, ensureSchema, appendToArchive, loadArchive,
  systemFromLocation, resolveZone, backfillZones, processMissions,
  fieldMatches, purgeOldData, freshestToken, resolveRecordsCap, mergeSpyReports, selectReportsToShare, WEBHOOK_RE,
  formatIntelIndex, parseIntelIndex, INTEL_INDEX_MAX, acceptSharedIntel, sharedIntelReject, discordFetch,
  nsGet, nsSet, nsRemove, enqueue, gameUrlFor, sendStationTransfer, stationTransferBody, setCurrentUniverse, getCurrentUniverse, hostUniverse, getToken, getTokens,
  processSpyReports, processCampScoutReports,
  setLiveSearch, stopLiveSearch, liveSearchUniverses, updateRateLimit, rateLimitGate,
};
