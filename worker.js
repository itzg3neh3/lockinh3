// Lock in H3 — Cloudflare Worker
// Serves the site's pages (bundled from the repo's HTML/JS/media, see
// scripts/build-assets.mjs) and its API, all on lockinh3.com.
import SITE_FILES from './assets.gen.js';

const SITE_ORIGIN = 'https://lockinh3.com';
const ALLOWED_ORIGIN = SITE_ORIGIN;
// The old GitHub Pages copy forwards visitors to lockinh3.com, but a tab left open
// there can still call the API, so it stays allowed.
const ALLOWED_ORIGINS = new Set([SITE_ORIGIN, 'https://www.lockinh3.com', 'https://itzg3neh3.github.io']);
const OLD_REPORT_BASE = 'https://itzg3neh3.github.io/lockinh3/';
const REPORT_BASE = `${SITE_ORIGIN}/`;
const MAX_SNAPSHOTS = 10;

// History entries saved before the move point at the GitHub Pages copy; show them
// with lockinh3.com links instead (the stored data is left as-is).
function withCurrentReportUrls(raw) {
  return raw && raw.includes(OLD_REPORT_BASE) ? raw.split(OLD_REPORT_BASE).join(REPORT_BASE) : raw;
}

const FILE_TYPES = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8',
  png: 'image/png', mp4: 'video/mp4',
};

// Browser caching: pages are re-checked on every visit (a tiny 304 reply when
// unchanged, so updates show up straight away); scripts and images are reused for
// 10 minutes like GitHub Pages did; the video for a day.
const CACHE_RULES = { html: 'public, max-age=0, must-revalidate', js: 'public, max-age=600', png: 'public, max-age=600', mp4: 'public, max-age=86400' };
const fileBytes = new Map();
function siteFileBytes(path, file) {
  let bytes = fileBytes.get(path);
  if (!bytes) {
    bytes = file.text !== undefined ? new TextEncoder().encode(file.text) : Uint8Array.from(atob(file.base64), c => c.charCodeAt(0));
    fileBytes.set(path, bytes);
  }
  return bytes;
}

