#!/usr/bin/env node
// JuanAir restock collector.
// Polls YATA's foreign stock export a few times per run, learns how long each
// item stays empty before it restocks, and writes everything the JuanAir
// userscript needs (price, stock, sold-out time, learned restock gap) to one file.
// No Torn API key, and no requests to torn.com.
'use strict';
const fs = require('fs');
const path = require('path');

const YATA_URL = 'https://yata.yt/api/v1/travel/export/'; // exact URL, no params (YATA caches it)
const FILE = process.argv[2] || 'restock.json';
const POLLS = Number(process.env.POLLS || 5);
const GAP_MS = Number(process.env.GAP_MS || 55000);
const MAX_DELAYS = 12;            // restock cycles remembered per item
const MAX_UNCERTAINTY = 20 * 60;  // skip cycles we only saw roughly (seconds)

function ingest(state, payload) {
  if (!payload || !payload.stocks) return false;
  let changed = false;
  state.items = state.items || {};
  for (const cc of Object.keys(payload.stocks)) {
    const c = payload.stocks[cc];
    if (!c || !Array.isArray(c.stocks)) continue;
    const upd = Number(c.update);
    if (!isFinite(upd)) continue;
    for (const it of c.stocks) {
      const key = it.id + '|' + cc;
      const rec = state.items[key] || (state.items[key] = { delays: [] });
      rec.delays = rec.delays || [];
      rec.spans = rec.spans || [];   // how long each batch lasted (restock -> sold out)
      rec.name = it.name; rec.id = it.id; rec.cc = cc; rec.cost = Number(it.cost) || 0;
      const q = Number(it.quantity) || 0;
      if (rec.t === upd) continue;                       // same sighting as last time
      if (rec.t !== undefined && upd < rec.t) continue;  // older than what we have
      changed = true;
      const hadPrev = rec.t !== undefined;
      if (q > 0) {
        if (hadPrev && rec.q === 0) {
          // restocked somewhere between the last "empty" sighting and this one
          const restockT = (rec.t + upd) / 2;
          const uR = (upd - rec.t) / 2;
          if (rec.emptyMid != null) {
            const d = restockT - rec.emptyMid;
            const u = uR + (rec.emptyUnc || 0);
            if (d > 0 && u <= MAX_UNCERTAINTY) {
              rec.delays.push({ d: Math.round(d), u: Math.round(u) });
              if (rec.delays.length > MAX_DELAYS) rec.delays.shift();
            }
          }
          rec.lastRestock = Math.round(restockT);
          rec.lrU = Math.round(uR);                        // how precisely that restock was seen
          rec.rate = null;                                // new batch: relearn sell speed
        } else if (hadPrev && rec.q > 0 && q < rec.q && upd > rec.t) {
          const r = (rec.q - q) / ((upd - rec.t) / 60);   // items per minute
          rec.rate = Math.round((rec.rate ? rec.rate * 0.5 + r * 0.5 : r) * 100) / 100;
        } else if (hadPrev && q > rec.q) {
          rec.lastRestock = Math.round((rec.t + upd) / 2); // topped up without emptying
          rec.lrU = null;                                  // not a clean batch: do not time it
        }
        rec.emptyMid = null; rec.emptyUnc = null;
      } else if (hadPrev && rec.q > 0) {
        rec.emptyMid = Math.round((rec.t + upd) / 2);     // sold out between the two sightings
        rec.emptyUnc = Math.round((upd - rec.t) / 2);
        if (rec.lastRestock != null && rec.lrU != null) {
          const d = rec.emptyMid - rec.lastRestock;
          const u = rec.emptyUnc + rec.lrU;
          if (d > 0 && u <= MAX_UNCERTAINTY) {
            rec.spans.push({ d: Math.round(d), u: Math.round(u) });
            if (rec.spans.length > MAX_DELAYS) rec.spans.shift();
          }
        }
      } else if (!hadPrev) {
        rec.emptyMid = null; rec.emptyUnc = null;         // first sighting already empty: unknown
      }
      rec.q = q; rec.t = upd;
    }
  }
  return changed;
}

// ---- Bazaar prices (weav3r.dev / TornW3B) ----
// Checked lightly: a few items per poll, so each item comes round about once an hour.
const BZ_URL = 'https://weav3r.dev/api/marketplace/';
const BZ_PER_POLL = Number(process.env.BZ_PER_POLL || 4);

function cheapestBazaar(d, nowSec) {
  const mv = Number(d.market_price) || 0;
  const ok = (d.listings || []).filter((l) => l.quantity > 0 && l.price > 0
    && (!mv || l.price >= mv * 0.3)                                  // ignore joke prices
    && (!l.last_checked || nowSec - l.last_checked < 2 * 86400));    // ignore listings nobody has seen for days
  return ok.length ? Math.min(...ok.map((l) => l.price)) : null;
}

