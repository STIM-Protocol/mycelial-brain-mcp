import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const require = createRequire(import.meta.url);
const brain = require(path.join(REPO_ROOT, 'server.js'));

/**
 * In-memory GCS bucket mock supporting generation numbers, pinned reads,
 * and ifGenerationMatch preconditions (0 or exact generation match).
 * Never performs network I/O.
 */
class MockGcsStorage {
  constructor(initialObjects = {}) {
    this.objects = new Map();
    this.genSeq = 100;
    this.beforeSaveHook = null;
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
      async getFiles() {
        const files = [];
        for (const [name, obj] of self.objects.entries()) {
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
              const err = new Error(`No such object/generation: ${name}@${pinnedGen || 'latest'}`);
              err.code = 404;
              throw err;
            }
            return [Buffer.from(obj.data)];
          },
          async save(data, saveOpts = {}) {
            if (typeof self.beforeSaveHook === 'function') {
              await self.beforeSaveHook(name, data, saveOpts, self);
            }
            const pre = saveOpts && saveOpts.preconditionOpts ? saveOpts.preconditionOpts : null;
            const current = self.objects.get(name);
            if (pre && pre.ifGenerationMatch !== undefined) {
              const expected = String(pre.ifGenerationMatch);
              if (expected === '0') {
                if (current) {
                  const err = new Error(`Precondition Failed: ${name} already exists`);
                  err.code = 412;
                  throw err;
                }
              } else if (!current || current.generation !== expected) {
                const err = new Error(`Precondition Failed: ${name} expected gen ${expected}, got ${current ? current.generation : 'none'}`);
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

test('1. allowedNs accepts hermes/, opsin/, archive/, canon/, antigravity/, bodhi/ and rejects unknown prefixes', () => {
  assert.ok(brain.ALLOWED_NAMESPACES.includes('hermes/'));
  assert.ok(brain.ALLOWED_NAMESPACES.includes('opsin/'));
  assert.ok(brain.ALLOWED_NAMESPACES.includes('archive/'));
  assert.ok(brain.ALLOWED_NAMESPACES.includes('canon/'));
  assert.ok(brain.ALLOWED_NAMESPACES.includes('antigravity/'));
  assert.ok(brain.ALLOWED_NAMESPACES.includes('bodhi/'));

  const accepted = [
    'hermes/daily-ops',
    'opsin/health-probe-2026-12-21',
    'archive/bodhi/legacy-record',
    'canon/identity',
    'antigravity/upgrade-note',
    'bodhi/backward-compat-read',
    'doc-420'
  ];
  for (const p of accepted) {
    const res = brain.validateWritePath(p);
    assert.equal(res.valid, true, `Expected path to be accepted: ${p}`);
  }

  const rejected = [
    'unknown/test-doc',
    'base/retired-note',
    'rogue-agent/entry',
    'vault/FOREST/not-via-brain-write',
    'doc-420/subpath'
  ];
  for (const p of rejected) {
    const res = brain.validateWritePath(p);
    assert.equal(res.valid, false, `Expected path to be rejected: ${p}`);
    assert.match(res.error, /^ERROR:/);
  }
});

test('2. bidirectional read-alias resolves bodhi/ <-> archive/bodhi/ and supports custom target prefix', async () => {
  const mock = new MockGcsStorage({
    'archive/bodhi/heartbeat-status.json': {
      path: 'archive/bodhi/heartbeat-status',
      content: 'Archived legacy bodhi status report.',
      tags: ['bodhi', 'archived'],
      status: 'archived'
    },
    'bodhi/unmigrated-note.json': {
      path: 'bodhi/unmigrated-note',
      content: 'Unmigrated bodhi note still in original prefix.',
      tags: ['bodhi']
    },
    'legacy-base/custom-prefix-doc.json': {
      path: 'legacy-base/custom-prefix-doc',
      content: 'Stored under legacy-base target prefix.',
      tags: ['legacy']
    }
  });
  brain.__setStorageForTests(mock);

  // Forward alias: legacy read bodhi/<slug> resolves to archive/bodhi/<slug>
  const forwardDoc = await brain.readDoc('bodhi/heartbeat-status');
  assert.equal(forwardDoc.path, 'archive/bodhi/heartbeat-status');
  assert.equal(forwardDoc.content, 'Archived legacy bodhi status report.');

  // Reverse alias: archive/bodhi/<slug> resolves to unmigrated bodhi/<slug>
  const reverseDoc = await brain.readDoc('archive/bodhi/unmigrated-note');
  assert.equal(reverseDoc.path, 'bodhi/unmigrated-note');
  assert.equal(reverseDoc.content, 'Unmigrated bodhi note still in original prefix.');

  // Direct hit still wins when unmigrated bodhi/<slug> exists
  const directDoc = await brain.readDoc('bodhi/unmigrated-note');
  assert.equal(directDoc.path, 'bodhi/unmigrated-note');

  // Configurable target prefix option (e.g. legacy-base/ if George picks it)
  const customDoc = await brain.readDoc('bodhi/custom-prefix-doc', {
    aliasPairs: [{ legacyPrefix: 'bodhi/', targetPrefix: 'legacy-base/' }]
  });
  assert.equal(customDoc.path, 'legacy-base/custom-prefix-doc');

  // Missing path still throws DocNotFoundError (-32004)
  await assert.rejects(
    () => brain.readDoc('bodhi/does-not-exist'),
    (err) => err instanceof brain.DocNotFoundError && err.code === -32004
  );
});

test('3. supersession demotion ranks active 2026-12-06 cleanly ahead of superseded 2026-10-03 drafts while preserving visibility', async () => {
  brain.__setDocCacheForTests([
    {
      path: 'doc-520',
      title: 'Arboracle Retired OpenArbor Canon Decision',
      content: '---\ntitle: Arboracle Retired OpenArbor Canon Decision\ndate: 2026-12-06T12:00:00Z\nstatus: active\n---\nArboracle is retired and succeeded by OpenArbor as canonical direction.',
      tags: ['arboracle', 'openarbor', 'retired'],
      updated: '2026-12-06T12:00:00Z'
    },
    {
      path: 'doc-430',
      title: 'Arboracle OpenArbor Draft A',
      content: '---\ntitle: Arboracle OpenArbor Draft A\ndate: 2026-10-03T10:00:00Z\nstatus: superseded\nsuperseded_by: doc-520\n---\nEarly draft discussing arboracle retired openarbor transition plan.',
      tags: ['arboracle', 'openarbor', 'retired'],
      updated: '2026-10-03T10:00:00Z'
    },
    {
      path: 'doc-431',
      title: 'Arboracle OpenArbor Draft B',
      content: 'Early draft B on arboracle retired openarbor roadmap.',
      tags: ['arboracle', 'openarbor', 'retired'],
      status: 'superseded',
      superseded_by: 'doc-520',
      updated: '2026-10-03T11:00:00Z'
    },
    {
      path: 'doc-432',
      title: 'Arboracle OpenArbor Draft C',
      content: '---\ntitle: Arboracle OpenArbor Draft C\ndate: 2026-10-03T12:00:00Z\nsuperseded_by: doc-520\n---\nEarly draft C on arboracle retired openarbor naming.',
      tags: ['arboracle', 'openarbor', 'retired'],
      updated: '2026-10-03T12:00:00Z'
    },
    {
      path: 'archive/bodhi/arboracle-old-note',
      title: 'Archived Arboracle OpenArbor Note',
      content: 'Historical note mentioning arboracle retired openarbor.',
      tags: ['arboracle', 'openarbor', 'retired'],
      updated: '2026-10-01T00:00:00Z'
    },
    {
      path: 'doc-433',
      title: 'Deprecated Arboracle OpenArbor Spec',
      content: 'Deprecated spec mentioning arboracle retired openarbor.',
      tags: ['arboracle', 'openarbor', 'retired'],
      status: 'deprecated',
      superseded_by: 'doc-520',
      updated: '2026-10-02T00:00:00Z'
    }
  ]);

  const results = await brain.searchDocs('arboracle retired openarbor', 10);
  assert.equal(results.length, 6, 'All matching docs must remain visible');

  // Active 2026-12-06 canon doc must be ranked #1 with a clear score lead
  assert.equal(results[0].path, 'doc-520');
  assert.equal(results[0].status, 'active');
  assert.equal(results[0].superseded_by, null);

  const supersededPaths = new Set(['doc-430', 'doc-431', 'doc-432']);
  const supersededHits = results.filter(r => supersededPaths.has(r.path));
  assert.equal(supersededHits.length, 3);
  for (const hit of supersededHits) {
    assert.equal(hit.status, 'superseded');
    assert.equal(hit.superseded_by, 'doc-520');
    assert.ok(
      results[0].score >= hit.score * 2,
      `Expected active score (${results[0].score}) to lead superseded score (${hit.score}) by >=2x`
    );
  }

  const archivedHit = results.find(r => r.path === 'archive/bodhi/arboracle-old-note');
  assert.ok(archivedHit);
  assert.equal(archivedHit.status, 'archived');
  assert.ok(results[0].score > archivedHit.score);

  const deprecatedHit = results.find(r => r.path === 'doc-433');
  assert.ok(deprecatedHit);
  assert.equal(deprecatedHit.status, 'deprecated');
  assert.equal(deprecatedHit.superseded_by, 'doc-520');
  assert.ok(results[0].score > deprecatedHit.score);
});

test('4. sequential doc-N allocation uses GCS ifGenerationMatch CAS, survives races, never overwrites, and fails closed', async () => {
  // 4a. Concurrent allocations produce unique monotonic IDs without collision
  const mock = new MockGcsStorage({
    '_sequence.counter': '416'
  });
  brain.__setStorageForTests(mock);
  brain.__setDocCacheForTests([]);

  const allocated = await Promise.all(
    Array.from({ length: 8 }, () => brain.brain_allocate({ baseDelayMs: 1 }))
  );
  assert.deepEqual(allocated, [
    'doc-417', 'doc-418', 'doc-419', 'doc-420',
    'doc-421', 'doc-422', 'doc-423', 'doc-424'
  ]);
  assert.equal(mock.objects.get('_sequence.counter').data.toString('utf8'), '424');

  // 4b. Pre-existing unindexed doc-425.json is never clobbered; allocator skips to doc-426
  mock.objects.set('doc-425.json', {
    data: Buffer.from(JSON.stringify({ path: 'doc-425', content: 'DO NOT CLOBBER', tags: ['canon'] })),
    generation: '999',
    updated: new Date().toISOString()
  });
  const nextAfterCollision = await brain.brain_allocate({ baseDelayMs: 1 });
  assert.equal(nextAfterCollision, 'doc-426');
  const preserved = JSON.parse(mock.objects.get('doc-425.json').data.toString('utf8'));
  assert.equal(preserved.content, 'DO NOT CLOBBER');

  // 4c. Simulated external writer race on _sequence.counter triggers 412 CAS retry cleanly
  let injectedRace = false;
  mock.beforeSaveHook = async (name, _data, _opts, store) => {
    if (name === '_sequence.counter' && !injectedRace) {
      injectedRace = true;
      store.genSeq += 1;
      store.objects.set('_sequence.counter', {
        data: Buffer.from('427', 'utf8'),
        generation: String(store.genSeq),
        updated: new Date().toISOString()
      });
    }
  };
  const nextAfterRace = await brain.brain_allocate({ baseDelayMs: 1 });
  assert.equal(injectedRace, true);
  assert.equal(nextAfterRace, 'doc-428');

  // 4d. Permanent contention fails closed with SequenceAllocationError (no unguarded fallback write)
  mock.beforeSaveHook = async (name) => {
    if (name === '_sequence.counter') {
      const err = new Error('Simulated persistent 412 contention');
      err.code = 412;
      throw err;
    }
  };
  const keysBeforeExhaustion = new Set(mock.objects.keys());
  await assert.rejects(
    () => brain.brain_allocate({ maxRetries: 3, baseDelayMs: 0 }),
    (err) => err instanceof brain.SequenceAllocationError && err.code === -32005
  );
  assert.deepEqual(new Set(mock.objects.keys()), keysBeforeExhaustion, 'Fail-closed must not write unguarded objects');
});

test('5. migrate_namespace.py dry-run mode defaults safely and makes zero network writes or deletes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-migrate-test-'));
  try {
    const fixturePath = path.join(tmpDir, 'backup_fixture.json');
    const manifestPath = path.join(tmpDir, 'manifest.json');
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'migrate_namespace.py');

    const fixture = {
      docs: [
        {
          path: 'bodhi/alpha-note',
          content: 'Legacy alpha content for SHA-256 verification.',
          tags: ['bodhi', 'legacy'],
          updated: '2026-09-12T00:00:00Z'
        },
        {
          path: 'bodhi/beta-note',
          content: 'Legacy beta content for SHA-256 verification.',
          tags: ['bodhi'],
          updated: '2026-09-13T00:00:00Z'
        },
        {
          path: 'hermes/should-not-match',
          content: 'Hermes doc must be ignored by bodhi migration.',
          tags: ['hermes'],
          updated: '2026-12-21T00:00:00Z'
        }
      ]
    };
    fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2), 'utf8');

    // Run without --execute (dry-run is default)
    const stdout = execFileSync(
      'python3',
      [
        scriptPath,
        '--from', 'bodhi/',
        '--to', 'archive/bodhi/',
        '--source-json', fixturePath,
        '--manifest', manifestPath
      ],
      { encoding: 'utf8' }
    );
    const cliSummary = JSON.parse(stdout);
    assert.equal(cliSummary.mode, 'dry_run');
    assert.equal(cliSummary.summary.total_matched, 2);
    assert.equal(cliSummary.summary.copied, 0);
    assert.equal(cliSummary.summary.deleted, 0);
    assert.equal(cliSummary.summary.network_writes, 0);
    assert.equal(cliSummary.summary.network_deletes, 0);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.mode, 'dry_run');
    assert.equal(manifest.delete_gate_passed, false);
    assert.equal(manifest.entries.length, 2);
    assert.equal(manifest.entries[0].source_path, 'bodhi/alpha-note');
    assert.equal(manifest.entries[0].target_path, 'archive/bodhi/alpha-note');
    assert.equal(manifest.entries[0].status, 'planned_dry_run');
    assert.match(manifest.entries[0].source_sha256, /^[0-9a-f]{64}$/);
    assert.match(manifest.entries[0].expected_target_sha256, /^[0-9a-f]{64}$/);

