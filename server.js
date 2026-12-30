const { Storage } = require('@google-cloud/storage');
const express = require('express');
const crypto = require('crypto');

const app = express();
const storage = new Storage();
let activeStorage = storage;
const BUCKET = process.env.GCS_BUCKET_NAME || 'mycelial-brain-storage';
const AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || '';
const PROTOCOL_VERSION = '2026-07-28';
const SERVER_VERSION = '3.6.0';
const COUNTER_FILE = '_sequence.counter';
const COUNTER_INIT = 416;
const INDEX_FILE = '_index.json';
const SEQ_DRIFT_SCAN_CEILING = parseInt(process.env.SEQ_DRIFT_SCAN_CEILING || '900', 10);

const ALLOWED_NAMESPACES = [
  'hermes/',
  'opsin/',
  'archive/',
  'canon/',
  'bodhi/',
  'm-agent/',
  'kai/',
  'sylvan/',
  'arbor/',
  'sequoia/',
  'quercus/',
  'antigravity/'
];

function normalizePrefix(prefix) {
  if (!prefix || typeof prefix !== 'string') return '';
  const trimmed = prefix.trim();
  if (!trimmed) return '';
  return trimmed.endsWith('/') ? trimmed : trimmed + '/';
}

const BODHI_ARCHIVE_PREFIX = normalizePrefix(process.env.BODHI_ARCHIVE_PREFIX || 'archive/bodhi/');
const DEFAULT_READ_ALIASES = [
  { legacyPrefix: 'bodhi/', targetPrefix: BODHI_ARCHIVE_PREFIX }
];

const VALID_STATUSES = new Set(['active', 'superseded', 'archived', 'deprecated']);
const DEMOTED_STATUSES = new Set(['superseded', 'archived', 'deprecated']);
const SUPERSESSION_DEMOTION_MULTIPLIER = 0.35;

function getBucket() {
  return activeStorage.bucket(BUCKET);
}

class DocNotFoundError extends Error {
  constructor(docPath) {
    super(`Document not found: ${docPath}`);
    this.name = 'DocNotFoundError';
    this.code = -32004;
    this.docPath = docPath;
  }
}

class SequenceAllocationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SequenceAllocationError';
    this.code = -32005;
  }
}

function validateWritePath(docPath, allowedNs = ALLOWED_NAMESPACES) {
  if (!docPath) return { valid: true };
  if (docPath.startsWith('vault/')) {
    return { valid: false, error: 'ERROR: reserved namespace. Use brain_vault_write for vault paths.' };
  }
  if (docPath.startsWith('doc-') && docPath.includes('/')) {
    return { valid: false, error: 'ERROR: sequential docs must be flat doc-N, no subpaths.' };
  }
  const hasNs = allowedNs.some(ns => docPath.startsWith(ns));
  if (!hasNs && docPath.includes('/')) {
    return {
      valid: false,
      error: 'ERROR: unknown namespace prefix. Allowed: ' + allowedNs.join(', ') + ', or flat doc-N without slash.'
    };
  }
  return { valid: true };
}

function getReadAliasPaths(docPath, aliasPairs = DEFAULT_READ_ALIASES) {
  if (!docPath || typeof docPath !== 'string' || !Array.isArray(aliasPairs)) return [];
  const clean = docPath.trim();
  const aliases = [];
  const seen = new Set([clean]);

  for (const pair of aliasPairs) {
    if (!pair) continue;
    const legacyPrefix = normalizePrefix(pair.legacyPrefix);
    const targetPrefix = normalizePrefix(pair.targetPrefix);
    if (!legacyPrefix || !targetPrefix || legacyPrefix === targetPrefix) continue;

    if (clean.startsWith(legacyPrefix)) {
      const slug = clean.slice(legacyPrefix.length);
      if (slug) {
        const mapped = targetPrefix + slug;
        if (!seen.has(mapped)) {
          seen.add(mapped);
          aliases.push(mapped);
        }
      }
    } else if (clean.startsWith(targetPrefix)) {
      const slug = clean.slice(targetPrefix.length);
      if (slug) {
        const mapped = legacyPrefix + slug;
        if (!seen.has(mapped)) {
          seen.add(mapped);
          aliases.push(mapped);
        }
      }
    }
  }
  return aliases;
}

function buildObjectCandidates(logicalPath) {
  return [
    logicalPath + '.json',
    logicalPath,
    logicalPath + '.md.json',
    logicalPath.replace(/\.md$/, '') + '.json',
    logicalPath.replace(/\.md$/, '') + '.md.json',
    'brain/' + logicalPath + '.json',
    'brain/' + logicalPath + '.md.json'
  ];
}

function resolveReadCandidates(docPath, options = {}) {
  const cleanPath = (docPath || '').trim();
  const enableAliases = options.enableAliases !== false;
  const aliasPairs = options.aliasPairs || DEFAULT_READ_ALIASES;
  const candidates = [];
  const seen = new Set();

  const addCandidates = (logicalPath) => {
    for (const c of buildObjectCandidates(logicalPath)) {
      if (!seen.has(c)) {
        seen.add(c);
        candidates.push(c);
      }
    }
  };

  addCandidates(cleanPath);
  if (enableAliases) {
    for (const aliasPath of getReadAliasPaths(cleanPath, aliasPairs)) {
      addCandidates(aliasPath);
    }
  }
  return candidates;
}

// CORS middleware
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Brain-Owner, X-Brain-Namespace, X-Brain-Author, X-Guardian-Source, Accept');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: '10mb' }));

// In-memory doc cache
let docCache = null; // Map<path, DocEntry>
let cacheBuiltAt = 0;
let rebuildPromise = null;
let lastRebuildMs = 0;
const pendingWrites = new Map();

const CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours (refreshed incrementally and on writes)
const FETCH_CONCURRENCY = 50;