async function bazaarStep(state, get) {
  const ids = [...new Set(Object.values(state.items || {}).map((v) => v.id))].filter((x) => x != null);
  state.px = state.px || {};
  ids.sort((a, b) => ((state.px[a] || {}).c || 0) - ((state.px[b] || {}).c || 0));   // least recently checked first
  let ok = 0, bad = 0;
  for (const id of ids.slice(0, BZ_PER_POLL)) {
    const now = Math.floor(Date.now() / 1000);
    const rec = state.px[id] || (state.px[id] = {});
    rec.c = now;                                   // counts as checked even if it fails, so one bad item cannot block the queue
    try {
      const d = await get(BZ_URL + id);
      rec.b = cheapestBazaar(d, now); rec.n = Number(d.total_count) || 0; rec.mv = Number(d.market_price) || null; rec.t = now;
      ok++;
    } catch (e) { bad++; console.error('bazaar ' + id + ' failed:', e.message); }
  }
  return { ok, bad };
}


// ---- Restock recorder ----
// Every real sell-out and restock is written down with its time, after removing YATA's noise:
//  - a "restock" showing the same batch again (no more stock than before it hit 0, within 15 minutes) was a stale upload: the sell-out is cancelled;
//  - a "restock" of only a small leftover amount (under 30% of the item's usual restock) was an old upload: ignored, still sold out;
//  - a jump of at least half a normal restock while still in stock is a top-up restock.
// From that log, two ways of predicting the next restock are tested against what really happened, and the more accurate one is used:
//  "S": the restock comes a set time after it sells out;  "R": restocks come on a fixed cycle from the previous restock.
const EV_KEEP = 120;          // events kept per item
const MIN_TESTS = 3;          // past restocks needed before a model is trusted
const med = (a) => { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const typicalRestock = (r) => (r.rq && r.rq.length >= 2 ? med(r.rq.slice(-10)) : null);

function track(trk, payload) {
  if (!payload || !payload.stocks) return;
  for (const cc of Object.keys(payload.stocks)) {
    const c = payload.stocks[cc];
    if (!c || !Array.isArray(c.stocks)) continue;
    const upd = Number(c.update);
    if (!isFinite(upd)) continue;
    for (const it of c.stocks) {
      const key = it.id + '|' + cc;
      const r = trk[key] || (trk[key] = { ev: [], rq: [] });
      const q = Number(it.quantity) || 0;
      if (r.t !== undefined && upd <= r.t) continue;
      if (r.t === undefined) { r.t = upd; r.q = q; r.out = q === 0; if (!r.out) r.pre = q; continue; }
      const mid = Math.round((r.t + upd) / 2), u = Math.round((upd - r.t) / 2);
      let keepQ = q;
      if (!r.out) {
        if (q === 0) { r.out = true; r.s = mid; r.su = u; r.pre = r.q; }
        else {
          const typ = typicalRestock(r);
          if (typ && q - r.q >= 0.5 * typ) { r.ev.push(['T', mid, u, q]); r.rq.push(q - r.q); }   // topped up while still in stock
        }
      } else if (q > 0) {
        const typ = typicalRestock(r);
        if (r.s != null && q <= (r.pre || 0) && upd - r.s < 15 * 60) { r.out = false; r.s = null; }   // the zero was a stale upload: same batch, carry on
        else if (typ && q < 0.3 * typ) keepQ = 0;                                                     // an old leftover, not a restock: still sold out
        else { if (r.s != null) r.ev.push(['S', r.s, r.su]); r.ev.push(['R', mid, u, q]); r.rq.push(q); r.out = false; r.s = null; }
      }
      if (r.rq.length > 15) r.rq.splice(0, r.rq.length - 15);
      if (r.ev.length > EV_KEEP) r.ev.splice(0, r.ev.length - EV_KEEP);
      if (keepQ > 0) r.pre = keepQ;
      r.q = keepQ; r.t = upd;
    }
  }
}

// One restock cycle from a run of restock times, ignoring the long gaps where restocks were missed
const cycleOf = (times) => {
  const iv = []; for (let i = 1; i < times.length; i++) iv.push(times[i] - times[i - 1]);
  const m = med(iv.filter((x) => x >= 300));
  if (!m) return null;
  const near = iv.filter((x) => x >= 0.6 * m && x <= 1.4 * m);
  return near.length >= 2 ? near.reduce((a, b) => a + b, 0) / near.length : null;
};
const nextOnCycle = (last, cyc, after) => last + Math.max(1, Math.ceil((after - last) / cyc)) * cyc;

function model(r) {
  const ev = r.ev || [];
  const gaps = [], tests = { S: [], R: [] };
  for (let i = 1; i < ev.length; i++) {
    if (ev[i][0] !== 'R' || ev[i - 1][0] !== 'S') continue;
    const S = ev[i - 1][1], R = ev[i][1];
    // test both ways of predicting this restock, using only what was known when it sold out
    if (gaps.length >= 2) tests.S.push(Math.abs(S + med(gaps) - R));
    const pastR = ev.slice(0, i - 1).filter((e) => e[0] === 'R' || e[0] === 'T').map((e) => e[1]);
    const cyc = cycleOf(pastR);
    if (cyc && pastR.length) tests.R.push(Math.abs(nextOnCycle(pastR[pastR.length - 1], cyc, S) - R));
    if (R - S >= 60) gaps.push(R - S);
  }
  const restocks = ev.filter((e) => e[0] === 'R' || e[0] === 'T').map((e) => e[1]);
  const lives = [];
  for (let i = 1; i < ev.length; i++) if (ev[i][0] === 'S' && (ev[i - 1][0] === 'R' || ev[i - 1][0] === 'T')) lives.push(ev[i][1] - ev[i - 1][1]);
  const errS = tests.S.length >= MIN_TESTS ? med(tests.S) : null, errR = tests.R.length >= MIN_TESTS ? med(tests.R) : null;
  let m = null;
  if (errS !== null && (errR === null || errS <= errR)) m = 'S';
  else if (errR !== null) m = 'R';
  if (!m) return null;
  const g = med(gaps), c = cycleOf(restocks), life = med(lives);
  if (m === 'R' && !c) return null;
  return {
    m,                                              // which way predicts this item best
    g: g && Math.round(g),                          // usual time from sell-out to restock (seconds)
    c: c && Math.round(c),                          // usual time from one restock to the next (seconds)
    lr: restocks.length ? restocks[restocks.length - 1] : null,   // last restock seen
    s: r.out ? r.s : null, su: r.out ? r.su : null, // when the current sell-out happened, if it is sold out now
    e: Math.max(60, Math.round(m === 'S' ? errS : errR)),   // how far out this way has typically been (seconds)
    n: (m === 'S' ? tests.S : tests.R).length,      // how many past restocks it was tested on
    cy: Math.round(m === 'R' ? c : (life || 0) + (g || 0)) || null,   // a whole cycle, for the restock after next
  };
}

module.exports = { ingest, cheapestBazaar, bazaarStep, track, model };

async function main() {
  let state = {};
  try { state = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { state = {}; }
  if (typeof state !== 'object' || Array.isArray(state)) state = {};
  const getJson = async (url) => {
    const r = await fetch(url, { headers: { 'User-Agent': 'JuanAir-restock-collector (github.com/stevensewell1986/JuanAir)' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  };
  const TRK_FILE = path.join(path.dirname(path.resolve(FILE)), 'track.json');
  let trk = {};
  try { trk = JSON.parse(fs.readFileSync(TRK_FILE, 'utf8')) || {}; } catch (e) { trk = {}; }
  let ok = 0, bzOk = 0, bzBad = 0;
  for (let i = 0; i < POLLS; i++) {
    try {
      const r = await fetch(YATA_URL, { headers: { 'User-Agent': 'JuanAir-restock-collector (github.com/stevensewell1986/JuanAir)' } });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const payload = await r.json();
      ingest(state, payload);
      track(trk, payload);
      ok++;
    } catch (e) { console.error('poll ' + (i + 1) + ' failed:', e.message); }
    if (ok) { const b = await bazaarStep(state, getJson); bzOk += b.ok; bzBad += b.bad; }
    if (i < POLLS - 1) await new Promise((res) => setTimeout(res, GAP_MS));
  }
  if (!ok) { console.error('No successful polls - leaving the data file untouched.'); process.exit(1); }
  // Starter averages (restock gap "g" and time to sell out "s", in seconds, with a reliability "r"),
  // used by the userscript only until this collector has seen real cycles for the item.
  try {
    const seeds = JSON.parse(fs.readFileSync(path.join(__dirname, 'seeds.json'), 'utf8'));
    for (const k of Object.keys(state.items || {})) { if (seeds[k]) state.items[k].seed = seeds[k]; else delete state.items[k].seed; }
  } catch (e) { console.error('seeds not loaded:', e.message); }
  let modelled = 0;
  for (const k of Object.keys(state.items || {})) {
    const pm = trk[k] ? model(trk[k]) : null;
    if (pm) { state.items[k].pm = pm; modelled++; } else delete state.items[k].pm;
  }
  fs.writeFileSync(TRK_FILE, JSON.stringify(trk));
  state.v = 1;
  state.updated = Math.floor(Date.now() / 1000);
  fs.writeFileSync(FILE, JSON.stringify(state));
  const items = Object.values(state.items || {});
  console.log('bazaar checks: ' + bzOk + ' ok, ' + bzBad + ' failed');
  console.log(ok + '/' + POLLS + ' polls ok, ' + items.length + ' items, ' + items.filter((x) => x.delays && x.delays.length).length + ' with a learned restock gap, ' + modelled + ' with a tested restock model');
}
if (require.main === module) main();
