import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

process.env.MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || 'test-v37-mcp-token-01';

const require = createRequire(import.meta.url);
const brain = require(path.join(REPO_ROOT, 'server.js'));

class MockGcsStorage {
  constructor(initialObjects = {}) {
    this.objects = new Map();
    this.genSeq = 100;
    for (const [key, val] of Object.entries(initialObjects)) {
      const buf = Buffer.isBuffer(val)
        ? val
        : Buffer.from(typeof val === 'string' ? val : JSON.stringify(val), 'utf8');
      this.genSeq += 1;
      this.objects.set(key, {
        data: buf,
        generation: String(this.genSeq),
        updated: new Date().toISOString()
      });
    }
  }

  bucket() {
    const self = this;
    return {
      async getFiles(opts = {}) {
        const prefix = opts && opts.prefix ? String(opts.prefix) : '';
        const files = [];
        for (const [name, obj] of self.objects.entries()) {
          if (prefix && !name.startsWith(prefix)) continue;
          files.push({
            name,
            metadata: { updated: obj.updated, generation: obj.generation, size: String(obj.data.length) },
            async download() {
              return [Buffer.from(obj.data)];
            }
          });
        }
        return [files];
      },
      file(name, opts = {}) {
        const pinnedGen = opts && opts.generation !== undefined ? String(opts.generation) : null;
        return {
          name,
          async exists() {
            return [self.objects.has(name)];
          },
          async getMetadata() {
            const obj = self.objects.get(name);
            if (!obj) {
              const err = new Error(`No such object: ${name}`);
              err.code = 404;
              throw err;
            }
            return [{ generation: obj.generation, size: String(obj.data.length), updated: obj.updated }];
          },
          async download() {
            const obj = self.objects.get(name);
            if (!obj || (pinnedGen !== null && obj.generation !== pinnedGen)) {
              const err = new Error(`No such object/generation: ${name}`);
              err.code = 404;
              throw err;
            }
            return [Buffer.from(obj.data)];
          },
          async save(data, saveOpts = {}) {
            const pre = saveOpts && saveOpts.preconditionOpts ? saveOpts.preconditionOpts : null;
            const current = self.objects.get(name);
            if (pre && pre.ifGenerationMatch !== undefined) {
              const expected = String(pre.ifGenerationMatch);
              if (expected === '0') {
                if (current) {
                  const err = new Error(`Precondition Failed: ${name} exists`);
                  err.code = 412;
                  throw err;
                }
              } else if (!current || current.generation !== expected) {
                const err = new Error(`Precondition Failed: ${name}`);
                err.code = 412;
                throw err;
              }
            }
            const buf = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(String(data), 'utf8');
            self.genSeq += 1;
            self.objects.set(name, {
              data: buf,
              generation: String(self.genSeq),
              updated: new Date().toISOString()
            });
          }
        };
      }
    };
  }
}

test.afterEach(() => {
  brain.__clearTimersForTests();
  brain.__setStorageForTests(null);
  brain.__setDocCacheForTests(null);
});