let saveIndexTimer = null;
async function saveIndexFile() {
  if (!docCache) return;
  try {
    const docs = Array.from(docCache.values()).map(d => ({
      path: d.path,
      content: d.content,
      tags: d.tags,
      title: d.title,
      timestamp: d.timestamp,
      updated: d.updated,
      reserved: d.reserved,
      status: d.status,
      superseded_by: d.superseded_by || null
    }));
    const payload = JSON.stringify({
      version: '1.1',
      updated: new Date().toISOString(),
      count: docs.length,
      docs
    });
    const file = getBucket().file(INDEX_FILE);
    await file.save(payload, { contentType: 'application/json' });
    console.log(`Saved persistent index to GCS (${docs.length} docs)`);
  } catch (e) {
    console.error('Failed to save persistent index:', e.message);
  }
}

function scheduleSaveIndex() {
  if (saveIndexTimer) clearTimeout(saveIndexTimer);
  saveIndexTimer = setTimeout(() => {
    saveIndexFile().catch(() => {});
  }, 5000);
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'how', 'does', 'do', 'what',
  'and', 'to', 'of', 'in', 'for', 'with', 'on', 'at', 'by', 'this', 'that',
  'it', 'he', 'she', 'they'
]);

function normalizeStatus(rawStatus, supersededBy, rawPath) {
  if (typeof rawStatus === 'string') {
    const cleaned = rawStatus.trim().toLowerCase();
    if (VALID_STATUSES.has(cleaned)) return cleaned;
  }
  if (typeof supersededBy === 'string' && supersededBy.trim()) {
    return 'superseded';
  }
  if (typeof rawPath === 'string' && rawPath.toLowerCase().startsWith('archive/')) {
    return 'archived';
  }
  return 'active';
}

function extractFrontmatterMeta(content) {
  let title = '';
  let timestamp = '';
  let status = '';
  let superseded_by = null;
  if (!content) return { title, timestamp, status, superseded_by };

  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const yaml = fmMatch[1];
    const lines = yaml.split(/\r?\n/);
    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx !== -1) {
        const key = line.slice(0, idx).trim().toLowerCase();
        const val = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '');
        if (key === 'title') title = val;
        if (key === 'timestamp' || key === 'date') timestamp = val;
        if (key === 'status' && val) status = val.toLowerCase();
        if ((key === 'superseded_by' || key === 'superseded-by') && val && val.toLowerCase() !== 'null') {
          superseded_by = val;
        }
      }
    }
  }

  if (!title) {
    const m = content.match(/^#\s+(.+)$/m);
    if (m) title = m[1].trim();
  }

  return { title, timestamp, status, superseded_by };
}

function extractTitleAndTimestamp(content) {
  const { title, timestamp } = extractFrontmatterMeta(content);
  return { title, timestamp };
}

function makeEntry(doc, fileName) {
  const rawPath = doc.path || (fileName ? fileName.replace(/\.json$/, '') : '');
  const content = doc.content || '';
  const tags = Array.isArray(doc.tags) ? doc.tags : [];
  const meta = extractFrontmatterMeta(content);
  const reserved = Boolean(doc.reserved);

  const title = doc.title || meta.title || '';
  const timestamp = doc.timestamp || doc.updated || meta.timestamp || '';
  const updated = doc.updated || doc.timestamp || meta.timestamp || '';
  const superseded_by = (typeof doc.superseded_by === 'string' && doc.superseded_by.trim())
    ? doc.superseded_by.trim()
    : (meta.superseded_by || null);
  const status = normalizeStatus(doc.status || meta.status, superseded_by, rawPath);

  let timestampMs = 0;
  if (timestamp) {
    const parsed = new Date(timestamp).getTime();
    if (!isNaN(parsed)) timestampMs = parsed;
  }

  return {
    path: rawPath,
    content: content,
    tags: tags,
    title: title,
    timestamp: timestamp,
    timestampMs: timestampMs,
    updated: updated,
    reserved: reserved,
    status: status,
    superseded_by: superseded_by,
    textLower: content.toLowerCase(),
    tagsLower: tags.join(' ').toLowerCase(),
    pathLower: rawPath.toLowerCase(),
    titleLower: title.toLowerCase()
  };
}

