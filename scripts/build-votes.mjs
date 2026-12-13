// Builds data/votes.json: for every Commons division since the 2024 general election,
//  - what it was about (the bill's long title, and the amendment/new clause text where we can find it)
//  - each party's Aye/No split
//  - which MPs voted against the majority of their own party.
// Runs in GitHub Actions (the bills API doesn't allow browser calls, so the site can't do this itself).
// Usage: node scripts/build-votes.mjs   (Node 20+, no dependencies)
import {readFile, writeFile, mkdir} from 'node:fs/promises';

const VOTES = 'https://commonsvotes-api.parliament.uk/data';
const BILLS = 'https://bills-api.parliament.uk/api/v1';
const HANSARD = 'https://hansard-api.parliament.uk';
const DETAIL_DIR = new URL('../data/d/', import.meta.url);
const START = '2024-07-04';
const OUT = new URL('../data/votes.json', import.meta.url);
const REFRESH_DAYS = 21; // re-check recent divisions, which can be corrected after publication
const VERSION = 9;       // bump when the entry format changes, to rebuild everything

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
// "Overview of the Bill" from the government's Explanatory Notes: an official plain-English account
// of what the bill does. publications.parliament.uk blocks GitHub's servers, so this reads the PDF copy
// that the Bills API serves. Notes published only as links (some bills still in the Commons) are skipped.
let pdfjs;
async function pdfLines(buf, maxPages = 12) {
  pdfjs ||= await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({data: new Uint8Array(buf), useSystemFonts: true, isEvalSupported: false}).promise;
  const lines = [];
  for (let n = 1; n <= Math.min(maxPages, doc.numPages); n++) {
    const tc = await (await doc.getPage(n)).getTextContent();
    let cur = '', y = null;
    for (const it of tc.items) {
      if (y !== null && Math.abs(it.transform[5] - y) > 2) { lines.push(cur); cur = ''; }
      cur += it.str + (it.hasEOL ? ' ' : '');
      y = it.transform[5];
    }
    lines.push(cur);
  }
  await doc.destroy();
  return lines.map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}