test('v3.7.0 metadata round-trip, doc-over-frontmatter precedence, preservation on overwrite, and metadata-only update', async () => {
  assert.equal(brain.SERVER_VERSION, '3.7.0');
  const mock = new MockGcsStorage({});
  brain.__setStorageForTests(mock);
  brain.__setDocCacheForTests([]);

  const fmContent = [
    '---',
    'title: Frontmatter Title',
    'summary: Frontmatter summary',
    'tags: [canon, starter]',
    'visibility: shareable',
    'pinned: true',
    'starter_order: 2',
    '---',
    '# Body Heading',
    'Initial starter body.'
  ].join('\n');

  const createRes = await brain.writeDoc('canon/identity', fmContent, undefined, false, 'rocky', {
    title: 'Explicit Doc Title',
    visibility: 'private'
  });
  assert.equal(createRes.success, true);
  assert.equal(createRes.title, 'Explicit Doc Title');
  assert.equal(createRes.summary, 'Frontmatter summary');
  assert.equal(createRes.visibility, 'private');
  assert.equal(createRes.pinned, true);
  assert.equal(createRes.starter_order, 2);
  assert.deepEqual(createRes.tags, ['canon', 'starter']);
  assert.equal(createRes.bytes, Buffer.byteLength(fmContent, 'utf8'));
  assert.match(createRes.content_sha256, /^[0-9a-f]{64}$/);

  // Explicit false / 0 win over frontmatter truthy values in makeEntry
  const entryOverride = brain.makeEntry({
    path: 'canon/identity',
    content: fmContent,
    pinned: false,
    starter_order: 0,
    hidden: false,
    visibility: 'public'
  });
  assert.equal(entryOverride.pinned, false);
  assert.equal(entryOverride.starter_order, 0);
  assert.equal(entryOverride.visibility, 'public');

  // Metadata-only overwrite MUST persist and NOT be dropped as identical no-op
  const pinToggle = await brain.writeDoc('canon/identity', fmContent, undefined, true, 'rocky', {
    pinned: false,
    title: 'Explicit Doc Title',
    visibility: 'private'
  });
  assert.equal(pinToggle.success, true);
  assert.equal(pinToggle.identical, undefined);
  assert.equal(pinToggle.pinned, false);
  assert.equal(pinToggle.summary, 'Frontmatter summary');
  assert.equal(pinToggle.starter_order, 2);

  // Overwrite with omitted optional fields preserves existing metadata
  const bodyOnlyOverwrite = await brain.writeDoc('canon/identity', 'Updated plain body without frontmatter.', undefined, true, 'rocky', {});
  assert.equal(bodyOnlyOverwrite.success, true);
  assert.equal(bodyOnlyOverwrite.title, 'Explicit Doc Title');
  assert.equal(bodyOnlyOverwrite.summary, 'Frontmatter summary');
  assert.equal(bodyOnlyOverwrite.pinned, false);
  assert.equal(bodyOnlyOverwrite.starter_order, 2);
  assert.deepEqual(bodyOnlyOverwrite.tags, ['canon', 'starter']);

  const stored = JSON.parse(mock.objects.get('canon/identity.json').data.toString('utf8'));
  assert.equal(stored.title, 'Explicit Doc Title');
  assert.equal(stored.pinned, false);
  assert.equal(stored.visibility, 'private');
});

test('v3.7.0 brain_list returns metadata without full content, filters hidden/reserved/status/pinned, and sorts properly', async () => {
  brain.__setDocCacheForTests([
    { path: 'doc-1', content: 'Old seed 1', tags: ['seed'], status: 'archived', updated: '2026-04-01T00:00:00Z' },
    { path: 'canon/agents', content: 'Agents guide', tags: ['canon'], title: 'Agents', status: 'active', pinned: true, starter_order: 10, visibility: 'private', updated: '2026-12-20T00:00:00Z' },
    { path: 'canon/start-here', content: 'Start guide', tags: ['canon'], title: 'Start Here', status: 'active', pinned: true, starter_order: 1, visibility: 'shareable', updated: '2026-12-10T00:00:00Z' },
    { path: 'hermes/note', content: 'Superseded note', tags: ['hermes'], title: 'Old Note', status: 'superseded', superseded_by: 'canon/agents', updated: '2026-12-25T00:00:00Z' },
    { path: 'hermes/secret-rev', content: 'Hidden revision', tags: ['rev'], hidden: true, status: 'active', updated: '2026-12-29T00:00:00Z' },
    { path: 'doc-99', content: '', tags: ['reserved'], reserved: true, status: 'active' }
  ]);

  const listAll = await brain.listDocs({ limit: 50, sort: 'pinned' });
  assert.equal(listAll.total_count, 4);
  assert.equal(listAll.active_count, 2);
  assert.equal(listAll.has_more, false);
  assert.equal(listAll.docs[0].path, 'canon/start-here');
  assert.equal(listAll.docs[1].path, 'canon/agents');
  assert.equal('content' in listAll.docs[0], false, 'listDocs must omit full content');
  assert.equal(listAll.docs[0].visibility, 'shareable');
  assert.equal(listAll.docs[0].starter_order, 1);
  assert.ok(typeof listAll.docs[0].bytes === 'number');

  const withHidden = await brain.listDocs({ include_hidden: true, limit: 50 });
  assert.equal(withHidden.total_count, 5);
  assert.ok(withHidden.docs.some(d => d.path === 'hermes/secret-rev'));

  const onlySuperseded = await brain.listDocs({ status: 'superseded' });
  assert.equal(onlySuperseded.total_count, 1);
  assert.equal(onlySuperseded.docs[0].path, 'hermes/note');
  assert.equal(onlySuperseded.docs[0].superseded_by, 'canon/agents');

  const onlyPinned = await brain.listDocs({ pinned: true, sort: 'pinned' });
  assert.deepEqual(onlyPinned.docs.map(d => d.path), ['canon/start-here', 'canon/agents']);

  const byUpdated = await brain.listDocs({ sort: 'updated' });
  assert.equal(byUpdated.docs[0].path, 'hermes/note');

  const paged = await brain.listDocs({ page: 2, limit: 2, sort: 'path' });
  assert.equal(paged.page, 2);
  assert.equal(paged.offset, 2);
  assert.equal(paged.docs.length, 2);

  // searchDocs must exclude hidden and reserved
  const searchHits = await brain.searchDocs('hidden', 10);
  assert.equal(searchHits.length, 0);
  const searchWildcard = await brain.searchDocs('*', 20);
  assert.equal(searchWildcard.length, 4);
  assert.ok(!searchWildcard.some(h => h.path === 'hermes/secret-rev' || h.path === 'doc-99'));
});