async function mapLimit(items, limit, fn) {
  const results = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = cursor++;
      if (i >= items.length) return;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function rebuildCache() {
  const started = Date.now();
  let loadedFromIndex = false;
  let indexUpdatedTime = null;
  const next = new Map();

  // 1. Try loading from persistent _index.json in GCS first
  try {
    const indexFile = getBucket().file(INDEX_FILE);
    const [exists] = await indexFile.exists();
    if (exists) {
      const [contents] = await indexFile.download();
      const parsed = JSON.parse(contents.toString());
      if (parsed && Array.isArray(parsed.docs)) {
        for (const doc of parsed.docs) {
          if (doc && doc.path) {
            next.set(doc.path, makeEntry(doc));
          }
        }
        loadedFromIndex = true;
        indexUpdatedTime = parsed.updated ? new Date(parsed.updated).getTime() : null;
        console.log(`Loaded ${next.size} docs from persistent index in ${Date.now() - started}ms`);
      }
    }
  } catch (e) {
    console.warn('Persistent index read skipped/failed, falling back to bucket scan:', e.message);
  }

  // 2. Scan GCS bucket for files
  const [files] = await getBucket().getFiles();
  const jsonFiles = files.filter(f => f.name.endsWith('.json') && !f.name.startsWith('_'));

  let filesToFetch = jsonFiles;
  if (loadedFromIndex && indexUpdatedTime) {
    // Incremental: only fetch files modified after index was created
    filesToFetch = jsonFiles.filter(f => {
      if (!f.metadata || !f.metadata.updated) return true;
      const modTime = new Date(f.metadata.updated).getTime();
      return isNaN(modTime) || modTime >= indexUpdatedTime;
    });
    console.log(`Incremental cache check: ${filesToFetch.length} files modified since last index`);
  }

  if (filesToFetch.length > 0) {
    const entries = await mapLimit(filesToFetch, FETCH_CONCURRENCY, async file => {
      try {
        const [contents] = await file.download();
        const doc = JSON.parse(contents.toString());
        if (!doc) return null;
        return makeEntry(doc, file.name);
      } catch (e) {
        console.error('Skip file:', file.name, e.message);
        return null;
      }
    });

    for (const e of entries) {
      if (e && e.path) next.set(e.path, e);
    }
  }

  // Preserve concurrent writes during cache rebuild
  for (const [p, e] of pendingWrites) {
    next.set(p, e);
  }
  pendingWrites.clear();

  docCache = next;
  cacheBuiltAt = Date.now();
  lastRebuildMs = cacheBuiltAt - started;
  console.log(`Cache rebuilt: ${next.size} docs in ${lastRebuildMs}ms (${jsonFiles.length} objects total, ${filesToFetch.length} fetched)`);

  // If full scan or new items were fetched, schedule persistent index update
  if (!loadedFromIndex || filesToFetch.length > 0) {
    scheduleSaveIndex();
  }

  return docCache;
}

async function getDocIndex() {
  const fresh = docCache && (Date.now() - cacheBuiltAt) < CACHE_TTL_MS;
  if (fresh) return docCache;

  if (docCache) {
    if (!rebuildPromise) {
      rebuildPromise = rebuildCache()
        .catch(e => {
          console.error('Background rebuild failed:', e.message);
          return docCache;
        })
        .finally(() => { rebuildPromise = null; });
    }
    return docCache;
  }

  if (!rebuildPromise) {
    rebuildPromise = rebuildCache().finally(() => { rebuildPromise = null; });
  }
  return rebuildPromise;
}

function upsertCache(path, content, tags, updated, reserved = false, extraMeta = {}) {
  const now = updated || new Date().toISOString();
  const entry = makeEntry({
    path,
    content,
    tags: tags || [],
    updated: now,
    reserved,
    status: extraMeta.status,
    superseded_by: extraMeta.superseded_by
  });
  if (docCache) {
    docCache.set(path, entry);
  }
  pendingWrites.set(path, entry);
}

function getMaxDocNum() {
  if (!docCache) return COUNTER_INIT;
  let max = COUNTER_INIT;
  for (const path of docCache.keys()) {
    const m = /^doc-(\d+)$/.exec(path);
    if (m) {
      const num = parseInt(m[1], 10);
      if (!isNaN(num) && num < SEQ_DRIFT_SCAN_CEILING && num > max) {
        max = num;
      }
    }
  }
  return max;
}

// Auth middleware
function authMiddleware(req, res, next) {
  if (!AUTH_TOKEN) {
    // Fail closed: an unconfigured token must never mean open access (2026-10-23 security audit, finding C5).
    return res.status(503).json({ jsonrpc: '2.0', id: null, error: { code: -32002, message: 'Server misconfigured: MCP_AUTH_TOKEN unset; refusing all requests' } });
  }
  const auth = req.headers.authorization || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (token === AUTH_TOKEN) return next();
  return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
}

// Write audit logging (R6)
async function appendAuditLog(agent, path, generation, bytes, overwrite) {
  const auditFile = getBucket().file('_audit.log');
  const now = new Date().toISOString();
  const line = `${now} | ${agent || 'unknown'} | ${path} | ${generation || '-'} | ${bytes} | ${overwrite ? 'true' : 'false'}\n`;

  const MAX_AUDIT_RETRIES = 5;
  for (let attempt = 0; attempt < MAX_AUDIT_RETRIES; attempt++) {
    try {
      const [exists] = await auditFile.exists();
      if (!exists) {
        await auditFile.save(line, {
          contentType: 'text/plain',
          preconditionOpts: { ifGenerationMatch: 0 }
        });
        return;
      }
      const [contents] = await auditFile.download();
      const [meta] = await auditFile.getMetadata();
      const newContents = contents.toString() + line;
      const gen = meta ? meta.generation : undefined;
      const opts = { contentType: 'text/plain' };
      if (gen) opts.preconditionOpts = { ifGenerationMatch: gen };
      await auditFile.save(newContents, opts);
      return;
    } catch (e) {
      if (e.code === 412 && attempt < MAX_AUDIT_RETRIES - 1) {
        await new Promise(r => setTimeout(r, 25 * Math.pow(2, attempt)));
        continue;
      }
      console.warn('Audit log write warning:', e.message);
      break;
    }
  }
}

// In-process serialization lock to eliminate intra-instance 412 contention
let allocationQueue = Promise.resolve();

function isRetryableConflict(err) {
  if (!err) return false;
  return err.code === 412 || err.code === 409 || err.code === 429 || Boolean(err._pinnedReadConflict);
}

// Atomic sequential ID allocator with generation-pinned reads, GCS ifGenerationMatch CAS,
// Allocate-Then-Reserve, Drift Self-Heal, and fail-closed exhaustion (R3 & R4)
async function brain_allocate_inner(options = {}) {
  const bucket = getBucket();
  const counterFile = bucket.file(COUNTER_FILE);
  const maxRetries = Number.isInteger(options.maxRetries) && options.maxRetries > 0 ? options.maxRetries : 16;
  const baseDelayMs = typeof options.baseDelayMs === 'number' && options.baseDelayMs >= 0 ? options.baseDelayMs : 40;
  await getDocIndex();

  let lastConflictErr = null;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      let current = COUNTER_INIT;
      let expectedGen = 0;

      // Read metadata BEFORE downloading so content and generation are atomically paired (no TOCTOU).
      try {
        const [meta] = await counterFile.getMetadata();
        if (meta && meta.generation !== undefined && meta.generation !== null) {
          expectedGen = meta.generation;
        }
        const pinnedFile = expectedGen !== 0
          ? bucket.file(COUNTER_FILE, { generation: expectedGen })
          : counterFile;
        let contents;
        try {
          [contents] = await pinnedFile.download();
        } catch (dlErr) {
          if (dlErr.code === 404 && expectedGen !== 0) {
            dlErr._pinnedReadConflict = true;
          }
          throw dlErr;
        }
        const rawCurrent = parseInt(contents.toString().trim(), 10);
        current = (!isNaN(rawCurrent) && rawCurrent >= 0) ? rawCurrent : COUNTER_INIT;
      } catch (e) {
        if (e.code === 404 && !e._pinnedReadConflict) {
          current = COUNTER_INIT;
          expectedGen = 0;
        } else {
          throw e;
        }
      }

      // Check for counter drift against existing documents
      const maxDoc = getMaxDocNum();
      if (maxDoc > current) {
        console.warn(`COUNTER_DRIFT_CORRECTED: counter was ${current}, max existing doc is ${maxDoc}, bumping counter to ${maxDoc + 1}`);
        current = maxDoc;
      }

      const next = current + 1;
      const counterOpts = {
        contentType: 'text/plain',
        preconditionOpts: { ifGenerationMatch: expectedGen }
      };

      // 1. Atomically advance counter using exact GCS generation precondition
      await counterFile.save(next.toString(), counterOpts);

      // 2. Atomically create reservation marker at doc-${next}.json (must not already exist)
      const allocPath = `doc-${next}`;
      const resFile = bucket.file(allocPath + '.json');
      const now = new Date().toISOString();
      const resPayload = JSON.stringify({
        path: allocPath,
        content: '',
        tags: ['reserved'],
        reserved: true,
        reserved_at: now,
        updated: now
      });

      try {
        await resFile.save(resPayload, {
          contentType: 'application/json',
          preconditionOpts: { ifGenerationMatch: 0 }
        });
        upsertCache(allocPath, '', ['reserved'], now, true);
      } catch (resErr) {
        if (resErr.code === 412) {
          // Object already exists in GCS; counter already advanced to next, retry for next + 1
          lastConflictErr = resErr;
          console.warn(`Reservation collision for ${allocPath}, retrying sequence allocation`);
          continue;
        }
        throw resErr;
      }

      return allocPath;
    } catch (e) {
      if (isRetryableConflict(e)) {
        lastConflictErr = e;
        if (attempt < maxRetries - 1) {
          const delay = Math.min(1000, baseDelayMs * Math.pow(2, Math.min(attempt, 6))) + Math.random() * baseDelayMs;
          if (delay > 0) await new Promise(r => setTimeout(r, delay));
          continue;
        }
        break;
      }
      throw e;
    }
  }

  // Fail closed: never perform an unguarded write or double-allocate doc-N on contention exhaustion.
  const detail = lastConflictErr ? lastConflictErr.message : 'retry limit reached';
  throw new SequenceAllocationError(`Atomic sequence allocation exhausted after ${maxRetries} attempts (${detail})`);
}

