// MP Tracker: a static, client-side dashboard over the UK Parliament APIs.
// Every API used here allows cross-origin requests from the browser, so no server is needed.
{
const MEMBERS = 'https://members-api.parliament.uk/api';
const QUESTIONS = 'https://questions-statements-api.parliament.uk/api';
const BSKY = 'https://public.api.bsky.app/xrpc';
const VOTES = 'https://commonsvotes-api.parliament.uk/data';
// Vote summaries and party splits, rebuilt daily by .github/workflows/update-votes.yml.
// Read from raw GitHub first so a new build shows up without waiting for Pages to redeploy.
const RAW = 'https://raw.githubusercontent.com/MaxMcl1/mp-tracker/main/';
const VOTE_DATA = [RAW + 'data/votes.json', 'data/votes.json'];
const detailUrls = id => [`${RAW}data/d/${id}.json`, `data/d/${id}.json`];

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const strip = html => { const d = new DOMParser().parseFromString(String(html ?? ''), 'text/html'); return d.body.textContent || ''; };
const fmt = d => d ? new Date(d).toLocaleDateString('en-GB', {day:'numeric', month:'short', year:'numeric'}) : '';
const ymd = d => (d || '').slice(0, 10);
const num = n => Number(n || 0).toLocaleString('en-GB');
const safeUrl = u => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };

async function get(url) {
  const r = await fetch(url, {headers: {Accept: 'application/json'}});
  if (!r.ok) throw new Error(`${r.status} from ${new URL(url).host}`);
  return r.json();
}

const status = msg => { $('status').textContent = msg || ''; };

// ---------- Search ----------
const looksLikePostcode = q => /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i.test(q.trim());

async function search(q) {
  status('Searching…');
  $('matches').hidden = true;
  const out = [];
  try {
    const c = await get(`${MEMBERS}/Location/Constituency/Search?searchText=${encodeURIComponent(q)}&take=10`);
    for (const it of c.items || []) {
      const m = it.value?.currentRepresentation?.member?.value;
      if (m) out.push({id: m.id, name: m.nameDisplayAs, party: m.latestParty?.name, seat: it.value.name, thumb: m.thumbnailUrl});
    }
    if (!out.length && !looksLikePostcode(q)) {
      // Current MPs first; if none match, fall back to anyone who has sat in the Commons.
      for (const current of [true, false]) {
        const m = await get(`${MEMBERS}/Members/Search?Name=${encodeURIComponent(q)}&House=1${current ? '&IsCurrentMember=true' : ''}&take=10`);
        for (const it of m.items || []) {
          const v = it.value;
          out.push({id: v.id, name: v.nameDisplayAs + (current ? '' : ' (former MP)'), party: v.latestParty?.name, seat: v.latestHouseMembership?.membershipFrom, thumb: v.thumbnailUrl});
        }
        if (out.length) break;
      }
    }
  } catch (e) {
    status(`Couldn't reach Parliament's API (${e.message}). Try again in a moment.`);
    return;
  }
  if (!out.length) { status(looksLikePostcode(q) ? "That postcode didn't match a constituency. Check it and try again." : 'No MP or constituency matched that. Try a full postcode.'); return; }
  if (out.length === 1) { status(''); return openMember(out[0].id); }
  status(`${out.length} matches. Pick one:`);
  $('matches').innerHTML = out.map(m => `<button type="button" data-id="${esc(m.id)}"><img src="${esc(m.thumb)}" alt="" loading="lazy"><span><b>${esc(m.name)}</b><br>${esc(m.seat)} · ${esc(m.party)}</span></button>`).join('');
  $('matches').hidden = false;
}

$('search').addEventListener('submit', e => {
  e.preventDefault();
  const q = $('q').value.trim();
  if (q) search(q);
});
$('matches').addEventListener('click', e => {
  const b = e.target.closest('button[data-id]');
  if (b) { $('matches').hidden = true; status(''); openMember(+b.dataset.id); }
});

// ---------- Tabs ----------
const loaders = {};
let current = null;
function selectTab(name) {
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', b.dataset.tab === name);
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.id !== `panel-${name}`;
  if (current && !current.loaded[name]) { current.loaded[name] = true; loaders[name](current, $(`panel-${name}`)); }
}
document.querySelector('.tabs').addEventListener('click', e => {
  const b = e.target.closest('button[data-tab]');
  if (b) selectTab(b.dataset.tab);
});