test('v3.7.0 brain_update, revisions, restore, optimistic conflict, missing, and reserved checks', async () => {
  const mock = new MockGcsStorage({
    'doc-10.json': {
      path: 'doc-10',
      title: 'Version One',
      content: 'First content body',
      tags: ['alpha'],
      status: 'active',
      visibility: 'private',
      pinned: false,
      starter_order: 0,
      updated: '2026-12-01T00:00:00.000Z'
    },
    'doc-55.json': {
      path: 'doc-55',
      content: '',
      tags: ['reserved'],
      reserved: true,
      updated: '2026-12-01T00:00:00.000Z'
    }
  });
  brain.__setStorageForTests(mock);
  brain.__setDocCacheForTests([]);

  // Reject invalid status / visibility before snapshotting
  const badStatus = await brain.updateDoc({ path: 'doc-10', status: 'bogus' }, 'rocky');
  assert.equal(badStatus.isError, true);
  assert.equal(badStatus.error, 'INVALID_STATUS');

  const badVis = await brain.updateDoc({ path: 'doc-10', visibility: 'world' }, 'rocky');
  assert.equal(badVis.isError, true);
  assert.equal(badVis.error, 'INVALID_VISIBILITY');

  // Missing and reserved docs rejected
  const missingRes = await brain.updateDoc({ path: 'doc-404', content: 'nope' }, 'rocky');
  assert.equal(missingRes.isError, true);
  assert.equal(missingRes.statusCode, 404);

  const reservedRes = await brain.updateDoc({ path: 'doc-55', content: 'nope' }, 'rocky');
  assert.equal(reservedRes.isError, true);
  assert.equal(reservedRes.statusCode, 403);

  // Optimistic concurrency mismatch returns CONFLICT (409)
  const conflictRes = await brain.updateDoc({
    path: 'doc-10',
    content: 'stale write',
    expected_updated: '2020-01-01T00:00:00.000Z'
  }, 'rocky');
  assert.equal(conflictRes.isError, true);
  assert.equal(conflictRes.error, 'CONFLICT');
  assert.equal(conflictRes.statusCode, 409);

  // First valid update saves hidden revision snapshot
  const upd1 = await brain.updateDoc({
    path: 'doc-10',
    title: 'Version Two',
    content: 'Second content body',
    tags: ['alpha', 'beta'],
    expected_updated: '2026-12-01T00:00:00.000Z',
    revision_summary: 'Edit to v2'
  }, 'rocky');
  assert.equal(upd1.success, true);
  assert.ok(upd1.revision_id);

  // Slight delay to ensure newest-first timestamp ordering
  await new Promise(r => setTimeout(r, 10));

  const upd2 = await brain.updateDoc({
    path: 'doc-10',
    title: 'Version Three',
    content: 'Third content body',
    revision_summary: 'Edit to v3'
  }, 'rocky');
  assert.equal(upd2.success, true);

  const revList = await brain.listRevisions('doc-10');
  assert.equal(revList.count, 2);
  assert.equal(revList.revisions[0].revision_id, upd2.revision_id);
  assert.equal(revList.revisions[1].revision_id, upd1.revision_id);
  assert.equal(revList.revisions[1].title, 'Version One');

  const rev1Full = await brain.readRevision('doc-10', upd1.revision_id);
  assert.equal(rev1Full.content, 'First content body');
  assert.equal(rev1Full.hidden, true);

  // Restore revision 1: MUST snapshot current v3 first, never delete history
  const restoreRes = await brain.restoreRevision('doc-10', upd1.revision_id, 'rocky');
  assert.equal(restoreRes.success, true);
  assert.equal(restoreRes.restored_revision_id, upd1.revision_id);
  assert.ok(restoreRes.pre_restore_revision_id);

  const afterRestore = await brain.readDoc('doc-10');
  assert.equal(afterRestore.content, 'First content body');
  assert.equal(afterRestore.title, 'Version One');

  const revListAfter = await brain.listRevisions('doc-10');
  assert.equal(revListAfter.count, 3, 'restore must keep all prior revisions and add pre-restore snapshot');

  // Verify hidden revisions never appear in listDocs or searchDocs
  const listed = await brain.listDocs({ limit: 50 });
  assert.ok(!listed.docs.some(d => d.path.startsWith('_revisions/')));
  const searched = await brain.searchDocs('Third', 10);
  assert.equal(searched.length, 0, 'Hidden revision content must not appear in search results');
  const searchedBroad = await brain.searchDocs('Third content', 10);
  assert.ok(!searchedBroad.some(d => d.path.startsWith('_revisions/')), 'No _revisions/ path may appear in search');
});