const ITEM = /^(\d{1,3}|[a-z]{1,3}\.|\([a-z]{1,4}\))\s/i;
function overviewFrom(lines) {
  const starts = lines.map((l, i) => /^Overview of the Bill$/i.test(l) ? i : -1).filter(i => i >= 0);
  if (!starts.length) return null;
  const paras = [];
  for (const l of lines.slice(starts.at(-1) + 1)) {
    if (/Explanatory Notes relate to|^\d+$|^(HL )?Bill \d+/i.test(l)) continue;          // running headers, page numbers
    const isHeading = !ITEM.test(l) && l.length < 70 && !/[.;:,]$/.test(l) && (!paras.length || /[.;:]$/.test(paras.at(-1)));
    if (isHeading && paras.length) break;                                                  // next section, e.g. "Policy background"
    if (ITEM.test(l) || !paras.length) paras.push(l); else paras[paras.length - 1] += ' ' + l;
  }
  const out = []; let len = 0;
  for (const p of paras.map(p => p.replace(/^\d{1,3}\s/, ''))) { if (len > 1500) break; out.push(p); len += p.length; }
  return out.length ? out : null;
}
async function overview(billId) {
  const pubs = await get(`${BILLS}/Bills/${billId}/Publications`).catch(() => null);
  const all = pubs?.publications || [];
  const notes = all.filter(p => p.publicationType?.name === 'Explanatory Notes').sort((a, b) => (b.displayDate || '').localeCompare(a.displayDate || ''));
  const briefing = all.find(p => p.publicationType?.name === 'Briefing papers')?.links?.[0]?.url || null;
  const enLink = notes.flatMap(n => (n.links || []).map(l => l.url)).find(Boolean) || null;
  for (const n of notes) {
    const f = (n.files || []).find(f => f.contentType === 'application/pdf' && !/large print/i.test(n.title));
    if (!f) continue;
    try {
      const r = await fetch(`${BILLS}/Publications/${n.id}/Documents/${f.id}/Download`);
      if (!r.ok) { console.warn(`EN ${billId}: HTTP ${r.status}`); continue; }
      const o = overviewFrom(await pdfLines(await r.arrayBuffer()));
      if (o) return {o, en: enLink, lib: briefing};
    } catch (e) { console.warn(`EN ${billId}: ${e.message}`); }
  }
  return {en: enLink, lib: briefing};
}
const overviewCache = new Map();

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({length: n}, async () => { while (i < items.length) { const k = i++; await fn(items[k], k); } }));
}
const decode = s => s.replace(/&nbsp;|&#160;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&rsquo;/g, '’').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');
const clean = s => decode(String(s || '').replace(/<[^>]+>/g, '')).replace(/[“”"]/g, '').replace(/\s+/g, ' ').trim();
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
  if (!bm) {
    // Some titles drop the word "Bill", e.g. "Cyber Security and Resilience (...): Amendment 3".
    const pm = t.match(/^([^:]{6,}?):\s*(.*)$/);
    if (pm && !/opposition|motion|ten minute|10 minute|king's speech|^draft /i.test(pm[1])) return {bill: `${pm[1].trim()} Bill`, rest: pm[2], guessed: true};
    return {bill: null, rest: t};
  }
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
    const s = await get(`${BILLS}/Bills?SearchTerm=${encodeURIComponent(name)}&SortOrder=DateUpdatedDescending&take=40`);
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
  if (!cands.length) return {};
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
  if (!overviewCache.has(match.billId)) overviewCache.set(match.billId, overview(match.billId).catch(() => ({})));
  return {out, bill: {t: match.shortTitle, l: match.longTitle, ...await overviewCache.get(match.billId)}};
}

// ---------- what was actually put to the vote (Hansard) ----------
// The Hansard record of each division gives the exact question put, and the debate it closed gives the
// mover's own opening explanation ("I beg to move, That ..."). Saved per division in data/d/<id>.json and
// loaded by the site only when someone opens a vote.
const textOf = html => decode(String(html || '').replace(/<br\s*\/?>|<\/p>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
async function hansardIndex() {
  const map = new Map();
  for (let skip = 0; skip < 5000; skip += 100) {
    const r = await get(`${HANSARD}/search/divisions.json?queryParameters.house=Commons&queryParameters.startDate=${START}&queryParameters.take=100&queryParameters.skip=${skip}`);
    for (const d of r?.Results || []) map.set(`${ymd(d.Date)}#${d.Number}`, d);
    if (!r || (r.Results || []).length < 100) break;
  }
  return map;
}
const debateCache = new Map();
const debate = id => { if (!debateCache.has(id)) debateCache.set(id, get(`${HANSARD}/debates/debate/${id}.json`).catch(() => null)); return debateCache.get(id); };
const cut = (s, n) => s.length > n ? s.slice(0, s.lastIndexOf(' ', n)) + '…' : s;

async function hansardDetail(hd, title) {
  const out = {h: `https://hansard.parliament.uk/Commons/${ymd(hd.Date)}/debates/${hd.DebateSectionExtId}/x`, ds: clean(hd.DebateSection)};
  const before = textOf(hd.TextBeforeVote).replace(/The House divided:?/i, '').trim();
  const deb = await debate(hd.DebateSectionExtId);
  const items = deb?.Items || [];
  const di = items.findIndex(i => i.ItemType === 'Division' && String(i.Value || '').startsWith(`${hd.Number}|`));
  // The question put: the division's own text, else the nearest procedural (non-speech) motion wording before it.
  const ref = amendmentRef(title), reasoned = /reasoned amendment/i.test(title);
  const fits = t => !ref || (ref.kind === 'amend' ? /amendment/i : ref.kind === 'lords' ? /Lords/i : /clause|schedule/i).test(t);
  const substantive = t => / That |^That /.test(t) && t.length > 40 && fits(t);
  if (substantive(before)) out.q = cut(before, 1500);
  else if (di > 0) {
    for (let i = di - 1; i >= Math.max(0, di - 60); i--) {
      if (items[i].MemberId) continue;                      // skip speeches; procedural text has no member
      const t = textOf(items[i].Value);
      if (substantive(t) && /^(Question put|Main Question|Motion made|Amendment proposed|Question proposed|Resolved|Ordered|That (this House|the |leave |an humble |in the opinion))/i.test(t)) { out.q = cut(t, 1500); break; }
    }
  }
  // The mover's own explanation: for a numbered amendment or new clause, the speech that moved that one;
  // otherwise the speech that opened the debate.
  const movers = items.slice(0, di > 0 ? di : items.length).filter(i => /I beg to move/i.test(i.Value || ''));
  const num = ref?.ref.replace(/^N[CS]/, '');
  const mv = reasoned
    ? movers.find(i => /beg to move (an |the )?amendment/i.test(textOf(i.Value).slice(0, 200)))
    : ref
    ? movers.find(i => new RegExp(`I beg to move,?\\s+(that\\s+)?(new clause|new schedule|amendment|lords amendment)s?\\s+${num}\\b`, 'i').test(textOf(i.Value)))
      || movers.find(i => new RegExp(`(new clause|amendment)s?\\s+${num}\\b`, 'i').test(textOf(i.Value).slice(0, 400)))
    : movers[0];
  if (mv) {
    out.m = cut(textOf(mv.Value), 1800);
    if (mv.AttributedTo) out.mb = clean(mv.AttributedTo);
  }
  return out;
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
await mkdir(DETAIL_DIR, {recursive: true});
const hIndex = await hansardIndex().catch(e => { console.warn(`hansard index: ${e.message}`); return new Map(); });
console.log(`${hIndex.size} divisions found in Hansard`);
let withMotion = 0;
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
    const hd = hIndex.get(`${ymd(full.Date)}#${full.Number}`);
    if (hd) {
      try {
        const det = await hansardDetail(hd, full.Title || '');
        if (det.q || det.m) { withMotion++; entry.x = 1; }
        await writeFile(new URL(`${d.DivisionId}.json`, DETAIL_DIR), JSON.stringify(det));
      } catch (e) { console.warn(`hansard ${d.DivisionId}: ${e.message}`); }
    }
    divisions[d.DivisionId] = entry;
  } catch (e) { failed++; console.warn(`division ${d.DivisionId}: ${e.message}`); }
});

await mkdir(new URL('.', OUT), {recursive: true});
await writeFile(OUT, JSON.stringify({version: VERSION, updated: new Date().toISOString(), divisions, bills}));
const n = Object.keys(divisions).length, withBill = Object.values(divisions).filter(x => x.b).length, withAmend = Object.values(divisions).filter(x => x.a).length;
console.log(`${Object.values(bills).filter(b => b.o).length} of ${Object.keys(bills).length} bills have an explanatory-notes overview`);
console.log(`${withMotion} of ${todo.length} rebuilt divisions have Hansard motion text`);
console.log(`wrote ${n} divisions (${withBill} linked to a bill, ${withAmend} with amendment text), ${failed} failed`);
if (failed > todo.length / 2) process.exit(1);