// Shared "paged list" helper: fetchPage(page) -> {items, total}; render(item) -> html
function pagedList(panel, intro, fetchPage, render, emptyMsg) {
  let page = 0;
  panel.innerHTML = `${intro || ''}<ul class="list"></ul><p class="empty" hidden></p><button class="more" type="button" hidden>Load more</button>`;
  const ul = panel.querySelector('ul'), more = panel.querySelector('.more'), empty = panel.querySelector('.empty');
  async function next() {
    more.disabled = true; more.textContent = 'Loading…'; more.hidden = false;
    try {
      const {items, total} = await fetchPage(page++);
      ul.insertAdjacentHTML('beforeend', items.map(render).join(''));
      const shown = ul.children.length;
      if (!shown) { empty.textContent = emptyMsg; empty.hidden = false; }
      more.hidden = !items.length || (total != null && shown >= total);
    } catch (e) {
      empty.textContent = `Couldn't load this (${e.message}).`; empty.hidden = false; more.hidden = true;
    }
    more.disabled = false; more.textContent = 'Load more';
  }
  more.addEventListener('click', next);
  next();
}

// ---------- Vote data ----------
let voteDataP = null;
function voteData() {
  return voteDataP ||= (async () => {
    for (const u of VOTE_DATA) { try { return await get(u); } catch {} }
    return {divisions: {}, bills: {}};
  })();
}

// Same rule as scripts/build-votes.mjs: a rebel voted against the majority of their own party's MPs.
const NO_WHIP = new Set(['Independent', 'Speaker', '']);
function analyse(div) {
  const p = {}, r = {};
  for (const [list, side] of [[div.Ayes, 0], [div.Noes, 1]]) for (const m of list || []) (p[m.Party || ''] ||= [0, 0])[side]++;
  for (const [list, side] of [[div.Ayes, 0], [div.Noes, 1]]) for (const m of list || []) {
    const party = m.Party || '', [a, n] = p[party];
    if (!NO_WHIP.has(party) && a + n >= 2 && a !== n && side !== (a > n ? 0 : 1)) r[m.MemberId] = party;
  }
  return {t: div.Title, d: ymd(div.Date), y: div.AyeCount, n: div.NoCount, p, r};
}
const liveDivisions = new Map();
const division = async id => {
  const data = await voteData();
  if (data.divisions[id]) return data.divisions[id];
  if (!liveDivisions.has(id)) liveDivisions.set(id, get(`${VOTES}/division/${id}.json`).then(analyse).catch(() => null));
  return liveDivisions.get(id);
};

// Plain-English meaning of the kind of vote, from its title.
const STAGES = [
  [/reasoned amendment/i, 'An attempt to stop the bill at second reading by setting out reasons to reject it. Voting Aye means opposing the bill.'],
  [/second reading/i, 'Second reading: a vote on the general principles of the bill. If it passes, the bill moves on to detailed line-by-line scrutiny.'],
  [/third reading/i, 'Third reading: the final Commons vote on the whole bill, as amended, before it goes to the House of Lords (or for Royal Assent).'],
  [/disagree (with|to) Lords amendment|Lords amendment|Lords reason/i, 'A vote on a change made by the House of Lords. Voting Aye to a "motion to disagree" means rejecting the Lords\' change.'],
  [/insist/i, 'Ping-pong between the Commons and Lords: whether the Commons sticks to its position on a disputed change.'],
  [/new clause/i, 'A proposal to add a new section to the bill. Voting Aye means supporting adding it.'],
  [/new schedule/i, 'A proposal to add a new schedule (a detailed annex) to the bill. Voting Aye means supporting adding it.'],
  [/stand part/i, 'Whether this clause should stay in the bill. Voting No means wanting it removed.'],
  [/amendment/i, 'A proposed change to the wording of the bill or motion. Voting Aye means supporting the change.'],
  [/programme motion/i, 'The timetable for debating the bill. Opponents often vote against it to argue there isn\'t enough time for scrutiny.'],
  [/opposition day/i, 'A motion chosen by an opposition party, usually to criticise the government or press it on a policy. It isn\'t binding.'],
  [/ten minute rule/i, 'Whether a backbench MP may introduce a new bill under the ten minute rule. These rarely become law.'],
  [/^\s*draft |regulations|order 20\d\d/i, 'Approval of secondary legislation: detailed rules made by ministers under powers in an existing Act.'],
  [/closure motion/i, 'A motion to end the debate and force an immediate vote.'],
  [/sit in private/i, 'A procedural motion to exclude the public, often used to delay or disrupt proceedings.'],
  [/king's speech/i, 'A vote on the King\'s Speech, the government\'s programme for the new session.'],
  [/ways and means|money resolution|rates of .* duty|budget/i, 'A financial or tax resolution that allows the government to raise money or spend it under a bill.'],
];
const explain = title => (STAGES.find(([re]) => re.test(title)) || [, ''])[1];
const partyKey = name => String(name || '').replace(/\s*\(Co-op\)/i, '');