test('v3.7.0 brain_rename refuses collisions, archives old doc with alias, resolves multi-hop moved_to and legacy bodhi/ alias', async () => {
  const mock = new MockGcsStorage({
    'hermes/old-name.json': {
      path: 'hermes/old-name',
      title: 'Moved Note',
      content: 'Original body preserved across renames.',
      tags: ['hermes'],
      status: 'active',
      pinned: true,
      starter_order: 5,
      visibility: 'shareable',
      updated: '2026-12-10T00:00:00.000Z'
    },
    'canon/existing.json': {
      path: 'canon/existing',
      content: 'Already occupies target.',
      tags: ['canon'],
      status: 'active'
    },
    'archive/bodhi/legacy-doc.json': {
      path: 'archive/bodhi/legacy-doc',
      content: 'Legacy archived bodhi doc.',
      tags: ['bodhi', 'archived'],
      status: 'archived'
    },
    // 6-hop chain & cycle checks
    'hermes/hop-0.json': { path: 'hermes/hop-0', content: '0', moved_to: 'hermes/hop-1' },
    'hermes/hop-1.json': { path: 'hermes/hop-1', content: '1', moved_to: 'hermes/hop-2' },
    'hermes/hop-2.json': { path: 'hermes/hop-2', content: '2', moved_to: 'hermes/hop-3' },
    'hermes/hop-3.json': { path: 'hermes/hop-3', content: '3', moved_to: 'hermes/hop-4' },
    'hermes/hop-4.json': { path: 'hermes/hop-4', content: '4', moved_to: 'hermes/hop-5' },
    'hermes/hop-5.json': { path: 'hermes/hop-5', content: '5', moved_to: 'hermes/hop-6' },
    'hermes/hop-6.json': { path: 'hermes/hop-6', content: '6' },
    'hermes/cyc-a.json': { path: 'hermes/cyc-a', content: 'A', moved_to: 'hermes/cyc-b' },
    'hermes/cyc-b.json': { path: 'hermes/cyc-b', content: 'B', moved_to: 'hermes/cyc-a' }
  });
  brain.__setStorageForTests(mock);
  brain.__setDocCacheForTests([]);

  // Collision rejected
  const col = await brain.renameDoc('hermes/old-name', 'canon/existing', 'rocky');
  assert.equal(col.isError, true);
  assert.equal(col.error, 'DOC_EXISTS');
  assert.equal(col.statusCode, 409);

  // Valid rename hop 1 -> hop 2 -> hop 3
  const r1 = await brain.renameDoc('hermes/old-name', 'hermes/mid-name', 'rocky');
  assert.equal(r1.success, true);
  const r2 = await brain.renameDoc('hermes/mid-name', 'canon/final-name', 'rocky');
  assert.equal(r2.success, true);

  const oldRaw = JSON.parse(mock.objects.get('hermes/old-name.json').data.toString('utf8'));
  assert.equal(oldRaw.status, 'archived');
  assert.equal(oldRaw.superseded_by, 'hermes/mid-name');
  assert.equal(oldRaw.moved_to, 'hermes/mid-name');
  assert.equal(oldRaw.pinned, false);

  const resolved = await brain.readDoc('hermes/old-name');
  assert.equal(resolved.path, 'canon/final-name');
  assert.equal(resolved.resolved_from, 'hermes/old-name');
  assert.equal(resolved.resolved_hops, 2);
  assert.equal(resolved.content, 'Original body preserved across renames.');
  assert.equal(resolved.pinned, true);
  assert.equal(resolved.starter_order, 5);
  assert.equal(resolved.visibility, 'shareable');

  // 5-hop cap stops safely at hop-5
  const capped = await brain.readDoc('hermes/hop-0');
  assert.equal(capped.path, 'hermes/hop-5');
  assert.equal(capped.resolved_hops, 5);

  // Cycle stops without infinite loop
  const cyc = await brain.readDoc('hermes/cyc-a');
  assert.equal(cyc.path, 'hermes/cyc-b');
  assert.equal(cyc.resolved_from, 'hermes/cyc-a');

  // Legacy bodhi/ read alias still resolves
  const bodhiRead = await brain.readDoc('bodhi/legacy-doc');
  assert.equal(bodhiRead.path, 'archive/bodhi/legacy-doc');
  assert.equal(bodhiRead.resolved_from, 'bodhi/legacy-doc');
});

