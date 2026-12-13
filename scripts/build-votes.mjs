// Builds data/votes.json: for every Commons division since the 2024 general election,
//  - what it was about (the bill's long title, and the amendment/new clause text where we can find it)
//  - each party's Aye/No split
//  - which MPs voted against the majority of their own party.
// Runs in GitHub Actions (the bills API doesn't allow browser calls, so the site can't do this itself).
// Usage: node scripts/build-votes.mjs   (Node 20+, no dependencies)
import {readFile, writeFile, mkdir} from 'node:fs/promises';

const VOTES = 'https://commonsvotes-api.parliament.uk/data';
const BILLS = 'https://bills-api.parliament.uk/api/v1';
const START = '2024-07-04';
const OUT = new URL('../data/votes.json', import.meta.url);
const REFRESH_DAYS = 21; // re-check recent divisions, which can be corrected after publication
const VERSION = 2;       // bump when the entry format changes, to rebuild everything

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function get(url, tries = 4) {
  for (let i = 1; ; i++) {
    try {
      const r = await fetch(url, {headers: {Accept: 'application/json', 'User-Agent': 'mp-tracker (github.com/MaxMcl1/mp-tracker)'}});
      if (r.ok) return r.json();
      if (r.status === 404) return null;
      throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      if (i >= tries) throw new Error(`${url}: ${e.message}`);
      await sleep(1000 * i);
    }
  }
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({length: n}, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }));
}
const clean = s => String(s || '').replace(/<[^>]+>/g, '').replace(/[“”"]/g, '').replace(/\s+/g, ' ').trim();
const ymd = d => (d || '').slice(0, 10);

// ---------- party splits & rebels ----------
const NO_WHIP = new Set(['Independent', 'Speaker', '']);
export function analyse(div) {
  const parties = {};
  const add = (list, side) => { for (const m of list || []) { const p = m.Party || ''; (parties[p] ||= [0, 0])[side]++; } };
  add(div.Ayes, 0); add(div.Noes, 1);
  const rebels = {};
  const check = (list, side) => {
    for (const m of list || []) {
      const p = m.Party || '', [a, n] = parties[p];
      if (NO_WHIP.has(p) || a + n < 2 || a === n) continue;
      const majority = a > n ? 0 : 1;
      if (side !== majority) rebels[m.MemberId] = p;
    }
  };
  check(div.Ayes, 0); check(div.Noes, 1);
  return {parties, rebels};
}

// ---------- what was voted on ----------
function parseTitle(title) {
  const t = title.replace(/\s+/g, ' ').trim();
  const bm = t.match(/^(.*?\bBill(?: \[HL\])?)\b(.*)$/);
  if (!bm) return {bill: null, rest: t};
  return {bill: bm[1].trim(), rest: bm[2].replace(/^[\s:,-]+/, '')};
}
function amendmentRef(rest) {
  let m;
  if ((m = rest.match(/New Clause (\d+)/i))) return {kind: 'nc', ref: `NC${m[1]}`};
  if ((m = rest.match(/New Schedule (\d+)/i))) return {kind: 'ns', ref: `NS${m[1]}`};
  if ((m = rest.match(/Lords Amendments? (\d+[A-Z]?)/i))) return {kind: 'lords', ref: m[1]};
  if ((m = rest.match(/\bAmendment (\d+)\b/i))) return {kind: 'amend', ref: m[1]};
  return null;
}

const billCache = new Map();   // bill name -> [{billId, shortTitle, longTitle, stages}]
const amendCache = new Map();  // billStageId -> amendments[]
async function billCandidates(name) {
  if (billCache.has(name)) return billCache.get(name);
  const p = (async () => {
    const s = await get(`${BILLS}/Bills?SearchTerm=${encodeURIComponent(name)}&take=20`);
    const base = name.replace(/ Bill.*$/, '').toLowerCase();
    const items = (s?.items || []).filter(b => [b.shortTitle, b.formerShortTitle].some(t => (t || '').toLowerCase().startsWith(base)));
    return Promise.all(items.map(async b => {
      const [d, st] = await Promise.all([get(`${BILLS}/Bills/${b.billId}`), get(`${BILLS}/Bills/${b.billId}/Stages?take=100`)]);
      return {billId: b.billId, shortTitle: b.shortTitle, longTitle: clean(d?.longTitle), stages: (st?.items || []).filter(x => x.house === 'Commons')};
    }));
  })();
  billCache.set(name, p);
  return p;
}
async function amendments(billId, stageId) {
  if (amendCache.has(stageId)) return amendCache.get(stageId);
  const p = (async () => {
    const all = [];
    for (let skip = 0; skip < 5000; skip += 100) {
      const a = await get(`${BILLS}/Bills/${billId}/Stages/${stageId}/Amendments?take=100&skip=${skip}`);
      all.push(...(a?.items || []));
      if (!a || a.items.length < 100) break;
    }
    return all;
  })();
  amendCache.set(stageId, p);
  return p;
}
function summarise(a) {
  const lines = (a.summaryText || []).map(clean).filter(Boolean);
  if (a.amendmentType === 'AddClauseOrSchedule') return lines.filter(l => !/^To move the following/i.test(l))[0] || lines[0] || null;
  return lines.join(' ').slice(0, 400) || null;
}

async function describe(div) {
  const {bill, rest} = parseTitle(div.Title || '');
  if (!bill) return {};
  const date = ymd(div.Date);
  const cands = await billCandidates(bill);
  const sitting = s => (s.stageSittings || []).some(x => ymd(x.date) === date);
  // Several bills can share a name across sessions: pick the one with a Commons sitting on the vote's date.
  const match = cands.find(b => b.stages.some(sitting)) || (cands.length === 1 ? cands[0] : null);
  if (!match) return {};
  const out = {b: match.billId};
  const ref = amendmentRef(rest);
  if (ref) {
    const stages = match.stages.filter(sitting);
    for (const st of stages) {
      const list = await amendments(match.billId, st.id);
      const a = list.find(x => (x.marshalledListText || '').trim() === ref.ref);
      if (a) {
        out.a = summarise(a);
        const lead = (a.sponsors || []).find(s => s.isLead) || a.sponsors?.[0];
        if (lead) out.by = `${lead.name} (${lead.party})`;
        break;
      }
    }
  }
  return {out, bill: {t: match.shortTitle, l: match.longTitle}};
}

// ---------- main ----------
let prev = await readFile(OUT, 'utf8').then(JSON.parse).catch(() => null);
if (prev?.version !== VERSION) prev = {divisions: {}, bills: {}};
const total = await get(`${VOTES}/divisions.json/searchTotalResults?queryParameters.startDate=${START}`);
const list = [];
for (let skip = 0; skip < total; skip += 25) {
  list.push(...await get(`${VOTES}/divisions.json/search?queryParameters.startDate=${START}&queryParameters.skip=${skip}&queryParameters.take=25`));
}
const cutoff = Date.now() - REFRESH_DAYS * 864e5;
const todo = list.filter(d => !prev.divisions[d.DivisionId] || new Date(d.Date) > cutoff);
console.log(`${list.length} divisions, ${todo.length} to (re)build`);

const divisions = {...prev.divisions}, bills = {...prev.bills};
let failed = 0;
await pool(todo, 6, async d => {
  try {
    const full = await get(`${VOTES}/division/${d.DivisionId}.json`);
    const {parties, rebels} = analyse(full);
    const entry = {t: (full.Title || '').replace(/\s+/g, ' ').trim(), d: ymd(full.Date), y: full.AyeCount, n: full.NoCount, p: parties, r: rebels};
    try {
      const {out, bill} = await describe(full);
      Object.assign(entry, out || {});
      if (bill && out?.b) bills[out.b] = bill;
    } catch (e) { console.warn(`describe ${d.DivisionId}: ${e.message}`); }
    divisions[d.DivisionId] = entry;
  } catch (e) { failed++; console.warn(`division ${d.DivisionId}: ${e.message}`); }
});

await mkdir(new URL('.', OUT), {recursive: true});
await writeFile(OUT, JSON.stringify({version: VERSION, updated: new Date().toISOString(), divisions, bills}));
const n = Object.keys(divisions).length, withBill = Object.values(divisions).filter(x => x.b).length, withAmend = Object.values(divisions).filter(x => x.a).length;
console.log(`wrote ${n} divisions (${withBill} linked to a bill, ${withAmend} with amendment text), ${failed} failed`);
if (failed > todo.length / 2) process.exit(1);