function voteRow(mp, v, entry, data) {
  const how = v.teller ? ['Teller', 'neutral'] : v.aye ? ['Aye', 'aye'] : v.no ? ['No', 'no'] : ['—', 'neutral'];
  const ayes = v.ayes || 0, noes = v.noes || 0, tot = ayes + noes || 1;
  const bill = entry?.b && data.bills[entry.b];
  const rebelParty = entry?.r?.[mp.id];
  const party = rebelParty || partyKey(mp.party);
  const split = entry?.p?.[party];
  const splitTxt = split ? `${esc(party)} MPs: ${num(split[0])} Aye, ${num(split[1])} No` : '';
  const what = explain(v.title);
  let about = '';
  if (entry?.a) about += `<p class="text"><b>${entry.by ? 'Proposed by ' + esc(entry.by) : 'The proposal'}:</b> ${esc(entry.a)}</p>`;
  if (bill) {
    const links = [`<a href="https://bills.parliament.uk/bills/${esc(entry.b)}" target="_blank" rel="noopener">Bill page</a>`];
    if (bill.en && safeUrl(bill.en)) links.push(`<a href="${esc(safeUrl(bill.en))}" target="_blank" rel="noopener">Explanatory notes</a>`);
    if (bill.lib && safeUrl(bill.lib)) links.push(`<a href="${esc(safeUrl(bill.lib))}" target="_blank" rel="noopener">Library briefing</a>`);
    about += `<div class="billsum"><b>What the ${esc(bill.t || 'bill')} does</b>`;
    if (bill.o?.length) {
      const items = bill.o.map(t => /^[a-z]{1,3}\.\s/i.test(t) ? `<li>${esc(t.replace(/^[a-z]{1,3}\.\s/i, ''))}</li>` : `<p>${esc(t)}</p>`).join('');
      about += items.replace(/(?:<li>.*?<\/li>)+/g, m => `<ul>${m}</ul>`);
      about += `<p class="src">From the government's explanatory notes.</p>`;
    } else if (bill.l) {
      about += `<p>${esc(bill.l.replace(/^A Bill to /i, 'It would '))}</p><p class="src">From the bill's long title. ${bill.en ? 'Its explanatory notes are linked below.' : 'No explanatory notes are published for this bill.'}</p>`;
    }
    about += `<p class="src">${links.join(' · ')}</p></div>`;
  }
  if (entry?.x) about = `<div class="hx" data-div="${esc(v.id)}"><p class="src">Loading what was put to the vote…</p></div>` + about;
  if (what) about += `<p class="text explain">${esc(what)}</p>`;
  return `<li${rebelParty ? ' class="rebel"' : ''}><div class="row"><div class="title"><span class="pill ${how[1]}">${how[0]}</span><a href="https://votes.parliament.uk/votes/commons/division/${esc(v.id)}" target="_blank" rel="noopener">${esc(v.title)}</a></div><span class="when">${fmt(v.date)}</span></div>
    ${rebelParty ? `<div class="flag">Voted against most of their party (${splitTxt})</div>` : ''}
    <div class="meta">${ayes > noes ? 'Passed' : 'Rejected'}: ${num(ayes)} Aye, ${num(noes)} No${!rebelParty && splitTxt ? ' · ' + splitTxt : ''}</div>
    <div class="bar" aria-hidden="true"><i style="width:${(ayes / tot * 100).toFixed(1)}%"></i><s style="width:${(noes / tot * 100).toFixed(1)}%"></s></div>
    ${about ? `<details><summary>What was this vote about?</summary>${about}</details>` : ''}</li>`;
}