test('v3.7.0 path validation blocks traversal, leading/trailing slash, empty segments, internal underscore, vault, doc-/sub, unknown prefix', () => {
  const badPaths = [
    '../etc/passwd',
    'canon/../hermes/x',
    '/canon/start-here',
    'canon/start-here/',
    'canon//double',
    'canon/./dot',
    '_revisions/foo',
    '_index',
    'vault/FOREST/doc',
    'doc-12/sub',
    'unknown/foo',
    'canon/bad\\slash'
  ];
  for (const p of badPaths) {
    assert.equal(brain.validateWritePath(p).valid, false, `Expected rejected: ${p}`);
  }
  assert.equal(brain.validateWritePath('canon/start-here').valid, true);
  assert.equal(brain.validateWritePath('doc-420').valid, true);
  assert.equal(brain.validateWritePath('').valid, true);
  assert.equal(brain.validateRequiredPath('').valid, false);
});

test('v3.7.0 brain_verify counts stay unchanged after updates, revisions, and renames', async () => {
  const mock = new MockGcsStorage({
    '_sequence.counter': '5',
    'doc-1.json': { path: 'doc-1', content: 'One', status: 'active' },
    'doc-2.json': { path: 'doc-2', content: 'Two', status: 'active' },
    'doc-4.json': { path: 'doc-4', content: 'Four', status: 'active' },
    'doc-5.json': { path: 'doc-5', content: '', tags: ['reserved'], reserved: true }
  });
  brain.__setStorageForTests(mock);
  brain.__setDocCacheForTests([
    { path: 'doc-1', content: 'One', status: 'active' },
    { path: 'doc-2', content: 'Two', status: 'active' },
    { path: 'doc-4', content: 'Four', status: 'active' },
    { path: 'doc-5', content: '', tags: ['reserved'], reserved: true }
  ]);

  const before = await brain.brain_verify();
  await brain.updateDoc({ path: 'doc-1', content: 'One updated' }, 'rocky');
  await brain.updateDoc({ path: 'doc-2', content: 'Two updated', pinned: true }, 'rocky');
  await brain.renameDoc('doc-4', 'canon/four-moved', 'rocky');
  const after = await brain.brain_verify();

  assert.deepEqual(after, before);
});