function serveSiteFile(request, path) {
  const file = SITE_FILES[path];
  const ext = path.split('.').pop();
  const headers = new Headers({
    'Content-Type': FILE_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': CACHE_RULES[ext] || 'public, max-age=600',
    'ETag': file.etag,
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
  });
  const inm = request.headers.get('If-None-Match');
  if (inm && inm.split(',').some(t => t.trim().replace(/^W\//, '') === file.etag)) {
    return new Response(null, { status: 304, headers });
  }
  const body = siteFileBytes(path, file);
  // Video playback (Safari especially) needs byte-range support.
  const range = request.headers.get('Range');
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
  if (m && (m[1] || m[2])) {
    let start = m[1] ? +m[1] : body.length - +m[2];
    let end = m[1] && m[2] ? +m[2] : body.length - 1;
    end = Math.min(end, body.length - 1);
    if (start < 0) start = 0;
    if (start > end) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${body.length}` } });
    headers.set('Content-Range', `bytes ${start}-${end}/${body.length}`);
    return new Response(request.method === 'HEAD' ? null : body.slice(start, end + 1), { status: 206, headers });
  }
  return new Response(request.method === 'HEAD' ? null : body, { status: 200, headers });
}

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': origin || ALLOWED_ORIGIN,
    'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Token, X-App-Token',
    'Access-Control-Max-Age': '86400',
  };
}

function jsonResponse(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors(origin) },
  });
}

// Cloudflare KV's list() returns at most 1000 keys per call, with a cursor for
// continuation. Every place in this worker that lists 'history:' keys needs every
// entry, not just the first 1000 — otherwise, once total history entries pass that
// threshold, the most recent series (which sort last, since keys are timestamp-based)
// silently stop showing up anywhere. This loops until Cloudflare reports the list complete.
async function listAllKeys(env, prefix) {
  let allKeys = [];
  let cursor;
  do {
    const result = await env.REPORTS.list({ prefix, cursor });
    allKeys = allKeys.concat(result.keys);
    cursor = result.list_complete ? undefined : result.cursor;
  } while (cursor);
  return allKeys;
}

// ── History storage ─────────────────────────────────────────────────────
// Each 'history:' key stores the full entry as its value (unchanged) AND a copy
// in the key's KV metadata. KV's list() returns metadata alongside the keys, so
// pages that need every History entry get them all from a single list call
// instead of one read per series. Without this, every History / Player /
// Head-to-Head load cost one KV read per saved series, which was burning through
// the free plan's 100k reads/day. Metadata is capped at 1024 bytes by Cloudflare;
// an entry too large for that is stored without it and simply read the old way.
// Always save History entries with putHistory() so the copy stays in sync.
const HISTORY_TTL = 60 * 60 * 24 * 365 * 2;

function historyMetadata(entry) {
  const meta = { entry };
  const bytes = new TextEncoder().encode(JSON.stringify(meta)).length;
  return bytes <= 1024 ? meta : null;
}

async function putHistory(env, key, entry, options = { expirationTtl: HISTORY_TTL }) {
  const opts = { ...options };
  const meta = historyMetadata(entry);
  if (meta) opts.metadata = meta;
  await env.REPORTS.put(key, JSON.stringify(entry), opts);
}

// Returns every History key plus its raw JSON value, in list order — the same
// shape the old "list, then get each key" code produced. Entries saved before
// metadata existed are read individually once, then quietly re-saved with
// metadata (same value, same expiry) so later loads don't need to read them.
async function loadHistory(env, ctx) {
  const list = await listAllKeys(env, 'history:');
  const raws = await Promise.all(list.map(async k => {
    if (k.metadata && k.metadata.entry) return withCurrentReportUrls(JSON.stringify(k.metadata.entry));
    const raw = await env.REPORTS.get(k.name);
    if (raw && ctx) ctx.waitUntil(addHistoryMetadata(env, k, raw));
    return withCurrentReportUrls(raw);
  }));
  return { list, raws };
}

async function addHistoryMetadata(env, k, raw) {
  try {
    const meta = historyMetadata(JSON.parse(raw));
    if (!meta) return;
    const opts = { metadata: meta };
    if (k.expiration) {
      if (k.expiration < Date.now() / 1000 + 120) return; // about to expire anyway
      opts.expiration = k.expiration;
    }
    await env.REPORTS.put(k.name, raw, opts);
  } catch (e) { /* non-fatal: the entry still reads fine without metadata */ }
}

// After two tags are merged on a leaderboard, the old tag must also be relabelled in
// History and in the saved game reports, because streaks, Ride or Die / Nemesis, H2H and
// player-page records are all read from History by name. This ONLY rewrites names — it
// never touches leaderboard totals, so nothing can be double counted. Entries where the
// target name is already present (the same person listed twice) are skipped and counted.
async function relabelPlayerInHistory(env, ctx, mode, oldName, newName) {
  const oldKey = normalizeName(oldName), newKey = normalizeName(newName);
  const out = { historyEntriesRenamed: 0, reportsUpdated: 0, reportsNotFound: 0, reportsBadData: 0, skippedConflicts: 0 };
  if (!oldKey || !newKey || oldKey === newKey) return out;
  const { list, raws } = await loadHistory(env, ctx);
  for (let idx = 0; idx < list.length; idx++) {
    const raw = raws[idx];
    if (!raw) continue;
    let entry;
    try { entry = JSON.parse(raw); } catch (e) { continue; }
    if ((entry.mode || '4v4') !== mode) continue;
    const names = [...(entry.squad1 || []), ...(entry.squad2 || [])];
    if (!names.some(n => normalizeName(n) === oldKey)) continue;
    if (names.some(n => normalizeName(n) === newKey)) { out.skippedConflicts++; continue; }
    entry.squad1 = (entry.squad1 || []).map(n => normalizeName(n) === oldKey ? newName : n);
    entry.squad2 = (entry.squad2 || []).map(n => normalizeName(n) === oldKey ? newName : n);
    await putHistory(env, list[idx].name, entry);
    out.historyEntriesRenamed++;
    const reportRaw = entry.reportId ? await env.REPORTS.get(entry.reportId) : null;
    if (!reportRaw) { out.reportsNotFound++; continue; }
    let games;
    try { games = JSON.parse(reportRaw); } catch (e) { out.reportsBadData++; continue; }
    if (!Array.isArray(games)) { out.reportsBadData++; continue; }
    let changed = false;
    games.forEach(g => ['redTeam', 'blueTeam'].forEach(tk => (g[tk] || []).forEach(p => {
      if (p.name && normalizeName(p.name) === oldKey) { p.name = newName; changed = true; }
    })));
    if (changed) {
      await env.REPORTS.put(entry.reportId, JSON.stringify(games), { expirationTtl: 60 * 60 * 24 * 365 * 2 });
      out.reportsUpdated++;
    }
  }
  return out;
}



// ── Auto-merge rules ("aliases") ─────────────────────────────────────────
// Every time two tags are merged, the old tag is remembered as an alias of the main tag, so in
// future series the old tag is switched to the main tag automatically. Stored under one KV key.
async function loadAliases(env) {
  try { const raw = await env.REPORTS.get('aliases'); return raw ? JSON.parse(raw) : {}; } catch (e) { return {}; }
}
async function saveAliases(env, a) { await env.REPORTS.put('aliases', JSON.stringify(a)); }
function addAliasRule(aliases, fromName, toName) {
  const fk = normalizeName(fromName), tk = normalizeName(toName);
  if (!fk || !tk || fk === tk) return aliases;
  Object.keys(aliases).forEach(k => {
    if (normalizeName(aliases[k].to) === fk) aliases[k].to = toName;   // A->B then B->C: A now points at C
    if (k === tk) delete aliases[k];                                    // never let two rules point at each other
  });
  aliases[fk] = { from: fromName, to: toName };
  return aliases;
}
// Switches any aliased tag to its main tag inside a games array (in place). Returns the changes made.
function applyAliasesToGames(games, aliases) {
  const changes = {};
  if (!aliases || !Object.keys(aliases).length) return changes;
  (games || []).forEach(g => ['redTeam', 'blueTeam'].forEach(tk => (g[tk] || []).forEach(p => {
    if (!p || !p.name) return;
    const a = aliases[normalizeName(p.name)];
    if (a && a.to) { changes[a.from] = a.to; p.name = a.to; }
  })));
  return changes;
}

// Renames one player inside one series: its History entry and its saved report. Name-only.
async function renamePlayerInOneSeries(env, historyKey, oldName, newName) {
  const newClean = String(newName || '').trim();
  if (!historyKey || !oldName || !newClean) throw new Error('historyKey, oldName and newName required');
  if (!String(historyKey).startsWith('history:')) throw new Error('Invalid history key');
  const histRaw = await env.REPORTS.get(historyKey);
  if (!histRaw) throw new Error('History entry not found');
  const entry = JSON.parse(histRaw);
  const oldKey = normalizeName(oldName), newKey = normalizeName(newClean);
  const names = [...(entry.squad1 || []), ...(entry.squad2 || [])];
  if (!names.some(n => normalizeName(n) === oldKey)) throw new Error(`"${oldName}" is not in this series`);
  if (oldKey !== newKey && names.some(n => normalizeName(n) === newKey)) throw new Error(`"${newClean}" is already in this series`);
  entry.squad1 = (entry.squad1 || []).map(n => normalizeName(n) === oldKey ? newClean : n);
  entry.squad2 = (entry.squad2 || []).map(n => normalizeName(n) === oldKey ? newClean : n);
  await putHistory(env, historyKey, entry);
  let reportUpdated = false;
  const reportRaw = entry.reportId ? await env.REPORTS.get(entry.reportId) : null;
  if (reportRaw) {
    try {
      const games = JSON.parse(reportRaw);
      if (Array.isArray(games)) {
        let changed = false;
        games.forEach(g => ['redTeam', 'blueTeam'].forEach(tk => (g[tk] || []).forEach(p => {
          if (p.name && normalizeName(p.name) === oldKey) { p.name = newClean; changed = true; }
        })));
        if (changed) { await env.REPORTS.put(entry.reportId, JSON.stringify(games), { expirationTtl: 60 * 60 * 24 * 365 * 2 }); reportUpdated = true; }
      }
    } catch (e) { /* report unreadable: History was still fixed */ }
  }
  return { reportUpdated };
}

// Finds which series listed under `fromName` really belong to the player who was merged away
// (`toName`): after a merge was undone from a backup, History still says `fromName` in all of
// that player's old series. The restored leaderboard entry for `toName` has their exact totals,
// so we look for the set of series whose per-player stats add up to those totals.
async function findSplitCandidates(env, ctx, mode, fromName, toName) {
  const fromKey = normalizeName(fromName), toKey = normalizeName(toName);
  const lbRaw = await env.REPORTS.get(lbKey(mode));
  const lb = lbRaw ? JSON.parse(lbRaw) : {};
  const target = Object.values(lb).find(p => p && normalizeName(p.displayName || '') === toKey) || lb[toKey] || null;
  const { list, raws } = await loadHistory(env, ctx);
  const cands = [];
  // Series that already carry the real player's own name (e.g. the merge skipped them because both
  // names were in the series): their stats are already accounted for, so subtract them first.
  const already = { n: 0, kills: 0, deaths: 0, assists: 0 };
  for (let i = 0; i < list.length; i++) {
    if (!raws[i]) continue;
    let e; try { e = JSON.parse(raws[i]); } catch (x) { continue; }
    if ((e.mode || '4v4') !== mode) continue;
    const names = [...(e.squad1 || []), ...(e.squad2 || [])];
    if (!e.removedFromLeaderboard && names.some(n => normalizeName(n) === toKey)) {
      const rr0 = e.reportId ? await env.REPORTS.get(e.reportId) : null;
      if (rr0) {
        try {
          let k = 0, d = 0, a = 0, found = false;
          (JSON.parse(rr0) || []).forEach(g => ['redTeam', 'blueTeam'].forEach(tk => (g[tk] || []).forEach(p => {
            if (p.name && normalizeName(p.name) === toKey) { k += p.kills || 0; d += p.deaths || 0; a += p.assists || 0; found = true; }
          })));
          if (found) { already.n++; already.kills += k; already.deaths += d; already.assists += a; }
        } catch (x) { /* unreadable report */ }
      }
    }
    if (!names.some(n => normalizeName(n) === fromKey)) continue;
    const c = { key: list[i].name, playedAt: e.playedAt, squad1: e.squad1 || [], squad2: e.squad2 || [], squad1Wins: e.squad1Wins, squad2Wins: e.squad2Wins, removed: !!e.removedFromLeaderboard, both: names.some(n => normalizeName(n) === toKey), kills: null, deaths: null, assists: null };
    const rr = e.reportId ? await env.REPORTS.get(e.reportId) : null;
    if (rr) {
      try {
        const games = JSON.parse(rr); let k = 0, d = 0, a = 0, found = false;
        (games || []).forEach(g => ['redTeam', 'blueTeam'].forEach(tk => (g[tk] || []).forEach(p => {
          if (p.name && normalizeName(p.name) === fromKey) { k += p.kills || 0; d += p.deaths || 0; a += p.assists || 0; found = true; }
        })));
        if (found) { c.kills = k; c.deaths = d; c.assists = a; }
      } catch (x) { /* unreadable report */ }
    }
    cands.push(c);
  }
  cands.sort((x, y) => String(y.playedAt).localeCompare(String(x.playedAt)));
  const need = target ? { n: target.seriesPlayed - already.n, kills: target.kills - already.kills, deaths: target.deaths - already.deaths, assists: target.assists - already.assists } : null;
  const out = { target: target ? { displayName: target.displayName, seriesPlayed: target.seriesPlayed, kills: target.kills, deaths: target.deaths, assists: target.assists } : null, already, need, candidates: cands, suggested: [], matches: 0 };
  if (!target) return out;
  if (need.n < 1 || need.kills < 0 || need.deaths < 0 || need.assists < 0) return out;
  const pool = cands.filter(c => !c.removed && !c.both && c.kills !== null);
  if (pool.length > 24 || need.n > pool.length) return out;
  // exact subset search: right number of series and exactly matching kills, deaths and assists
  let matches = 0, first = null;
  const pick = [];
  const dfs = (i, n, k, d, a) => {
    if (matches > 50) return;
    if (n === need.n) { if (k === need.kills && d === need.deaths && a === need.assists) { matches++; if (!first) first = pick.slice(); } return; }
    if (i >= pool.length || pool.length - i < need.n - n) return;
    if (k > need.kills || d > need.deaths || a > need.assists) return;
    pick.push(pool[i].key); dfs(i + 1, n + 1, k + pool[i].kills, d + pool[i].deaths, a + pool[i].assists); pick.pop();
    dfs(i + 1, n, k, d, a);
  };
  dfs(0, 0, 0, 0, 0);
  out.matches = matches;
  if (matches === 1) out.suggested = first;
  return out;
}

function randomId(len = 6) {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  let id = '';
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  arr.forEach(b => id += chars[b % chars.length]);
  return id;
}

function normalizeName(name) {
  return (name || '').toLowerCase().replace(/\s+/g, '').replace(/[^a-z0-9]/g, '');
}

async function createFingerprint(games) {
  const parts = games.map(g => {
    const allPlayers = [...(g.redTeam || []), ...(g.blueTeam || [])];
    const playerStr = allPlayers
      .map(p => `${normalizeName(p.name)}:${p.kills||0}:${p.deaths||0}:${p.assists||0}`)
      .sort()
      .join('|');
    return `${g.gameType||''}:${g.winner||''}:${playerStr}`;
  });
  return parts.sort().join('||');
}

async function hashString(str) {
  const encoder = new TextEncoder();
  const data = encoder.encode(str);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
}

async function generateAdminToken(env) {
  return await hashString((env.ADMIN_PASSWORD || '') + ':mcc-admin-session-2026');
}

async function generateAppToken(env) {
  return await hashString((env.APP_PASSWORD || '') + ':mcc-app-session-2026');
}

async function validateAdminToken(request, env) {
  const token = request.headers.get('X-Admin-Token');
  if (!token) return false;
  const expected = await generateAdminToken(env);
  return token === expected;
}

function parseTimeSecs(t) {
  if (t === null || t === undefined || t === 'null' || t === '') return 0;
  const s = String(t).trim();
  if (s.includes(':')) {
    const parts = s.split(':');
    return parseInt(parts[0] || 0) * 60 + parseInt(parts[1] || 0);
  }
  return parseInt(s) || 0;
}

function lbKey(mode) {
  if (mode === '2v2') return 'leaderboard:2v2';
  if (mode === '1v1') return 'leaderboard:1v1';
  return 'leaderboard:alltime';
}

function snapshotPrefix(mode) {
  if (mode === '2v2') return 'snapshot2v2:';
  if (mode === '1v1') return 'snapshot1v1:';
  return 'snapshot:';
}

async function saveSnapshot(leaderboard, env, mode) {
  const timestamp = new Date().toISOString();
  const prefix = snapshotPrefix(mode);
  const snapshotKey = `${prefix}${timestamp}`;
  await env.REPORTS.put(snapshotKey, JSON.stringify({ timestamp, data: leaderboard }), {
    expirationTtl: 60 * 60 * 24 * 365,
  });
  const list = await listAllKeys(env, prefix);
  const keys = list.map(k => k.name).sort();
  if (keys.length > MAX_SNAPSHOTS) {
    const toDelete = keys.slice(0, keys.length - MAX_SNAPSHOTS);
    await Promise.all(toDelete.map(k => env.REPORTS.delete(k)));
  }
}

async function saveHistoryEntry(games, seriesWinner, mode, reportId, playedAt, env) {
  const g1 = games[0];
  const squad1 = (g1.redTeam || []).map(p => p.name).filter(Boolean);
  const squad2 = (g1.blueTeam || []).map(p => p.name).filter(Boolean);

  let s1Wins = 0, s2Wins = 0;
  games.forEach(g => {
    if (g.winner === 'Tie') return; // re-run / tied games give neither squad a win
    const wt = g.winner === 'Red' ? (g.redTeam || []) : (g.blueTeam || []);
    if (wt.length > 0) {
      const firstName = wt[0].name;
      const inSquad1 = squad1.some(n => n && firstName && n.toLowerCase() === firstName.toLowerCase());
      if (inSquad1) s1Wins++; else s2Wins++;
    }
  });

  const timestamp = playedAt || new Date().toISOString();
  const historyKey = `history:${timestamp}:${reportId}`;
  const entry = {
    reportId,
    reportUrl: `${REPORT_BASE}?r=${reportId}`,
    playedAt: timestamp,
    mode: mode || '4v4',
    squad1,
    squad2,
    squad1Wins: s1Wins,
    squad2Wins: s2Wins,
    seriesWinner,
    gamesPlayed: games.length,
    gameTypes: games.map(g => g.gameType || 'Unknown'),
  };

  await putHistory(env, historyKey, entry);

  return entry;
}

// ─────────────────────────────────────────────────────────────────────────
// Award calculation — ported from the same logic used on the report page,
// so History backfill and live series submissions both use one consistent
// source of truth. Only applies to 4v4 and 2v2 (1v1 has no award system).
// ─────────────────────────────────────────────────────────────────────────

function isOddballW(gt) { return !!(gt || '').toLowerCase().match(/oddball|ball/); }
function isCTFW(gt) { const g = (gt || '').toLowerCase(); return !!(g.match(/ctf|flag|5flag/) || (g.includes('30') && !g.includes('ball'))); }
function isKOTHW(gt) { return !!(gt || '').toLowerCase().match(/king|hill|koth/); }

function buildSquadsW(games) {
  if (!games.length) return { squad1: new Set(), squad2: new Set() };
  const g1 = games[0];
  return {
    squad1: new Set((g1.redTeam || []).map(p => p.name).filter(Boolean)),
    squad2: new Set((g1.blueTeam || []).map(p => p.name).filter(Boolean)),
  };
}

function getSquadW(name, squad1, squad2) {
  if (squad1.has(name)) return 1;
  if (squad2.has(name)) return 2;
  for (const n of squad1) { if (n && name && n.toLowerCase() === name.toLowerCase()) return 1; }
  for (const n of squad2) { if (n && name && n.toLowerCase() === name.toLowerCase()) return 2; }
  return 1;
}

function aggregatePlayersW(games, squad1, squad2) {
  const agg = {};
  games.forEach(g => {
    const all = [...(g.redTeam || []).map(p => ({ ...p })), ...(g.blueTeam || []).map(p => ({ ...p }))];
    all.forEach(p => {
      if (!p.name) return;
      const sq = getSquadW(p.name, squad1, squad2);
      if (!agg[p.name]) agg[p.name] = { name: p.name, squad: sq, kills: 0, deaths: 0, assists: 0, ballSecs: 0, flagCaps: 0, hillSecs: 0 };
      const a = agg[p.name];
      a.kills += p.kills || 0;
      a.deaths += p.deaths || 0;
      a.assists += p.assists || 0;
      a.ballSecs += parseTimeSecs(p.ballTime);
      a.flagCaps += p.flagCaps || 0;
      a.hillSecs += parseTimeSecs(p.hillTime);
    });
  });
  return Object.values(agg);
}

// Best (Series MVP) and worst (Top Shitter) via the same weighted formula used
// in index.html: 35% KDA + 20% +/- + 15% K/D + 15% Assists + 15% OBJ (equal-weighted across
// flag caps / hill time / ball time), falling back to 45/35/20 when a series
// has no OBJ games at all (which is always true for 2v2, since it's Slayer-only).
function calcSeriesExtremesW(players) {
  if (!players.length) return { best: null, worst: null };
  const kdas = players.map(p => p.deaths > 0 ? (p.kills + p.assists) / p.deaths : (p.kills + p.assists));
  const pms = players.map(p => p.kills - p.deaths);
  const kds = players.map(p => p.deaths > 0 ? p.kills / p.deaths : p.kills);
  const asts = players.map(p => p.assists);
  const minVal = arr => Math.min(...arr), maxVal = arr => Math.max(...arr);
  const normalize = (v, mn, mx) => mx === mn ? 0.5 : (v - mn) / (mx - mn);
  const kdaMin = minVal(kdas), kdaMax = maxVal(kdas);
  const pmMin = minVal(pms), pmMax = maxVal(pms);
  const kdMin = minVal(kds), kdMax = maxVal(kds);
  const astMin = minVal(asts), astMax = maxVal(asts);
  const tb = players.reduce((s, p) => s + p.ballSecs, 0);
  const tc = players.reduce((s, p) => s + p.flagCaps, 0);
  const th = players.reduce((s, p) => s + p.hillSecs, 0);
  const hasObj = tb > 0 || tc > 0 || th > 0;
  const objScores = players.map(p => {
    if (!hasObj) return 0;
    let ws = 0, tw = 0;
    if (tb > 0) { ws += p.ballSecs / tb * 1; tw += 1; }
    if (tc > 0) { ws += p.flagCaps / tc * 1; tw += 1; }
    if (th > 0) { ws += p.hillSecs / th * 1; tw += 1; }
    return tw > 0 ? ws / tw : 0;
  });
  const objMin = minVal(objScores), objMax = maxVal(objScores);
  let best = null, bestScore = -Infinity, worst = null, worstScore = Infinity;
  players.forEach((p, i) => {
    const nKDA = normalize(kdas[i], kdaMin, kdaMax);
    const nPM = normalize(pms[i], pmMin, pmMax);
    const nKD = normalize(kds[i], kdMin, kdMax);
    const nObj = hasObj ? normalize(objScores[i], objMin, objMax) : 0;
    const nAst = normalize(asts[i], astMin, astMax);
    const score = hasObj ? nKDA * 0.35 + nPM * 0.20 + nKD * 0.15 + nAst * 0.15 + nObj * 0.15 : nKDA * 0.35 + nPM * 0.25 + nKD * 0.15 + nAst * 0.25;
    if (score > bestScore) { bestScore = score; best = p; }
    if (score < worstScore) { worstScore = score; worst = p; }
  });
  return { best, worst };
}

// OBJ MVP — flag caps, hill time, and ball time weighted equally (1x each).
function calcObjMVPW(players, games) {
  const hasObjGames = games.some(g => isOddballW(g.gameType) || isCTFW(g.gameType) || isKOTHW(g.gameType));
  if (!hasObjGames) return null;
  const tb = players.reduce((s, p) => s + p.ballSecs, 0);
  const tc = players.reduce((s, p) => s + p.flagCaps, 0);
  const th = players.reduce((s, p) => s + p.hillSecs, 0);
  let best = null, bestScore = -1;
  players.forEach(p => {
    let ws = 0, tw = 0;
    if (tb > 0) { ws += p.ballSecs / tb * 1; tw += 1; }
    if (tc > 0) { ws += p.flagCaps / tc * 1; tw += 1; }
    if (th > 0) { ws += p.hillSecs / th * 1; tw += 1; }
    if (!tw) return;
    const score = ws / tw;
    if (score > bestScore) { bestScore = score; best = p; }
  });
  return best;
}

// Returns the winner name (or null) for each award in a single series.
// Series MVP and OBJ MVP only apply to 4v4; Top Fragger, Top Shitter, and
// Assist King apply to both 4v4 and 2v2. Awards are computed regardless of
// whether the series itself ended in a win, loss, or tie.
function computeAwardsForSeries(games, mode) {
  const empty = { seriesMVP: null, topFragger: null, topShitter: null, assistKing: null, objMVP: null };
  if (mode === '1v1' || !games || !games.length) return empty;

  const { squad1, squad2 } = buildSquadsW(games);
  const players = aggregatePlayersW(games, squad1, squad2);
  if (!players.length) return empty;

  const extremes = calcSeriesExtremesW(players);
  const topFragger = [...players].sort((a, b) => b.kills - a.kills)[0] || null;
  const assistKing = [...players].sort((a, b) => b.assists - a.assists || b.kills - a.kills)[0] || null;
  const objMVP = mode === '4v4' ? calcObjMVPW(players, games) : null;
  const seriesMVP = mode === '4v4' ? extremes.best : null;
  const topShitter = extremes.worst;

  return {
    seriesMVP: seriesMVP ? seriesMVP.name : null,
    topFragger: topFragger ? topFragger.name : null,
    topShitter: topShitter ? topShitter.name : null,
    assistKing: assistKing ? assistKing.name : null,
    objMVP: objMVP ? objMVP.name : null,
  };
}

function bumpAwardCount(leaderboard, name, field, delta = 1) {
  if (!name) return;
  const key = normalizeName(name);
  if (!leaderboard[key]) return;
  if (leaderboard[key][field] === undefined) leaderboard[key][field] = 0;
  leaderboard[key][field] = Math.max(0, leaderboard[key][field] + delta);
}

// Exact inverse of mergeSeriesIntoLeaderboard for one series: takes the stats, series
// record, objective-series counts and awards that series added back OUT of a leaderboard
// object (in memory — the caller saves it). Used by the "move series to another mode" tool.
function subtractSeriesFromLeaderboard(leaderboard, games, seriesWinner, mode) {
  const g1 = games[0];
  const squad1Names = new Set((g1.redTeam || []).map(p => normalizeName(p.name)).filter(Boolean));
  const squad2Names = new Set((g1.blueTeam || []).map(p => normalizeName(p.name)).filter(Boolean));
  const winningSquadNames = seriesWinner === 1 ? squad1Names : squad2Names;
  const losingSquadNames = seriesWinner === 1 ? squad2Names : squad1Names;
  const hasHillGame = games.some(g => isKOTHW(g.gameType));
  const hasBallGame = games.some(g => isOddballW(g.gameType));
  const hasCapsGame = games.some(g => isCTFW(g.gameType));

  const playerStats = {};
  games.forEach(g => {
    [...(g.redTeam || []), ...(g.blueTeam || [])].forEach(p => {
      if (!p || !p.name) return;
      const pKey = normalizeName(p.name);
      const s = playerStats[pKey] || (playerStats[pKey] = { kills: 0, deaths: 0, assists: 0, flagCaps: 0, hillSecs: 0, ballSecs: 0 });
      s.kills += p.kills || 0;
      s.deaths += p.deaths || 0;
      s.assists += p.assists || 0;
      s.flagCaps += p.flagCaps || 0;
      s.hillSecs += parseTimeSecs(p.hillTime);
      s.ballSecs += parseTimeSecs(p.ballTime);
    });
  });

  let playersAffected = 0;
  const dec = (lb, f, n = 1) => { lb[f] = Math.max(0, (lb[f] || 0) - n); };
  Object.entries(playerStats).forEach(([pKey, st]) => {
    const lb = leaderboard[pKey];
    if (!lb) return;
    playersAffected++;
    dec(lb, 'kills', st.kills); dec(lb, 'deaths', st.deaths); dec(lb, 'assists', st.assists);
    dec(lb, 'flagCaps', st.flagCaps); dec(lb, 'hillSecs', st.hillSecs); dec(lb, 'ballSecs', st.ballSecs);
    dec(lb, 'seriesPlayed');
    if (mode === '1v1' && seriesWinner === 0) dec(lb, 'seriesTied');
    else if (winningSquadNames.has(pKey)) dec(lb, 'seriesWon');
    else if (losingSquadNames.has(pKey)) dec(lb, 'seriesLost');
    if (hasHillGame) dec(lb, 'hillSeriesCount');
    if (hasBallGame) dec(lb, 'ballSeriesCount');
    if (hasCapsGame) dec(lb, 'capsSeriesCount');
  });

  if (mode !== '1v1') {
    const awards = computeAwardsForSeries(games, mode);
    if (mode === '4v4') {
      bumpAwardCount(leaderboard, awards.seriesMVP, 'seriesMVPCount', -1);
      bumpAwardCount(leaderboard, awards.objMVP, 'objMVPCount', -1);
    }
    bumpAwardCount(leaderboard, awards.topFragger, 'topFraggerCount', -1);
    bumpAwardCount(leaderboard, awards.topShitter, 'topShitterCount', -1);
    bumpAwardCount(leaderboard, awards.assistKing, 'assistKingCount', -1);
  }
  return playersAffected;
}

// ── Yearly leaderboards ───────────────────────────────────────────────
// The all-time board (lbKey) keeps lifetime totals. Each calendar year also gets its own board
// (lby:<mode>:<year>) that is updated alongside it. A series belongs to the year it was played in,
// in US Eastern time (so a series after midnight on New Year's Eve ET counts for the new year).
function etYear(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric' }).format(d));
}
function lbYearKey(mode, year) { return `lby:${mode}:${year}`; }
const LB_FIRST_YEAR = 2026;   // everything played before the yearly boards existed is counted as this year
const LB_SUM_FIELDS = ['seriesPlayed', 'seriesWon', 'seriesLost', 'seriesTied', 'kills', 'deaths', 'assists', 'flagCaps', 'hillSecs', 'ballSecs',
  'seriesMVPCount', 'topFraggerCount', 'topShitterCount', 'assistKingCount', 'objMVPCount', 'hillSeriesCount', 'ballSeriesCount', 'capsSeriesCount'];

// Folds player `fromKey` into `toKey` on one board (used to mirror admin merges/renames onto the yearly boards).
function mergeBoardPlayers(lb, fromKey, toKey, toDisplay) {
  const from = lb[fromKey];
  if (!from || fromKey === toKey) return false;
  if (!lb[toKey]) { lb[toKey] = from; lb[toKey].displayName = toDisplay; delete lb[fromKey]; return true; }
  const to = lb[toKey];
  LB_SUM_FIELDS.forEach(f => { to[f] = (to[f] || 0) + (from[f] || 0); });
  to.displayName = toDisplay || to.displayName;
  delete lb[fromKey];
  return true;
}

// Runs fn(board) on every saved yearly board of a mode; fn returns false when it changed nothing.
async function forEachYearBoard(env, mode, fn) {
  const keys = await listAllKeys(env, `lby:${mode}:`);
  for (const k of keys) {
    const raw = await env.REPORTS.get(k.name);
    if (!raw) continue;
    let board; try { board = JSON.parse(raw); } catch (e) { continue; }
    if (fn(board, k.name) === false) continue;
    await env.REPORTS.put(k.name, JSON.stringify(board));
  }
}

// One-time set-up (runs by itself the first time it is needed): the all-time board becomes the 2026 board,
// minus any series that were already played in a later year, which are added to that year's board instead.
async function ensureYearBoards(env, ctx) {
  if (await env.REPORTS.get('lby:init')) return;
  const { list, raws } = await loadHistory(env, ctx);
  const later = []; // series from a year after LB_FIRST_YEAR, oldest first
  list.forEach((k, i) => {
    let e; try { e = raws[i] ? JSON.parse(raws[i]) : null; } catch (x) { e = null; }
    if (!e || e.removedFromLeaderboard) return;
    const y = etYear(e.playedAt);
    if (y && y > LB_FIRST_YEAR) later.push({ e, y });
  });
  later.sort((a, b) => new Date(a.e.playedAt) - new Date(b.e.playedAt));
  const report = { missingReports: 0, movedSeries: 0 };
  for (const mode of ['4v4', '2v2', '1v1']) {
    const allRaw = await env.REPORTS.get(lbKey(mode));
    const base = allRaw ? JSON.parse(allRaw) : {};
    const years = new Set([LB_FIRST_YEAR, etYear(new Date().toISOString())]);
    later.filter(s => (s.e.mode || '4v4') === mode).forEach(s => years.add(s.y));
    for (const y of years) if (y > LB_FIRST_YEAR) await env.REPORTS.put(lbYearKey(mode, y), '{}');
    for (const s of later.filter(s => (s.e.mode || '4v4') === mode)) {
      const rep = await env.REPORTS.get(s.e.reportId);
      let games = null; try { games = rep ? JSON.parse(rep) : null; } catch (x) { games = null; }
      if (!Array.isArray(games) || !games.length) { report.missingReports++; continue; }
      await mergeSeriesIntoLeaderboard(games, s.e.seriesWinner, env, mode, s.y);
      subtractSeriesFromLeaderboard(base, games, s.e.seriesWinner, mode);
      report.movedSeries++;
    }
    await env.REPORTS.put(lbYearKey(mode, LB_FIRST_YEAR), JSON.stringify(base));
  }
  await env.REPORTS.put('lby:init', JSON.stringify({ at: new Date().toISOString(), ...report }));
}

async function mergeSeriesIntoLeaderboard(games, seriesWinner, env, mode, year) {
  const key = year ? lbYearKey(mode, year) : lbKey(mode);
  const lbRaw = await env.REPORTS.get(key);
  const leaderboard = lbRaw ? JSON.parse(lbRaw) : {};

  const g1 = games[0];
  const squad1Names = new Set((g1.redTeam || []).map(p => normalizeName(p.name)).filter(Boolean));
  const squad2Names = new Set((g1.blueTeam || []).map(p => normalizeName(p.name)).filter(Boolean));
  const winningSquadNames = seriesWinner === 1 ? squad1Names : squad2Names;
  const losingSquadNames = seriesWinner === 1 ? squad2Names : squad1Names;

  // Whether this series actually contained each objective gametype at all — used so
  // the per-series OBJ rates (Hill/S, Ball/S, Caps/S) are only averaged against series
  // that could have contributed to them, not every series a player has ever played.
  const hasHillGame = games.some(g => isKOTHW(g.gameType));
  const hasBallGame = games.some(g => isOddballW(g.gameType));
  const hasCapsGame = games.some(g => isCTFW(g.gameType));

  const playerStats = {};
  games.forEach(g => {
    const allPlayers = [
      ...(g.redTeam || []).map(p => ({ ...p })),
      ...(g.blueTeam || []).map(p => ({ ...p }))
    ];
    allPlayers.forEach(p => {
      if (!p.name) return;
      const pKey = normalizeName(p.name);
      if (!playerStats[pKey]) playerStats[pKey] = {
        displayName: p.name,
        kills: 0, deaths: 0, assists: 0,
        flagCaps: 0, hillSecs: 0, ballSecs: 0
      };
      const s = playerStats[pKey];
      s.kills += p.kills || 0;
      s.deaths += p.deaths || 0;
      s.assists += p.assists || 0;
      s.flagCaps += p.flagCaps || 0;
      s.hillSecs += parseTimeSecs(p.hillTime);
      s.ballSecs += parseTimeSecs(p.ballTime);
    });
  });

  Object.entries(playerStats).forEach(([pKey, stats]) => {
    if (!leaderboard[pKey]) {
      leaderboard[pKey] = {
        displayName: stats.displayName,
        seriesPlayed: 0, seriesWon: 0, seriesLost: 0, seriesTied: 0,
        kills: 0, deaths: 0, assists: 0,
        flagCaps: 0, hillSecs: 0, ballSecs: 0,
        seriesMVPCount: 0, topFraggerCount: 0, topShitterCount: 0, assistKingCount: 0, objMVPCount: 0,
        hillSeriesCount: 0, ballSeriesCount: 0, capsSeriesCount: 0
      };
    }
    const lb = leaderboard[pKey];
    // Backward compatibility for older entries missing newer fields
    if (lb.seriesTied === undefined) lb.seriesTied = 0;
    if (lb.seriesMVPCount === undefined) lb.seriesMVPCount = 0;
    if (lb.topFraggerCount === undefined) lb.topFraggerCount = 0;
    if (lb.topShitterCount === undefined) lb.topShitterCount = 0;
    if (lb.assistKingCount === undefined) lb.assistKingCount = 0;
    if (lb.objMVPCount === undefined) lb.objMVPCount = 0;
    if (lb.hillSeriesCount === undefined) lb.hillSeriesCount = 0;
    if (lb.ballSeriesCount === undefined) lb.ballSeriesCount = 0;
    if (lb.capsSeriesCount === undefined) lb.capsSeriesCount = 0;

    lb.displayName = stats.displayName;
    lb.seriesPlayed += 1;
    if (mode === '1v1' && seriesWinner === 0) {
      lb.seriesTied += 1;
    } else if (winningSquadNames.has(pKey)) {
      lb.seriesWon += 1;
    } else if (losingSquadNames.has(pKey)) {
      lb.seriesLost += 1;
    }
    lb.kills += stats.kills;
    lb.deaths += stats.deaths;
    lb.assists += stats.assists;
    lb.flagCaps += stats.flagCaps;
    lb.hillSecs += stats.hillSecs;
    lb.ballSecs += stats.ballSecs;
    if (hasHillGame) lb.hillSeriesCount += 1;
    if (hasBallGame) lb.ballSeriesCount += 1;
    if (hasCapsGame) lb.capsSeriesCount += 1;
  });

  // Tally awards for this series into each player's running totals
  if (mode !== '1v1') {
    const awards = computeAwardsForSeries(games, mode);
    if (mode === '4v4') {
      bumpAwardCount(leaderboard, awards.seriesMVP, 'seriesMVPCount');
      bumpAwardCount(leaderboard, awards.objMVP, 'objMVPCount');
    }
    bumpAwardCount(leaderboard, awards.topFragger, 'topFraggerCount');
    bumpAwardCount(leaderboard, awards.topShitter, 'topShitterCount');
    bumpAwardCount(leaderboard, awards.assistKing, 'assistKingCount');
  }

  await env.REPORTS.put(key, JSON.stringify(leaderboard));
  return leaderboard;
}

// ── Series queue (queue.html) ───────────────────────────────────────────
// One KV record holds the open check-in queue and the most recently generated squads.
// When the 8th player checks in, squads are generated on the server (so everybody sees
// the same result), the first 8 leave the queue, and anyone after them is already "in
// for the next series" at the front of the fresh queue.
const QUEUE_KEY = 'queue:4v4';
const QUEUE_SIZE = 8;
const QUEUE_MAX_LEN = 40;
const LOBBY_SECONDS = 180;                      // countdown once 8+ are checked in
const QUEUE_MAX_AGE_MS = 4 * 60 * 60 * 1000;   // check-ins older than this drop off
const QUEUE_RECORD_TTL = 60 * 60 * 24;          // whole record expires after a day idle

function cleanQueueName(raw) {
  return String(raw || '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
}

// Remove-votes: { [normalized target]: [normalized voters] }. A vote only counts while both people are still checked in.
function pruneQueueVotes(q) {
  const inQ = new Set(q.queue.map(p => normalizeName(p.name)));
  const out = {};
  Object.keys(q.votes || {}).forEach(t => {
    if (!inQ.has(t)) return;
    const v = (q.votes[t] || []).filter(x => inQ.has(x) && x !== t);
    if (v.length) out[t] = v;
  });
  q.votes = out;
}
// Strict majority of the OTHER players in the queue, and never fewer than 2 votes.
function votesNeeded(q) { return Math.max(2, Math.floor((q.queue.length - 1) / 2) + 1); }

// Votes on the 8 players of the series being set up (before it's approved): a strict majority of the
// OTHER players in the series removes someone, and the player who has waited longest in the queue steps in.
function squadNames(q) { return q.current ? [...q.current.squad1, ...q.current.squad2] : []; }
function squadVotesNeeded(q) { return Math.floor((Math.max(2, squadNames(q).length) - 1) / 2) + 1; }
function pruneSquadVotes(q) {
  if (!q.current || q.current.approved) { q.squadVotes = {}; return; }
  const inS = new Set(squadNames(q).map(normalizeName));
  const out = {};
  Object.keys(q.squadVotes || {}).forEach(t => {
    if (!inS.has(t)) return;
    const v = (q.squadVotes[t] || []).filter(x => inS.has(x) && x !== t);
    if (v.length) out[t] = v;
  });
  q.squadVotes = out;
}
// Starting a series: once 8+ people are checked in (and nothing is running) a countdown starts. When it ends
// (or someone presses Start now) exactly 8 players get balanced squads; 9 or more get a captain draft.
function lobbyEligible(q) { return !q.current && !q.draft && q.queue.length >= QUEUE_SIZE; }
function syncLobby(q) {
  if (lobbyEligible(q)) { if (!q.lobby || !q.lobby.endsAt) q.lobby = { endsAt: Date.now() + LOBBY_SECONDS * 1000 }; }
  else q.lobby = null;
}
async function startSeriesNow(env, q) {
  q.lobby = null;
  if (!lobbyEligible(q)) return null;
  if (q.queue.length === QUEUE_SIZE) { await generateQueueSquads(env, q); return 'squads'; }
  await startDraft(env, q); return 'draft';
}
// (kept for the finish route: a new series now starts through the countdown, never instantly)
async function maybeStartNextSeries() { return false; }
// Runs at the top of every queue request, and from the Durable Object alarm: starts the series when the countdown is over.
async function tickLobby(env, store) {
  const q = await loadQueue(env, store);
  if (q.lobby && q.lobby.endsAt && q.lobby.endsAt <= Date.now()) {
    if (lobbyEligible(q)) await startSeriesNow(env, q); else q.lobby = null;
    await saveQueue(env, q, store);
    return true;
  }
  return false;
}

// ── Captain draft ────────────────────────────────────────────────────────
// phases: 'captains' (pick/swap who captains) -> 'flip' (coin toss) -> 'pick' (captains take turns drafting)
function draftTaken(d) { return new Set([...(d.captains || []).filter(Boolean), ...d.picks1, ...d.picks2].map(normalizeName)); }
function draftPool(q) { const t = draftTaken(q.draft); return q.queue.filter(p => !t.has(normalizeName(p.name))).map(p => p.name); }
async function startDraft(env, q) {
  const lb = await sqLoadLeaderboard(env);
  const names = q.queue.map(p => p.name);
  const players = sqScores(names.map(n => sqLookup(lb, n)));
  const ranked = players.map((p, i) => ({ name: names[i], score: p.score || 0 })).sort((a, b) => b.score - a.score);
  q.draft = { id: randomId(6), createdAt: Date.now(), phase: 'captains', captains: [ranked[0].name, ranked[1].name], picks1: [], picks2: [], flip: null, turn: 0, turnPicks: 0, lastPick: null };
}
async function finishDraft(env, q) {
  const d = q.draft;
  const squad1 = [d.captains[0], ...d.picks1], squad2 = [d.captains[1], ...d.picks2];
  const used = new Set([...squad1, ...squad2].map(normalizeName));
  q.queue = q.queue.filter(p => !used.has(normalizeName(p.name)));   // everyone not drafted stays in for the next series
  q.current = { id: randomId(6), createdAt: Date.now(), squad1, squad2, drafted: true };
  q.draft = null;
  await rescoreQueueCurrent(env, q);
}
// op: down | become | lock | flip | pick | next | undo | cancel
async function applyDraftOp(env, q, body, isAdmin) {
  const d = q.draft;
  if (!d) throw new Error('There is no draft right now');
  const by = normalizeName(cleanQueueName(body.by || ''));
  const inQueue = n => q.queue.some(p => normalizeName(p.name) === normalizeName(n));
  const capIdx = n => d.captains.findIndex(c => c && normalizeName(c) === normalizeName(n));
  const other = i => (i === 0 ? 1 : 0);
  const op = body.op;
  if (op === 'cancel') {
    if (!isAdmin) throw new Error('Only an admin or moderator can cancel the draft');
    q.draft = null; return { cancelled: true };
  }
  if (!isAdmin && (!by || !inQueue(by))) throw new Error('Only players checked in can use the draft');
  if ((op === 'down' || op === 'become') && !by) throw new Error('Tell me who you are first (join the queue)');
  if (op === 'down') {
    if (d.phase !== 'captains') throw new Error('Captains are locked in');
    const i = capIdx(by);
    if (i < 0) throw new Error('You are not a captain');
    d.captains[i] = null; return {};
  }
  if (op === 'become') {
    if (d.phase !== 'captains') throw new Error('Captains are locked in');
    if (capIdx(by) >= 0) throw new Error('You are already a captain');
    const i = d.captains.findIndex(c => !c);
    if (i < 0) throw new Error('Both captain spots are taken — a captain has to step down first');
    d.captains[i] = (q.queue.find(p => normalizeName(p.name) === by) || { name: body.by }).name; return {};
  }
  if (op === 'lock') {
    if (d.phase !== 'captains') throw new Error('Already locked');
    if (!d.captains[0] || !d.captains[1]) throw new Error('Both captain spots need a player first');
    const ti = capIdx(by);
    if (!isAdmin && ti < 0) throw new Error('Only a captain can start the coin toss');
    // the captain who presses Coin toss is the one who calls Heads or Tails
    d.flip = { tosser: d.captains[ti >= 0 ? ti : 0], tosserIdx: ti >= 0 ? ti : 0 };
    d.phase = 'flip'; return {};
  }
  if (op === 'flip') {
    if (d.phase !== 'flip') throw new Error('The coin toss is not open right now');
    const caller = (d.flip && d.flip.tosserIdx) || 0;
    if (!isAdmin && capIdx(by) !== caller) throw new Error(`${d.captains[caller]} pressed Coin toss, so they call Heads or Tails`);
    const call = body.call === 'tails' ? 'tails' : 'heads';
    const result = Math.random() < 0.5 ? 'heads' : 'tails';
    const winner = call === result ? caller : other(caller);
    d.flip = { caller: d.captains[caller], call, result, winner: d.captains[winner], winnerIdx: winner };
    d.phase = 'choose'; return {};
  }
  if (op === 'choose') {
    if (d.phase !== 'choose') throw new Error('Nobody is choosing the pick order right now');
    const wi = d.flip.winnerIdx;
    if (!isAdmin && capIdx(by) !== wi) throw new Error(`${d.flip.winner} won the toss, so ${d.flip.winner} chooses`);
    const first = body.order === 'second' ? other(wi) : wi;
    d.flip.choice = body.order === 'second' ? 'second' : 'first';
    d.turn = first; d.turnPicks = 0; d.phase = 'pick'; return {};
  }
  // remaining ops need a pick phase
  if (d.phase !== 'pick') throw new Error('The draft has not started picking yet');
  const turnName = d.captains[d.turn];
  const myTurn = isAdmin || (by && normalizeName(turnName) === by);
  const picksOf = i => (i === 0 ? d.picks1 : d.picks2);
  if (op === 'pick') {
    if (!myTurn) throw new Error(`It is ${turnName}'s pick`);
    const target = String(body.player || '');
    const pool = draftPool(q);
    const found = pool.find(n => normalizeName(n) === normalizeName(target));
    if (!found) throw new Error('That player is not available');
    if (picksOf(d.turn).length >= QUEUE_SIZE / 2 - 1) throw new Error('Your squad is already full');
    picksOf(d.turn).push(found);
    d.turnPicks = (d.turnPicks || 0) + 1; d.lastPick = { idx: d.turn, name: found };
    const full = i => picksOf(i).length >= QUEUE_SIZE / 2 - 1;
    if (full(0) && full(1)) { await finishDraft(env, q); return { finished: true }; }
    if (full(d.turn)) { d.turn = other(d.turn); d.turnPicks = 0; }
    return {};
  }
  if (op === 'next') {
    if (!myTurn) throw new Error(`It is ${turnName}'s pick`);
    if (!d.turnPicks) throw new Error('Pick at least one player before passing the turn');
    if (picksOf(other(d.turn)).length >= QUEUE_SIZE / 2 - 1) throw new Error('The other squad is already full');
    d.turn = other(d.turn); d.turnPicks = 0; return {};
  }
  if (op === 'undo') {
    const lp = d.lastPick;
    if (!lp) throw new Error('Nothing to undo');
    if (!isAdmin && !(capIdx(by) >= 0)) throw new Error('Only a captain can undo a pick');
    const arr = picksOf(lp.idx);
    const k = arr.findIndex(n => normalizeName(n) === normalizeName(lp.name));
    if (k >= 0) arr.splice(k, 1);
    d.turn = lp.idx; d.turnPicks = Math.max(0, (d.turnPicks || 0) - (d.turn === lp.idx ? 1 : 0)); d.lastPick = null; return {};
  }
  throw new Error('Unknown draft action');
}

function kvQueueStore(env) {
  return {
    get: () => env.REPORTS.get(QUEUE_KEY),
    put: raw => env.REPORTS.put(QUEUE_KEY, raw, { expirationTtl: QUEUE_RECORD_TTL }),
  };
}

async function loadQueue(env, store) {
  store = store || kvQueueStore(env);
  let q = null;
  try { const raw = await store.get(); if (raw) q = JSON.parse(raw); } catch (e) { q = null; }
  if (!q || !Array.isArray(q.queue)) q = { queue: [], current: null, version: 0 };
  const cutoff = Date.now() - QUEUE_MAX_AGE_MS;
  q.queue = q.queue.filter(p => p && p.name && p.joinedAt > cutoff);
  if (q.current && q.current.createdAt < cutoff) q.current = null; // a finished series' squads and maps don't linger
  if (q.draft && q.draft.createdAt < cutoff) q.draft = null;
  pruneQueueVotes(q); pruneSquadVotes(q);
  return q;
}

async function saveQueue(env, q, store) {
  store = store || kvQueueStore(env);
  syncLobby(q);
  q.version = (q.version || 0) + 1;
  q.updatedAt = Date.now();
  await store.put(JSON.stringify(q));
}

function publicQueue(q) {
  return {
    queue: q.queue.map(p => ({ name: p.name, joinedAt: p.joinedAt, voters: ((q.votes || {})[normalizeName(p.name)] || []).map(k => (q.queue.find(x => normalizeName(x.name) === k) || {}).name).filter(Boolean) })),
    votesNeeded: votesNeeded(q),
    current: q.current ? { id: q.current.id, createdAt: q.current.createdAt, squad1: q.current.squad1, squad2: q.current.squad2, meta: q.current.meta || {}, gapPct: q.current.gapPct, leader: q.current.leader, balanceLabel: q.current.balanceLabel, maps: q.current.maps || null, approved: !!q.current.approved, approvedAt: q.current.approvedAt || 0, votes: Object.fromEntries(Object.keys(q.squadVotes || {}).map(t => [(squadNames(q).find(n => normalizeName(n) === t) || t), q.squadVotes[t].map(k => squadNames(q).find(n => normalizeName(n) === k) || k)])), votesNeeded: squadVotesNeeded(q) } : null,
    lobby: q.lobby && q.lobby.endsAt ? { endsAt: q.lobby.endsAt } : null,
    draft: q.draft ? { id: q.draft.id, phase: q.draft.phase, captains: q.draft.captains, picks1: q.draft.picks1, picks2: q.draft.picks2, flip: q.draft.flip, turn: q.draft.turn, turnPicks: q.draft.turnPicks || 0, canUndo: !!q.draft.lastPick, pool: draftPool(q), perSquad: QUEUE_SIZE / 2 } : null,
    version: q.version || 0,
    updatedAt: q.updatedAt || 0,
    size: QUEUE_SIZE,
    serverTime: Date.now(),
  };
}

// ── Squad balancing: a straight port of squadgenerator.html's logic ──────────
// Each known player (4v4 leaderboard entry with 5+ series) is scored from the lobby-relative
// min/max-normalised KDA, plus/minus per series, K/D, win % and objective contribution; new
// or unknown tags get the lobby's average score. The two highest scores become captains on
// opposite squads, then every way of dividing the other six is tried and one of the four
// closest-to-even splits is picked at random.
const SQ_MIN_SERIES = 5;
const SQ_ROLE_THRESHOLD = 0.55;

function sqNorm(val, mn, mx) { return mx === mn ? 0.5 : (val - mn) / (mx - mn); }

function sqLookup(lb, name) {
  const found = lb[normalizeName(name)] || null;
  if (!found || (found.seriesPlayed || 0) < SQ_MIN_SERIES) return { name: name.trim(), isNeutral: true };
  const played = found.seriesPlayed || 0;
  const k = found.kills || 0, d = found.deaths || 0, a = found.assists || 0;
  return {
    name: found.displayName, isNeutral: false, seriesPlayed: played,
    kdVal: d === 0 ? (k > 0 ? k : 0) : k / d,
    kdaVal: d === 0 ? (k + a) : (k + a) / d,
    winPct: (found.seriesWon || 0) / played,
    pmPerSeries: (k - d) / played,
    capsPerSeries: (found.flagCaps || 0) / played,
    hillPerSeries: (found.hillSecs || 0) / played,
    ballPerSeries: (found.ballSecs || 0) / played,
    assistsPerSeries: a / played,
  };
}

function sqScores(players) {
  const known = players.filter(p => !p.isNeutral);
  if (!known.length) { players.forEach(p => { p.score = 0.5; }); return players; }
  const mm = arr => [Math.min(...arr), Math.max(...arr)];
  const [kdaMin, kdaMax] = mm(known.map(p => p.kdaVal));
  const [pmMin, pmMax] = mm(known.map(p => p.pmPerSeries));
  const [kdMin, kdMax] = mm(known.map(p => p.kdVal));
  const [wpMin, wpMax] = mm(known.map(p => p.winPct));
  const [asMin, asMax] = mm(known.map(p => p.assistsPerSeries));
  const [capsMin, capsMax] = mm(known.map(p => p.capsPerSeries));
  const [hillMin, hillMax] = mm(known.map(p => p.hillPerSeries));
  const [ballMin, ballMax] = mm(known.map(p => p.ballPerSeries));
  const hasCaps = capsMax > 0, hasHills = hillMax > 0, hasBalls = ballMax > 0;
  const hasObj = hasCaps || hasHills || hasBalls;
  known.forEach(p => {
    const nKDA = sqNorm(p.kdaVal, kdaMin, kdaMax), nPM = sqNorm(p.pmPerSeries, pmMin, pmMax);
    const nKD = sqNorm(p.kdVal, kdMin, kdMax), nWP = sqNorm(p.winPct, wpMin, wpMax);
    let nObj = 0;
    if (hasObj) {
      const parts = [];
      if (hasCaps) parts.push(sqNorm(p.capsPerSeries, capsMin, capsMax));
      if (hasHills) parts.push(sqNorm(p.hillPerSeries, hillMin, hillMax));
      if (hasBalls) parts.push(sqNorm(p.ballPerSeries, ballMin, ballMax));
      nObj = parts.reduce((s, v) => s + v, 0) / parts.length;
    }
    p.nObj = nObj; p.nAssists = sqNorm(p.assistsPerSeries, asMin, asMax); p.nKD = nKD; p.nWP = nWP;
    p.score = hasObj
      ? (nKDA * 0.30 + nPM * 0.20 + nKD * 0.15 + nWP * 0.20 + nObj * 0.15)
      : (nKDA * 0.35 + nPM * 0.25 + nKD * 0.20 + nWP * 0.20);
    const cands = [
      { label: 'OBJ Focused', emoji: '🎯', val: hasObj ? p.nObj : -1 },
      { label: 'Assist Machine', emoji: '🤝', val: p.nAssists },
      { label: 'Top Slayer', emoji: '⭐', val: p.nKD },
      { label: 'Closer', emoji: '🏆', val: p.nWP },
    ];
    const best = cands.reduce((a, b) => (b.val > a.val ? b : a));
    p.roleTag = best.val >= SQ_ROLE_THRESHOLD ? { label: best.label, emoji: best.emoji } : { label: 'All-Around', emoji: '⚙️' };
  });
  const avg = known.reduce((s, p) => s + p.score, 0) / known.length;
  players.filter(p => p.isNeutral).forEach(p => { p.score = avg; });
  return players;
}

function sqCombinations(arr, k) {
  const out = [];
  (function helper(start, combo) {
    if (combo.length === k) { out.push(combo.slice()); return; }
    for (let i = start; i < arr.length; i++) { combo.push(arr[i]); helper(i + 1, combo); combo.pop(); }
  })(0, []);
  return out;
}

function sqBuildSquads(players, squadSize) {
  const sorted = players.slice().sort((a, b) => b.score - a.score);
  const captain1 = sorted[0], captain2 = sorted[1];
  const remaining = sorted.slice(2);
  const splits = sqCombinations(remaining.map((_, i) => i), squadSize - 1).map(idx => {
    const team1 = [captain1].concat(idx.map(i => remaining[i]));
    const team2 = [captain2].concat(remaining.filter((_, i) => !idx.includes(i)));
    const s1 = team1.reduce((s, p) => s + p.score, 0), s2 = team2.reduce((s, p) => s + p.score, 0);
    return { team1, team2, s1, s2, gap: Math.abs(s1 - s2) };
  });
  splits.sort((a, b) => a.gap - b.gap);
  const pool = splits.slice(0, Math.min(4, splits.length));
  return pool[Math.floor(Math.random() * pool.length)];
}

// Stores squads (plain name arrays), per-player badges, and the balance read-out.
function sqApplyToCurrent(q, split, players, existingId) {
  const byName = {};
  players.forEach(p => { byName[p.name] = p; });
  const gapPct = (split.s1 + split.s2) > 0 ? (split.gap / ((split.s1 + split.s2) / 2)) * 100 : 0;
  const capNames = new Set(players.slice().sort((a, b) => b.score - a.score).slice(0, 2).map(p => p.name));
  const meta = {};
  players.forEach(p => { meta[p.name] = { neutral: !!p.isNeutral, role: p.roleTag ? `${p.roleTag.emoji} ${p.roleTag.label}` : null, captain: capNames.has(p.name) }; });
  const lead = split.s1 > split.s2 ? 1 : 2;
  q.current = {
    id: existingId || randomId(6), createdAt: (q.current && existingId) ? q.current.createdAt : Date.now(),
    squad1: split.team1.map(p => p.name), squad2: split.team2.map(p => p.name),
    meta, gapPct: Math.round(gapPct * 10) / 10, leader: gapPct < 8 ? 0 : lead,
    balanceLabel: gapPct < 8 ? 'Nearly Even Matchup' : gapPct < 20 ? `Slight Edge to Squad ${lead}` : 'Uneven Matchup',
  };
}

async function sqLoadLeaderboard(env) {
  try { const raw = await env.REPORTS.get(lbKey('4v4')); return raw ? JSON.parse(raw) : {}; } catch (e) { return {}; }
}

async function generateQueueSquads(env, q) {
  const lb = await sqLoadLeaderboard(env);
  const names = q.queue.slice(0, QUEUE_SIZE).map(p => p.name);
  const players = sqScores(names.map(n => sqLookup(lb, n)));
  // sqLookup returns the leaderboard's spelling for known players; keep the typed spelling as the key
  players.forEach((p, i) => { p.name = names[i]; });
  sqApplyToCurrent(q, sqBuildSquads(players, QUEUE_SIZE / 2), players, null);
  q.queue = q.queue.slice(QUEUE_SIZE);
}

// After an admin swap, re-score the new lobby so captains, badges and the balance read-out
// match the squads exactly as they now stand (the squads themselves are left untouched).
async function rescoreQueueCurrent(env, q) {
  const lb = await sqLoadLeaderboard(env);
  const names = [...q.current.squad1, ...q.current.squad2];
  const players = sqScores(names.map(n => sqLookup(lb, n)));
  players.forEach((p, i) => { p.name = names[i]; });
  const byName = {}; players.forEach(p => { byName[p.name] = p; });
  const t1 = q.current.squad1.map(n => byName[n]), t2 = q.current.squad2.map(n => byName[n]);
  const s1 = t1.reduce((s, p) => s + p.score, 0), s2 = t2.reduce((s, p) => s + p.score, 0);
  const prev = q.current;
  sqApplyToCurrent(q, { team1: t1, team2: t2, s1, s2, gap: Math.abs(s1 - s2) }, players, q.current.id);
  ['approved', 'approvedAt', 'maps'].forEach(k => { if (prev[k] !== undefined) q.current[k] = prev[k]; });
}

// Posts the freshly generated squads to Discord through the webhook stored in the
// DISCORD_WEBHOOK_URL secret. Best-effort: it never throws, and does nothing if the secret
// isn't set. allowed_mentions is empty so a typed tag like "@everyone" can't ping anyone.
function discordEscape(s) { return String(s).replace(/([\\*_`~|>])/g, '\\$1'); }

async function postSquadsToDiscord(env, q) {
  try {
    if (!env.DISCORD_WEBHOOK_URL || !q.current) return;
    const c = q.current;
    const line = n => `${c.meta && c.meta[n] && c.meta[n].captain ? '👑 ' : ''}${discordEscape(n)}`;
    const fields = [
      { name: '🔴 Squad 1 (Red)', value: c.squad1.map(line).join('\n').slice(0, 1000), inline: true },
      { name: '🔵 Squad 2 (Blue)', value: c.squad2.map(line).join('\n').slice(0, 1000), inline: true },
    ];
    if (q.queue.length) fields.push({ name: 'In for next series', value: q.queue.map(p => discordEscape(p.name)).join(', ').slice(0, 1000) });
    const body = {
      allowed_mentions: { parse: [] },
      embeds: [{
        title: '🔒 Lock in H3 — 4v4 Squads Ready',
        description: `${c.balanceLabel || 'Squads generated'}${typeof c.gapPct === 'number' ? ` (${c.gapPct.toFixed(1)}% gap)` : ''}\n[Open the queue page](${SITE_ORIGIN}/queue.html)`,
        color: 0x4a9eff,
        fields,
        timestamp: new Date(c.createdAt).toISOString(),
      }],
    };
    const resp = await fetch(env.DISCORD_WEBHOOK_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!resp.ok) console.log('Discord webhook returned', resp.status);
  } catch (e) { console.log('Discord webhook failed:', e && e.message); }
}

// ── Map generation for the queue: a straight port of mapgenerator.html's 4v4 logic ──
const MG_4V4_MAPS = [
  { name: 'Onslaught', types: ['CTF'] },
  { name: 'Narrows',   types: ['Slayer', 'CTF'] },
  { name: 'Pit',       types: ['Slayer', 'CTF'] },
  { name: 'Guardian',  types: ['Oddball'] },
  { name: 'Amp',       types: ['Slayer'] },
  { name: 'Heretic',   types: ['Slayer', 'CTF'] },
  { name: 'Construct', types: ['KOTH'] }
];

function mgShuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function mgEntries(entries) {
  const seenCounts = {};
  return entries.map((entry, i) => {
    seenCounts[entry.map.name] = (seenCounts[entry.map.name] || 0) + 1;
    return {
      gameNumber: i + 1,
      mapName: entry.map.name,
      gametype: entry.gametype,
      isRepeat: seenCounts[entry.map.name] > 1
    };
  });
}

// 4v4 series starts CTF, then Slayer, then hits a time-based objective game (Oddball or
// KOTH) at game 3 — same as before. From there, every series just keeps alternating
// CTF/Slayer for the rest of its games, EXCEPT Best of 9, which gets one more objective
// slot partway through (game 6) so both Oddball and KOTH get used across a longer series.
// Best of 3/5/7 only ever get that single objective game at game 3 — a Bo7 no longer
// forces a second time-based game in, so its back half (games 4-7) is just a normal
// CTF → Slayer → CTF → Slayer continuation. The Oddball/KOTH slot alternates between the
// two if there happen to be two of them in a series (so game 3 might be Oddball and game
// 6 would then be KOTH, or vice versa). Each CTF/Slayer slot picks a map that hasn't been
// used yet in the series where possible, and never repeats the map that was just played
// in the previous game. Additionally, every Slayer game must use a map from the opposite
// weapon-loadout group of the CTF game that preceded it, so a series never runs two
// BR-only maps (or two sniper/rockets maps) back-to-back.
const MG_BR_ONLY = new Set(['Onslaught', 'Heretic', 'Amp']);
const MG_POWER_WEAPON = new Set(['Narrows', 'Pit']);

function mgPickMap(pool, usedNames, prevMapName) {
  let candidates = pool.filter(m => !usedNames.has(m.name) && m.name !== prevMapName);
  if (!candidates.length) candidates = pool.filter(m => m.name !== prevMapName);
  if (!candidates.length) candidates = pool.slice();
  return mgShuffle(candidates)[0];
}

function mgBuild4v4(count) {
  const ctfPool = MG_4V4_MAPS.filter(m => m.types.includes('CTF'));
  const slayerPool = MG_4V4_MAPS.filter(m => m.types.includes('Slayer'));
  const guardian = MG_4V4_MAPS.find(m => m.name === 'Guardian');
  const construct = MG_4V4_MAPS.find(m => m.name === 'Construct');
  const objTypeOrder = mgShuffle(['Oddball', 'KOTH']);

  // Objective slots land at game 3, and again at game 6 for Best of 9 only — everything
  // shorter caps out at that first one. (Walking in steps of 3 and stopping once the cap
  // is hit is just a compact way to say "game 3, then game 6 if we need a second one.")
  const maxObjSlots = count >= 9 ? 2 : 1;
  const objSlotIndices = new Set();
  for (let i = 2; i < count && objSlotIndices.size < maxObjSlots; i += 3) objSlotIndices.add(i);

  const usedNames = new Set();
  const entries = [];
  let objOccurrence = 0;
  let nextNonObjType = 'CTF'; // Alternates CTF/Slayer across every non-objective slot, independent of where the objective slot(s) fall.

  for (let i = 0; i < count; i++) {
    const prevMapName = entries.length ? entries[entries.length - 1].map.name : null;

    if (objSlotIndices.has(i)) {
      const gametype = objTypeOrder[objOccurrence % 2];
      const map = gametype === 'Oddball' ? guardian : construct;
      entries.push({ map, gametype });
      usedNames.add(map.name);
      objOccurrence++;
    } else if (nextNonObjType === 'CTF') {
      const map = mgPickMap(ctfPool, usedNames, prevMapName);
      entries.push({ map, gametype: 'CTF' });
      usedNames.add(map.name);
      nextNonObjType = 'Slayer';
    } else {
      // The Slayer map must come from the opposite weapon-loadout group of the CTF
      // map that just came before it (prevMapName is always that CTF map here, since
      // Slayer only ever follows CTF in this alternation).
      let slayerCandidates = slayerPool;
      if (prevMapName && MG_BR_ONLY.has(prevMapName)) {
        slayerCandidates = slayerPool.filter(m => MG_POWER_WEAPON.has(m.name));
      } else if (prevMapName && MG_POWER_WEAPON.has(prevMapName)) {
        slayerCandidates = slayerPool.filter(m => MG_BR_ONLY.has(m.name));
      }
      if (!slayerCandidates.length) slayerCandidates = slayerPool;
      const map = mgPickMap(slayerCandidates, usedNames, prevMapName);
      entries.push({ map, gametype: 'Slayer' });
      usedNames.add(map.name);
      nextNonObjType = 'CTF';
    }
  }

  return mgEntries(entries);
}

const MG_BO_OPTIONS = [3, 5, 7, 9];
const MG_GAMETYPES = ['CTF', 'Slayer', 'Oddball', 'KOTH'];
function mgMapsFor(gametype) { return MG_4V4_MAPS.filter(m => m.types.includes(gametype)).map(m => m.name); }
// Flags the 2nd+ appearance of a map name, exactly like mapgenerator.html does after a manual edit.
function mgRecompute(series) {
  const seen = {};
  series.forEach(g => { seen[g.mapName] = (seen[g.mapName] || 0) + 1; g.isRepeat = seen[g.mapName] > 1; });
}

function locateQueuePlayer(q, name) {
  const k = normalizeName(name);
  const m = n => normalizeName(n) === k;
  if (q.current) {
    let i = q.current.squad1.findIndex(m); if (i >= 0) return { where: 's1', i };
    i = q.current.squad2.findIndex(m); if (i >= 0) return { where: 's2', i };
  }
  const qi = q.queue.findIndex(p => m(p.name)); if (qi >= 0) return { where: 'q', i: qi };
  return null;
}

// ── Discord / link previews for shared series reports ─────────────────────────
// The browser draws a "Series Leaderboard" PNG when a report is shared (and the first time an
// older report is opened) and uploads it here. Links like lockinh3.com/?r=ID then get og:image
// tags, so Discord shows the picture under the link while the link itself still opens the report.
const OG_ID_RE = /^[a-z2-9]{4,10}$/;
const OG_TTL = 60 * 60 * 24 * 365 * 2;
const OG_MAX_BYTES = 6 * 1024 * 1024;

function escapeAttr(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }

async function serveReportPage(request, env, id) {
  const file = SITE_FILES['/index.html'];
  let marker = null;
  try { const raw = await env.REPORTS.get('ogm:' + id); if (raw) marker = JSON.parse(raw); } catch (e) { marker = null; }
  if (!marker) return serveSiteFile(request, '/index.html');
  const img = `${SITE_ORIGIN}/og/${id}.png?v=${marker.v}`;
  const title = 'Lock in H3 — Series Report';
  const desc = 'Full series breakdown: kills, assists, deaths, spread, K/D and KDA for every player. Tap to open the full report.';
  const tags = [
    ['property', 'og:type', 'website'], ['property', 'og:site_name', 'Lock in H3'],
    ['property', 'og:title', title], ['property', 'og:description', desc],
    ['property', 'og:url', `${SITE_ORIGIN}/?r=${id}`],
    ['property', 'og:image', img], ['property', 'og:image:type', 'image/png'],
    ['property', 'og:image:width', String(marker.w || 1600)], ['property', 'og:image:height', String(marker.h || 900)],
    ['name', 'twitter:card', 'summary_large_image'], ['name', 'twitter:title', title], ['name', 'twitter:image', img],
  ].map(([k, n, c]) => `<meta ${k}="${n}" content="${escapeAttr(c)}">`).join('\n');
  const html = file.text.replace('</head>', () => tags + '\n</head>');
  return new Response(request.method === 'HEAD' ? null : html, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=0, must-revalidate', 'X-Content-Type-Options': 'nosniff' },
  });
}

async function serveReportImage(request, env, id) {
  const buf = await env.REPORTS.get('og:' + id, { type: 'arrayBuffer' });
  if (!buf) return new Response('Not found', { status: 404 });
  return new Response(request.method === 'HEAD' ? null : buf, {
    status: 200,
    headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' },
  });
}


// ── Discord bot (slash commands + buttons through Discord's HTTP "interactions" endpoint) ──────────
// Discord POSTs every click/command to /discord/interactions. The Worker checks Discord's signature,
// then hands the interaction to the same QueueRoom Durable Object that runs the website queue, so the
// site and the channel always show the same queue. Needs secrets DISCORD_PUBLIC_KEY, DISCORD_APP_ID and
// DISCORD_BOT_TOKEN. Run /queue (admins) in the channel you want to use.
const DC_API = 'https://discord.com/api/v10';

function dcHexToBytes(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

async function verifyDiscordSignature(request, bodyText, env) {
  const sig = request.headers.get('X-Signature-Ed25519');
  const ts = request.headers.get('X-Signature-Timestamp');
  if (!sig || !ts || !env.DISCORD_PUBLIC_KEY) return false;
  try {
    const keyBytes = dcHexToBytes(env.DISCORD_PUBLIC_KEY);
    let key;
    try { key = await crypto.subtle.importKey('raw', keyBytes, { name: 'Ed25519' }, false, ['verify']); }
    catch (e) { key = await crypto.subtle.importKey('raw', keyBytes, { name: 'NODE-ED25519', namedCurve: 'NODE-ED25519' }, false, ['verify']); }
    return await crypto.subtle.verify(key.algorithm.name, key, dcHexToBytes(sig), new TextEncoder().encode(ts + bodyText));
  } catch (e) { return false; }
}

async function dcApi(env, method, path, body) {
  const r = await fetch(DC_API + path, {
    method,
    headers: { 'Authorization': 'Bot ' + env.DISCORD_BOT_TOKEN, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    const e = new Error(`Discord ${r.status}: ${t.slice(0, 200)}`); e.status = r.status; throw e;
  }
  return r.status === 204 ? null : r.json();
}

const DC_COMMANDS = [
  { name: 'queue', description: 'Post the live check-in queue in this channel (admins)', type: 1, dm_permission: false, default_member_permissions: '32' },
  { name: 'join', description: 'Check in for the next series', type: 1, dm_permission: false },
  { name: 'leave', description: 'Leave the check-in queue', type: 1, dm_permission: false },
  { name: 'mytag', description: 'Set the gamertag the queue uses for you', type: 1, dm_permission: false,
    options: [{ type: 3, name: 'gamertag', description: 'Your gamertag', required: true, autocomplete: true }] },
];

const dcBtn = (label, id, style, extra) => ({ type: 2, label, custom_id: id, style, ...(extra || {}) });
const dcRow = comps => ({ type: 1, components: comps });
const dcEphemeral = (content, components) => ({ type: 4, data: { content, flags: 64, allowed_mentions: { parse: [] }, ...(components ? { components } : {}) } });

function dcQueueMessage(q) {
  const need = votesNeeded(q);
  const lines = q.queue.map((p, i) => {
    const voters = ((q.votes || {})[normalizeName(p.name)] || []).length;
    return `**${i + 1}.** ${discordEscape(p.name)} — waiting <t:${Math.floor(p.joinedAt / 1000)}:R>${voters ? ` · 🗳️ ${voters}/${need} votes out` : ''}`;
  });
  const fields = [];
  if (q.current && q.queue.length >= QUEUE_SIZE) fields.push({ name: '⏳ Waiting', value: `${q.queue.length} players are waiting. The countdown for the next series starts as soon as the current series is ended.` });
  if (q.lobby && q.lobby.endsAt && !q.draft) {
    fields.push({ name: '⏱️ Series starts', value: `<t:${Math.floor(q.lobby.endsAt / 1000)}:R> — ${q.queue.length} players in. ${q.queue.length === QUEUE_SIZE ? 'Balanced squads will be generated.' : `With more than ${QUEUE_SIZE} a **captain draft** starts.`} More players can still join. Press **Start now** to skip the wait.` });
  }
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: q.draft ? '🏆 Captain Draft in progress' : q.current ? '⏳ In For Next Series' : '🔒 Lock in H3 — 4v4 Check-In',
      description: (lines.join('\n') || '*Nobody is checked in yet — hit **Join**!*').slice(0, 3800),
      color: 0x5ee1ff,
      fields,
      footer: { text: `${q.queue.length} checked in · the series starts ${LOBBY_SECONDS / 60} min after ${QUEUE_SIZE} are in (9+ = captain draft) · build r15` },
    }],
    components: [dcRow([
      dcBtn('Join', 'q:join', 3), dcBtn('Leave', 'q:leave', 4),
      dcBtn('Vote out', 'q:vote', 2, (!q.draft && (q.queue.length >= 3 || (q.current && !q.current.approved && q.queue.length >= 1))) ? {} : { disabled: true }),
      { type: 2, label: 'Website', style: 5, url: `${SITE_ORIGIN}/queue.html` },
      ...(q.lobby && q.lobby.endsAt && !q.draft ? [dcBtn('▶ Start now', 'q:start', 1)] : []),
    ]), dcRow([
      dcBtn('End series', 'q:end', 4, q.current ? {} : { disabled: true }),
      dcBtn('Reset queue', 'q:reset', 2),
    ])],
  };
}

function dcDraftMessage(q) {
  const d = q.draft, per = QUEUE_SIZE / 2;
  const slots = (cap, picks) => { const a = [cap ? `👑 ${discordEscape(cap)}` : '👑 *open — Become captain*', ...picks.map(discordEscape)]; while (a.length < per) a.push('—'); return a.join('\n'); };
  const pool = draftPool(q);
  const turnCap = d.captains[d.turn];
  let status, components;
  const cancel = dcBtn('Cancel draft', 'd:cancel', 4);
  if (d.phase === 'captains') {
    const open = d.captains.some(c => !c);
    status = '👑 **Choose captains.** The top two players by stats are captains by default. A captain can **Step down** so someone else can **Become captain** — sort it out in voice, then a captain presses **🪙 Coin toss**.';
    components = [dcRow([dcBtn('Step down as captain', 'd:down', 2), dcBtn('Become captain', 'd:become', 1, open ? {} : { disabled: true }), dcBtn('🪙 Coin toss', 'd:lock', 3, open ? { disabled: true } : {}), cancel])];
  } else if (d.phase === 'flip') {
    status = `🪙 **Coin toss** — **${discordEscape(d.flip.tosser)}** pressed Coin toss, so they call it. Pick **Heads** or **Tails**. The coin is flipped for you. Whoever calls it right chooses first pick or second pick.`;
    components = [dcRow([dcBtn('Heads', 'd:heads', 1), dcBtn('Tails', 'd:tails', 1), cancel])];
  } else if (d.phase === 'choose') {
    const f = d.flip;
    status = `🪙 ${discordEscape(f.caller)} called **${f.call}** — the coin landed on **${f.result.toUpperCase()}**!\n🎉 **${discordEscape(f.winner)}** called it right and chooses: **first pick**, or **second pick** (the second captain usually takes 2 picks).`;
    components = [dcRow([dcBtn('Take first pick', 'd:first', 3), dcBtn('Take second pick', 'd:second', 1), cancel])];
  } else {
    const f = d.flip;
    const mine = d.turn === 0 ? d.picks1 : d.picks2;
    status = `${f ? `🪙 ${discordEscape(f.caller)} called **${f.call}** — it landed **${f.result}**. ${discordEscape(f.winner)} chose **${f.choice === 'second' ? 'second pick' : 'first pick'}**.\n` : ''}▶ **${discordEscape(turnCap)}** is picking (${mine.length}/${per - 1}). They can pick one or more players, then press **Next pick** to pass the turn.`;
    const rows = [];
    for (let i = 0; i < 2; i++) {
      const chunk = pool.slice(i * 25, i * 25 + 25);
      if (chunk.length) rows.push(dcRow([{ type: 3, custom_id: 'd:pick:' + (i + 1), placeholder: i ? 'More players…' : `${turnCap}: pick a player…`, options: chunk.map(n => ({ label: n.slice(0, 100), value: n.slice(0, 100) })) }]));
    }
    rows.push(dcRow([dcBtn('Next pick', 'd:next', 1, d.turnPicks ? {} : { disabled: true }), dcBtn('Undo last pick', 'd:undo', 2, d.lastPick ? {} : { disabled: true }), cancel]));
    components = rows;
  }
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: '🏆 Lock in H3 — Captain Draft',
      description: status.slice(0, 3000),
      color: 0xfbbf24,
      fields: [
        { name: '🔴 Squad 1 (Red)', value: slots(d.captains[0], d.picks1), inline: true },
        { name: '🔵 Squad 2 (Blue)', value: slots(d.captains[1], d.picks2), inline: true },
        { name: `Available (${pool.length})`, value: pool.map(discordEscape).join(', ').slice(0, 1000) || '—' },
      ],
      footer: { text: 'Only the captain on the clock can pick' },
    }],
    components,
  };
}

function dcSquadsMessage(q) {
  const c = q.current;
  const line = n => {
    const m = (c.meta || {})[n] || {};
    const vk = ((q.squadVotes || {})[normalizeName(n)] || []).length;
    return `${m.captain ? '👑 ' : ''}**${discordEscape(n)}**${m.neutral ? ' · New' : m.role ? ' · ' + m.role : ''}${vk ? ` · 🗳️ ${vk}/${squadVotesNeeded(q)}` : ''}`;
  };
  const fields = [
    { name: '🔴 Squad 1 (Red)', value: c.squad1.map(line).join('\n').slice(0, 1000) || '—', inline: true },
    { name: '🔵 Squad 2 (Blue)', value: c.squad2.map(line).join('\n').slice(0, 1000) || '—', inline: true },
  ];
  if (c.maps && c.maps.games) {
    fields.push({ name: `🗺️ Maps — Best of ${c.maps.bo}`, value: c.maps.games.map((g, i) => `${i + 1}. ${g.mapName} — ${g.gametype}${g.isRepeat ? ' (repeat)' : ''}`).join('\n').slice(0, 1000) });
  }
  if (q.queue.length) fields.push({ name: 'In for next series', value: q.queue.map(p => discordEscape(p.name)).join(', ').slice(0, 1000) });
  const status = c.approved ? '✅ **Approved**' : '⚠️ **Not approved yet** — swap players if needed, then hit **Approve**.';
  const mapsSelect = { type: 3, custom_id: 's:maps', placeholder: c.maps ? '🗺️ Reroll maps…' : '🗺️ Generate maps…', options: MG_BO_OPTIONS.map(n => ({ label: `Best of ${n}`, value: String(n) })) };
  const buttons = c.approved
    ? [dcBtn('Trade players', 's:swap', 2), dcBtn('End series · new check-in', 's:finish', 4)]
    : [dcBtn('Swap players', 's:swap', 2), dcBtn('Vote out', 's:vote', 2, q.queue.length ? {} : { disabled: true }), dcBtn('✅ Approve squads', 's:approve', 3), dcBtn('End series', 's:finish', 4)];
  return {
    allowed_mentions: { parse: [] },
    embeds: [{
      title: '🔒 Lock in H3 — 4v4 Squads',
      description: `${c.balanceLabel || 'Squads generated'}${typeof c.gapPct === 'number' ? ` (${c.gapPct.toFixed(1)}% gap)` : ''}\n${status}`,
      color: c.approved ? 0x4ade80 : 0xfbbf24,
      fields,
      timestamp: new Date(c.createdAt).toISOString(),
      footer: { text: 'Anyone in the channel can swap or approve' },
    }],
    components: [dcRow(buttons), dcRow([mapsSelect])],
  };
}

// Administrator (0x8) or Manage Server (0x20), from the permissions Discord sends with each interaction.
function dcIsAdmin(it) {
  try { const p = BigInt((it.member && it.member.permissions) || '0'); return (p & 0x8n) !== 0n || (p & 0x20n) !== 0n; } catch (e) { return false; }
}
async function dcMatchTag(env, display) {
  const k = normalizeName(cleanQueueName(display));
  if (!k) return null;
  const lb = await sqLoadLeaderboard(env);
  for (const p of Object.values(lb)) { const n = p && (p.displayName || p.name); if (n && normalizeName(n) === k) return n; }
  return null;
}
function dcLev(a, b) {
  const m = a.length, n = b.length; if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
// Leaderboard tags that look like what the person typed (e.g. "kazarian" -> "Kazarian007").
async function dcSuggestTags(env, typed) {
  const t = normalizeName(cleanQueueName(typed));
  if (t.length < 3) return [];
  const lb = await sqLoadLeaderboard(env);
  const found = [];
  for (const p of Object.values(lb)) {
    const n = p && p.displayName; if (!n) continue;
    const k = normalizeName(n); if (k.length < 3) continue;
    const ratio = Math.min(k.length, t.length) / Math.max(k.length, t.length);
    let score = 0;
    if (k.startsWith(t) || t.startsWith(k)) score = 3 + ratio;
    else if (k.includes(t) || t.includes(k)) score = 2 + ratio;
    else if (k.length >= 5 && t.length >= 5 && dcLev(k, t) <= 2) score = 1 + ratio;
    if (score) found.push({ score, n, played: p.seriesPlayed || 0 });
  }
  return found.sort((a, b) => b.score - a.score || b.played - a.played).slice(0, 3).map(f => f.n);
}
async function dcTagChoices(env, typed) {
  const t = String(typed || '').toLowerCase();
  const lb = await sqLoadLeaderboard(env);
  const names = Object.values(lb).map(p => p && p.displayName).filter(Boolean);
  const starts = names.filter(n => n.toLowerCase().startsWith(t)), has = names.filter(n => !n.toLowerCase().startsWith(t) && n.toLowerCase().includes(t));
  return [...starts.sort(), ...has.sort()].slice(0, 25).map(n => ({ name: n.slice(0, 100), value: n.slice(0, 100) }));
}


async function handleQueueRoute({ request, url, env, ctx, origin, store, isAdmin }) {
    if (url.pathname === '/queue' || url.pathname.startsWith('/queue/')) { try { await tickLobby(env, store); } catch (e) { console.log('Lobby tick failed:', e && e.message); } }
    if (request.method === 'GET' && url.pathname === '/queue') {
      try { return jsonResponse(publicQueue(await loadQueue(env, store)), 200, origin); }
      catch (err) { return jsonResponse({ error: err.message }, 500, origin); }
    }

    if (request.method === 'POST' && url.pathname === '/queue/join') {
      try {
        const body = await request.json();
        const name = cleanQueueName(body.name);
        if (!name || !normalizeName(name)) throw new Error('Pick or type a gamertag first');
        const q = await loadQueue(env, store);
        if (q.queue.some(p => normalizeName(p.name) === normalizeName(name))) {
          return jsonResponse({ error: `${name} is already checked in`, alreadyIn: true, ...publicQueue(q) }, 409, origin);
        }
        if (q.queue.length >= QUEUE_MAX_LEN) throw new Error('The queue is full right now');
        q.queue.push({ name, joinedAt: Date.now() });
        await saveQueue(env, q, store);   // starts the countdown when the 8th player is in
        return jsonResponse({ ok: true, generated: false, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    // Vote to remove a player. Two cases (voting again retracts the vote):
    //  - someone waiting in the check-in list: voted on by the others waiting;
    //  - a player in the series that is being set up (before approval): voted on by the 8 players in it,
    //    and the player who has waited longest in the queue takes their place.
    if (request.method === 'POST' && url.pathname === '/queue/vote') {
      try {
        const { voter, target } = await request.json();
        const kv = normalizeName(cleanQueueName(voter)), kt = normalizeName(cleanQueueName(target));
        const q = await loadQueue(env, store);
        if (q.draft) throw new Error('Voting is paused while the captain draft is running');
        const vloc = kv ? locateQueuePlayer(q, kv) : null, tloc = kt ? locateQueuePlayer(q, kt) : null;
        if (!vloc) throw new Error('Only players who are checked in can vote');
        if (!tloc) throw new Error('That player is no longer in the queue');
        if (kv === kt) throw new Error("You can't vote on yourself");
        const inSquad = loc => loc.where === 's1' || loc.where === 's2';
        let removed = null, replacedBy = null;
        if (inSquad(tloc)) {
          if (q.current.approved) throw new Error('The squads are already approved — ask an admin to change them');
          if (!inSquad(vloc)) throw new Error('Only the players in this series can vote on its squads');
          if (!q.queue.length) throw new Error('Nobody is waiting in the queue to take their place');
          q.squadVotes = q.squadVotes || {};
          const list = q.squadVotes[kt] || [];
          q.squadVotes[kt] = list.includes(kv) ? list.filter(x => x !== kv) : list.concat(kv);
          if (q.squadVotes[kt].length >= squadVotesNeeded(q)) {
            const arr = tloc.where === 's1' ? q.current.squad1 : q.current.squad2;
            removed = arr[tloc.i];
            const next = q.queue.shift();
            replacedBy = next.name;
            arr[tloc.i] = next.name;
            delete q.squadVotes[kt];
            q.current.maps = q.current.maps || null;
            await rescoreQueueCurrent(env, q);
          }
        } else {
          if (vloc.where !== 'q') throw new Error('Only players waiting in the queue can vote on the queue');
          if (q.queue.length < 3) throw new Error('Voting needs at least 3 people in the queue');
          q.votes = q.votes || {};
          const list = q.votes[kt] || [];
          q.votes[kt] = list.includes(kv) ? list.filter(x => x !== kv) : list.concat(kv);
          if (q.votes[kt].length >= votesNeeded(q)) {
            removed = (q.queue.find(p => normalizeName(p.name) === kt) || {}).name;
            q.queue = q.queue.filter(p => normalizeName(p.name) !== kt);
            delete q.votes[kt];
          }
        }
        pruneQueueVotes(q); pruneSquadVotes(q);
        await saveQueue(env, q, store);
        return jsonResponse({ ok: true, removed, replacedBy, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    if (request.method === 'POST' && url.pathname === '/queue/leave') {
      try {
        const { name } = await request.json();
        const k = normalizeName(cleanQueueName(name));
        const q = await loadQueue(env, store);
        if (q.draft && draftTaken(q.draft).has(k)) throw new Error('You are a captain or already picked in the draft — ask an admin to cancel the draft first');
        q.queue = q.queue.filter(p => normalizeName(p.name) !== k);
        await saveQueue(env, q, store);
        return jsonResponse({ ok: true, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    // Start the series now instead of waiting for the countdown (anyone checked in), and the captain draft.
    if (request.method === 'POST' && url.pathname === '/queue/start') {
      try {
        const body = await request.json().catch(() => ({}));
        const q = await loadQueue(env, store);
        if (!isAdmin && !q.queue.some(p => normalizeName(p.name) === normalizeName(cleanQueueName(body.by || '')))) throw new Error('Only players who are checked in can start the series');
        if (!lobbyEligible(q)) throw new Error(q.current ? 'A series is already set up' : q.draft ? 'The draft is already running' : `Need ${QUEUE_SIZE} players checked in`);
        const kind = await startSeriesNow(env, q);
        await saveQueue(env, q, store);
        return jsonResponse({ ok: true, started: kind, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }
    if (request.method === 'POST' && url.pathname === '/queue/draft') {
      try {
        const body = await request.json();
        const q = await loadQueue(env, store);
        const out = await applyDraftOp(env, q, body, isAdmin);
        await saveQueue(env, q, store);
        return jsonResponse({ ok: true, ...out, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    // Maps for the current squads (4v4): generate the whole series, tweak single games, or
    // finish the series (clears the squads and maps so the page is ready for a fresh check-in).
    if (request.method === 'POST' && url.pathname === '/queue/maps/generate') {
      try {
        const { bo } = await request.json();
        const n = MG_BO_OPTIONS.includes(Number(bo)) ? Number(bo) : 5;
        const q = await loadQueue(env, store);
        if (!q.current) throw new Error('Generate squads first');
        q.current.maps = { bo: n, games: mgBuild4v4(n), generatedAt: Date.now() };
        await saveQueue(env, q, store);
        return jsonResponse({ ok: true, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    if (request.method === 'POST' && url.pathname === '/queue/maps/edit') {
      try {
        const { index, gametype, mapName } = await request.json();
        const q = await loadQueue(env, store);
        if (!q.current || !q.current.maps) throw new Error('No maps generated yet');
        const g = q.current.maps.games[Number(index)];
        if (!g) throw new Error('No such game');
        if (!MG_GAMETYPES.includes(gametype)) throw new Error('Unknown gametype');
        const valid = mgMapsFor(gametype);
        if (!valid.includes(mapName)) throw new Error(`${mapName} isn't available for ${gametype}`);
        g.gametype = gametype; g.mapName = mapName;
        mgRecompute(q.current.maps.games);
        await saveQueue(env, q, store);
        return jsonResponse({ ok: true, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    // Approve the squads: locks them for non-admins and posts them to Discord (once).
    if (request.method === 'POST' && url.pathname === '/queue/approve') {
      try {
        const body = await request.json().catch(() => ({}));
        const q = await loadQueue(env, store);
        if (!q.current) throw new Error('No squads to approve');
        if (body && body.id && body.id !== q.current.id) throw new Error('These squads changed — refresh and try again');
        if (q.current.approved) return jsonResponse({ ok: true, alreadyApproved: true, ...publicQueue(q) }, 200, origin);
        q.current.approved = true;
        q.current.approvedAt = Date.now();
        await saveQueue(env, q, store);
        if (!ctx.botActive) ctx.waitUntil(postSquadsToDiscord(env, q));
        return jsonResponse({ ok: true, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    if (request.method === 'POST' && url.pathname === '/queue/finish') {
      try {
        const q = await loadQueue(env, store);
        q.current = null;
        const generated = await maybeStartNextSeries(env, q);
        await saveQueue(env, q, store);
        return jsonResponse({ ok: true, generated, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    if (request.method === 'POST' && url.pathname === '/queue/remove') {
      if (!isAdmin) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { name } = await request.json();
        const k = normalizeName(cleanQueueName(name));
        const q = await loadQueue(env, store);
        if (q.draft && draftTaken(q.draft).has(k)) throw new Error('That player is a captain or already drafted — cancel the draft first');
        q.queue = q.queue.filter(p => normalizeName(p.name) !== k);
        await saveQueue(env, q, store);
        return jsonResponse({ ok: true, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    if (request.method === 'POST' && url.pathname === '/queue/clear') {
      if (!isAdmin) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { scope } = await request.json();
        const q = await loadQueue(env, store);
        if (scope === 'squads' || scope === 'all') { q.current = null; q.draft = null; }
        if (scope === 'queue' || scope === 'all') { q.queue = []; q.draft = null; }
        await saveQueue(env, q, store);
        return jsonResponse({ ok: true, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    // Swap two players: squad <-> squad, squad <-> someone in the queue, or queue order.
    if (request.method === 'POST' && url.pathname === '/queue/swap') {
      try {
        const { a, b } = await request.json();
        const q = await loadQueue(env, store);
        // Anyone can swap while there are squads. Before approval: squad <-> squad or squad <-> queue.
        // After approval: players can still trade between the two squads; only an admin can pull someone from the queue in.
        if (!isAdmin && !q.current) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
        const approvedNow = !!(q.current && q.current.approved);
        const pa = locateQueuePlayer(q, a), pb = locateQueuePlayer(q, b);
        if (!pa || !pb) throw new Error('One of those players is no longer in the queue or squads');
        if (pa.where === pb.where && pa.i === pb.i) throw new Error('Pick two different players');
        if (!isAdmin && pa.where === 'q' && pb.where === 'q') throw new Error('Pick at least one player from the squads');
        if (!isAdmin && approvedNow && (pa.where === 'q' || pb.where === 'q')) throw new Error('The squads are approved — you can trade players between the two squads. Ask an admin to bring someone in from the queue.');
        const get = p => p.where === 's1' ? q.current.squad1[p.i] : p.where === 's2' ? q.current.squad2[p.i] : q.queue[p.i];
        const set = (p, v) => { if (p.where === 's1') q.current.squad1[p.i] = v; else if (p.where === 's2') q.current.squad2[p.i] = v; else q.queue[p.i] = v; };
        const va = get(pa), vb = get(pb);
        // squads hold plain names; the queue holds {name, joinedAt} objects
        const asName = v => (typeof v === 'string' ? v : v.name);
        const toSlot = (p, name, orig) => (p.where === 'q' ? { name, joinedAt: (typeof orig === 'object' ? orig.joinedAt : Date.now()) } : name);
        set(pa, toSlot(pa, asName(vb), va));
        set(pb, toSlot(pb, asName(va), vb));
        if (q.current) await rescoreQueueCurrent(env, q);
        await saveQueue(env, q, store);
        // after approval, tell the channel (bot) or re-post the squads (webhook)
        let postApproval = null;
        if (approvedNow && !(pa.where !== 'q' && pb.where !== 'q' && pa.where === pb.where)) {
          const nA = asName(va), nB = asName(vb);
          postApproval = (pa.where === 'q' || pb.where === 'q')
            ? { queue: true, in: pa.where === 'q' ? nA : nB, out: pa.where === 'q' ? nB : nA }
            : { queue: false, a: nA, b: nB };
          if (!ctx.botActive) ctx.waitUntil(postSquadsToDiscord(env, q));
        }
        return jsonResponse({ ok: true, postApproval, ...publicQueue(q) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }
  return null;
}

// Durable Object: single instance holds the queue, requests are processed strictly one at a time.
export class QueueRoom {
  constructor(state, env) {
    this.state = state; this.env = env;
    this.chain = Promise.resolve(); this.syncChain = Promise.resolve();
    const storage = state.storage;
    this.store = { get: () => storage.get('q'), put: raw => storage.put('q', raw) };
  }
  fetch(request) {
    const run = this.chain.then(() => this._handle(request)).then(async res => { await this._armAlarm(); return res; });
    this.chain = run.catch(() => {});
    return run;
  }
  // The countdown ends on its own: the alarm wakes the Durable Object, which starts the series and updates Discord.
  async alarm() {
    const run = this.chain.then(async () => {
      try { if (await tickLobby(this.env, this.store)) this._scheduleSync(); } catch (e) { console.log('Alarm tick failed:', e && e.message); }
      await this._armAlarm();
    });
    this.chain = run.catch(() => {});
    return run;
  }
  async _armAlarm() {
    try {
      const raw = await this.state.storage.get('q');
      const q = raw ? JSON.parse(raw) : null;
      if (q && q.lobby && q.lobby.endsAt) await this.state.storage.setAlarm(Math.max(Date.now() + 500, q.lobby.endsAt));
      else await this.state.storage.deleteAlarm();
    } catch (e) { /* alarms unavailable: the next request still starts the series */ }
  }
  _ctx(botActive) { return { waitUntil: p => this.state.waitUntil(p), botActive: !!botActive }; }
  async _handle(request) {
    const url = new URL(request.url);
    const origin = request.headers.get('X-Queue-Origin') || null;
    const isAdmin = request.headers.get('X-Queue-Admin') === '1';
    if (url.pathname === '/discord/interaction') {
      try { return await this._discord(request); }
      catch (e) { console.log('Discord interaction failed:', e && e.message); return dcJson(dcEphemeral('Something went wrong — try again in a moment.')); }
    }
    const dc = await this.state.storage.get('dc');
    const botActive = !!(this.env.DISCORD_BOT_TOKEN && dc && dc.channelId);
    let webName = null;
    if (request.method === 'POST' && (url.pathname === '/queue/join' || url.pathname === '/queue/leave')) { try { webName = (await request.clone().json()).name; } catch (e) { /* ignore */ } }
    const res = await handleQueueRoute({ request, url, env: this.env, ctx: this._ctx(botActive), origin, store: this.store, isAdmin });
    if (webName && res && res.ok) await this._setIn(webName, null);
    if (res && request.method === 'POST' && res.ok && botActive) {
      this._scheduleSync();
      if (url.pathname === '/queue/vote') { try { const j = await res.clone().json(); await this._announceVote(j); } catch (e) { /* ignore */ } }
      if (url.pathname === '/queue/swap') { try { const j = await res.clone().json(); if (j && j.postApproval) await this._announceTrade(j.postApproval); } catch (e) { /* ignore */ } }
    }
    return res || jsonResponse({ error: 'Not found' }, 404, origin);
  }

  // ── Discord ──
  _scheduleSync() {
    this.syncChain = this.syncChain.then(() => this._sync()).catch(e => console.log('Discord sync failed:', e && e.message));
    this.state.waitUntil(this.syncChain);
  }
  async _sync() {
    const env = this.env, storage = this.state.storage;
    if (!env.DISCORD_BOT_TOKEN) return;
    const dc = await storage.get('dc');
    if (!dc || !dc.channelId) return;
    const q = await loadQueue(env, this.store);
    const post = async payload => dcApi(env, 'POST', `/channels/${dc.channelId}/messages`, payload);
    const edit = async (id, payload) => dcApi(env, 'PATCH', `/channels/${dc.channelId}/messages/${id}`, payload);
    let dirty = false;
    try { await edit(dc.queueMsgId, dcQueueMessage(q)); }
    catch (e) { if (e.status === 404) { const m = await post(dcQueueMessage(q)); dc.queueMsgId = m.id; dirty = true; } else throw e; }
    if (q.draft) {
      const payload = dcDraftMessage(q);
      if (dc.draftFor !== q.draft.id || !dc.draftMsgId) {
        if (dc.draftMsgId) { try { await edit(dc.draftMsgId, { content: '*Draft closed.*', components: [] }); } catch (e) { /* gone */ } }
        const byTag = (await this.state.storage.get('dcin')) || {};
        const ids = [];
        const who = q.draft.captains.map(n => { const id = n && byTag[normalizeName(n)]; if (id) ids.push(id); return id ? `<@${id}>` : discordEscape(n); });
        const m = await post({ ...payload, content: `🏆 **Captain draft!** ${q.queue.length} players are in. Default captains: ${who.join(' and ')}. Sort out the captains in voice, then lock them in.`.slice(0, 1900), allowed_mentions: { users: [...new Set(ids)] } });
        dc.draftMsgId = m.id; dc.draftFor = q.draft.id; dirty = true;
      } else {
        try { await edit(dc.draftMsgId, payload); }
        catch (e) { if (e.status === 404) { const m = await post(payload); dc.draftMsgId = m.id; dirty = true; } else throw e; }
      }
    } else if (dc.draftMsgId) {
      try { await edit(dc.draftMsgId, { content: q.current ? '*Draft finished.*' : '*Draft cancelled.*', components: [] }); } catch (e) { /* gone */ }
      dc.draftMsgId = null; dc.draftFor = null; dirty = true;
    }
    if (q.current) {
      const payload = dcSquadsMessage(q);
      if (dc.squadsFor !== q.current.id || !dc.squadsMsgId) {
        if (dc.squadsMsgId) { try { await edit(dc.squadsMsgId, { content: '*Series finished.*', components: [] }); } catch (e) { /* gone */ } }
        const m = await post(payload); dc.squadsMsgId = m.id; dc.squadsFor = q.current.id; dirty = true;
        // Tell the 8 players the series is ready: ping everyone we know a Discord account for, list the rest by name.
        try {
          const byTag = (await this.state.storage.get('dcin')) || {};
          const ids = [], names = [];
          [...q.current.squad1, ...q.current.squad2].forEach(n => { const id = byTag[normalizeName(n)]; if (id) ids.push(id); else names.push(n); });
          const unique = [...new Set(ids)];
          const content = `🔔 **${QUEUE_SIZE}/${QUEUE_SIZE} — the series is ready!** ${unique.map(id => `<@${id}>`).join(' ')}${names.length ? `\n${names.map(discordEscape).join(', ')} (checked in on the website — keep an eye on the channel)` : ''}\nSquads are above — swap if needed, then hit **Approve**.`;
          await dcApi(env, 'POST', `/channels/${dc.channelId}/messages`, { content: content.slice(0, 1900), allowed_mentions: { users: unique }, message_reference: { message_id: m.id, fail_if_not_exists: false } });
        } catch (e) { console.log('Ready ping failed:', e && e.message); }
      } else {
        try { await edit(dc.squadsMsgId, payload); }
        catch (e) { if (e.status === 404) { const m = await post(payload); dc.squadsMsgId = m.id; dirty = true; } else throw e; }
      }
    } else if (dc.squadsMsgId) {
      try { await edit(dc.squadsMsgId, { content: '*Series finished.*', components: [] }); } catch (e) { /* message gone */ }
      dc.squadsMsgId = null; dc.squadsFor = null; dirty = true;
    }
    if (dirty) await storage.put('dc', dc);
  }
  async _route(path, body, isAdmin) {
    const dc = await this.state.storage.get('dc');
    const request = new Request('https://queue.internal' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    const res = await handleQueueRoute({ request, url: new URL(request.url), env: this.env, ctx: this._ctx(!!(dc && dc.channelId)), origin: null, store: this.store, isAdmin: !!isAdmin });
    const json = res ? await res.json().catch(() => ({})) : { error: 'Not found' };
    if (res && res.ok) {
      if (path === '/queue/join' && body && body.by) await this._setIn(body.name, body.by);
      if (path === '/queue/leave' && body && body.name) await this._setIn(body.name, null);
      this._scheduleSync();
    }
    return { ok: !!(res && res.ok), status: res ? res.status : 404, json };
  }
  // Which Discord account actually checked in as this tag (only these get pinged; a saved /mytag alone never does).
  async _setIn(tag, uid) {
    const m = (await this.state.storage.get('dcin')) || {};
    const k = normalizeName(tag || '');
    if (uid) m[k] = uid; else delete m[k];
    await this.state.storage.put('dcin', m);
  }
  async _users() { return (await this.state.storage.get('dcusers')) || {}; }
  async _setTag(uid, tag) { const u = await this._users(); u[uid] = tag; await this.state.storage.put('dcusers', u); }

  async _discord(request) {
    const it = await request.json();
    const user = (it.member && it.member.user) || it.user || {};
    const uid = user.id;
    const display = (it.member && it.member.nick) || user.global_name || user.username || '';
    const T = it.type;
    const ack = text => (T === 3 ? { type: 6 } : dcEphemeral(text));
    const fail = (r, fallback) => dcEphemeral('⚠️ ' + ((r && r.json && r.json.error) || fallback || 'That did not work.'));
    const suggestPrompt = (typed, suggestions) => dcJson(dcEphemeral(
      `I couldn't find **${discordEscape(typed)}** on the leaderboard. Is one of these you?`,
      [dcRow([
        ...suggestions.map(n => dcBtn(n.slice(0, 80), ('q:tag:ok:' + n).slice(0, 100), 3)),
        dcBtn(`Join as "${typed}" (new)`.slice(0, 80), ('q:tag:ok:' + typed).slice(0, 100), 2),
        dcBtn('Type a different tag', 'q:tag:pick', 2),
      ].slice(0, 5))]));
    const tagPrompt = async () => {
      const clean = cleanQueueName(display);
      if (!clean) return this._modal();
      const sug = await dcSuggestTags(this.env, clean);
      if (sug.length) return suggestPrompt(clean, sug);
      return dcJson(dcEphemeral(`I couldn't match **${discordEscape(clean)}** to a gamertag on the leaderboard. Join as **${discordEscape(clean)}**, or use a different tag?`, [dcRow([
        dcBtn(`Join as ${clean}`.slice(0, 80), ('q:tag:ok:' + clean).slice(0, 100), 3), dcBtn('Use a different tag', 'q:tag:pick', 2)])]));
    };
    const join = async () => {
      const users = await this._users();
      let tag = users[uid];
      if (!tag) { tag = await dcMatchTag(this.env, display); if (tag) await this._setTag(uid, tag); else return await tagPrompt(); }
      const r = await this._route('/queue/join', { name: tag, by: uid });
      return dcJson(r.ok ? ack(`✅ You're checked in as **${discordEscape(tag)}**.`) : fail(r));
    };
    const leave = async () => {
      const tag = (await this._users())[uid];
      if (!tag) return dcJson(dcEphemeral("You're not checked in."));
      const r = await this._route('/queue/leave', { name: tag });
      return dcJson(r.ok ? ack('👋 You left the queue.') : fail(r));
    };

    // slash commands
    if (T === 2) {
      const name = it.data && it.data.name;
      if (name === 'queue') {
        const q = await loadQueue(this.env, this.store);
        const old = await this.state.storage.get('dc');
        let m;
        try { m = await dcApi(this.env, 'POST', `/channels/${it.channel_id}/messages`, dcQueueMessage(q)); }
        catch (e) {
          const why = e.status === 401 ? 'The bot token is missing or wrong — re-check the DISCORD_BOT_TOKEN secret.'
            : e.status === 403 ? "The bot can't post in this channel. In the channel's settings → Permissions, add the Queue bot and allow View Channel, Send Messages, Embed Links and Read Message History."
            : e.status === 404 ? "The bot can't see this channel — make sure the Queue bot is in the server (redo the invite link) and can view this channel."
            : e.message;
          return dcJson(dcEphemeral('⚠️ Could not post the queue: ' + why));
        }
        await this.state.storage.put('dc', { channelId: it.channel_id, queueMsgId: m.id, squadsMsgId: null, squadsFor: null });
        if (old && old.queueMsgId) { try { await dcApi(this.env, 'DELETE', `/channels/${old.channelId}/messages/${old.queueMsgId}`); } catch (e) { /* ignore */ } }
        if (q.current) this._scheduleSync();
        return dcJson(dcEphemeral('✅ Queue posted. The bot will keep it up to date in this channel.'));
      }
      if (name === 'join') return join();
      if (name === 'leave') return leave();
      if (name === 'mytag') {
        const opt = ((it.data.options || []).find(o => o.name === 'gamertag') || {}).value;
        const tag = cleanQueueName(opt);
        if (!tag) return dcJson(dcEphemeral('Type your gamertag.'));
        const match = await dcMatchTag(this.env, tag);
        const finalTag = match || tag;
        const oldTag = (await this._users())[uid];
        await this._setTag(uid, finalTag);
        const renamed = await this._renameEntry(uid, oldTag, finalTag);
        const sug = match ? [] : await dcSuggestTags(this.env, tag);
        return dcJson(dcEphemeral(`✅ The queue will use **${discordEscape(finalTag)}** for you.${renamed ? ' I also updated your spot in the queue/series.' : ''}${match ? '' : sug.length ? ` ⚠️ That isn't on the leaderboard — did you mean ${sug.map(n => `**${discordEscape(n)}**`).join(', ')}? Run /mytag again with the right one.` : " (That tag isn't on the leaderboard yet — fine for new players.)"}`));
      }
      return dcJson(dcEphemeral('Unknown command.'));
    }
    // autocomplete
    if (T === 4) {
      const focused = ((it.data.options || []).find(o => o.focused) || {}).value || '';
      return dcJson({ type: 8, data: { choices: await dcTagChoices(this.env, focused) } });
    }
    // modal
    if (T === 5 && it.data.custom_id === 'q:tagModal') {
      const val = it.data.components[0].components[0].value;
      const clean = cleanQueueName(val);
      if (!clean) return dcJson(dcEphemeral('Type your gamertag.'));
      let tag = await dcMatchTag(this.env, clean);
      if (!tag) { const sug = await dcSuggestTags(this.env, clean); if (sug.length) return suggestPrompt(clean, sug); tag = clean; }
      await this._setTag(uid, tag);
      const r = await this._route('/queue/join', { name: tag, by: uid });
      return dcJson(r.ok ? dcEphemeral(`✅ You're in as **${discordEscape(tag)}**. Change it anytime with /mytag.`) : fail(r));
    }
    // buttons + selects
    if (T === 3) {
      const id = it.data.custom_id || '';
      const values = it.data.values || [];
      if (id === 'q:join') return join();
      if (id === 'q:leave') return leave();
      if (id.startsWith('q:tag:ok:')) {
        const tag = cleanQueueName(id.slice('q:tag:ok:'.length));
        if (!tag) return dcJson(dcEphemeral('Type your gamertag.'));
        await this._setTag(uid, tag);
        const r = await this._route('/queue/join', { name: tag, by: uid });
        return dcJson(r.ok ? { type: 7, data: { content: `✅ You're in as **${discordEscape(tag)}**. Change it anytime with /mytag.`, components: [] } } : fail(r));
      }
      if (id === 'q:tag:pick') return this._modal();
      if (id === 'q:start') {
        const tag = (await this._users())[uid];
        if (!tag) return dcJson(dcEphemeral('Click **Join** first so I know who you are.'));
        const r = await this._route('/queue/start', { by: tag });
        return dcJson(r.ok ? { type: 6 } : fail(r));
      }
      if (id.startsWith('d:')) {
        const q = await loadQueue(this.env, this.store);
        const d = q.draft;
        if (!d) return dcJson(dcEphemeral('There is no draft running right now.'));
        const tag = (await this._users())[uid];
        const dcin = (await this.state.storage.get('dcin')) || {};
        const inQ = n => !!n && q.queue.some(p => normalizeName(p.name) === normalizeName(n));
        // act as a captain: either it is you, or the captain checked in on the website (no Discord account known) and you are in the queue
        const actFor = capName => {
          if (!capName) return null;
          if (tag && normalizeName(tag) === normalizeName(capName)) return capName;
          if (!dcin[normalizeName(capName)] && inQ(tag)) return capName;
          return null;
        };
        if (id === 'd:cancel') {
          if (!(await this._isStaff(it))) return dcJson(dcEphemeral('Only admins, moderators and enforcers can cancel the draft.'));
          const r = await this._route('/queue/draft', { op: 'cancel' }, true);
          if (r.ok) await this._log(uid, '🛑 Draft cancelled');
          return dcJson(r.ok ? { type: 6 } : fail(r));
        }
        if (!tag) return dcJson(dcEphemeral('Click **Join** (or use `/mytag`) first so I know who you are.'));
        let body;
        if (id === 'd:down') body = { op: 'down', by: tag };
        else if (id === 'd:become') body = { op: 'become', by: tag };
        else if (id === 'd:lock') {
          const by = actFor(d.captains[0]) || actFor(d.captains[1]);
          if (!by) return dcJson(dcEphemeral('Only a captain can start the coin toss.'));
          body = { op: 'lock', by };
        }
        else if (id === 'd:heads' || id === 'd:tails') {
          const tosser = d.flip && d.flip.tosser;
          const by = actFor(tosser);
          if (!by) return dcJson(dcEphemeral(`${tosser} pressed Coin toss, so they call Heads or Tails.`));
          body = { op: 'flip', by, call: id === 'd:heads' ? 'heads' : 'tails' };
        } else if (id === 'd:first' || id === 'd:second') {
          const win = d.flip && d.flip.winner;
          const by = actFor(win);
          if (!by) return dcJson(dcEphemeral(`${win} won the toss, so ${win} chooses.`));
          body = { op: 'choose', by, order: id === 'd:second' ? 'second' : 'first' };
        } else if (id.startsWith('d:pick')) {
          const by = actFor(d.captains[d.turn]);
          if (!by) return dcJson(dcEphemeral(`It is ${d.captains[d.turn]}'s pick.`));
          body = { op: 'pick', by, player: values[0] };
        } else if (id === 'd:next') {
          const by = actFor(d.captains[d.turn]);
          if (!by) return dcJson(dcEphemeral(`It is ${d.captains[d.turn]}'s turn.`));
          body = { op: 'next', by };
        } else if (id === 'd:undo') {
          const by = actFor(d.captains[0]) || actFor(d.captains[1]);
          if (!by) return dcJson(dcEphemeral('Only a captain can undo a pick.'));
          body = { op: 'undo', by };
        } else return dcJson({ type: 6 });
        const r = await this._route('/queue/draft', body);
        return dcJson(r.ok ? { type: 6 } : fail(r));
      }
      if (id === 'q:vote' || id === 's:vote') {
        const tag = (await this._users())[uid];
        const q = await loadQueue(this.env, this.store);
        const me = tag ? locateQueuePlayer(q, tag) : null;
        if (!me) return dcJson(dcEphemeral('Only players who are checked in can vote.'));
        let options;
        if ((me.where === 's1' || me.where === 's2') && q.current && !q.current.approved) {
          if (!q.queue.length) return dcJson(dcEphemeral('Nobody is waiting in the queue to take a spot, so there is nobody to vote in.'));
          options = squadNames(q).filter(n => normalizeName(n) !== normalizeName(tag)).map(n => { const v = ((q.squadVotes || {})[normalizeName(n)] || []).length; return { label: n.slice(0, 100), value: n.slice(0, 100), description: `${v}/${squadVotesNeeded(q)} votes · next in queue takes the spot` }; });
        } else if (me.where === 'q') {
          if (q.queue.length < 3) return dcJson(dcEphemeral('Voting needs at least 3 people in the queue.'));
          options = q.queue.filter(p => normalizeName(p.name) !== normalizeName(tag)).slice(0, 25).map(p => { const v = ((q.votes || {})[normalizeName(p.name)] || []).length; return { label: p.name.slice(0, 100), value: p.name.slice(0, 100), description: v ? `${v}/${votesNeeded(q)} votes` : undefined }; });
        } else return dcJson(dcEphemeral('The squads are already approved — ask an admin to change them.'));
        return dcJson(dcEphemeral('Who should be voted out? (Pick again to take your vote back.)', [dcRow([{ type: 3, custom_id: 'q:voteSel', placeholder: 'Choose a player…', options: options.slice(0, 25) }])]));
      }
      if (id === 'q:voteSel') {
        const tag = (await this._users())[uid];
        const r = await this._route('/queue/vote', { voter: tag || '', target: values[0] });
        const msg = r.ok ? (r.json.removed ? `🗳️ ${discordEscape(r.json.removed)} was voted out.` : '🗳️ Vote recorded (or taken back).') : '⚠️ ' + ((r.json && r.json.error) || 'Vote failed.');
        if (r.ok) await this._announceVote(r.json);
        return dcJson({ type: 7, data: { content: msg, components: [] } });
      }
      if (id === 'q:end') {
        const q = await loadQueue(this.env, this.store);
        if (!q.current) return dcJson(dcEphemeral('There is no series in progress.'));
        const r = await this._route('/queue/finish', {});
        if (r.ok) await this._log(uid, '🏁 Series ended');
        return dcJson(r.ok ? { type: 6 } : fail(r));
      }
      if (id === 'q:reset') {
        if (!(await this._isStaff(it))) return dcJson(dcEphemeral('Only admins, moderators and enforcers can reset the queue. Use **End series** to finish a series.'));
        return dcJson(dcEphemeral('Reset clears **everyone** from the queue and removes the current squads and maps. Are you sure?', [dcRow([dcBtn('Yes, reset everything', 'q:reset:ok', 4)])]));
      }
      if (id === 'q:reset:ok') {
        if (!(await this._isStaff(it))) return dcJson(dcEphemeral('Only admins, moderators and enforcers can reset the queue.'));
        const r = await this._route('/queue/clear', { scope: 'all' }, true);
        if (r.ok) await this._log(uid, '🔄 Queue reset');
        return dcJson({ type: 7, data: { content: r.ok ? '✅ Queue reset — a fresh check-in is open.' : '⚠️ ' + ((r.json && r.json.error) || 'Reset failed.'), components: [] } });
      }
      if (id === 's:approve' || id === 's:finish' || id === 's:maps') {
        const q = await loadQueue(this.env, this.store);
        let r;
        if (id === 's:approve') r = await this._route('/queue/approve', { id: q.current && q.current.id });
        else if (id === 's:finish') { r = await this._route('/queue/finish', {}); if (r.ok) await this._log(uid, '🏁 Series ended'); }
        else r = await this._route('/queue/maps/generate', { bo: Number(values[0]) });
        return dcJson(r.ok ? { type: 6 } : fail(r));
      }
      if (id === 's:swap') {
        const q = await loadQueue(this.env, this.store);
        if (!q.current) return dcJson(dcEphemeral('There are no squads to swap.'));
        const all = [...q.current.squad1.map(n => [n, 'Squad 1']), ...q.current.squad2.map(n => [n, 'Squad 2']), ...(q.current.approved ? [] : q.queue.map(p => [p.name, 'Next series']))].slice(0, 25);
        return dcJson(dcEphemeral(q.current.approved ? 'Trade — pick the first player:' : 'Swap — pick the first player:', [dcRow([{ type: 3, custom_id: 's:swapA', placeholder: 'First player…', options: all.map(([n, w2]) => ({ label: n.slice(0, 100), value: n.slice(0, 100), description: w2 })) }])]));
      }
      if (id === 's:swapA') {
        const a = values[0];
        const q = await loadQueue(this.env, this.store);
        if (!q.current) return dcJson({ type: 7, data: { content: 'Squads changed — start the swap again.', components: [] } });
        const all = [...q.current.squad1.map(n => [n, 'Squad 1']), ...q.current.squad2.map(n => [n, 'Squad 2']), ...(q.current.approved ? [] : q.queue.map(p => [p.name, 'Next series']))].filter(([n]) => n !== a).slice(0, 25);
        return dcJson({ type: 7, data: { content: `Swap **${discordEscape(a)}** with…`, components: [dcRow([{ type: 3, custom_id: ('s:swapB:' + a).slice(0, 100), placeholder: 'Second player…', options: all.map(([n, w2]) => ({ label: n.slice(0, 100), value: n.slice(0, 100), description: w2 })) }])] } });
      }
      if (id.startsWith('s:swapB:')) {
        const a = id.slice('s:swapB:'.length), b = values[0];
        const r = await this._route('/queue/swap', { a, b });
        if (r.ok && r.json && r.json.postApproval) await this._announceTrade(r.json.postApproval);
        return dcJson({ type: 7, data: { content: r.ok ? `✅ Swapped **${discordEscape(a)}** ↔ **${discordEscape(b)}**.` : '⚠️ ' + ((r.json && r.json.error) || 'Swap failed.'), components: [] } });
      }
    }
    return dcJson({ type: 6 });
  }
  // Staff = Discord Administrator / Manage Server, or a role named Moderator, Enforcer or Admin.
  async _isStaff(it) {
    if (dcIsAdmin(it)) return true;
    const mine = (it.member && it.member.roles) || [];
    if (!mine.length || !it.guild_id) return false;
    const cacheKey = 'roles:' + it.guild_id;
    let cache = await this.state.storage.get(cacheKey);
    if (!cache || Date.now() - cache.at > 10 * 60 * 1000) {
      try {
        const roles = await dcApi(this.env, 'GET', `/guilds/${it.guild_id}/roles`);
        cache = { at: Date.now(), staff: roles.filter(r => /moderator|enforcer|admin/i.test(r.name || '')).map(r => r.id) };
        await this.state.storage.put(cacheKey, cache);
      } catch (e) { console.log('Could not read roles:', e && e.message); return false; }
    }
    return mine.some(id => cache.staff.includes(id));
  }
  // A player was voted out of the series and someone from the queue took the spot: say so and ping the newcomer.
  async _announceVote(json) {
    try {
      if (!json || !json.replacedBy) return;
      const dc = await this.state.storage.get('dc');
      if (!dc || !dc.channelId) return;
      const id = ((await this.state.storage.get('dcin')) || {})[normalizeName(json.replacedBy)];
      await dcApi(this.env, 'POST', `/channels/${dc.channelId}/messages`, {
        content: `🗳️ **${discordEscape(json.removed)}** was voted out of the series — **${id ? `<@${id}>` : discordEscape(json.replacedBy)}** is in! Squads have been updated above.`,
        allowed_mentions: { users: id ? [id] : [] },
      });
    } catch (e) { console.log('Vote notice failed:', e && e.message); }
  }
  // Players traded teams (or an admin swapped someone in) after the squads were approved: tell the channel.
  async _announceTrade(t) {
    try {
      const dc = await this.state.storage.get('dc');
      if (!dc || !dc.channelId || !t) return;
      const dcin = (await this.state.storage.get('dcin')) || {};
      const ids = [];
      const m = n => { const id = dcin[normalizeName(n)]; if (id) { ids.push(id); return `<@${id}>`; } return `**${discordEscape(n)}**`; };
      const content = t.queue
        ? `🔄 **Squads updated after approval:** ${m(t.in)} is in for ${m(t.out)}. See the squads above.`
        : `🔄 **Squads updated after approval:** ${m(t.a)} ↔ ${m(t.b)} traded teams. See the squads above.`;
      await dcApi(this.env, 'POST', `/channels/${dc.channelId}/messages`, { content: content.slice(0, 1900), allowed_mentions: { users: [...new Set(ids)] } });
    } catch (e) { console.log('Trade notice failed:', e && e.message); }
  }
  // Someone corrected their gamertag while checked in: rename their queue entry / draft squad slot (keeps their place).
  async _renameEntry(uid, oldTag, newTag) {
    if (!oldTag || normalizeName(oldTag) === normalizeName(newTag)) return false;
    const q = await loadQueue(this.env, this.store);
    const kn = normalizeName(newTag), ko = normalizeName(oldTag);
    if (locateQueuePlayer(q, kn)) return false; // new tag is already checked in somewhere
    const users = await this._users();
    if (Object.keys(users).some(id => id !== uid && normalizeName(users[id]) === ko)) return false; // another Discord account uses the old tag too
    let changed = false;
    q.queue.forEach(p => { if (normalizeName(p.name) === ko) { p.name = newTag; changed = true; } });
    if (q.current && !q.current.approved) {
      const sub = arr => arr.map(n => (normalizeName(n) === ko ? (changed = true, newTag) : n));
      q.current.squad1 = sub(q.current.squad1); q.current.squad2 = sub(q.current.squad2);
      if (changed) await rescoreQueueCurrent(this.env, q);
    }
    if (changed) { await saveQueue(this.env, q, this.store); this._scheduleSync(); }
    return changed;
  }
  // Short audit line in the queue channel (names the person without pinging them).
  async _log(uid, text) {
    try {
      const dc = await this.state.storage.get('dc');
      if (!dc || !dc.channelId) return;
      await dcApi(this.env, 'POST', `/channels/${dc.channelId}/messages`, { content: `${text} by <@${uid}> · <t:${Math.floor(Date.now() / 1000)}:t>`, allowed_mentions: { parse: [] } });
    } catch (e) { console.log('Audit line failed:', e && e.message); }
  }
  _modal() {
    return dcJson({ type: 9, data: { custom_id: 'q:tagModal', title: 'Your gamertag', components: [dcRow([{ type: 4, custom_id: 'tag', label: 'Gamertag (as it shows in game)', style: 1, min_length: 2, max_length: 24, required: true }])] } });
  }
}
function dcJson(obj) { return new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } }); }

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const url = new URL(request.url);

    if (url.hostname === 'www.lockinh3.com') {
      url.hostname = 'lockinh3.com';
      return Response.redirect(url.toString(), 301);
    }

    // Site pages and media (e.g. /, /leaderboard.html, /season-recap.mp4).
    if (request.method === 'GET' || request.method === 'HEAD') {
      const path = url.pathname === '/' ? '/index.html' : url.pathname;
      const ogImg = /^\/og\/([a-z2-9]{4,10})\.png$/.exec(url.pathname);
      if (ogImg) return serveReportImage(request, env, ogImg[1]);
      const rid = url.searchParams.get('r');
      if (path === '/index.html' && rid && OG_ID_RE.test(rid)) return serveReportPage(request, env, rid);
      if (SITE_FILES[path]) return serveSiteFile(request, path);
      if (path === '/index.html/' || path === '/lockinh3/' || path === '/lockinh3') {
        return Response.redirect(`${SITE_ORIGIN}/${url.search}`, 301);
      }
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: cors(ALLOWED_ORIGINS.has(origin) ? origin : ALLOWED_ORIGIN) });
    }

    // Discord calls this directly (no Origin header); trust only a valid signature.
    if (request.method === 'POST' && url.pathname === '/discord/interactions') {
      const bodyText = await request.text();
      if (!(await verifyDiscordSignature(request, bodyText, env))) return new Response('invalid request signature', { status: 401 });
      let it; try { it = JSON.parse(bodyText); } catch (e) { return new Response('bad request', { status: 400 }); }
      if (it.type === 1) return dcJson({ type: 1 });
      if (!env.QUEUE_ROOM) return dcJson(dcEphemeral('The queue bot needs the QUEUE_ROOM Durable Object binding.'));
      const stub = env.QUEUE_ROOM.get(env.QUEUE_ROOM.idFromName('4v4'));
      return stub.fetch(new Request('https://queue.internal/discord/interaction', { method: 'POST', body: bodyText, headers: { 'Content-Type': 'application/json' } }));
    }

    // API calls must come from the site itself. Browsers omit the Origin header on
    // same-origin GET requests, so those are recognised by Sec-Fetch-Site instead.
    const sameOrigin = !origin && request.headers.get('Sec-Fetch-Site') === 'same-origin';
    if (!ALLOWED_ORIGINS.has(origin) && !sameOrigin) {
      return new Response('Forbidden', { status: 403 });
    }

    // ── POST /discord/register (admin): (re)register the slash commands with Discord ─────
    if (request.method === 'POST' && url.pathname === '/discord/register') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        if (!env.DISCORD_APP_ID || !env.DISCORD_BOT_TOKEN) throw new Error('Add the DISCORD_APP_ID and DISCORD_BOT_TOKEN secrets first');
        const out = await dcApi(env, 'PUT', `/applications/${env.DISCORD_APP_ID}/commands`, DC_COMMANDS);
        return jsonResponse({ ok: true, commands: (out || []).map(c => c.name) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    // ── POST /app/auth ───────────────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/app/auth') {
      try {
        const { password } = await request.json();
        if (!password) return jsonResponse({ error: 'No password provided' }, 400, origin);
        if (password !== env.APP_PASSWORD) return jsonResponse({ error: 'Incorrect password' }, 401, origin);
        const token = await generateAppToken(env);
        return jsonResponse({ token }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /admin/auth ─────────────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/admin/auth') {
      try {
        const { password } = await request.json();
        if (!password) return jsonResponse({ error: 'No password provided' }, 400, origin);
        if (password !== env.ADMIN_PASSWORD) return jsonResponse({ error: 'Incorrect password' }, 401, origin);
        const token = await generateAdminToken(env);
        return jsonResponse({ token }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /analyze ────────────────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/analyze') {
      try {
        const body = await request.json();
        const resp = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': env.ANTHROPIC_API_KEY,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(body),
        });
        const data = await resp.json();
        return jsonResponse(data, resp.status, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /save ───────────────────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/save') {
      try {
        const body = await request.text();
        const parsed = JSON.parse(body);
        if (!Array.isArray(parsed)) throw new Error('Invalid data');
        if (body.length > 512 * 1024) throw new Error('Data too large');
        let id, attempts = 0;
        do {
          id = randomId(6);
          const existing = await env.REPORTS.get(id);
          if (!existing) break;
          attempts++;
        } while (attempts < 5);
        await env.REPORTS.put(id, body, { expirationTtl: 60 * 60 * 24 * 90 });
        return jsonResponse({ id }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── GET /report ──────────────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/report') {
      const id = url.searchParams.get('id');
      if (!id || !/^[a-z2-9]{4,10}$/.test(id)) {
        return jsonResponse({ error: 'Invalid ID' }, 400, origin);
      }
      try {
        const data = await env.REPORTS.get(id);
        if (!data) return jsonResponse({ error: 'Report not found' }, 404, origin);
        return jsonResponse(JSON.parse(data), 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── Report preview image (Discord link previews) ─────────────────────
    // GET  /report-image?id=ID  -> {exists}
    // POST /report-image?id=ID  -> store the PNG the browser drew (only once per report, never overwritten)
    if (url.pathname === '/report-image') {
      const id = url.searchParams.get('id') || '';
      if (!OG_ID_RE.test(id)) return jsonResponse({ error: 'Invalid ID' }, 400, origin);
      try {
        if (request.method === 'GET') {
          return jsonResponse({ exists: !!(await env.REPORTS.get('ogm:' + id)) }, 200, origin);
        }
        if (request.method === 'POST') {
          const replace = url.searchParams.get('replace') === '1';
          if (!replace && await env.REPORTS.get('ogm:' + id)) return jsonResponse({ ok: true, exists: true }, 200, origin);
          if (!(await env.REPORTS.get(id))) return jsonResponse({ error: 'Report not found' }, 404, origin);
          const buf = await request.arrayBuffer();
          if (buf.byteLength < 1000 || buf.byteLength > OG_MAX_BYTES) throw new Error('Image size not accepted');
          const b = new Uint8Array(buf);
          const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
          if (!sig.every((v, k) => b[k] === v)) throw new Error('Not a PNG');
          const dv = new DataView(buf);
          const width = dv.getUint32(16), height = dv.getUint32(20);
          if (width < 300 || width > 3000 || height < 200 || height > 3000) throw new Error('Image dimensions not accepted');
          await env.REPORTS.put('og:' + id, buf, { expirationTtl: OG_TTL });
          await env.REPORTS.put('ogm:' + id, JSON.stringify({ v: Date.now(), w: width, h: height }), { expirationTtl: OG_TTL });
          return jsonResponse({ ok: true }, 200, origin);
        }
      } catch (err) { return jsonResponse({ error: err.message }, 400, origin); }
    }

    // ── POST /leaderboard/save ───────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/leaderboard/save') {
      try {
        const { games, seriesWinner, force, mode } = await request.json();
        if (!Array.isArray(games)) throw new Error('Invalid data');
        const resolvedMode = mode === '2v2' ? '2v2' : mode === '1v1' ? '1v1' : '4v4';
        applyAliasesToGames(games, await loadAliases(env)); // safety net: old merged tags become the main tag

        const fingerprint = await createFingerprint(games);
        const hash = await hashString(fingerprint);
        const fpKey = `fp:${resolvedMode}:${hash}`;

        if (!force) {
          const existing = await env.REPORTS.get(fpKey);
          if (existing) {
            return jsonResponse({ status: 'duplicate', message: 'Series already counted' }, 200, origin);
          }
        }

        await ensureYearBoards(env, ctx);
        const leaderboard = await mergeSeriesIntoLeaderboard(games, seriesWinner, env, resolvedMode);
        await mergeSeriesIntoLeaderboard(games, seriesWinner, env, resolvedMode, etYear(new Date().toISOString()));
        await saveSnapshot(leaderboard, env, resolvedMode);
        await env.REPORTS.put(fpKey, '1', { expirationTtl: 60 * 60 * 24 * 365 * 2 });

        const reportBody = JSON.stringify(games);
        let reportId;
        let attempts = 0;
        do {
          reportId = randomId(6);
          const existing = await env.REPORTS.get(reportId);
          if (!existing) break;
          attempts++;
        } while (attempts < 5);
        await env.REPORTS.put(reportId, reportBody, { expirationTtl: 60 * 60 * 24 * 365 * 2 });
        await saveHistoryEntry(games, seriesWinner, resolvedMode, reportId, new Date().toISOString(), env);

        return jsonResponse({ status: 'saved', reportId }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── GET /leaderboard ─────────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/leaderboard') {
      try {
        const mode = url.searchParams.get('mode') === '2v2' ? '2v2' : url.searchParams.get('mode') === '1v1' ? '1v1' : '4v4';
        const yearParam = url.searchParams.get('year');
        let data;
        if (yearParam && /^\d{4}$/.test(yearParam)) {
          await ensureYearBoards(env, ctx);
          data = await env.REPORTS.get(lbYearKey(mode, yearParam));
        } else {
          data = await env.REPORTS.get(lbKey(mode));
        }
        if (!data) return jsonResponse({}, 200, origin);
        return jsonResponse(JSON.parse(data), 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── GET /leaderboard/years ───────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/leaderboard/years') {
      try {
        await ensureYearBoards(env, ctx);
        const years = new Set([etYear(new Date().toISOString())]);
        (await listAllKeys(env, 'lby:')).forEach(k => { const m = k.name.match(/^lby:[^:]+:(\d{4})$/); if (m) years.add(Number(m[1])); });
        return jsonResponse({ years: [...years].sort((a, b) => b - a), current: etYear(new Date().toISOString()) }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── GET /leaderboard/snapshots ───────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/leaderboard/snapshots') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const mode = url.searchParams.get('mode') === '2v2' ? '2v2' : url.searchParams.get('mode') === '1v1' ? '1v1' : '4v4';
        const prefix = snapshotPrefix(mode);
        const list = await listAllKeys(env, prefix);
        const snapshots = list
          .map(k => ({ key: k.name, timestamp: k.name.replace(prefix, '') }))
          .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
        return jsonResponse({ snapshots }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /leaderboard/restore ────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/leaderboard/restore') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { key, mode } = await request.json();
        const resolvedMode = mode === '2v2' ? '2v2' : mode === '1v1' ? '1v1' : '4v4';
        if (!key || (!key.startsWith('snapshot:') && !key.startsWith('snapshot2v2:') && !key.startsWith('snapshot1v1:'))) throw new Error('Invalid snapshot key');
        const snapshotRaw = await env.REPORTS.get(key);
        if (!snapshotRaw) throw new Error('Snapshot not found');
        const snapshot = JSON.parse(snapshotRaw);
        await env.REPORTS.put(lbKey(resolvedMode), JSON.stringify(snapshot.data));
        return jsonResponse({ status: 'restored', timestamp: snapshot.timestamp }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /leaderboard/merge ──────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/leaderboard/merge') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { fromKey, toKey, mode, remember } = await request.json();
        if (!fromKey || !toKey) throw new Error('fromKey and toKey required');
        if (fromKey === toKey) throw new Error('Cannot merge a player into themselves');
        const resolvedMode = mode === '2v2' ? '2v2' : mode === '1v1' ? '1v1' : '4v4';
        const lbRaw = await env.REPORTS.get(lbKey(resolvedMode));
        if (!lbRaw) throw new Error('Leaderboard is empty');
        const leaderboard = JSON.parse(lbRaw);
        const from = leaderboard[fromKey];
        const to = leaderboard[toKey];
        if (!from) throw new Error(`Player "${fromKey}" not found`);
        if (!to) throw new Error(`Player "${toKey}" not found`);
        to.seriesPlayed += from.seriesPlayed;
        to.seriesWon += from.seriesWon;
        to.seriesLost += from.seriesLost;
        to.seriesTied = (to.seriesTied || 0) + (from.seriesTied || 0);
        to.kills += from.kills;
        to.deaths += from.deaths;
        to.assists += from.assists;
        to.flagCaps += from.flagCaps;
        to.hillSecs += from.hillSecs;
        to.ballSecs += from.ballSecs;
        to.seriesMVPCount = (to.seriesMVPCount || 0) + (from.seriesMVPCount || 0);
        to.topFraggerCount = (to.topFraggerCount || 0) + (from.topFraggerCount || 0);
        to.topShitterCount = (to.topShitterCount || 0) + (from.topShitterCount || 0);
        to.assistKingCount = (to.assistKingCount || 0) + (from.assistKingCount || 0);
        to.objMVPCount = (to.objMVPCount || 0) + (from.objMVPCount || 0);
        to.hillSeriesCount = (to.hillSeriesCount || 0) + (from.hillSeriesCount || 0);
        to.ballSeriesCount = (to.ballSeriesCount || 0) + (from.ballSeriesCount || 0);
        to.capsSeriesCount = (to.capsSeriesCount || 0) + (from.capsSeriesCount || 0);
        const fromDisplayName = from.displayName || fromKey;
        delete leaderboard[fromKey];
        await env.REPORTS.put(lbKey(resolvedMode), JSON.stringify(leaderboard));
        await saveSnapshot(leaderboard, env, resolvedMode);
        try { await forEachYearBoard(env, resolvedMode, b => mergeBoardPlayers(b, fromKey, toKey, to.displayName || toKey)); } catch (e) { /* yearly boards catch up on the next rebuild */ }
        let ruleAdded = false;
        if (remember !== false) {
          try { await saveAliases(env, addAliasRule(await loadAliases(env), fromDisplayName, to.displayName || toKey)); ruleAdded = true; } catch (e) { /* non-fatal */ }
        }
        // The merge itself is done and saved. Relabelling History is a separate, name-only
        // step: if it fails, the leaderboard is still correct and the Rename in History
        // tool can finish the job, so a failure here is reported rather than thrown.
        let history = null, historyError = null;
        try {
          history = await relabelPlayerInHistory(env, ctx, resolvedMode, fromDisplayName, to.displayName || toKey);
        } catch (e) { historyError = e.message; }
        return jsonResponse({ status: 'merged', history, historyError, ruleAdded }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /leaderboard/delete ─────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/leaderboard/delete') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { key, mode } = await request.json();
        if (!key) throw new Error('key required');
        const resolvedMode = mode === '2v2' ? '2v2' : mode === '1v1' ? '1v1' : '4v4';
        const lbRaw = await env.REPORTS.get(lbKey(resolvedMode));
        if (!lbRaw) throw new Error('Leaderboard is empty');
        const leaderboard = JSON.parse(lbRaw);
        if (!leaderboard[key]) throw new Error(`Player "${key}" not found`);
        delete leaderboard[key];
        await env.REPORTS.put(lbKey(resolvedMode), JSON.stringify(leaderboard));
        await saveSnapshot(leaderboard, env, resolvedMode);
        try { await forEachYearBoard(env, resolvedMode, b => { if (!b[key]) return false; delete b[key]; }); } catch (e) { /* non-fatal */ }
        return jsonResponse({ status: 'deleted' }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /leaderboard/backfill-awards ────────────────────────────────
    // One-time (but safely re-runnable) migration: walks every stored series
    // in History for the given mode, recomputes who won each award using the
    // exact same formulas as the live report page, and stores the totals on
    // each player's leaderboard entry. Also recomputes hillSeriesCount /
    // ballSeriesCount / capsSeriesCount — the number of series that actually
    // contained each objective gametype, used as the correct denominator for
    // the Hill/S, Ball/S, and Caps/S leaderboard columns (previously divided
    // by total series played, which understated the rate whenever a player's
    // history included series with no Hill/Ball/CTF games at all). Always
    // recalculates from zero rather than incrementing, so re-running it after
    // a fix is always safe.
    if (request.method === 'POST' && url.pathname === '/leaderboard/backfill-awards') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { mode } = await request.json();
        const resolvedMode = mode === '2v2' ? '2v2' : '4v4';
        const key = lbKey(resolvedMode);
        const lbRaw = await env.REPORTS.get(key);
        const leaderboard = lbRaw ? JSON.parse(lbRaw) : {};

        // Safety snapshot of the pre-backfill state before anything changes
        await saveSnapshot(leaderboard, env, resolvedMode);

        Object.values(leaderboard).forEach(p => {
          p.seriesMVPCount = 0;
          p.topFraggerCount = 0;
          p.topShitterCount = 0;
          p.assistKingCount = 0;
          p.objMVPCount = 0;
          p.hillSeriesCount = 0;
          p.ballSeriesCount = 0;
          p.capsSeriesCount = 0;
        });

        const { list, raws: rawHistoryResults } = await loadHistory(env, ctx);

        let processed = 0, skippedNoReport = 0, skippedOtherMode = 0, skippedBadData = 0, skippedRemoved = 0;

        const validEntries = [];
        rawHistoryResults.forEach(raw => {
          if (!raw) return;
          let entry;
          try { entry = JSON.parse(raw); } catch (e) { skippedBadData++; return; }
          if ((entry.mode || '4v4') !== resolvedMode) { skippedOtherMode++; return; }
          if (entry.removedFromLeaderboard) { skippedRemoved++; return; }
          validEntries.push(entry);
        });

        const reportRawResults = await Promise.all(validEntries.map(entry => env.REPORTS.get(entry.reportId)));

        reportRawResults.forEach(reportRaw => {
          if (!reportRaw) { skippedNoReport++; return; }
          let games;
          try { games = JSON.parse(reportRaw); } catch (e) { skippedBadData++; return; }
          if (!Array.isArray(games) || !games.length) { skippedBadData++; return; }

          const awards = computeAwardsForSeries(games, resolvedMode);
          if (resolvedMode === '4v4') {
            bumpAwardCount(leaderboard, awards.seriesMVP, 'seriesMVPCount');
            bumpAwardCount(leaderboard, awards.objMVP, 'objMVPCount');
          }
          bumpAwardCount(leaderboard, awards.topFragger, 'topFraggerCount');
          bumpAwardCount(leaderboard, awards.topShitter, 'topShitterCount');
          bumpAwardCount(leaderboard, awards.assistKing, 'assistKingCount');

          const hasHillGame = games.some(g => isKOTHW(g.gameType));
          const hasBallGame = games.some(g => isOddballW(g.gameType));
          const hasCapsGame = games.some(g => isCTFW(g.gameType));
          if (hasHillGame || hasBallGame || hasCapsGame) {
            const { squad1, squad2 } = buildSquadsW(games);
            const seriesPlayers = aggregatePlayersW(games, squad1, squad2);
            seriesPlayers.forEach(p => {
              const pk = normalizeName(p.name);
              if (!leaderboard[pk]) return;
              if (hasHillGame) leaderboard[pk].hillSeriesCount = (leaderboard[pk].hillSeriesCount || 0) + 1;
              if (hasBallGame) leaderboard[pk].ballSeriesCount = (leaderboard[pk].ballSeriesCount || 0) + 1;
              if (hasCapsGame) leaderboard[pk].capsSeriesCount = (leaderboard[pk].capsSeriesCount || 0) + 1;
            });
          }

          processed++;
        });

        await env.REPORTS.put(key, JSON.stringify(leaderboard));
        await saveSnapshot(leaderboard, env, resolvedMode);

        return jsonResponse({
          status: 'done', mode: resolvedMode, processed,
          skippedNoReport, skippedOtherMode, skippedBadData, skippedRemoved
        }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── Auto-merge rules ─────────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/aliases') {
      const a = await loadAliases(env);
      return jsonResponse({ aliases: Object.values(a) }, 200, origin);
    }
    if (request.method === 'POST' && url.pathname === '/aliases/add') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { from, to } = await request.json();
        const f = String(from || '').trim(), t = String(to || '').trim();
        if (!f || !t) throw new Error('Both names are required');
        if (normalizeName(f) === normalizeName(t)) throw new Error('The two names are the same');
        await saveAliases(env, addAliasRule(await loadAliases(env), f, t));
        return jsonResponse({ status: 'added', aliases: Object.values(await loadAliases(env)) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 500, origin); }
    }
    if (request.method === 'POST' && url.pathname === '/aliases/remove') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { from } = await request.json();
        const a = await loadAliases(env);
        delete a[normalizeName(from || '')];
        await saveAliases(env, a);
        return jsonResponse({ status: 'removed', aliases: Object.values(a) }, 200, origin);
      } catch (err) { return jsonResponse({ error: err.message }, 500, origin); }
    }
    // ── POST /history/rename-in-series ───────────────────────────────────
    // Fixes a wrong name inside ONE series only (its History entry and saved report).
    // Name-only: never touches leaderboard totals and never touches any other series.
    if (request.method === 'POST' && url.pathname === '/history/rename-in-series') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { historyKey, oldName, newName } = await request.json();
        const r = await renamePlayerInOneSeries(env, historyKey, oldName, newName);
        return jsonResponse({ status: 'renamed', reportUpdated: r.reportUpdated }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }
    // ── POST /history/split-candidates ───────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/history/split-candidates') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { mode, fromName, toName } = await request.json();
        if (!fromName || !toName) throw new Error('fromName and toName required');
        const m = mode === '2v2' ? '2v2' : mode === '1v1' ? '1v1' : '4v4';
        return jsonResponse(await findSplitCandidates(env, ctx, m, fromName, toName), 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }
    // ── POST /history/rename-many ────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/history/rename-many') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { historyKeys, oldName, newName } = await request.json();
        if (!Array.isArray(historyKeys) || !historyKeys.length) throw new Error('historyKeys required');
        let renamed = 0, reports = 0; const failed = [];
        for (const k of historyKeys.slice(0, 200)) {
          try { const r = await renamePlayerInOneSeries(env, k, oldName, newName); renamed++; if (r.reportUpdated) reports++; }
          catch (e) { failed.push({ key: k, error: e.message }); }
        }
        return jsonResponse({ status: 'done', renamed, reports, failed }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /leaderboard/remove-series ──────────────────────────────────
    // Surgically undoes one specific series' contribution to the leaderboard —
    // stats, series record, and any awards it earned — without touching any
    // other series added before or after it. The History entry is kept (not
    // deleted) but flagged as removed, so there's always an audit trail. A
    // safety snapshot is taken before anything changes, same as the backfill.
    if (request.method === 'POST' && url.pathname === '/leaderboard/remove-series') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { historyKey } = await request.json();
        if (!historyKey) throw new Error('historyKey required');

        const histRaw = await env.REPORTS.get(historyKey);
        if (!histRaw) throw new Error('History entry not found');
        const histEntry = JSON.parse(histRaw);
        if (histEntry.removedFromLeaderboard) throw new Error('This series has already been removed from the leaderboard');

        const resolvedMode = histEntry.mode === '2v2' ? '2v2' : histEntry.mode === '1v1' ? '1v1' : '4v4';
        const reportRaw = await env.REPORTS.get(histEntry.reportId);
        if (!reportRaw) throw new Error('Original series data not found — it may have expired (reports are kept 2 years)');
        const games = JSON.parse(reportRaw);
        if (!Array.isArray(games) || !games.length) throw new Error('Invalid series data');

        const key = lbKey(resolvedMode);
        const lbRaw = await env.REPORTS.get(key);
        const leaderboard = lbRaw ? JSON.parse(lbRaw) : {};

        // Safety snapshot of the state before anything changes
        await saveSnapshot(leaderboard, env, resolvedMode);

        const squad1Names = new Set((histEntry.squad1 || []).map(n => normalizeName(n)).filter(Boolean));
        const squad2Names = new Set((histEntry.squad2 || []).map(n => normalizeName(n)).filter(Boolean));
        const seriesWinner = histEntry.seriesWinner;
        const winningSquadNames = seriesWinner === 1 ? squad1Names : squad2Names;
        const losingSquadNames = seriesWinner === 1 ? squad2Names : squad1Names;

        const playerStats = {};
        games.forEach(g => {
          const allPlayers = [...(g.redTeam || []).map(p => ({ ...p })), ...(g.blueTeam || []).map(p => ({ ...p }))];
          allPlayers.forEach(p => {
            if (!p.name) return;
            const pKey = normalizeName(p.name);
            if (!playerStats[pKey]) playerStats[pKey] = { kills: 0, deaths: 0, assists: 0, flagCaps: 0, hillSecs: 0, ballSecs: 0 };
            const s = playerStats[pKey];
            s.kills += p.kills || 0;
            s.deaths += p.deaths || 0;
            s.assists += p.assists || 0;
            s.flagCaps += p.flagCaps || 0;
            s.hillSecs += parseTimeSecs(p.hillTime);
            s.ballSecs += parseTimeSecs(p.ballTime);
          });
        });

        let playersAffected = 0;
        Object.entries(playerStats).forEach(([pKey, stats]) => {
          const lb = leaderboard[pKey];
          if (!lb) return;
          playersAffected++;
          lb.kills = Math.max(0, lb.kills - stats.kills);
          lb.deaths = Math.max(0, lb.deaths - stats.deaths);
          lb.assists = Math.max(0, lb.assists - stats.assists);
          lb.flagCaps = Math.max(0, (lb.flagCaps || 0) - stats.flagCaps);
          lb.hillSecs = Math.max(0, (lb.hillSecs || 0) - stats.hillSecs);
          lb.ballSecs = Math.max(0, (lb.ballSecs || 0) - stats.ballSecs);
          lb.seriesPlayed = Math.max(0, (lb.seriesPlayed || 0) - 1);
          if (resolvedMode === '1v1' && seriesWinner === 0) {
            lb.seriesTied = Math.max(0, (lb.seriesTied || 0) - 1);
          } else if (winningSquadNames.has(pKey)) {
            lb.seriesWon = Math.max(0, (lb.seriesWon || 0) - 1);
          } else if (losingSquadNames.has(pKey)) {
            lb.seriesLost = Math.max(0, (lb.seriesLost || 0) - 1);
          }
        });

        // Undo any awards this series had earned
        if (resolvedMode !== '1v1') {
          const awards = computeAwardsForSeries(games, resolvedMode);
          if (resolvedMode === '4v4') {
            bumpAwardCount(leaderboard, awards.seriesMVP, 'seriesMVPCount', -1);
            bumpAwardCount(leaderboard, awards.objMVP, 'objMVPCount', -1);
          }
          bumpAwardCount(leaderboard, awards.topFragger, 'topFraggerCount', -1);
          bumpAwardCount(leaderboard, awards.topShitter, 'topShitterCount', -1);
          bumpAwardCount(leaderboard, awards.assistKing, 'assistKingCount', -1);
        }

        await env.REPORTS.put(key, JSON.stringify(leaderboard));
        await saveSnapshot(leaderboard, env, resolvedMode);
        try {
          const yk = lbYearKey(resolvedMode, etYear(histEntry.playedAt) || LB_FIRST_YEAR);
          const yRaw = await env.REPORTS.get(yk);
          if (yRaw) { const yb = JSON.parse(yRaw); subtractSeriesFromLeaderboard(yb, games, seriesWinner, resolvedMode); await env.REPORTS.put(yk, JSON.stringify(yb)); }
        } catch (e) { /* non-fatal */ }

        // Clear the duplicate-detection fingerprint so this series could be
        // re-added later without being blocked as a duplicate, if needed.
        try {
          const fingerprint = await createFingerprint(games);
          const hash = await hashString(fingerprint);
          await env.REPORTS.delete(`fp:${resolvedMode}:${hash}`);
        } catch (e) { /* non-fatal */ }

        // Flag (don't delete) the History entry so there's an audit trail
        histEntry.removedFromLeaderboard = true;
        histEntry.removedAt = new Date().toISOString();
        await putHistory(env, historyKey, histEntry);

        return jsonResponse({ status: 'removed', mode: resolvedMode, playersAffected }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /leaderboard/debug-player ───────────────────────────────────
    // Read-only diagnostic: for a given player, walks every History entry for
    // that mode and shows exactly which series matched them at the squad-list
    // level vs. which ones actually got counted toward hillSeriesCount /
    // ballSeriesCount / capsSeriesCount — and why any gap exists. Built to
    // debug reports of implausibly low OBJ-rate denominators for specific
    // players without having to guess blind.
    if (request.method === 'POST' && url.pathname === '/leaderboard/debug-player') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { name, mode } = await request.json();
        if (!name) throw new Error('name required');
        const resolvedMode = mode === '2v2' ? '2v2' : '4v4';
        const pk = normalizeName(name);

        const lbRaw = await env.REPORTS.get(lbKey(resolvedMode));
        const leaderboard = lbRaw ? JSON.parse(lbRaw) : {};
        const currentEntry = leaderboard[pk] || null;

        const { list, raws: rawResults } = await loadHistory(env, ctx);
        const entries = [];
        list.forEach((k, idx) => {
          const raw = rawResults[idx];
          if (!raw) return;
          try {
            const entry = JSON.parse(raw);
            if ((entry.mode || '4v4') !== resolvedMode) return;
            entries.push({ ...entry, histKey: k.name });
          } catch (e) {}
        });

        let removedCount = 0;
        const squadListMatches = entries.filter(e => {
          if (e.removedFromLeaderboard) { removedCount++; return false; }
          const allNames = [...(e.squad1 || []), ...(e.squad2 || [])];
          return allNames.some(n => normalizeName(n) === pk);
        });

        const reportRaws = await Promise.all(squadListMatches.map(e => env.REPORTS.get(e.reportId)));

        let objSeriesCount = 0, matchedObjSeriesCount = 0, missingReportCount = 0;
        const mismatches = [];

        squadListMatches.forEach((e, idx) => {
          const reportRaw = reportRaws[idx];
          if (!reportRaw) { missingReportCount++; return; }
          let games;
          try { games = JSON.parse(reportRaw); } catch (err) { return; }
          if (!Array.isArray(games) || !games.length) return;

          const hasHillGame = games.some(g => isKOTHW(g.gameType));
          const hasBallGame = games.some(g => isOddballW(g.gameType));
          const hasCapsGame = games.some(g => isCTFW(g.gameType));
          if (!hasHillGame && !hasBallGame && !hasCapsGame) return;
          objSeriesCount++;

          const { squad1, squad2 } = buildSquadsW(games);
          const seriesPlayers = aggregatePlayersW(games, squad1, squad2);
          const rawNamesFound = seriesPlayers.map(p => p.name);
          const matchedFragments = rawNamesFound.filter(n => normalizeName(n) === pk);

          if (matchedFragments.length > 0) {
            matchedObjSeriesCount++;
            if (matchedFragments.length > 1) {
              mismatches.push({
                type: 'duplicate_fragments_same_series',
                histKey: e.histKey, playedAt: e.playedAt, reportId: e.reportId,
                gameTypes: games.map(g => g.gameType),
                rawNameFragmentsFound: matchedFragments,
                note: 'This player appeared as multiple differently-spelled name variants within the SAME series\' game data, which would inflate their count for this one series rather than deflate it.'
              });
            }
          } else {
            mismatches.push({
              type: 'no_match_in_report_data',
              histKey: e.histKey, playedAt: e.playedAt, reportId: e.reportId,
              gameTypes: games.map(g => g.gameType),
              allRawNamesInReport: rawNamesFound,
              note: 'This player was found in the History entry\'s squad list, but none of the raw per-game names in the underlying report data normalize to match them — likely an OCR spelling inconsistency in this specific report.'
            });
          }
        });

        return jsonResponse({
          mode: resolvedMode,
          searchedName: name,
          normalizedKey: pk,
          currentLeaderboardEntry: currentEntry ? {
            displayName: currentEntry.displayName,
            seriesPlayed: currentEntry.seriesPlayed,
            flagCaps: currentEntry.flagCaps, hillSecs: currentEntry.hillSecs, ballSecs: currentEntry.ballSecs,
            capsSeriesCount: currentEntry.capsSeriesCount || 0,
            hillSeriesCount: currentEntry.hillSeriesCount || 0,
            ballSeriesCount: currentEntry.ballSeriesCount || 0,
          } : null,
          totalHistoryEntriesForMode: entries.length,
          removedSeriesInvolvingPlayer: removedCount,
          squadListMatchCount: squadListMatches.length,
          objSeriesAmongMatches: objSeriesCount,
          objSeriesSuccessfullyCounted: matchedObjSeriesCount,
          objSeriesMissedOrDuplicated: mismatches.length,
          missingReportCount,
          mismatches,
        }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /leaderboard/find-orphaned-names ────────────────────────────
    // Read-only diagnostic: scans every non-removed History entry for a mode
    // and collects every player name that appears, then reports which of those
    // names don't match ANY current leaderboard entry. This surfaces old
    // gamertags — e.g. from a name change that was later consolidated via the
    // Merge Duplicate Players tool — whose History entries would otherwise be
    // permanently invisible to any name-based lookup for the player's current name.
    if (request.method === 'POST' && url.pathname === '/leaderboard/find-orphaned-names') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { mode } = await request.json();
        const resolvedMode = mode === '2v2' ? '2v2' : '4v4';

        const lbRaw = await env.REPORTS.get(lbKey(resolvedMode));
        const leaderboard = lbRaw ? JSON.parse(lbRaw) : {};
        const currentKeys = new Set(Object.keys(leaderboard));

        const { list, raws: rawResults } = await loadHistory(env, ctx);

        const nameStats = {};
        rawResults.forEach(raw => {
          if (!raw) return;
          let entry;
          try { entry = JSON.parse(raw); } catch (e) { return; }
          if ((entry.mode || '4v4') !== resolvedMode) return;
          if (entry.removedFromLeaderboard) return;
          [...(entry.squad1 || []), ...(entry.squad2 || [])].forEach(rawName => {
            if (!rawName) return;
            const pk = normalizeName(rawName);
            if (!pk) return;
            if (!nameStats[pk]) nameStats[pk] = { displayName: rawName, count: 0, earliest: entry.playedAt, latest: entry.playedAt };
            nameStats[pk].count++;
            if (entry.playedAt < nameStats[pk].earliest) nameStats[pk].earliest = entry.playedAt;
            if (entry.playedAt > nameStats[pk].latest) nameStats[pk].latest = entry.playedAt;
          });
        });

        const orphaned = Object.entries(nameStats)
          .filter(([pk]) => !currentKeys.has(pk))
          .map(([pk, stats]) => ({ normalizedKey: pk, ...stats }))
          .sort((a, b) => b.count - a.count);

        return jsonResponse({ mode: resolvedMode, orphanedNames: orphaned }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /leaderboard/rename-in-history ──────────────────────────────
    // Renames a player inside their History entries AND the underlying per-game
    // report data they link to (not just the leaderboard). This is the fix for
    // when a name change was already consolidated via Merge Duplicate Players —
    // that tool correctly sums raw totals, but leaves old-named History entries
    // permanently invisible to any name-based lookup for the current name, so
    // backfill can never count them no matter how many times it's re-run. After
    // this runs, a normal Awards Backfill will pick up everything correctly.
    if (request.method === 'POST' && url.pathname === '/leaderboard/rename-in-history') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { mode, oldName, newName } = await request.json();
        if (!oldName || !newName) throw new Error('oldName and newName required');
        const resolvedMode = mode === '2v2' ? '2v2' : '4v4';
        const oldKey = normalizeName(oldName);
        const newKeyNorm = normalizeName(newName);
        if (!oldKey || !newKeyNorm) throw new Error('Invalid name(s)');
        if (oldKey === newKeyNorm) throw new Error('Old and new names normalize to the same key — nothing to rename');

        const lbRaw = await env.REPORTS.get(lbKey(resolvedMode));
        const leaderboard = lbRaw ? JSON.parse(lbRaw) : {};
        const canonicalNewName = leaderboard[newKeyNorm] ? leaderboard[newKeyNorm].displayName : newName;

        const { list, raws: rawResults } = await loadHistory(env, ctx);

        const toUpdate = [];
        list.forEach((k, idx) => {
          const raw = rawResults[idx];
          if (!raw) return;
          let entry;
          try { entry = JSON.parse(raw); } catch (e) { return; }
          if ((entry.mode || '4v4') !== resolvedMode) return;
          const allNames = [...(entry.squad1 || []), ...(entry.squad2 || [])];
          if (allNames.some(n => normalizeName(n) === oldKey)) {
            toUpdate.push({ histKey: k.name, entry });
          }
        });

        let historyEntriesRenamed = 0, reportsUpdated = 0, reportsNotFound = 0, reportsBadData = 0;

        for (const { histKey, entry } of toUpdate) {
          entry.squad1 = (entry.squad1 || []).map(n => normalizeName(n) === oldKey ? canonicalNewName : n);
          entry.squad2 = (entry.squad2 || []).map(n => normalizeName(n) === oldKey ? canonicalNewName : n);
          await putHistory(env, histKey, entry);
          historyEntriesRenamed++;

          const reportRaw = await env.REPORTS.get(entry.reportId);
          if (!reportRaw) { reportsNotFound++; continue; }
          let games;
          try { games = JSON.parse(reportRaw); } catch (e) { reportsBadData++; continue; }
          if (!Array.isArray(games)) { reportsBadData++; continue; }

          let changed = false;
          games.forEach(g => {
            ['redTeam', 'blueTeam'].forEach(teamKey => {
              (g[teamKey] || []).forEach(p => {
                if (p.name && normalizeName(p.name) === oldKey) {
                  p.name = canonicalNewName;
                  changed = true;
                }
              });
            });
          });
          if (changed) {
            await env.REPORTS.put(entry.reportId, JSON.stringify(games), { expirationTtl: 60 * 60 * 24 * 365 * 2 });
            reportsUpdated++;
          }
        }

        return jsonResponse({
          mode: resolvedMode, oldName, newName: canonicalNewName,
          historyEntriesRenamed, reportsUpdated, reportsNotFound, reportsBadData,
        }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /leaderboard/rename-player ──────────────────────────────────
    // One-step rename of a player everywhere: the leaderboard entry in EVERY mode they
    // appear in (key + display name), every History entry, and every saved game report.
    // Totals and award counts move over untouched — nothing is recalculated. If the new
    // name already exists as a separate leaderboard entry in any mode it refuses (that
    // is a merge, not a rename) and changes nothing. A restore-point snapshot of each
    // affected leaderboard is saved before any change. Send dryRun:true to just get the
    // counts without writing anything.
    if (request.method === 'POST' && url.pathname === '/leaderboard/rename-player') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { oldName, newName: rawNewName, dryRun } = await request.json();
        const newName = (rawNewName || '').trim();
        if (!oldName || !newName) throw new Error('oldName and newName required');
        const oldKey = normalizeName(oldName);
        const newKey = normalizeName(newName);
        if (!oldKey || !newKey) throw new Error('Invalid name(s)');

        // 1. Leaderboards — check everything first, write nothing until it all checks out.
        const modes = ['4v4', '2v2', '1v1'];
        const boards = {};
        for (const m of modes) {
          const raw = await env.REPORTS.get(lbKey(m));
          const lb = raw ? JSON.parse(raw) : {};
          if (!lb[oldKey]) continue;
          if (oldKey !== newKey && lb[newKey]) {
            throw new Error(`"${lb[newKey].displayName}" already exists on the ${m} leaderboard — use Merge Duplicate Players instead of Rename.`);
          }
          boards[m] = lb;
        }
        const leaderboardModes = Object.keys(boards);

        // 2. History entries (all modes) that mention the old name.
        const { list, raws: rawResults } = await loadHistory(env, ctx);
        const toUpdate = [];
        list.forEach((k, idx) => {
          const raw = rawResults[idx];
          if (!raw) return;
          let entry;
          try { entry = JSON.parse(raw); } catch (e) { return; }
          const names = [...(entry.squad1 || []), ...(entry.squad2 || [])];
          if (names.some(n => normalizeName(n) === oldKey && n !== newName)) toUpdate.push({ histKey: k.name, entry });
        });

        if (!leaderboardModes.length && !toUpdate.length) throw new Error(`No player matching "${oldName}" found on any leaderboard or in History.`);

        if (dryRun) {
          return jsonResponse({ dryRun: true, oldName, newName, leaderboardModes, historyEntries: toUpdate.length }, 200, origin);
        }

        // 3. Leaderboards: restore-point snapshot, then move the entry to the new key.
        for (const m of leaderboardModes) {
          const lb = boards[m];
          await saveSnapshot(lb, env, m);
          const entry = lb[oldKey];
          delete lb[oldKey];
          entry.displayName = newName;
          lb[newKey] = entry;
          await env.REPORTS.put(lbKey(m), JSON.stringify(lb));
          try {
            await forEachYearBoard(env, m, b => {
              if (!b[oldKey]) return false;
              if (oldKey === newKey) { b[oldKey].displayName = newName; return; }
              mergeBoardPlayers(b, oldKey, newKey, newName);
            });
          } catch (e) { /* non-fatal */ }
        }

        // 4. History entries + their saved game reports.
        let historyEntriesRenamed = 0, reportsUpdated = 0, reportsNotFound = 0, reportsBadData = 0;
        for (const { histKey, entry } of toUpdate) {
          entry.squad1 = (entry.squad1 || []).map(n => normalizeName(n) === oldKey ? newName : n);
          entry.squad2 = (entry.squad2 || []).map(n => normalizeName(n) === oldKey ? newName : n);
          await putHistory(env, histKey, entry);
          historyEntriesRenamed++;

          const reportRaw = await env.REPORTS.get(entry.reportId);
          if (!reportRaw) { reportsNotFound++; continue; }
          let games;
          try { games = JSON.parse(reportRaw); } catch (e) { reportsBadData++; continue; }
          if (!Array.isArray(games)) { reportsBadData++; continue; }
          let changed = false;
          games.forEach(g => {
            ['redTeam', 'blueTeam'].forEach(teamKey => {
              (g[teamKey] || []).forEach(p => {
                if (p.name && normalizeName(p.name) === oldKey && p.name !== newName) { p.name = newName; changed = true; }
              });
            });
          });
          if (changed) {
            await env.REPORTS.put(entry.reportId, JSON.stringify(games), { expirationTtl: 60 * 60 * 24 * 365 * 2 });
            reportsUpdated++;
          }
        }

        return jsonResponse({ oldName, newName, leaderboardModes, historyEntriesRenamed, reportsUpdated, reportsNotFound, reportsBadData }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /leaderboard/move-series-mode ───────────────────────────────
    // Fixes a series that was saved under the wrong mode — currently 4v4 → 2v2 (a series
    // with 2 players per side that got uploaded as 4v4). In one step it: takes the series'
    // stats / record / awards back off the 4v4 leaderboard, adds them to the 2v2
    // leaderboard exactly as a normal 2v2 save would, re-labels the History entry as 2v2
    // and moves its duplicate-detection fingerprint. Uses the saved report, so no
    // screenshots are needed. A restore-point snapshot of both leaderboards is saved first,
    // and everything is validated before anything is written. dryRun:true only checks.
    if (request.method === 'POST' && url.pathname === '/leaderboard/move-series-mode') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { historyKey, dryRun } = await request.json();
        if (!historyKey) throw new Error('historyKey required');
        const histRaw = await env.REPORTS.get(historyKey);
        if (!histRaw) throw new Error('History entry not found');
        const entry = JSON.parse(histRaw);
        if (entry.removedFromLeaderboard) throw new Error('This series was removed from the leaderboard — nothing to move');
        if ((entry.mode || '4v4') !== '4v4') throw new Error(`This series is already saved as ${entry.mode}`);
        if ((entry.squad1 || []).length !== 2 || (entry.squad2 || []).length !== 2) {
          throw new Error('Only series with exactly 2 players per side can be moved to 2v2');
        }
        const reportRaw = await env.REPORTS.get(entry.reportId);
        if (!reportRaw) throw new Error('Original series data not found — it may have expired');
        const games = JSON.parse(reportRaw);
        if (!Array.isArray(games) || !games.length) throw new Error('Invalid series data');
        if ((games[0].redTeam || []).length !== 2 || (games[0].blueTeam || []).length !== 2) {
          throw new Error('The saved game data does not have 2 players per side — not moving it');
        }
        const seriesWinner = entry.seriesWinner;
        if (seriesWinner !== 1 && seriesWinner !== 2) throw new Error('Tied series are not on the leaderboard — nothing to move');

        const hash = await hashString(await createFingerprint(games));
        if (await env.REPORTS.get(`fp:2v2:${hash}`)) throw new Error('This series is already counted on the 2v2 leaderboard');

        const raw4 = await env.REPORTS.get(lbKey('4v4'));
        const lb4 = raw4 ? JSON.parse(raw4) : {};
        const playerKeys = new Set();
        games.forEach(g => [...(g.redTeam || []), ...(g.blueTeam || [])].forEach(p => { if (p && p.name) playerKeys.add(normalizeName(p.name)); }));
        const players = [...playerKeys].map(k => (lb4[k] && lb4[k].displayName) || k);
        if (dryRun) return jsonResponse({ dryRun: true, players }, 200, origin);

        const raw2 = await env.REPORTS.get(lbKey('2v2'));
        await saveSnapshot(lb4, env, '4v4');
        await saveSnapshot(raw2 ? JSON.parse(raw2) : {}, env, '2v2');

        const playersAffected = subtractSeriesFromLeaderboard(lb4, games, seriesWinner, '4v4');
        await env.REPORTS.put(lbKey('4v4'), JSON.stringify(lb4));
        await mergeSeriesIntoLeaderboard(games, seriesWinner, env, '2v2');
        try {
          const yr = etYear(entry.playedAt) || LB_FIRST_YEAR;
          const yRaw = await env.REPORTS.get(lbYearKey('4v4', yr));
          if (yRaw) { const yb = JSON.parse(yRaw); subtractSeriesFromLeaderboard(yb, games, seriesWinner, '4v4'); await env.REPORTS.put(lbYearKey('4v4', yr), JSON.stringify(yb)); }
          await mergeSeriesIntoLeaderboard(games, seriesWinner, env, '2v2', yr);
        } catch (e) { /* non-fatal */ }

        entry.mode = '2v2';
        await putHistory(env, historyKey, entry);
        await env.REPORTS.delete(`fp:4v4:${hash}`);
        await env.REPORTS.put(`fp:2v2:${hash}`, '1', { expirationTtl: 60 * 60 * 24 * 365 * 2 });

        return jsonResponse({ status: 'moved', playersAffected, players }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── Series queue ─────────────────────────────────────────────────────
    // All queue routes run inside ONE Durable Object (strongly consistent, one request at a time)
    // when the QUEUE_ROOM binding exists. Without it they fall back to KV (can lose simultaneous check-ins).
    if (url.pathname === '/queue' || url.pathname.startsWith('/queue/')) {
      const isAdmin = url.pathname === '/queue' ? false : await validateAdminToken(request, env);
      if (env.QUEUE_ROOM) {
        try {
          const stub = env.QUEUE_ROOM.get(env.QUEUE_ROOM.idFromName('4v4'));
          const body = request.method === 'GET' ? undefined : await request.text();
          const res = await stub.fetch(new Request('https://queue.internal' + url.pathname, {
            method: request.method, body,
            headers: { 'Content-Type': 'application/json', 'X-Queue-Origin': origin || '', 'X-Queue-Admin': isAdmin ? '1' : '0' },
          }));
          return res;
        } catch (err) { return jsonResponse({ error: 'Queue unavailable: ' + err.message }, 500, origin); }
      }
      const res = await handleQueueRoute({ request, url, env, ctx, origin, store: kvQueueStore(env), isAdmin });
      if (res) return res;
    }

    // ── GET /history ─────────────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/history') {
      try {
        const { list, raws: rawResults } = await loadHistory(env, ctx);
        const entries = [];
        rawResults.forEach(raw => {
          if (raw) { try { entries.push(JSON.parse(raw)); } catch(e) {} }
        });
        entries.sort((a, b) => new Date(b.playedAt) - new Date(a.playedAt));
        return jsonResponse({ entries }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /history/import ─────────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/history/import') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { reportUrl, playedAt, mode } = await request.json();
        if (!reportUrl || !playedAt) throw new Error('reportUrl and playedAt required');
        const match = reportUrl.match(/[?&]r=([a-z2-9]{4,10})/);
        if (!match) throw new Error('Could not extract report ID from URL');
        const reportId = match[1];
        const reportRaw = await env.REPORTS.get(reportId);
        if (!reportRaw) throw new Error(`Report "${reportId}" not found — link may have expired`);
        const games = JSON.parse(reportRaw);
        if (!Array.isArray(games)) throw new Error('Invalid report data');
        const resolvedMode = mode === '2v2' ? '2v2' : mode === '1v1' ? '1v1' : '4v4';
        const g1 = games[0];
        const squad1 = new Set((g1.redTeam || []).map(p => p.name).filter(Boolean));
        let s1Wins = 0, s2Wins = 0;
        games.forEach(g => {
          if (g.winner === 'Tie') return;
          const wt = g.winner === 'Red' ? (g.redTeam || []) : (g.blueTeam || []);
          if (wt.length > 0) {
            const inSquad1 = squad1.has(wt[0].name) || [...squad1].some(n => n && wt[0].name && n.toLowerCase() === wt[0].name.toLowerCase());
            if (inSquad1) s1Wins++; else s2Wins++;
          }
        });
        const seriesWinner = s1Wins > s2Wins ? 1 : s2Wins > s1Wins ? 2 : 0;
        const list = await listAllKeys(env, 'history:');
        for (const k of list) {
          if (k.name.includes(reportId)) {
            return jsonResponse({ error: 'This report is already in history' }, 400, origin);
          }
        }
        const entry = await saveHistoryEntry(games, seriesWinner, resolvedMode, reportId, playedAt, env);
        return jsonResponse({ status: 'imported', entry }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /history/delete ─────────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/history/delete') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { key } = await request.json();
        if (!key) throw new Error('key required');
        await env.REPORTS.delete(key);
        return jsonResponse({ status: 'deleted' }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /history/get ────────────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/history/get') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { key } = await request.json();
        if (!key) throw new Error('key required');
        const raw = withCurrentReportUrls(await env.REPORTS.get(key));
        if (!raw) throw new Error('Entry not found');
        return jsonResponse({ entry: JSON.parse(raw) }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── POST /history/update ─────────────────────────────────────────────
    if (request.method === 'POST' && url.pathname === '/history/update') {
      if (!await validateAdminToken(request, env)) return jsonResponse({ error: 'Unauthorized' }, 401, origin);
      try {
        const { key, newPlayedAt, entry } = await request.json();
        if (!key || !newPlayedAt || !entry) throw new Error('key, newPlayedAt, and entry required');
        await env.REPORTS.delete(key);
        const newKey = `history:${newPlayedAt}:${entry.reportId}`;
        const updatedEntry = { ...entry, playedAt: newPlayedAt };
        await putHistory(env, newKey, updatedEntry);
        return jsonResponse({ status: 'updated' }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── GET /history/players ─────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/history/players') {
      try {
        const { list, raws: rawResults } = await loadHistory(env, ctx);
        const playerSet = new Set();
        rawResults.forEach(raw => {
          if (raw) {
            try {
              const entry = JSON.parse(raw);
              [...(entry.squad1||[]), ...(entry.squad2||[])].forEach(n => { if (n) playerSet.add(n); });
            } catch(e) {}
          }
        });
        const players = [...playerSet].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
        return jsonResponse({ players }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── GET /history/h2h ─────────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/history/h2h') {
      try {
        const p1 = url.searchParams.get('p1');
        const p2 = url.searchParams.get('p2');
        if (!p1 || !p2) throw new Error('p1 and p2 required');
        const { list, raws: rawResults } = await loadHistory(env, ctx);
        const asOpponents = { p1Wins: 0, p2Wins: 0, series: [] };
        const asTeammates = { wins: 0, losses: 0, series: [] };
        list.forEach((k, idx) => {
          const raw = rawResults[idx];
          if (!raw) return;
          try {
            const entry = JSON.parse(raw);
            const s1 = (entry.squad1 || []).map(n => n.toLowerCase());
            const s2 = (entry.squad2 || []).map(n => n.toLowerCase());
            const p1Low = p1.toLowerCase(), p2Low = p2.toLowerCase();
            const p1InS1 = s1.includes(p1Low), p1InS2 = s2.includes(p1Low);
            const p2InS1 = s1.includes(p2Low), p2InS2 = s2.includes(p2Low);
            const p1Present = p1InS1 || p1InS2, p2Present = p2InS1 || p2InS2;
            if (!p1Present || !p2Present) return;
            const sameTeam = (p1InS1 && p2InS1) || (p1InS2 && p2InS2);
            if (sameTeam) {
              const theirSquad = p1InS1 ? 1 : 2;
              const won = entry.seriesWinner === theirSquad;
              if (won) asTeammates.wins++; else asTeammates.losses++;
              asTeammates.series.push({ ...entry, histKey: k.name, teammateWon: won });
            } else {
              const p1Squad = p1InS1 ? 1 : 2;
              const p1Won = entry.seriesWinner === p1Squad;
              if (p1Won) asOpponents.p1Wins++; else asOpponents.p2Wins++;
              asOpponents.series.push({ ...entry, histKey: k.name, p1Won });
            }
          } catch(e) {}
        });
        asOpponents.series.sort((a, b) => new Date(b.playedAt) - new Date(a.playedAt));
        asTeammates.series.sort((a, b) => new Date(b.playedAt) - new Date(a.playedAt));
        return jsonResponse({ asOpponents, asTeammates, p1, p2 }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    // ── GET /player ──────────────────────────────────────────────────────
    if (request.method === 'GET' && url.pathname === '/player') {
      try {
        const name = url.searchParams.get('name');
        if (!name) return jsonResponse({ error: 'name required' }, 400, origin);
        const nameLow = name.toLowerCase().trim();
        const [lb4Raw, lb2Raw, lb1Raw] = await Promise.all([
          env.REPORTS.get('leaderboard:alltime'),
          env.REPORTS.get('leaderboard:2v2'),
          env.REPORTS.get('leaderboard:1v1'),
        ]);
        const lb4 = lb4Raw ? JSON.parse(lb4Raw) : {};
        const lb2 = lb2Raw ? JSON.parse(lb2Raw) : {};
        const lb1 = lb1Raw ? JSON.parse(lb1Raw) : {};
        const find = (lb) => {
          for (const [key, val] of Object.entries(lb)) {
            if (key === normalizeName(name) || (val.displayName || '').toLowerCase() === nameLow) {
              return { ...val, key };
            }
          }
          return null;
        };
        const stats4v4 = find(lb4);
        const stats2v2 = find(lb2);
        const stats1v1 = find(lb1);
        if (!stats4v4 && !stats2v2 && !stats1v1) {
          return jsonResponse({ error: 'Player not found' }, 404, origin);
        }
        const { list, raws: rawResults } = await loadHistory(env, ctx);
        const seriesHistory = [];
        list.forEach((k, idx) => {
          const raw = rawResults[idx];
          if (!raw) return;
          try {
            const entry = JSON.parse(raw);
            const allPlayers = [...(entry.squad1||[]), ...(entry.squad2||[])];
            const inSeries = allPlayers.some(n => n.toLowerCase() === nameLow);
            if (inSeries) {
              const inSquad1 = (entry.squad1||[]).some(n => n.toLowerCase() === nameLow);
              const playerSquad = inSquad1 ? 1 : 2;
              const won = entry.seriesWinner === playerSquad;
              const tied = entry.seriesWinner === 0;
              seriesHistory.push({
                ...entry, histKey: k.name, playerSquad, playerWon: won, playerTied: tied,
                teammates: inSquad1 ? (entry.squad1||[]).filter(n => n.toLowerCase() !== nameLow) : (entry.squad2||[]).filter(n => n.toLowerCase() !== nameLow),
                opponents: inSquad1 ? (entry.squad2||[]) : (entry.squad1||[]),
              });
            }
          } catch(e) {}
        });
        seriesHistory.sort((a, b) => new Date(b.playedAt) - new Date(a.playedAt));
        const opponentRecords = {};
        seriesHistory.forEach(s => {
          (s.opponents || []).forEach(opp => {
            const key = opp.toLowerCase();
            if (!opponentRecords[key]) opponentRecords[key] = { name: opp, wins: 0, losses: 0, ties: 0 };
            if (s.playerWon) opponentRecords[key].wins++;
            else if (s.playerTied) opponentRecords[key].ties++;
            else opponentRecords[key].losses++;
          });
        });
        const opponents = Object.values(opponentRecords).sort((a, b) =>
          (b.wins + b.losses + b.ties) - (a.wins + a.losses + a.ties)
        );
        const displayName = (stats4v4 || stats2v2 || stats1v1).displayName || name;
        return jsonResponse({ displayName, stats4v4, stats2v2, stats1v1, seriesHistory, opponents }, 200, origin);
      } catch (err) {
        return jsonResponse({ error: err.message }, 500, origin);
      }
    }

    return new Response('Not found', { status: 404 });
  },
};