async function brain_allocate(options = {}) {
  const run = () => brain_allocate_inner(options);
  const ticket = allocationQueue.then(run, run);
  allocationQueue = ticket.catch(() => {});
  return ticket;
}

// Preflight & Conditional Document Write (R1, R2, R6)
async function writeDoc(docPath, content, tags, overwrite = false, author = 'unknown', extraMeta = {}) {
  const cleanPath = docPath.trim();
  const file = getBucket().file(cleanPath.endsWith('.json') ? cleanPath : cleanPath + '.json');
  const now = new Date().toISOString();
  const tagsList = Array.isArray(tags) ? tags : [];
  const fmMeta = extractFrontmatterMeta(content || '');

  if (extraMeta && extraMeta.status !== undefined && extraMeta.status !== null && extraMeta.status !== '') {
    const candidateStatus = String(extraMeta.status).trim().toLowerCase();
    if (!VALID_STATUSES.has(candidateStatus)) {
      return {
        isError: true,
        error: 'INVALID_STATUS',
        path: cleanPath,
        message: `Invalid status "${extraMeta.status}". Allowed: ${Array.from(VALID_STATUSES).join(', ')}`
      };
    }
  }

  const resolvedSupersededBy = (extraMeta && typeof extraMeta.superseded_by === 'string' && extraMeta.superseded_by.trim())
    ? extraMeta.superseded_by.trim()
    : (fmMeta.superseded_by || null);
  const resolvedStatus = normalizeStatus(
    (extraMeta && extraMeta.status) || fmMeta.status,
    resolvedSupersededBy,
    cleanPath
  );

  let isReservation = false;
  let currentGen = null;
  let existingMeta = null;
  let existingContent = null;
  let existingDoc = null;

  try {
    const [exists] = await file.exists();
    if (exists) {
      const [meta] = await file.getMetadata();
      existingMeta = meta;
      currentGen = meta.generation;

      const cached = docCache ? docCache.get(cleanPath) : null;
      if (cached && cached.reserved) {
        isReservation = true;
      } else {
        try {
          const [contents] = await file.download();
          const parsed = JSON.parse(contents.toString());
          if (parsed) {
            existingDoc = parsed;
            existingContent = parsed.content || '';
            if (parsed.reserved && (!parsed.content || parsed.content.trim() === '')) {
              isReservation = true;
            }
          }
        } catch (e) {}
      }

      const existingSize = existingMeta ? parseInt(existingMeta.size, 10) : (existingContent ? Buffer.byteLength(existingContent, 'utf8') : 0);
      const existingUpdated = existingMeta ? existingMeta.updated : now;

      // Check for exact content + supersession metadata match (idempotent write no-op)
      const existingStatus = existingDoc ? normalizeStatus(existingDoc.status, existingDoc.superseded_by, cleanPath) : null;
      const existingSupersededBy = existingDoc ? (existingDoc.superseded_by || null) : null;
      if (
        !isReservation &&
        existingContent !== null &&
        existingContent === (content || '') &&
        existingStatus === resolvedStatus &&
        existingSupersededBy === resolvedSupersededBy
      ) {
        upsertCache(cleanPath, content || '', tagsList, existingUpdated, false, {
          status: resolvedStatus,
          superseded_by: resolvedSupersededBy
        });
        return {
          success: true,
          idempotent: true,
          already_exists: true,
          identical: true,
          path: cleanPath,
          bytes: existingSize,
          last_modified: existingUpdated,
          generation: currentGen,
          status: resolvedStatus,
          superseded_by: resolvedSupersededBy,
          message: `already exists, ${existingSize} bytes, last_modified ${existingUpdated} (identical content, no-op)`
        };
      }

      // Preflight existence check: if exists and NOT a reservation and NOT overwrite -> Reject!
      if (!isReservation && !overwrite) {
        return {
          isError: true,
          error: 'DOC_EXISTS',
          path: cleanPath,
          bytes: existingSize,
          last_modified: existingUpdated,
          generation: currentGen,
          message: `already exists, ${existingSize} bytes, last_modified ${existingUpdated}`,
          hint: 'pass overwrite:true, or call brain_allocate() for a fresh slot'
        };
      }
    }
  } catch (e) {
    console.error(`Preflight check error for ${cleanPath}:`, e.message);
  }

  const docObject = {
    path: cleanPath,
    content: content || '',
    tags: tagsList,
    status: resolvedStatus,
    updated: now
  };
  if (resolvedSupersededBy) {
    docObject.superseded_by = resolvedSupersededBy;
  }

  const payload = JSON.stringify(docObject);

  const saveOpts = { contentType: 'application/json' };
  if (currentGen) {
    saveOpts.preconditionOpts = { ifGenerationMatch: currentGen };
  } else {
    saveOpts.preconditionOpts = { ifGenerationMatch: 0 };
  }

  try {
    await file.save(payload, saveOpts);
  } catch (saveErr) {
    if (saveErr.code === 412) {
      return {
        isError: true,
        error: 'DOC_CONFLICT',
        path: cleanPath,
        generation: currentGen,
        message: `Concurrent write conflict on ${cleanPath} (GCS precondition 412)`,
        hint: 're-read latest document and retry write'
      };
    }
    throw saveErr;
  }

  upsertCache(cleanPath, content || '', tagsList, now, false, {
    status: resolvedStatus,
    superseded_by: resolvedSupersededBy
  });
  scheduleSaveIndex();

  // Write audit trail
  const byteCount = Buffer.byteLength(content || '', 'utf8');
  appendAuditLog(author, cleanPath, currentGen || '0', byteCount, overwrite).catch(e => {
    console.error('Audit log append failed:', e.message);
  });

  const isOverwritten = Boolean(currentGen && !isReservation);
  return {
    success: true,
    path: cleanPath,
    generation: currentGen,
    status: resolvedStatus,
    superseded_by: resolvedSupersededBy,
    overwritten: isOverwritten,
    previous_bytes: existingMeta ? parseInt(existingMeta.size, 10) : undefined,
    previous_last_modified: existingMeta ? existingMeta.updated : undefined
  };
}