// Hansard detail for a vote (the question put and the mover's explanation), fetched when a vote is opened.
const paras = t => esc(t).split(/\n+/).filter(Boolean).map(x => `<p>${x}</p>`).join('');
document.addEventListener('toggle', async e => {
  const box = e.target.open && e.target.querySelector?.('.hx[data-div]:not([data-done])');
  if (!box) return;
  box.dataset.done = 1;
  let d = null;
  for (const u of detailUrls(box.dataset.div)) { try { d = await get(u); break; } catch {} }
  if (!d) { box.innerHTML = ''; return; }
  let h = '';
  if (d.q) h += `<div class="billsum"><b>What MPs voted on</b>${paras(d.q)}</div>`;
  if (d.m) h += `<div class="billsum"><b>How ${esc(d.mb || 'the mover')} introduced it</b>${paras(d.m)}<p class="src">Opening words of the debate${d.ds ? ' "' + esc(d.ds) + '"' : ''}, from Hansard.${d.h && safeUrl(d.h) ? ` <a href="${esc(safeUrl(d.h))}" target="_blank" rel="noopener">Read the full debate</a>` : ''}</p></div>`;
  else if (d.h && safeUrl(d.h)) h += `<p class="src"><a href="${esc(safeUrl(d.h))}" target="_blank" rel="noopener">Read the debate in Hansard</a></p>`;
  box.innerHTML = h;
}, true);

