#!/usr/bin/env bun
// Star curator sync: pull your GitHub stars with health metrics, then apply
// the curation plan you exported from the Star curator page.
//
//   bun stars-sync.mjs pull  [--out stars.json] [--months 12] [--no-contributors]
//   bun stars-sync.mjs apply star-curator-plan.json [--yes] [--delay 1100]
//
// Runs on Bun 1.1+ with no packages. Token: GITHUB_TOKEN or GH_TOKEN, else `gh auth token`.
// `apply` is a dry run unless you pass --yes. It changes only what differs from
// GitHub right now, so the stars you keep keep their original starred date.

if (typeof Bun === 'undefined') {
  console.error('Star curator sync runs on Bun. Install it from https://bun.sh, then: bun stars-sync.mjs pull');
  process.exit(1);
}
const readFile = (path) => Bun.file(path).text();
const writeFile = (path, text) => Bun.write(path, text);

const API = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
const GQL = process.env.GITHUB_GRAPHQL_URL || API + '/graphql';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error(...a);

// ---------- args ----------
const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (name, def) => {
  const i = argv.indexOf('--' + name);
  if (i < 0) return def;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const has = (name) => argv.includes('--' + name);

function token() {
  const t = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (t) return t.trim();
  try {
    const r = Bun.spawnSync(['gh', 'auth', 'token'], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
    return r.success ? r.stdout.toString().trim() : '';
  } catch {
    return ''; // gh is not installed
  }
}
let TOKEN = '';

// ---------- http ----------
// opts.retries caps retries of 5xx/429 answers; rate-limit waits are always honoured.
async function http(url, opts = {}, tries = 0) {
  const { retries = 4, ...init } = opts;
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'User-Agent': 'star-curator-sync',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(init.headers || {}),
    },
  });
  if ([403, 429, 500, 502, 503, 504].includes(res.status) && tries < 6) {
    const retryAfter = res.headers.get('retry-after');
    const remaining = res.headers.get('x-ratelimit-remaining');
    const reset = res.headers.get('x-ratelimit-reset');
    let wait = 0;
    if (retryAfter) wait = Number(retryAfter) * 1000;
    else if (remaining === '0' && reset) wait = Math.max(0, Number(reset) * 1000 - Date.now()) + 1000;
    else if ((res.status >= 500 || res.status === 429) && tries < retries) wait = 1500 * 2 ** tries;
    else if (res.status === 403) {
      const text = await res.clone().text();
      if (/secondary rate limit|abuse/i.test(text)) wait = 60000;
    }
    if (wait) {
      const why = res.status >= 500 ? `GitHub answered ${res.status}` : 'GitHub asked us to slow down';
      if (wait >= 5000 || res.status < 500) log(`  ${why}, waiting ${Math.ceil(wait / 1000)}s…`);
      await sleep(wait);
      return http(url, opts, tries + 1);
    }
  }
  return res;
}