async function readDoc(docPath, options = {}) {
  if (!docPath || typeof docPath !== 'string') {
    throw new DocNotFoundError(docPath || '');
  }

  if (docPath === '_sequence.counter' || docPath.endsWith('.counter')) {
    try {
      const [contents] = await getBucket().file(COUNTER_FILE).download();
      return { path: '_sequence.counter', content: contents.toString().trim() };
    } catch (e) {
      return { path: '_sequence.counter', content: String(COUNTER_INIT) };
    }
  }

  const cleanPath = docPath.trim();
  const candidatePaths = resolveReadCandidates(cleanPath, options);

  for (const p of candidatePaths) {
    try {
      const [contents] = await getBucket().file(p).download();
      const parsed = JSON.parse(contents.toString());
      if (parsed) return parsed;
    } catch (e) {
      // try next
    }
  }
  throw new DocNotFoundError(cleanPath);
}

// Tokenized Case-Insensitive Search with Recency Weighting and Explicit Supersession Demotion
async function searchDocs(query, limit) {
  const q = (query || '').trim();
  const docsMap = await getDocIndex();
  const docs = Array.from(docsMap.values()).filter(d => !d.reserved);
  const now = Date.now();

  const formatWildcard = (list) => {
    const scoredWildcard = list.map(d => {
      const status = d.status || 'active';
      const baseScore = DEMOTED_STATUSES.has(status) ? SUPERSESSION_DEMOTION_MULTIPLIER : 1.0;
      return {
        path: d.path,
        tags: d.tags,
        title: d.title,
        preview: dContentPreview(docPreviewContent(d)),
        score: baseScore,
        status,
        superseded_by: d.superseded_by || null,
        updated: d.updated || d.timestamp,
        _timestampMs: d.timestampMs || 0
      };
    });
    scoredWildcard.sort((a, b) => (b.score - a.score) || (b._timestampMs - a._timestampMs) || b.path.localeCompare(a.path));
    return scoredWildcard.slice(0, limit || 20).map(({ _timestampMs, ...rest }) => rest);
  };

  if (!q || q === '*') {
    return formatWildcard(docs);
  }

  const terms = q.toLowerCase().split(/\s+/).filter(t => !STOP_WORDS.has(t) && t.length > 1);
  if (terms.length === 0) {
    return formatWildcard(docs);
  }

  const scored = [];
  for (const doc of docs) {
    let score = 0;
    for (const term of terms) {
      if (doc.textLower.includes(term)) score += 1;
      if (doc.tagsLower.includes(term)) score += 2;
      if (doc.pathLower.includes(term) || doc.titleLower.includes(term)) score += 1;
    }
    if (score > 0) {
      if (doc.timestampMs > 0) {
        const ageDays = (now - doc.timestampMs) / 86400000;
        if (ageDays >= 0) {
          if (ageDays < 30) score += 0.5;
          if (ageDays < 7) score += 0.5;
        }
      }
      const status = doc.status || 'active';
      if (DEMOTED_STATUSES.has(status)) {
        score = score * SUPERSESSION_DEMOTION_MULTIPLIER;
      }
      scored.push({
        path: doc.path,
        tags: doc.tags,
        title: doc.title,
        preview: dContentPreview(doc.content),
        score: Math.round(score * 100) / 100,
        status,
        superseded_by: doc.superseded_by || null,
        updated: doc.updated || doc.timestamp,
        _timestampMs: doc.timestampMs || 0
      });
    }
  }

  const seqNum = p => {
    const m = /^doc-(\d+)/.exec(p);
    return m ? +m[1] : 0;
  };

  scored.sort((a, b) => b.score - a.score || (b._timestampMs - a._timestampMs) || (seqNum(b.path) - seqNum(a.path)));
  const finalResults = scored.map(({ _timestampMs, ...rest }) => rest);
  return limit ? finalResults.slice(0, limit) : finalResults;
}