// ---------- Member ----------
async function openMember(id) {
  current = {id, loaded: {}};
  const url = new URL(location.href);
  url.searchParams.set('mp', id);
  history.replaceState(null, '', url);
  try { localStorage.setItem('mp', id); } catch {}

  $('mp').hidden = false;
  status('Loading MP…');
  let m;
  try { m = (await get(`${MEMBERS}/Members/${id}`)).value; }
  catch (e) { status(`Couldn't load that MP (${e.message}).`); return; }
  status('');
  document.title = `${m.nameDisplayAs} · MP Tracker`;
  $('photo').src = m.thumbnailUrl;
  $('photo').alt = `Portrait of ${m.nameDisplayAs}`;
  $('name').textContent = m.nameDisplayAs;
  const p = m.latestParty || {};
  current.party = p.name;
  const h = m.latestHouseMembership || {};
  const active = h.membershipStatus?.statusIsActive;
  $('seat').innerHTML = `<span class="party" style="background:#${esc(p.backgroundColour || '777')};color:#${esc(p.foregroundColour || 'fff')}">${esc(p.name)}</span>
    <span>MP for ${esc(h.membershipFrom)} since ${fmt(h.membershipStartDate)}${active === false ? ' (not currently sitting)' : ''}</span>`;
  $('synopsis').textContent = '';
  $('contact').innerHTML = '';
  $('stats').innerHTML = '';

  get(`${MEMBERS}/Members/${id}/Synopsis`).then(s => { if (current.id === id) $('synopsis').textContent = strip(s.value); }).catch(() => {});
  current.contact = get(`${MEMBERS}/Members/${id}/Contact`).then(c => c.value || []).catch(() => []);
  current.contact.then(list => { if (current.id === id) renderContact(id, list); });
  loadStats(id);

  for (const k of Object.keys(loaders)) $(`panel-${k}`).innerHTML = '';
  selectTab('votes');
  $('mp').scrollIntoView({behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'});
}

function renderContact(id, list) {
  const links = [{label: 'Parliament profile', url: `https://members.parliament.uk/member/${id}/contact`}];
  for (const c of list) {
    if (c.isWebAddress && safeUrl(c.line1)) links.push({label: c.type, url: c.line1});
    else if (c.email) links.push({label: `Email (${c.type})`, url: `mailto:${c.email}`});
  }
  $('contact').innerHTML = links.map(l => `<li><a href="${esc(l.url.startsWith('mailto:') ? l.url : safeUrl(l.url))}" rel="noopener" target="_blank">${esc(l.label)}</a></li>`).join('');
}

async function loadStats(id) {
  const tiles = [
    ['Votes cast', `${MEMBERS}/Members/${id}/Voting?house=1&page=1`, d => d.totalResults],
    ['Debates spoken in', `${MEMBERS}/Members/${id}/ContributionSummary?page=1`, d => d.totalResults],
    ['Written questions', `${QUESTIONS}/writtenquestions/questions?askingMemberId=${id}&take=1`, d => d.totalResults],
    ['Early day motions', `${MEMBERS}/Members/${id}/Edms?page=1`, d => d.totalResults],
  ];
  const rebelTile = tiles.length;
  $('stats').innerHTML = tiles.map(([label], i) => `<div class="stat"><b id="stat${i}">…</b><span>${esc(label)}</span></div>`).join('');
  $('stats').insertAdjacentHTML('beforeend', `<div class="stat"><b id="stat${rebelTile}">…</b><span>Votes against own party since Jul 2024</span></div>`);
  voteData().then(d => {
    if (current.id !== id) return;
    const n = Object.values(d.divisions).filter(x => x.r?.[id]).length;
    $(`stat${rebelTile}`).textContent = Object.keys(d.divisions).length ? num(n) : '–';
  });
  tiles.forEach(([, url, pick], i) => get(url).then(d => {
    if (current.id !== id) return;
    const v = pick(d);
    $(`stat${i}`).textContent = v == null ? '–' : num(v);
  }).catch(() => { if (current.id === id) $(`stat${i}`).textContent = '–'; }));
}

// ---------- Panels ----------
loaders.votes = async (mp, panel) => {
  const data = await voteData();
  const rebelIds = Object.entries(data.divisions).filter(([, d]) => d.r?.[mp.id]).sort((a, b) => b[1].d.localeCompare(a[1].d));
  const since = data.updated ? ` Party splits cover votes since July 2024, updated ${fmt(data.updated)}.` : '';
  panel.innerHTML = `<p class="note">How they voted in Commons divisions, newest first. Open a vote to see what it was about. "Against their party" means they voted the opposite way to most MPs of their own party who voted; parties don't publish their whip, and some votes are free votes.${esc(since)}</p>
    <label class="toggle"><input type="checkbox" id="rebelOnly"> Only votes against their party (${num(rebelIds.length)})</label><div id="voteList"></div>`;
  const box = panel.querySelector('#voteList');
  const all = () => pagedList(box, '',
    async page => {
      const d = await get(`${MEMBERS}/Members/${mp.id}/Voting?house=1&page=${page + 1}`);
      const items = (d.items || []).map(i => i.value);
      const entries = await Promise.all(items.map(v => division(v.id)));
      return {items: items.map((v, i) => ({v: {id: v.id, title: v.title, date: v.date, aye: v.inAffirmativeLobby, no: v.inNegativeLobby, teller: v.actedAsTeller, ayes: v.numberInFavour, noes: v.numberAgainst}, e: entries[i]})), total: d.totalResults};
    },
    ({v, e}) => voteRow(mp, v, e, data), 'No recorded votes.');
  const rebels = () => {
    box.innerHTML = rebelIds.length ? `<ul class="list">${rebelIds.map(([id, e]) => {
      const party = e.r[mp.id], [a, n] = e.p[party] || [0, 0];
      return voteRow(mp, {id, title: e.t, date: e.d, aye: a < n, no: a > n, ayes: e.y, noes: e.n}, e, data);
    }).join('')}</ul>` : '<p class="empty">No votes against their party since July 2024.</p>';
  };
  panel.querySelector('#rebelOnly').addEventListener('change', ev => ev.target.checked ? rebels() : all());
  all();
};

loaders.debates = (mp, panel) => pagedList(panel,
  `<p class="note">Debates they took part in, from Hansard. Links open the full debate.</p>`,
  async page => {
    const d = await get(`${MEMBERS}/Members/${mp.id}/ContributionSummary?page=${page + 1}`);
    return {items: (d.items || []).map(i => i.value), total: d.totalResults};
  },
  c => {
    const kinds = [['speechCount', 'speech'], ['questionCount', 'question'], ['supplementaryQuestionCount', 'supplementary question'], ['interventionCount', 'intervention'], ['answerCount', 'answer'], ['statementsCount', 'statement'], ['pointsOfOrderCount', 'point of order']]
      .filter(([k]) => c[k]).map(([k, w]) => `${c[k]} ${w}${c[k] > 1 ? 's' : ''}`).join(', ');
    const url = `https://hansard.parliament.uk/${encodeURIComponent(c.house || 'Commons')}/${ymd(c.sittingDate)}/debates/${encodeURIComponent(c.debateWebsiteId)}/x`;
    return `<li><div class="row"><div class="title"><a href="${esc(url)}" target="_blank" rel="noopener">${esc(c.debateTitle)}</a></div><span class="when">${fmt(c.sittingDate)}</span></div>
      <div class="meta">${esc(c.section)}${kinds ? ' · ' + esc(kinds) : ''}</div></li>`;
  },
  'No recorded contributions.');

loaders.questions = (mp, panel) => pagedList(panel,
  `<p class="note">Written questions they've asked ministers, with the government's answer.</p>`,
  async page => {
    const d = await get(`${QUESTIONS}/writtenquestions/questions?askingMemberId=${mp.id}&take=20&skip=${page * 20}&expandMember=true`);
    return {items: (d.results || []).map(i => i.value), total: d.totalResults};
  },
  q => {
    const url = `https://questions-statements.parliament.uk/written-questions/detail/${ymd(q.dateTabled)}/${encodeURIComponent(q.uin)}`;
    const ans = q.dateAnswered
      ? `<details><summary>Answered ${fmt(q.dateAnswered)}${q.answeringMember?.name ? ' by ' + esc(q.answeringMember.name) : ''}</summary><p class="text">${esc(strip(q.answerText))}</p></details>`
      : `<div class="meta">Awaiting answer${q.dateForAnswer ? ' (due ' + fmt(q.dateForAnswer) + ')' : ''}</div>`;
    return `<li><div class="row"><div class="title"><a href="${esc(url)}" target="_blank" rel="noopener">${esc(q.heading)}</a></div><span class="when">${fmt(q.dateTabled)}</span></div>
      <div class="meta">To ${esc(q.answeringBodyName)}${q.isWithdrawn ? ' · withdrawn' : ''}</div>
      <p class="text">${esc(strip(q.questionText))}</p>${ans}</li>`;
  },
  'No written questions.');

loaders.edms = (mp, panel) => pagedList(panel,
  `<p class="note">Early day motions they've tabled or signed: short statements MPs use to show support for a cause.</p>`,
  async page => {
    const d = await get(`${MEMBERS}/Members/${mp.id}/Edms?page=${page + 1}`);
    return {items: (d.items || []).map(i => i.value), total: d.totalResults};
  },
  e => `<li><div class="row"><div class="title"><a href="https://edm.parliament.uk/early-day-motion/${esc(e.id)}" target="_blank" rel="noopener">${esc(e.title)}</a></div><span class="when">${fmt(e.dateTabled)}</span></div>
      <div class="meta">EDM ${esc(e.number)} · ${num(e.sponsorsCount)} signatures${e.isAmendment ? ' · amendment' : ''}</div></li>`,
  'No early day motions.');

loaders.interests = async (mp, panel) => {
  panel.innerHTML = '<p class="empty">Loading…</p>';
  try {
    const d = await get(`${MEMBERS}/Members/${mp.id}/RegisteredInterests`);
    const cats = (d.value || []).filter(c => c.interests?.length);
    const item = i => `<li><p class="text">${esc(i.interest)}</p>${i.childInterests?.length ? `<ul class="list">${i.childInterests.map(item).join('')}</ul>` : ''}</li>`;
    panel.innerHTML = `<p class="note">The Register of Members' Financial Interests: jobs, donations, gifts, visits and other interests MPs must declare. <a href="https://www.parliament.uk/mps-lords-and-offices/standards-and-financial-interests/parliamentary-commissioner-for-standards/registers-of-interests/register-of-members-financial-interests/" target="_blank" rel="noopener">About the register</a>.</p>`
      + (cats.length ? cats.map(c => `<h3>${esc(c.name)}</h3><ul class="list">${c.interests.map(item).join('')}</ul>`).join('') : '<p class="empty">No registered interests.</p>');
  } catch (e) { panel.innerHTML = `<p class="empty">Couldn't load interests (${esc(e.message)}).</p>`; }
};

// ---------- Social ----------
const host = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const MASTODON_PATH = /^\/@([A-Za-z0-9_.]+)\/?$/;

loaders.social = async (mp, panel) => {
  panel.innerHTML = '<p class="empty">Loading…</p>';
  const list = await mp.contact;
  const web = list.filter(c => c.isWebAddress && safeUrl(c.line1)).map(c => ({type: c.type, url: c.line1}));
  const feeds = [];
  for (const w of web) {
    const h = host(w.url), path = new URL(w.url).pathname, type = (w.type || '').toLowerCase();
    if (h === 'bsky.app' && /^\/profile\/[^/]+/.test(path)) feeds.push({kind: 'bluesky', handle: decodeURIComponent(path.split('/')[2]), url: w.url});
    else if (type === 'mastodon' && MASTODON_PATH.test(path)) feeds.push({kind: 'mastodon', host: h, user: path.match(MASTODON_PATH)[1], url: w.url});
  }
  let html = `<p class="note">Accounts listed on the MP's official Parliament profile. X, Facebook and Instagram don't allow their posts to be shown without paid or approved API access, so those are links. Bluesky and Mastodon posts are shown live where the MP lists an account.</p>`;
  html += web.length ? `<ul class="links" style="margin:12px 0">${web.map(w => `<li><a href="${esc(safeUrl(w.url))}" target="_blank" rel="noopener">${esc(w.type)}</a></li>`).join('')}</ul>`
    : '<p class="empty">This MP hasn\'t listed any websites or social accounts with Parliament.</p>';
  html += feeds.map((f, i) => `<h3>${f.kind === 'bluesky' ? 'Bluesky' : 'Mastodon'}: ${esc(f.kind === 'bluesky' ? '@' + f.handle : '@' + f.user + '@' + f.host)}</h3><div id="feed${i}"><p class="empty">Loading posts…</p></div>`).join('');
  panel.innerHTML = html;
  feeds.forEach((f, i) => (f.kind === 'bluesky' ? bluesky(f) : mastodon(f)).then(posts => {
    const el = $(`feed${i}`); if (!el) return;
    el.innerHTML = posts.length ? posts.map(p => `<div class="post"><p>${esc(p.text)}</p><a class="when" href="${esc(safeUrl(p.url))}" target="_blank" rel="noopener">${fmt(p.date)}</a></div>`).join('') : '<p class="empty">No recent posts.</p>';
  }).catch(e => { const el = $(`feed${i}`); if (el) el.innerHTML = `<p class="empty">Couldn't load posts (${esc(e.message)}). <a href="${esc(safeUrl(f.url))}" target="_blank" rel="noopener">Open profile</a>.</p>`; }));
};

async function bluesky(f) {
  const d = await get(`${BSKY}/app.bsky.feed.getAuthorFeed?actor=${encodeURIComponent(f.handle)}&limit=8&filter=posts_no_replies`);
  return (d.feed || []).map(x => {
    const p = x.post, rkey = p.uri.split('/').pop();
    const repost = x.reason?.$type?.includes('reasonRepost');
    return {text: (repost ? `Reposted @${p.author.handle}: ` : '') + (p.record?.text || (p.embed ? '(Photo, video or link post)' : '')), date: p.record?.createdAt || p.indexedAt, url: `https://bsky.app/profile/${p.author.handle}/post/${rkey}`};
  });
}

async function mastodon(f) {
  const acct = await get(`https://${f.host}/api/v1/accounts/lookup?acct=${encodeURIComponent(f.user)}`);
  const posts = await get(`https://${f.host}/api/v1/accounts/${encodeURIComponent(acct.id)}/statuses?limit=8&exclude_replies=true`);
  return posts.map(p => { const s = p.reblog || p; return {text: (p.reblog ? `Boosted @${s.account.acct}: ` : '') + (strip(s.content.replace(/<br\s*\/?>|<\/p>/g, '\n')).trim() || (s.media_attachments?.length ? '(Photo or video post)' : '')), date: p.created_at, url: s.url}; });
}

// ---------- Start ----------
// Open the MP in ?mp=, else the last MP this browser looked at.
let start = new URLSearchParams(location.search).get('mp');
if (!start) { try { start = localStorage.getItem('mp'); } catch {} }
if (start && /^\d+$/.test(start)) openMember(+start);
}