test('v3.7.0 HTTP JSON-RPC /mcp exposes new tools and structured brain_read metadata', async () => {
  const mock = new MockGcsStorage({
    'hermes/src.json': { path: 'hermes/src', title: 'Source', content: 'Hello MCP v3.7.0', tags: ['hermes'], status: 'active', visibility: 'private' }
  });
  brain.__setStorageForTests(mock);
  brain.__setDocCacheForTests([]);

  const server = http.createServer(brain.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function rpc(method, params) {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.MCP_AUTH_TOKEN}`
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
    });
    assert.equal(res.status, 200);
    return res.json();
  }

  try {
    const init = await rpc('initialize', {});
    assert.equal(init.result.serverInfo.version, '3.7.0');

    const toolsRes = await rpc('tools/list', {});
    const toolNames = toolsRes.result.tools.map(t => t.name);
    for (const expected of ['brain_update', 'brain_revisions', 'brain_restore_revision', 'brain_rename', 'brain_list', 'brain_read', 'brain_write']) {
      assert.ok(toolNames.includes(expected), `Missing tool: ${expected}`);
    }

    const renRes = await rpc('tools/call', { name: 'brain_rename', arguments: { old_path: 'hermes/src', new_path: 'canon/dst' } });
    assert.equal(renRes.result.isError, undefined);

    const readRes = await rpc('tools/call', { name: 'brain_read', arguments: { path: 'hermes/src' } });
    assert.equal(readRes.result.content[0].text, 'Hello MCP v3.7.0');
    assert.equal(readRes.result.resolved_from, 'hermes/src');
    assert.equal(readRes.result.meta.path, 'canon/dst');
    assert.equal(readRes.result.meta.visibility, 'private');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('v3.7.0 update and rename resolve legacy brain/ object prefixes in place', async () => {
  const legacy = (path, title, content) => ({
    path,
    title,
    content,
    tags: ['legacy'],
    status: 'active',
    visibility: 'private',
    pinned: false,
    starter_order: 0,
    updated: '2026-04-18T09:13:54.000Z'
  });
  const mock = new MockGcsStorage({
    'brain/doc-1.json': legacy('doc-1', 'Legacy One', 'Legacy body one'),
    'brain/doc-3.json': legacy('doc-3', 'Legacy Three', 'Legacy body three')
  });
  brain.__setStorageForTests(mock);
  brain.__setDocCacheForTests([]);

  const upd = await brain.updateDoc({
    path: 'doc-1',
    status: 'archived',
    superseded_by: 'canon/start-here',
    revision_summary: 'Retire legacy seed'
  }, 'hermes');
  assert.equal(upd.success, true);
  assert.equal(upd.status, 'archived');
  assert.equal(mock.objects.has('doc-1.json'), false);
  const storedOne = JSON.parse(mock.objects.get('brain/doc-1.json').data.toString());
  assert.equal(storedOne.status, 'archived');
  assert.equal(storedOne.superseded_by, 'canon/start-here');
  assert.equal(storedOne.path, 'doc-1');

  const ren = await brain.renameDoc('doc-3', 'canon/renamed');
  assert.equal(ren.success, true);
  assert.equal(mock.objects.has('doc-3.json'), false);
  const storedThree = JSON.parse(mock.objects.get('brain/doc-3.json').data.toString());
  assert.equal(storedThree.status, 'archived');
  assert.equal(storedThree.moved_to, 'canon/renamed');
  const renamed = JSON.parse(mock.objects.get('canon/renamed.json').data.toString());
  assert.equal(renamed.status, 'active');
});