    // Verify --verify-and-delete without --execute is rejected
    assert.throws(() => {
      execFileSync(
        'python3',
        [
          scriptPath,
          '--from', 'bodhi/',
          '--to', 'archive/bodhi/',
          '--source-json', fixturePath,
          '--verify-and-delete'
        ],
        { encoding: 'utf8', stdio: 'pipe' }
      );
    });

    // Verify in-memory Python adapter: dry-run never calls write/delete; hash mismatch blocks deletion
    const pyCheck = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'scripts'))})
import migrate_namespace as mn

class SpyInMemoryAdapter(mn.BaseStorageAdapter):
    def __init__(self, corrupt_readback=False):
        self.corrupt_readback = corrupt_readback
        self.writes = 0
        self.deletes = 0
        self.store = {
            "bodhi/one.json": (json.dumps({"path": "bodhi/one", "content": "hello one", "tags": ["bodhi"]}).encode("utf-8"), 11),
            "bodhi/two.json": (json.dumps({"path": "bodhi/two", "content": "hello two", "tags": ["bodhi"]}).encode("utf-8"), 12),
        }

    def list_source_records(self, source_prefix):
        out = []
        for k, (raw, gen) in sorted(self.store.items()):
            if k.startswith(source_prefix):
                doc = json.loads(raw.decode("utf-8"))
                out.append(mn.SourceRecord(k, doc["path"], raw, doc, gen))
        return out

    def write_target_object(self, target_key, payload_bytes, overwrite_target=False):
        self.writes += 1
        self.store[target_key] = (payload_bytes, 100 + self.writes)
        return 100 + self.writes

    def read_object_bytes(self, object_key):
        raw, _ = self.store[object_key]
        if self.corrupt_readback and object_key.endswith("two.json"):
            bad = json.loads(raw.decode("utf-8"))
            bad["content"] = "CORRUPTED"
            return json.dumps(bad).encode("utf-8")
        return raw

    def delete_source_object(self, source_key, expected_generation):
        self.deletes += 1
        del self.store[source_key]

