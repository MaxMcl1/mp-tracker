// MP Tracker: a static, client-side dashboard over the UK Parliament APIs.
// Every API used here allows cross-origin requests from the browser, so no server is needed.
{
const MEMBERS = 'https://members-api.parliament.uk/api';
const QUESTIONS = 'https://questions-statements-api.parliament.uk/api';
const BSKY = 'https://public.api.bsky.app/xrpc';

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
  $('stats').innerHTML = tiles.map(([label], i) => `<div class="stat"><b id="stat${i}">…</b><span>${esc(label)}</span></div>`).join('');
  tiles.forEach(([, url, pick], i) => get(url).then(d => {
    if (current.id !== id) return;
    const v = pick(d);
    $(`stat${i}`).textContent = v == null ? '–' : num(v);
  }).catch(() => { if (current.id === id) $(`stat${i}`).textContent = '–'; }));
}

// ---------- Panels ----------
loaders.votes = (mp, panel) => pagedList(panel,
  `<p class="note">How they voted in Commons divisions, newest first. Not voting is common (ministers' duties, pairing, constituency work) and isn't recorded here.</p>`,
  async page => {
    const d = await get(`${MEMBERS}/Members/${mp.id}/Voting?house=1&page=${page + 1}`);
    return {items: (d.items || []).map(i => i.value), total: d.totalResults};
  },
  v => {
    const how = v.actedAsTeller ? ['Teller', 'neutral'] : v.inAffirmativeLobby ? ['Aye', 'aye'] : v.inNegativeLobby ? ['No', 'no'] : ['—', 'neutral'];
    const tot = (v.numberInFavour || 0) + (v.numberAgainst || 0) || 1;
    const passed = v.numberInFavour > v.numberAgainst;
    return `<li><div class="row"><div class="title"><span class="pill ${how[1]}">${how[0]}</span><a href="https://votes.parliament.uk/votes/commons/division/${esc(v.id)}" target="_blank" rel="noopener">${esc(v.title)}</a></div><span class="when">${fmt(v.date)}</span></div>
      <div class="meta">${passed ? 'Passed' : 'Rejected'}: ${num(v.numberInFavour)} Aye, ${num(v.numberAgainst)} No</div>
      <div class="bar" aria-hidden="true"><i style="width:${(v.numberInFavour / tot * 100).toFixed(1)}%"></i><s style="width:${(v.numberAgainst / tot * 100).toFixed(1)}%"></s></div></li>`;
  },
  'No recorded votes.');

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