function docPreviewContent(d) {
  return d.content || '';
}

function dContentPreview(content) {
  if (!content) return '';
  const clean = content.replace(/\n+/g, ' ').trim();
  return clean.slice(0, 150) + (clean.length > 150 ? '...' : '');
}

// Additive Paginated brain_list
async function listDocs(args) {
  const docsMap = await getDocIndex();
  let all = Array.from(docsMap.values()).filter(d => !d.reserved);

  if (args && args.prefix) {
    const prefix = args.prefix.toLowerCase();
    all = all.filter(d => d.pathLower.startsWith(prefix));
  }

  const seqNum = p => {
    const m = /^doc-(\d+)/.exec(p);
    return m ? +m[1] : Number.MAX_SAFE_INTEGER;
  };

  all.sort((a, b) => {
    const na = seqNum(a.path);
    const nb = seqNum(b.path);
    if (na !== nb) return na - nb;
    return a.path.localeCompare(b.path);
  });

  const total_count = all.length;
  const isLimitAll = Boolean(args && (args.limit === 'all' || args.limit === 0 || args.limit === -1));

  let offset = Math.max(0, (args && typeof args.offset === 'number') ? args.offset : 0);
  let requestedLimit = 50;
  if (args && typeof args.limit === 'number') {
    requestedLimit = args.limit;
  }

  let limit = Math.min(Math.max(1, requestedLimit), 500);

  // Support 1-based page parameter
  let page = 1;
  if (args && typeof args.page === 'number' && args.page >= 1) {
    page = Math.floor(args.page);
    offset = (page - 1) * limit;
  } else {
    page = Math.floor(offset / limit) + 1;
  }

  let slice;
  let has_more;

  if (isLimitAll) {
    slice = all.slice(offset);
    has_more = false;
    limit = slice.length;
  } else {
    slice = all.slice(offset, offset + limit);
    has_more = (offset + slice.length) < total_count;
  }

  const mappedDocs = slice.map(d => ({ path: d.path, tags: d.tags }));

  if (args && args.flat) {
    return mappedDocs;
  }

  return {
    docs: mappedDocs,
    total_count,
    has_more,
    offset,
    limit: isLimitAll ? 'all' : limit,
    page
  };
}

// Verification Tool (R7)
async function brain_verify() {
  await getDocIndex();
  let counterVal = 0;
  try {
    const [contents] = await getBucket().file(COUNTER_FILE).download();
    counterVal = parseInt(contents.toString().trim(), 10) || 0;
  } catch (e) {
    counterVal = COUNTER_INIT;
  }

  const allKeys = Array.from(docCache ? docCache.keys() : []);
  const docNumbers = [];
  const reserved = [];
  const orphans = [];

  for (const k of allKeys) {
    const entry = docCache.get(k);
    if (entry && entry.reserved) {
      reserved.push(k);
    }
    const m = /^doc-(\d+)$/.exec(k);
    if (m) {
      const n = parseInt(m[1], 10);
      if (!isNaN(n) && n < SEQ_DRIFT_SCAN_CEILING) {
        docNumbers.push(n);
      }
    }
  }

  const maxNum = docNumbers.length > 0 ? Math.max(...docNumbers) : COUNTER_INIT;
  const numSet = new Set(docNumbers);
  for (let i = 1; i < maxNum; i++) {
    if (!numSet.has(i)) {
      orphans.push(`doc-${i}`);
    }
  }

  const drift_detected = maxNum > counterVal;

  return {
    counter: counterVal,
    max_doc_id: `doc-${maxNum}`,
    orphans: orphans.slice(0, 50),
    orphan_count: orphans.length,
    reserved: reserved,
    drift_detected
  };
}

// Lightweight liveness and storage probe (Fix 5)
async function pingStatus(checkStorage = true) {
  let storageAccessible = false;
  let storageLatencyMs = null;

  if (checkStorage) {
    const t0 = Date.now();
    try {
      const [exists] = await getBucket().file(COUNTER_FILE).exists();
      storageLatencyMs = Date.now() - t0;
      storageAccessible = exists;
    } catch (e) {
      storageLatencyMs = Date.now() - t0;
      storageAccessible = false;
    }
  }

  const mem = process.memoryUsage();
  return {
    status: 'ok',
    server: {
      name: 'mycelial-brain',
      version: SERVER_VERSION,
      uptime_seconds: Math.floor(process.uptime()),
      memory_rss_mb: Math.round(mem.rss / 1024 / 1024),
      memory_heap_mb: Math.round(mem.heapUsed / 1024 / 1024)
    },
    storage: {
      bucket: BUCKET,
      accessible: storageAccessible,
      latency_ms: storageLatencyMs
    },
    cache: {
      size: docCache ? docCache.size : 0,
      age_ms: docCache ? (Date.now() - cacheBuiltAt) : null,
      rebuild_in_flight: Boolean(rebuildPromise),
      last_rebuild_ms: lastRebuildMs
    },
    timestamp: new Date().toISOString()
  };
}

// Routes
app.get('/', (_, res) => res.json({ name: 'mycelial-brain', version: SERVER_VERSION, protocol: PROTOCOL_VERSION, status: 'ready' }));

app.get('/mcp', (_, res) => res.json({
  name: 'mycelial-brain',
  version: SERVER_VERSION,
  protocol: PROTOCOL_VERSION,
  status: 'ready',
  transport: 'http',
  endpoint: '/mcp'
}));

app.get('/health', async (req, res) => {
  const checkStorage = req.query.storage === 'true';
  const status = await pingStatus(checkStorage);
  return res.json(status);
});