async function gql(query, variables = {}, retries = 4) {
  const res = await http(GQL, {
    retries,
    method: 'POST',
    // Next-format node IDs (R_kgDO…) are stable and safe to use as keys.
    headers: { 'Content-Type': 'application/json', 'X-Github-Next-Global-ID': '1' },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}: ${body.message || 'request failed'}`);
  if (body.errors?.length && !body.data) throw new Error(body.errors.map((e) => e.message).join('; '));
  return body;
}

// Paces REST bursts: GitHub's secondary limits dislike more than ~15 requests a second.
function limiter(perSecond, concurrency) {
  let active = 0;
  let last = 0;
  const queue = [];
  const gap = 1000 / perSecond;
  const next = async () => {
    if (active >= concurrency || !queue.length) return;
    active++;
    const { fn, ok, fail } = queue.shift(); // take the job before waiting, so no two workers share it
    const wait = Math.max(0, last + gap - Date.now());
    last = Date.now() + wait;
    if (wait) await sleep(wait);
    try { ok(await fn()); } catch (e) { fail(e); } finally { active--; next(); }
  };
  return (fn) => new Promise((ok, fail) => { queue.push({ fn, ok, fail }); next(); });
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

// ---------- Star Lists ----------
async function fetchLists() {
  const q = `query($after: String) { viewer { lists(first: 100, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { id name description isPrivate slug
      items(first: 100) { pageInfo { hasNextPage endCursor } nodes { ... on Repository { id } } } } } } }`;
  const itemQ = `query($id: ID!, $after: String) { node(id: $id) { ... on UserList {
    items(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ... on Repository { id } } } } } }`;
  const out = [];
  let after = null;
  do {
    const { data } = await gql(q, { after });
    for (const l of data.viewer.lists.nodes) {
      const repoIds = l.items.nodes.filter(Boolean).map((n) => n.id);
      let page = l.items.pageInfo;
      while (page.hasNextPage) {
        const r = await gql(itemQ, { id: l.id, after: page.endCursor });
        repoIds.push(...r.data.node.items.nodes.filter(Boolean).map((n) => n.id));
        page = r.data.node.items.pageInfo;
      }
      out.push({ id: l.id, name: l.name, description: l.description || '', isPrivate: l.isPrivate, slug: l.slug, repoIds });
    }
    const p = data.viewer.lists.pageInfo;
    after = p.hasNextPage ? p.endCursor : null;
  } while (after);
  return out;
}

// ---------- pull ----------
function monthWindows(n) {
  const now = new Date();
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
    const until = i === 0 ? now : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i + 1, 1));
    out.push({ since: since.toISOString(), until: until.toISOString() });
  }
  return out;
}

function repoFragment(months, withHistory) {
  const hist = withHistory
    ? months.map((m, i) => `m${i}: history(since: "${m.since}", until: "${m.until}") { totalCount }`).join('\n')
    : '';
  return `... on Repository {
    id nameWithOwner description url homepageUrl
    stargazerCount forkCount isArchived isFork isTemplate isMirror isPrivate
    createdAt pushedAt diskUsage
    owner { login __typename }
    licenseInfo { spdxId name }
    primaryLanguage { name color }
    languages(first: 8, orderBy: { field: SIZE, direction: DESC }) { totalSize edges { size node { name color } } }
    repositoryTopics(first: 15) { nodes { topic { name } } }
    watchers { totalCount }
    issues(states: OPEN) { totalCount }
    pullRequests(states: OPEN) { totalCount }
    latestRelease { tagName publishedAt }
    defaultBranchRef { target { ... on Commit { committedDate ${hist} } } }
  }`;
}

function shapeRepo(n, months, star) {
  const target = n.defaultBranchRef?.target || {};
  const total = n.languages?.totalSize || 0;
  const commits = 'm0' in target ? months.map((_, i) => target['m' + i]?.totalCount ?? 0) : null;
  return {
    id: n.id,
    full: n.nameWithOwner,
    desc: n.description || '',
    url: n.url,
    home: n.homepageUrl || '',
    lang: n.primaryLanguage?.name || '',
    langColor: n.primaryLanguage?.color || '',
    langs: (n.languages?.edges || []).map((e) => [e.node.name, total ? Math.round((e.size / total) * 1000) / 10 : 0, e.node.color || '']),
    topics: (n.repositoryTopics?.nodes || []).map((t) => t.topic.name),
    stars: n.stargazerCount,
    forks: n.forkCount,
    watchers: n.watchers?.totalCount ?? 0,
    issues: n.issues?.totalCount ?? 0,
    prs: n.pullRequests?.totalCount ?? 0,
    license: n.licenseInfo?.spdxId && n.licenseInfo.spdxId !== 'NOASSERTION' ? n.licenseInfo.spdxId : n.licenseInfo?.name || '',
    archived: n.isArchived,
    fork: n.isFork,
    template: n.isTemplate,
    mirror: n.isMirror,
    private: n.isPrivate,
    ownerType: n.owner?.__typename || '',
    created: n.createdAt,
    pushed: n.pushedAt,
    lastCommit: target.committedDate || null,
    starredAt: star.starredAt,
    release: n.latestRelease ? { tag: n.latestRelease.tagName, date: n.latestRelease.publishedAt } : null,
    size: n.diskUsage ?? 0,
    commits,
    contributors: null,
    lists: [],
  };
}

async function enrich(batch, months, out, failed) {
  const run = async (ids, withHistory) => {
    const q = `query($ids: [ID!]!) { nodes(ids: $ids) { ${repoFragment(months, withHistory)} } }`;
    // One quick retry, then split: a 502 here usually means a history too big to count in time.
    const { data } = await gql(q, { ids }, 1);
    return data.nodes || [];
  };
  try {
    const nodes = await run(batch.map((s) => s.id), true);
    nodes.forEach((n, i) => (n ? out.push(shapeRepo(n, months, batch[i])) : failed.push(batch[i])));
  } catch {
    if (batch.length > 1) {
      const mid = Math.ceil(batch.length / 2);
      await enrich(batch.slice(0, mid), months, out, failed);
      await enrich(batch.slice(mid), months, out, failed);
      return;
    }
    // A single repo that still fails: usually a history too big to count in time.
    try {
      const [n] = await run([batch[0].id], false);
      if (n) out.push(shapeRepo(n, months, batch[0]));
      else failed.push(batch[0]);
    } catch {
      failed.push(batch[0]);
    }
  }
}

async function countContributors(full) {
  const res = await http(`${API}/repos/${full}/contributors?per_page=1&anon=1`, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (res.status === 204) return 0;
  if (!res.ok) return null; // e.g. 403 "contributor list is too large" on giant repos
  const link = res.headers.get('link') || '';
  const m = link.match(/[?&]page=(\d+)>;\s*rel="last"/);
  if (m) return Number(m[1]);
  const body = await res.json().catch(() => []);
  return Array.isArray(body) ? body.length : null;
}

async function pull() {
  const out = flag('out', 'stars.json');
  const nMonths = Math.min(24, Math.max(3, Number(flag('months', 12)) || 12));
  const months = monthWindows(nMonths);
  const batchSize = Math.max(1, Number(flag('batch', 15)) || 15);

  const { data } = await gql('query { viewer { login } }');
  log(`Signed in as ${data.viewer.login}`);

  // 1. Every star, with the date you starred it (REST pages through all of them).
  const stars = [];
  for (let page = 1; ; page++) {
    const res = await http(`${API}/user/starred?per_page=100&page=${page}`, {
      headers: { Accept: 'application/vnd.github.star+json' },
    });
    if (!res.ok) throw new Error(`Listing stars failed: HTTP ${res.status} ${await res.text()}`);
    const items = await res.json();
    for (const it of items) stars.push({ id: it.repo.node_id, full: it.repo.full_name, starredAt: it.starred_at });
    process.stderr.write(`\rStars found: ${stars.length}`);
    if (items.length < 100) break;
  }
  log('');

  // 2. Metrics and month-by-month commit counts, in GraphQL batches.
  const repos = [];
  const failed = [];
  for (let i = 0; i < stars.length; i += batchSize) {
    await enrich(stars.slice(i, i + batchSize), months, repos, failed);
    process.stderr.write(`\rMetrics: ${Math.min(i + batchSize, stars.length)}/${stars.length}`);
  }
  log('');
  if (failed.length) log(`Could not read ${failed.length} repos (deleted, blocked or disabled): ${failed.map((f) => f.full).join(', ')}`);

  // 3. Contributor counts (one small REST call each).
  if (!has('no-contributors')) {
    const limit = limiter(8, 4);
    let done = 0;
    await Promise.all(
      repos.map((r) =>
        limit(async () => {
          r.contributors = await countContributors(r.full).catch(() => null);
          process.stderr.write(`\rContributors: ${++done}/${repos.length}`);
        }),
      ),
    );
    log('');
  }

  // 4. Your Star Lists and which repos are in each.
  const lists = await fetchLists();
  const byId = new Map(repos.map((r) => [r.id, r]));
  for (const l of lists) for (const id of l.repoIds) byId.get(id)?.lists.push(l.id);

  const snapshot = {
    kind: 'star-curator-snapshot',
    version: 1,
    generatedAt: new Date().toISOString(),
    login: data.viewer.login,
    months: months.map((m) => m.since.slice(0, 7)),
    lists: lists.map(({ repoIds, ...l }) => ({ ...l, count: repoIds.length })),
    repos,
  };
  await writeFile(out, JSON.stringify(snapshot));
  log(`Wrote ${repos.length} repos and ${lists.length} lists to ${out}. Import it in the Star curator page.`);
}

// ---------- apply ----------
const M = {
  createList: `mutation($input: CreateUserListInput!) { createUserList(input: $input) { list { id name } } }`,
  updateList: `mutation($input: UpdateUserListInput!) { updateUserList(input: $input) { list { id } } }`,
  deleteList: `mutation($input: DeleteUserListInput!) { deleteUserList(input: $input) { clientMutationId } }`,
  setLists: `mutation($input: UpdateUserListsForItemInput!) { updateUserListsForItem(input: $input) { clientMutationId } }`,
  unstar: `mutation($input: RemoveStarInput!) { removeStar(input: $input) { clientMutationId } }`,
};

async function mutate(query, input) {
  const body = await gql(query, { input });
  if (body.errors?.length) throw new Error(body.errors.map((e) => e.message).join('; '));
  return body.data;
}

async function apply() {
  const file = argv[1];
  if (!file || file.startsWith('--')) throw new Error('Usage: bun stars-sync.mjs apply <plan.json> [--yes]');
  const plan = JSON.parse(await readFile(file));
  if (plan.kind !== 'star-curator-plan') throw new Error(`${file} is not a Star curator plan`);
  const go = has('yes');
  const delay = Math.max(250, Number(flag('delay', 1100)) || 1100);

  log('Reading your lists as they are on GitHub now…');
  const lists = await fetchLists();
  const member = new Map();
  for (const l of lists) for (const id of l.repoIds) {
    if (!member.has(id)) member.set(id, new Set());
    member.get(id).add(l.id);
  }
  const liveIds = new Set(lists.map((l) => l.id));
  const ops = [];
  const deleting = new Set((plan.lists?.delete || []).map((d) => d.id).filter((id) => liveIds.has(id)));
  const unstarIds = new Set((plan.unstar || []).map((u) => u.id));
  const keyToId = new Map(lists.map((l) => [l.id, l.id]));

  for (const u of plan.lists?.update || []) {
    const cur = lists.find((l) => l.id === u.id);
    if (!cur || deleting.has(u.id)) continue;
    const input = { listId: u.id };
    if (u.name && u.name !== cur.name) input.name = u.name;
    if ((u.description || '') !== (cur.description || '')) input.description = u.description || '';
    if (!!u.isPrivate !== !!cur.isPrivate) input.isPrivate = !!u.isPrivate;
    if (Object.keys(input).length > 1) ops.push({ kind: 'update', label: `Update list "${cur.name}"${input.name ? ` → "${input.name}"` : ''}`, input });
  }
  for (const c of plan.lists?.create || []) {
    const dupe = lists.find((l) => !deleting.has(l.id) && l.name.trim().toLowerCase() === c.name.trim().toLowerCase());
    if (dupe) {
      keyToId.set(c.key, dupe.id);
      log(`  List "${c.name}" already exists on GitHub, using it.`);
      continue;
    }
    ops.push({ kind: 'create', label: `Create list "${c.name}"`, key: c.key, input: { name: c.name, description: c.description || '', isPrivate: !!c.isPrivate } });
  }
  let drift = 0;
  for (const m of plan.membership || []) {
    if (unstarIds.has(m.id)) continue;
    const liveSet = new Set([...(member.get(m.id) || [])].filter((id) => !deleting.has(id)));
    const wasSet = new Set((m.was || []).filter((id) => !deleting.has(id)));
    if (!sameSet(liveSet, wasSet)) drift++;
    const pending = m.lists.some((k) => !keyToId.has(k));
    const want = new Set(m.lists.map((k) => keyToId.get(k)).filter((id) => id && !deleting.has(id)));
    if (!pending && sameSet(want, liveSet)) continue; // already right on GitHub
    ops.push({ kind: 'lists', label: `Set lists for ${m.full}`, id: m.id, keys: m.lists });
  }
  for (const id of deleting) {
    const l = lists.find((x) => x.id === id);
    ops.push({ kind: 'delete', label: `Delete list "${l.name}" (its ${l.repoIds.length} repos stay starred)`, input: { listId: id } });
  }
  for (const u of plan.unstar || []) ops.push({ kind: 'unstar', label: `Unstar ${u.full}`, input: { starrableId: u.id } });

  const count = (k) => ops.filter((o) => o.kind === k).length;
  log('');
  log(`Plan made ${plan.createdAt || 'at an unknown time'}:`);
  log(`  ${count('create')} lists to create, ${count('update')} to update, ${count('delete')} to delete`);
  log(`  ${count('lists')} repos change lists`);
  log(`  ${count('unstar')} repos to unstar`);
  if (drift) log(`  Note: ${drift} repos had list changes on GitHub after your snapshot. The plan wins for those.`);
  for (const op of ops.slice(0, 60)) log('  · ' + op.label);
  if (ops.length > 60) log(`  · …and ${ops.length - 60} more`);
  if (!ops.length) return log('Nothing to change. GitHub already matches your plan.');
  if (!has('yes')) {
    log('');
    log(`Dry run: nothing changed. Applying takes about ${Math.max(1, Math.ceil((ops.length * delay) / 60000))} min. Run again with --yes to apply.`);
    return;
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `star-curator-backup-${stamp}.json`;
  await writeFile(backup, JSON.stringify({ takenAt: new Date().toISOString(), lists }, null, 1));
  log('');
  log(`Backed up your current lists to ${backup}`);
  const results = [];
  let i = 0;
  for (const op of ops) {
    i++;
    try {
      if (op.kind === 'create') {
        const d = await mutate(M.createList, op.input);
        keyToId.set(op.key, d.createUserList.list.id);
      } else if (op.kind === 'update') await mutate(M.updateList, op.input);
      else if (op.kind === 'delete') await mutate(M.deleteList, op.input);
      else if (op.kind === 'unstar') await mutate(M.unstar, op.input);
      else if (op.kind === 'lists') {
        const missing = op.keys.filter((k) => !keyToId.has(k));
        if (missing.length) throw new Error('a list it needs was not created');
        const listIds = [...new Set(op.keys.map((k) => keyToId.get(k)).filter((id) => !deleting.has(id)))];
        await mutate(M.setLists, { itemId: op.id, listIds });
      }
      results.push({ op: op.label, ok: true });
      log(`  [${i}/${ops.length}] ✓ ${op.label}`);
    } catch (e) {
      results.push({ op: op.label, ok: false, error: e.message });
      log(`  [${i}/${ops.length}] ✗ ${op.label}: ${e.message}`);
    }
    if (i < ops.length) await sleep(delay); // GitHub asks for about a second between writes
  }
  const bad = results.filter((r) => !r.ok);
  const logFile = `star-curator-apply-${stamp}.json`;
  await writeFile(logFile, JSON.stringify({ plan: file, backup, results }, null, 1));
  log('');
  log(`Done: ${results.length - bad.length} applied, ${bad.length} failed. Log: ${logFile}`);
  log('Next: run `bun stars-sync.mjs pull` and import the new stars.json, so the page starts from the updated state.');
  if (bad.length) process.exitCode = 1;
}

// ---------- main ----------
const HELP = `Star curator sync

  bun stars-sync.mjs pull  [--out stars.json] [--months 12] [--no-contributors] [--batch 15]
      Reads every repo you starred, its metrics, monthly commit counts and your Star Lists.

  bun stars-sync.mjs apply <star-curator-plan.json> [--yes] [--delay 1100]
      Shows what the plan changes on GitHub. Add --yes to apply it.

Token: set GITHUB_TOKEN (or GH_TOKEN), or sign in with the GitHub CLI (gh auth login).`;

try {
  if (cmd === 'pull' || cmd === 'apply') {
    TOKEN = token();
    if (!TOKEN) throw new Error('No GitHub token. Set GITHUB_TOKEN, or run `gh auth login` first.');
    await (cmd === 'pull' ? pull() : apply());
  } else {
    console.log(HELP);
  }
} catch (e) {
  log(`\nError: ${e.message}`);
  process.exitCode = 1;
}