# 1. Dry-run makes zero writes and zero deletes
a1 = SpyInMemoryAdapter()
m1 = mn.run_migration(a1, "bodhi/", "archive/bodhi/", dry_run=True)
assert a1.writes == 0 and a1.deletes == 0
assert m1["summary"]["network_writes"] == 0 and m1["summary"]["network_deletes"] == 0

# 2. Corrupted readback blocks --verify-and-delete completely (zero deletes)
a2 = SpyInMemoryAdapter(corrupt_readback=True)
m2 = mn.run_migration(a2, "bodhi/", "archive/bodhi/", dry_run=False, verify_and_delete=True)
assert m2["delete_gate_passed"] is False
assert m2["summary"]["failed"] == 1
assert m2["summary"]["deleted"] == 0
assert a2.deletes == 0

# 3. Clean execute without --verify-and-delete performs copy + SHA-256 verify with zero deletes
a3 = SpyInMemoryAdapter(corrupt_readback=False)
m3 = mn.run_migration(a3, "bodhi/", "archive/bodhi/", dry_run=False, verify_and_delete=False)
assert m3["summary"]["copied"] == 2 and m3["summary"]["verified"] == 2
assert m3["summary"]["deleted"] == 0 and a3.deletes == 0

# 4. Clean execute with --verify-and-delete deletes only after 100% SHA-256 verification
a4 = SpyInMemoryAdapter(corrupt_readback=False)
m4 = mn.run_migration(a4, "bodhi/", "archive/bodhi/", dry_run=False, verify_and_delete=True)
assert m4["delete_gate_passed"] is True
assert m4["summary"]["verified"] == 2 and m4["summary"]["deleted"] == 2
assert a4.deletes == 2
print("PYTHON_INMEMORY_CHECKS_OK")
`;
    const pyOut = execFileSync('python3', ['-c', pyCheck], { encoding: 'utf8' });
    assert.match(pyOut, /PYTHON_INMEMORY_CHECKS_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. writeDoc persists status and superseded_by metadata, rejects invalid status, and updates search ranking', async () => {
  const mock = new MockGcsStorage({});
  brain.__setStorageForTests(mock);
  brain.__setDocCacheForTests([]);

  // Reject invalid status cleanly
  const invalidRes = await brain.writeDoc('opsin/bad-status', 'hello', ['opsin'], false, 'rocky', {
    status: 'invalid_state'
  });
  assert.equal(invalidRes.isError, true);
  assert.equal(invalidRes.error, 'INVALID_STATUS');

  // Write an active doc and a superseded doc via writeDoc
  const activeRes = await brain.writeDoc(
    'opsin/canon-note',
    'OpenArbor canonical posture for 2026-12-21.',
    ['opsin', 'openarbor'],
    false,
    'rocky',
    { status: 'active' }
  );
  assert.equal(activeRes.success, true);
  assert.equal(activeRes.status, 'active');

  const supersededRes = await brain.writeDoc(
    'archive/bodhi/old-openarbor',
    'OpenArbor old draft superseded by opsin/canon-note.',
    ['bodhi', 'openarbor'],
    false,
    'rocky',
    { status: 'superseded', superseded_by: 'opsin/canon-note' }
  );
  assert.equal(supersededRes.success, true);
  assert.equal(supersededRes.status, 'superseded');
  assert.equal(supersededRes.superseded_by, 'opsin/canon-note');

  // Verify persisted JSON includes status and superseded_by
  const stored = JSON.parse(mock.objects.get('archive/bodhi/old-openarbor.json').data.toString('utf8'));
  assert.equal(stored.status, 'superseded');
  assert.equal(stored.superseded_by, 'opsin/canon-note');

  // Verify searchDocs ranks active ahead of superseded and exposes chain metadata
  const hits = await brain.searchDocs('openarbor', 10);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].path, 'opsin/canon-note');
  assert.equal(hits[0].status, 'active');
  assert.equal(hits[1].path, 'archive/bodhi/old-openarbor');
  assert.equal(hits[1].status, 'superseded');
  assert.equal(hits[1].superseded_by, 'opsin/canon-note');
  assert.ok(hits[0].score > hits[1].score);
});