app.get('/docs', authMiddleware, async (req, res) => {
  try {
    const prefix = req.query.prefix || undefined;
    const limit = req.query.limit === 'all' ? 'all' : (req.query.limit ? parseInt(req.query.limit, 10) : 50);
    const offset = req.query.offset ? parseInt(req.query.offset, 10) : 0;
    const page = req.query.page ? parseInt(req.query.page, 10) : undefined;
    const flat = req.query.format === 'flat' || req.query.flat === 'true';

    const result = await listDocs({ prefix, limit, offset, page, flat });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/brain/list', authMiddleware, async (req, res) => {
  try {
    const prefix = req.query.prefix || undefined;
    const limit = req.query.limit === 'all' ? 'all' : (req.query.limit ? parseInt(req.query.limit, 10) : 50);
    const offset = req.query.offset ? parseInt(req.query.offset, 10) : 0;
    const page = req.query.page ? parseInt(req.query.page, 10) : undefined;
    const flat = req.query.format === 'flat' || req.query.flat === 'true';

    const result = await listDocs({ prefix, limit, offset, page, flat });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/rebuild', authMiddleware, async (_, res) => {
  try {
    const map = await rebuildCache();
    return res.json({ status: 'ok', size: map.size, rebuildMs: lastRebuildMs });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

app.post('/mcp', authMiddleware, async (req, res) => {
  const { method, params, id } = req.body || {};
  try {
    if (method === 'initialize') {
      return res.json({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          serverInfo: { name: 'mycelial_brain', version: SERVER_VERSION },
          capabilities: {
            tools: { listChanged: false }
          }
        }
      });
    }

    if (method === 'tools/list') {
      const tools = [
        {
          name: 'brain_ping',
          description: 'Lightweight liveness and latency probe for brain server and GCS storage without listing documents',
          inputSchema: {
            type: 'object',
            properties: {
              check_storage: { type: 'boolean', description: 'Whether to probe GCS storage latency (default true)' }
            }
          }
        },
        {
          name: 'brain_search',
          description: 'Search the mycelial brain by keywords with tokenized scoring and recency weighting',
          inputSchema: {
            type: 'object',
            properties: {
              query: { type: 'string', description: 'Search keywords or phrase' },
              limit: { type: 'number', description: 'Max number of results to return' }
            },
            required: ['query']
          }
        },
        {
          name: 'brain_read',
          description: 'Read a specific brain document by path',
          inputSchema: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Path of the document to read (e.g. doc-397, doc-412, _sequence.counter)' }
            },
            required: ['path']
          }
        },
        {
          name: 'brain_write',
          description: 'Write a document to the brain with optional tags, namespace, supersession metadata, and collision protection',
          inputSchema: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
              path: { type: 'string' },
              owner: { type: 'string' },
              namespace: { type: 'string' },
              status: { type: 'string', enum: ['active', 'superseded', 'archived', 'deprecated'], description: 'Optional document lifecycle status' },
              superseded_by: { type: 'string', description: 'Optional replacement document path when superseded' },
              overwrite: { type: 'boolean', description: 'Explicitly allow overwriting an existing document' }
            },
            required: ['content']
          }
        },
        {
          name: 'brain_list',
          description: 'List brain documents with pagination support',
          inputSchema: {
            type: 'object',
            properties: {
              limit: { description: "Number of documents to return (default 50, max 500), or 'all' for full enumeration" },
              offset: { type: 'number', description: 'Pagination offset (default 0)' },
              page: { type: 'number', description: '1-based page number (alternative to offset)' },
              prefix: { type: 'string', description: 'Optional prefix filter' },
              flat: { type: 'boolean', description: 'If true, returns flat array of documents' }
            }
          }
        },
        {
          name: 'brain_verify',
          description: 'Verify health of sequential ID allocations, sequence counter synchronization, and detect drift or reservations',
          inputSchema: {
            type: 'object',
            properties: {}
          }
        },
        {
          name: 'stim_write',
          description: 'Write a STIM nugget to the brain',
          inputSchema: {
            type: 'object',
            properties: {
              content: { type: 'string' },
              namespace: { type: 'string' },
              author: { type: 'string' }
            },
            required: ['content', 'namespace', 'author']
          }
        },
        {
          name: 'log_outcome',
          description: 'Log a verifiable action and outcome to the reputation ledger',
          inputSchema: {
            type: 'object',
            properties: {
              action_doc: { type: 'string' },
              action_summary: { type: 'string' },
              outcome: { type: 'string' },
              outcome_type: { type: 'string' },
              date: { type: 'string' },
              context: { type: 'string' },
              owner: { type: 'string' },
              namespace: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } }
            },
            required: ['action_doc', 'action_summary', 'outcome', 'outcome_type', 'date']
          }
        },
        {
          name: 'brain_vault_write',
          description: 'Write a guardian-synced vault document',
          inputSchema: {
            type: 'object',
            properties: {
              vault: { type: 'string' },
              path: { type: 'string' },
              content: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } }
            },
            required: ['vault', 'path', 'content']
          }
        }
      ];
      return res.json({ jsonrpc: '2.0', id, result: { tools } });
    }

    if (method === 'tools/call') {
      const { name, arguments: args } = params || {};

      if (name === 'brain_ping') {
        const checkStorage = args && typeof args.check_storage === 'boolean' ? args.check_storage : true;
        const pingRes = await pingStatus(checkStorage);
        return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(pingRes) }] } });
      }

      if (name === 'brain_write') {
        if (args.path) {
          const pathCheck = validateWritePath(args.path, ALLOWED_NAMESPACES);
          if (!pathCheck.valid) {
            return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: pathCheck.error }], isError: true } });
          }
        }

        const author = req.headers['x-brain-author'] || req.headers['x-brain-owner'] || (args && args.author) || (args && args.owner) || 'unknown';
        const overwrite = Boolean(args && args.overwrite);
        const path = (args && args.path) ? args.path : await brain_allocate();
        const extraMeta = {
          status: args ? args.status : undefined,
          superseded_by: args ? args.superseded_by : undefined
        };
        const writeRes = await writeDoc(path, args.content, (args && args.tags) || [], overwrite, author, extraMeta);

        if (writeRes.isError) {
          return res.json({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  error: writeRes.error,
                  message: writeRes.message,
                  path: writeRes.path,
                  bytes: writeRes.bytes,
                  last_modified: writeRes.last_modified,
                  generation: writeRes.generation,
                  hint: writeRes.hint
                })
              }],
              isError: true
            }
          });
        }
        if (writeRes.identical) {
          return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: writeRes.message }] } });
        }
        if (writeRes.overwritten) {
          return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Saved ${path} (overwritten, previous ${writeRes.previous_bytes} bytes, last_modified ${writeRes.previous_last_modified})` }] } });
        }
        return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Saved ' + path }] } });
      }

      if (name === 'brain_search') {
        const results = await searchDocs(args.query, args.limit);
        return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(results) }] } });
      }

      if (name === 'brain_read') {
        const doc = await readDoc(args.path);
        return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: doc.content }] } });
      }

      if (name === 'brain_list') {
        const listResult = await listDocs(args);
        return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(listResult) }] } });
      }

      if (name === 'brain_verify') {
        const verifyRes = await brain_verify();
        return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(verifyRes) }] } });
      }

      if (name === 'stim_write') {
        const author = req.headers['x-brain-author'] || (args && args.author) || 'unknown';
        const path = await brain_allocate();
        const tags = ['stim', (args && args.namespace) || 'general', author];
        await writeDoc(path, args.content, tags, true, author);
        return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'STIM saved ' + path }] } });
      }

      if (name === 'log_outcome') {
        const actionDoc = args.action_doc;
        let existing = null;
        try { existing = await readDoc(actionDoc); } catch (e) { /* placeholder */ }
        const now = new Date().toISOString();
        const author = req.headers['x-brain-author'] || (args && args.owner) || 'unknown';
        if (!existing) {
          const placeholder = `---\nowner: ${args.owner || 'unknown'}\nnamespace: ${args.namespace || 'unknown'}\nauthor: ${args.owner || 'unknown'}\ntimestamp: ${now}\ncontent_hash: ${crypto.createHash('sha256').update('').digest('hex')}\nprevious_hash: GENESIS\nparent_doc: ${crypto.randomUUID()}\n---\n\n# ${actionDoc}\nAuto-created placeholder for outcome logging.\n`;
          await writeDoc(actionDoc, placeholder, Array.isArray(args.tags) ? args.tags : [], true, author);
          existing = { content: placeholder, tags: Array.isArray(args.tags) ? args.tags : [] };
        }
        const appended = (existing.content || '') + `\n\n## Outcome - ${args.date || now}\n- Summary: ${args.action_summary}\n- Outcome: ${args.outcome}\n- Type: ${args.outcome_type}\n${args.context ? '- Context: ' + args.context : ''}\n`;
        await writeDoc(actionDoc, appended, existing.tags || [], true, author);
        return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Appended outcome to ' + actionDoc }] } });
      }

      if (name === 'brain_vault_write') {
        const vault = args.vault;
        const path = args.path;
        const allowedVaults = ['FOREST', 'ARBORETUM', 'UNDERSTORY', 'SEED_BANK', 'COMPOST', 'LIBRARY'];
        if (!allowedVaults.includes(vault)) {
          return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ERROR: invalid vault name. Allowed: ' + allowedVaults.join(', ') }], isError: true } });
        }
        const guardianHeader = req.headers['x-guardian-source'];
        if (!guardianHeader) {
          return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ERROR: X-Guardian-Source header required for vault writes' }], isError: true } });
        }
        const docPath = `vault/${vault}/${path}`.replace(/\.md$/, '');
        const author = req.headers['x-brain-author'] || 'guardian-sync';
        await writeDoc(docPath, args.content, args.tags || [vault.toLowerCase(), 'guardian-sync'], true, author);
        return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Saved ' + docPath }] } });
      }
    }

    res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  } catch (e) {
    const isNotFound = e instanceof DocNotFoundError || e.code === -32004 || (e.message && e.message.startsWith('Document not found'));
    const isSeqConflict = e instanceof SequenceAllocationError || e.code === -32005;
    const errorCode = isNotFound ? -32004 : (isSeqConflict ? -32005 : -32603);
    const errorData = isNotFound
      ? { path: e.docPath || (params && params.arguments && params.arguments.path), code: 'NOT_FOUND' }
      : (isSeqConflict ? { code: 'SEQUENCE_ALLOCATION_CONFLICT', retryable: true } : undefined);
    res.json({
      jsonrpc: '2.0',
      id,
      error: {
        code: errorCode,
        message: e.message,
        ...(errorData ? { data: errorData } : {})
      }
    });
  }
});

// Test injection helpers (used only by local unit tests; never touch live GCS)
function __setStorageForTests(mockStorage) {
  activeStorage = mockStorage || storage;
}

function __setDocCacheForTests(docsArray) {
  if (saveIndexTimer) {
    clearTimeout(saveIndexTimer);
    saveIndexTimer = null;
  }
  pendingWrites.clear();
  if (!docsArray) {
    docCache = null;
    cacheBuiltAt = 0;
    return;
  }
  const next = new Map();
  for (const doc of docsArray) {
    const entry = makeEntry(doc);
    next.set(entry.path, entry);
  }
  docCache = next;
  cacheBuiltAt = Date.now();
}

function __clearTimersForTests() {
  if (saveIndexTimer) {
    clearTimeout(saveIndexTimer);
    saveIndexTimer = null;
  }
}

if (require.main === module) {
  const PORT = process.env.PORT || 8080;
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Mycelial Brain v${SERVER_VERSION} ready (MCP ${PROTOCOL_VERSION})`);
    getDocIndex().catch(e => console.error('Warmup failed:', e.message));
  });
}

module.exports = {
  app,
  SERVER_VERSION,
  ALLOWED_NAMESPACES,
  BODHI_ARCHIVE_PREFIX,
  DEFAULT_READ_ALIASES,
  VALID_STATUSES,
  DEMOTED_STATUSES,
  SUPERSESSION_DEMOTION_MULTIPLIER,
  DocNotFoundError,
  SequenceAllocationError,
  normalizePrefix,
  validateWritePath,
  getReadAliasPaths,
  resolveReadCandidates,
  normalizeStatus,
  extractFrontmatterMeta,
  makeEntry,
  brain_allocate,
  writeDoc,
  readDoc,
  searchDocs,
  listDocs,
  brain_verify,
  __setStorageForTests,
  __setDocCacheForTests,
  __clearTimersForTests
};
