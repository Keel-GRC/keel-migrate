/**
 * Export destination handling (issue #22). Everything here uses synthetic
 * bundles written to fresh temp directories; nothing contacts a source.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ARCHIVE_FILE_NAME, makeBundle, shardBundle, shardFileName, type BundleFile, type MigrationBundle } from '../src/bundle.js';
import {
  OutputDirOccupied,
  assertDestinationFree,
  publishStaged,
  readZipEntries,
  stageExport,
  suggestFreshDir,
  writeExport,
} from '../src/output.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const POSIX = process.platform !== 'win32';

function scratch(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'keel-migrate-out-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function synthFile(i: number, kb: number): BundleFile {
  const bytes = Buffer.alloc(kb * 1024, i % 251);
  return {
    externalId: `synthetic-${i}`,
    kind: 'evidence',
    refExternalId: null,
    name: `synthetic-${i}.bin`,
    contentType: 'application/octet-stream',
    sizeBytes: bytes.length,
    sha256: '0'.repeat(64),
    contentBase64: bytes.toString('base64'),
    description: null,
    collectedAt: null,
  };
}

/** A synthetic export: `fileCount` documents of `kb` KB, sharded at `capKb`. */
function synthShards(fileCount: number, kb: number, capKb: number, source = 'synthetic'): MigrationBundle[] {
  const bundle = makeBundle(
    source,
    '0.0.0-test',
    {
      vendors: [{ externalId: 'v1', name: 'Synthetic Vendor' } as never],
      risks: [],
      people: [],
      policies: [],
      files: Array.from({ length: fileCount }, (_, i) => synthFile(i, kb)),
    },
    '2026-01-01T00:00:00.000Z',
  );
  return shardBundle(bundle, capKb * 1024);
}

const ls = (dir: string) => readdirSync(dir).sort();
const stagingLeftIn = (parent: string) => readdirSync(parent).filter((n) => n.startsWith('.keel-migrate-staging-'));

/* ------------------------------------------------------------------ *
 * Regression: a multi-part export with an archive, then a single-part
 * export without one, aimed at the same directory.
 *
 * Before #22 the second run wrote migration-bundle.json over the first
 * run's and left migration-bundle-002.json, -003.json and the zip behind,
 * so the directory mixed two runs and the archive no longer matched the
 * loose files. The second run must now be refused with nothing changed.
 * ------------------------------------------------------------------ */
test('a single-part re-export into a multi-part export directory is refused and changes nothing', (t) => {
  const parent = scratch(t);
  const out = join(parent, 'out');

  const multi = synthShards(6, 8, 24);
  assert.ok(multi.length >= 3, 'fixture really is multi-part');
  const first = writeExport(out, multi, { writeArchive: true });
  const expectedFirst = [...multi.map((_, i) => shardFileName(i + 1)), ARCHIVE_FILE_NAME].sort();
  assert.deepEqual(ls(out), expectedFirst);
  const before = new Map(ls(out).map((n) => [n, readFileSync(join(out, n))]));

  const single = synthShards(1, 1, 1024);
  assert.equal(single.length, 1);
  assert.throws(() => writeExport(out, single, { writeArchive: false }), (e: unknown) => {
    assert.ok(e instanceof OutputDirOccupied);
    assert.equal(e.reason, 'not-empty');
    assert.match(e.message, /already contains files/);
    assert.match(e.message, /Nothing was written or changed/);
    assert.match(e.message, /--out /);
    return true;
  });

  // Every file of the first run is byte-identical; nothing new appeared.
  assert.deepEqual(ls(out), expectedFirst);
  for (const [n, data] of before) assert.ok(readFileSync(join(out, n)).equals(data), `${n} unchanged`);
  assert.deepEqual(stagingLeftIn(parent), []);

  // The same single-part export into a fresh directory is unambiguous: one
  // file, no archive, and the reported path is where it is.
  const fresh = join(parent, 'out-2');
  const second = writeExport(fresh, single, { writeArchive: false });
  assert.deepEqual(ls(fresh), ['migration-bundle.json']);
  assert.equal(second.archive, null);
  assert.equal(second.outDir, fresh);
  assert.equal(second.bundles[0]!.path, join(fresh, 'migration-bundle.json'));
  assert.equal(first.archive!.path, join(out, ARCHIVE_FILE_NAME));
});

test('an unrelated sentinel file makes the destination occupied and is preserved', (t) => {
  const parent = scratch(t);
  const out = join(parent, 'out');
  mkdirSync(out);
  writeFileSync(join(out, 'notes.txt'), 'do not touch');
  writeFileSync(join(parent, 'sibling.txt'), 'also do not touch');

  assert.throws(() => writeExport(out, synthShards(1, 1, 1024), { writeArchive: true }), OutputDirOccupied);
  assert.deepEqual(ls(out), ['notes.txt']);
  assert.equal(readFileSync(join(out, 'notes.txt'), 'utf8'), 'do not touch');
  assert.equal(readFileSync(join(parent, 'sibling.txt'), 'utf8'), 'also do not touch');
  assert.deepEqual(ls(parent), ['out', 'sibling.txt']);
});

test('a hidden file alone still counts as occupied', (t) => {
  const out = join(scratch(t), 'out');
  mkdirSync(out);
  writeFileSync(join(out, '.DS_Store'), '');
  assert.throws(() => assertDestinationFree(out), OutputDirOccupied);
});

test('a destination path that is a file is refused and left alone', (t) => {
  const out = join(scratch(t), 'out');
  writeFileSync(out, 'a file');
  assert.throws(() => writeExport(out, synthShards(1, 1, 1024), { writeArchive: false }), (e: unknown) => {
    assert.ok(e instanceof OutputDirOccupied);
    assert.equal(e.reason, 'not-a-directory');
    return true;
  });
  assert.equal(readFileSync(out, 'utf8'), 'a file');
});

test('a missing or empty destination is accepted; missing parents are created', (t) => {
  const parent = scratch(t);
  const nested = join(parent, 'a', 'b', 'out');
  writeExport(nested, synthShards(1, 1, 1024), { writeArchive: false });
  assert.deepEqual(ls(nested), ['migration-bundle.json']);

  const empty = join(parent, 'empty');
  mkdirSync(empty);
  if (!POSIX) {
    assert.throws(() => writeExport(empty, synthShards(1, 1, 1024), { writeArchive: true }), /Windows requires/);
    assert.deepEqual(ls(empty), []);
    return;
  }
  writeExport(empty, synthShards(1, 1, 1024), { writeArchive: true });
  assert.deepEqual(ls(empty), [ARCHIVE_FILE_NAME, 'migration-bundle.json']);
  assert.deepEqual(stagingLeftIn(parent), []);
});

test('the refusal suggests a fresh sibling directory that is actually free', (t) => {
  const parent = scratch(t);
  const out = join(parent, 'out');
  const s = suggestFreshDir(out, new Date('2026-12-15T04:57:00.123Z'));
  assert.equal(s, join(parent, 'out-20261215T045700Z'));
  assert.equal(suggestFreshDir('./keel-migrate-out', new Date('2026-12-15T04:57:00.000Z')), './keel-migrate-out-20261215T045700Z');
  assert.doesNotThrow(() => assertDestinationFree(s));
});

/* ------------------------------------------------------------------ *
 * Failed / interrupted writes and retry
 * ------------------------------------------------------------------ */
test('a write that fails part-way leaves no output directory, no staging and no success', (t) => {
  const parent = scratch(t);
  const out = join(parent, 'out');
  writeFileSync(join(parent, 'sentinel'), 'keep');
  const shards = synthShards(6, 8, 24);

  let calls = 0;
  const failingWrite = (path: string, data: Buffer) => {
    if (++calls === 2) throw Object.assign(new Error('ENOSPC: no space left on device (simulated)'), { code: 'ENOSPC' });
    writeFileSync(path, data);
  };
  assert.throws(
    () => writeExport(out, shards, { writeArchive: true, writeFile: failingWrite }),
    /ENOSPC/,
  );
  assert.equal(existsSync(out), false, 'no partial output directory');
  assert.deepEqual(stagingLeftIn(parent), [], 'staging cleaned up');
  assert.deepEqual(ls(parent), ['sentinel']);

  // Retry with a healthy disk succeeds into the same destination.
  const res = writeExport(out, shards, { writeArchive: true });
  assert.equal(res.bundles.length, shards.length);
  assert.deepEqual(ls(out), [...shards.map((_, i) => shardFileName(i + 1)), ARCHIVE_FILE_NAME].sort());
});

test('a failure while writing the archive also leaves nothing behind', (t) => {
  const parent = scratch(t);
  const out = join(parent, 'out');
  const failArchive = (path: string, data: Buffer) => {
    if (path.endsWith(ARCHIVE_FILE_NAME)) throw new Error('simulated archive write failure');
    writeFileSync(path, data);
  };
  assert.throws(() => writeExport(out, synthShards(6, 8, 24), { writeArchive: true, writeFile: failArchive }), /simulated/);
  assert.equal(existsSync(out), false);
  assert.deepEqual(ls(parent), []);
});

test('a truncated (torn) write is caught by verification before publishing', (t) => {
  const parent = scratch(t);
  const out = join(parent, 'out');
  const torn = (path: string, data: Buffer) =>
    writeFileSync(path, path.endsWith(ARCHIVE_FILE_NAME) ? data.subarray(0, data.length - 10) : data);
  assert.throws(() => writeExport(out, synthShards(6, 8, 24), { writeArchive: true, writeFile: torn }), /Output check failed/);
  assert.equal(existsSync(out), false);
  assert.deepEqual(ls(parent), []);

  const tornJson = (path: string, data: Buffer) =>
    writeFileSync(path, path.endsWith('-002.json') ? data.subarray(0, 100) : data);
  assert.throws(() => writeExport(out, synthShards(6, 8, 24), { writeArchive: true, writeFile: tornJson }), /Output check failed/);
  assert.equal(existsSync(out), false);
});

test('a stray file appearing in staging is caught by verification', (t) => {
  const parent = scratch(t);
  const out = join(parent, 'out');
  const sneaky = (path: string, data: Buffer) => {
    writeFileSync(path, data);
    writeFileSync(join(path, '..', 'stray.json'), '{}');
  };
  assert.throws(() => writeExport(out, synthShards(1, 1, 1024), { writeArchive: false, writeFile: sneaky }), /do not match the run/);
  assert.equal(existsSync(out), false);
});

test('an interruption after staging but before publishing leaves the destination untouched', (t) => {
  const parent = scratch(t);
  const out = join(parent, 'out');
  assert.throws(
    () =>
      writeExport(out, synthShards(6, 8, 24), {
        writeArchive: true,
        beforePublish: () => {
          throw new Error('interrupted (simulated)');
        },
      }),
    /interrupted/,
  );
  assert.equal(existsSync(out), false);
  assert.deepEqual(stagingLeftIn(parent), []);
});

/* ------------------------------------------------------------------ *
 * Simultaneous writers
 * ------------------------------------------------------------------ */
test('two runs staged at once: the first to publish wins, the second is refused and its files discarded', (t) => {
  const parent = scratch(t);
  const out = join(parent, 'out');
  const a = synthShards(6, 8, 24, 'run-a');
  const b = synthShards(1, 1, 1024, 'run-b');

  // Both pass the up-front check (the directory does not exist yet) and stage.
  assertDestinationFree(out);
  const stagedA = stageExport(out, a, { writeArchive: true });
  const stagedB = stageExport(out, b, { writeArchive: false });

  publishStaged(out, stagedA);
  assert.throws(() => publishStaged(out, stagedB), (e: unknown) => {
    assert.ok(e instanceof OutputDirOccupied);
    assert.equal(e.reason, 'taken-by-another-run');
    return true;
  });

  // Only run A is on disk, complete, and run B left no staging behind.
  assert.deepEqual(ls(out), [...a.map((_, i) => shardFileName(i + 1)), ARCHIVE_FILE_NAME].sort());
  for (const n of ls(out).filter((n) => n.endsWith('.json'))) {
    assert.equal(JSON.parse(readFileSync(join(out, n), 'utf8')).source, 'run-a');
  }
  assert.deepEqual(stagingLeftIn(parent), []);
});

test('two concurrent processes writing to one destination: exactly one succeeds, never a mix', async (t) => {
  const parent = scratch(t);
  const out = join(parent, 'out');
  const helper = join(ROOT, 'test', 'helpers', 'write-run.ts');
  const run = (tag: string) =>
    new Promise<number>((res) => {
      execFile(process.execPath, ['--import', 'tsx', helper, out, tag], { cwd: ROOT }, (err) =>
        res(err ? ((err as { code?: number }).code ?? 1) : 0),
      );
    });

  const codes = await Promise.all([run('run-a'), run('run-b'), run('run-c')]);
  assert.equal(codes.filter((c) => c === 0).length, 1, `exactly one winner, got exit codes ${codes}`);
  assert.ok(codes.every((c) => c === 0 || c === 3), `losers report an occupied destination, got ${codes}`);

  const sources = new Set(
    ls(out)
      .filter((n) => n.endsWith('.json'))
      .map((n) => JSON.parse(readFileSync(join(out, n), 'utf8')).source),
  );
  assert.equal(sources.size, 1, 'all bundle files come from the same run');
  const zipNames = [...readZipEntries(readFileSync(join(out, ARCHIVE_FILE_NAME)))].map((e) => e.name);
  assert.deepEqual([...zipNames].sort(), ls(out).filter((n) => n.endsWith('.json')));
  assert.deepEqual(stagingLeftIn(parent), []);
});

/* ------------------------------------------------------------------ *
 * Permissions, integrity and importer compatibility
 * ------------------------------------------------------------------ */
test('output is owner-private where POSIX modes are supported', { skip: !POSIX && 'no POSIX modes' }, (t) => {
  const parent = scratch(t);
  const out = join(parent, 'out');
  writeExport(out, synthShards(6, 8, 24), { writeArchive: true });
  assert.equal(statSync(out).mode & 0o777, 0o700);
  for (const n of ls(out)) assert.equal(statSync(join(out, n)).mode & 0o777, 0o600, `${n} is 0600`);

  // A pre-created empty directory is replaced by the private one.
  const pre = join(parent, 'pre');
  mkdirSync(pre, { mode: 0o755 });
  writeExport(pre, synthShards(1, 1, 1024), { writeArchive: false });
  assert.equal(statSync(pre).mode & 0o777, 0o700);
});

test('published files are the same bytes and shape importers already read', (t) => {
  const out = join(scratch(t), 'out');
  const shards = synthShards(6, 8, 24);
  const res = writeExport(out, shards, { writeArchive: true, modifiedAt: new Date('2026-01-01T00:00:00Z') });

  // Loose JSON: unchanged names, 2-space JSON of each shard, bundleVersion 1,
  // shard positions intact.
  shards.forEach((s, i) => {
    const raw = readFileSync(join(out, shardFileName(i + 1)), 'utf8');
    assert.equal(raw, JSON.stringify(s, null, 2));
    const parsed = JSON.parse(raw) as MigrationBundle;
    assert.equal(parsed.bundleVersion, 1);
    assert.equal(parsed.shardIndex, i + 1);
    assert.equal(parsed.shardCount, shards.length);
  });

  // Archive: lists exactly the loose files, in shard order, byte-identical.
  const entries = [...readZipEntries(readFileSync(res.archive!.path))];
  assert.deepEqual(entries.map((e) => e.name), shards.map((_, i) => shardFileName(i + 1)));
  for (const e of entries) assert.ok(e.data.equals(readFileSync(join(out, e.name))));
});

test('the published archive passes an external unzip integrity check', (t) => {
  const out = join(scratch(t), 'out');
  const res = writeExport(out, synthShards(6, 8, 24), { writeArchive: true });
  try {
    execFileSync('unzip', ['-t', res.archive!.path], { stdio: 'pipe' });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('unzip not installed');
    throw e;
  }
});

test('the archive reader rejects a corrupted archive', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keel-migrate-zip-'));
  try {
    const res = writeExport(join(dir, 'out'), synthShards(6, 8, 24), { writeArchive: true });
    const bytes = readFileSync(res.archive!.path);
    const nameEnd = 30 + 'migration-bundle.json'.length;
    const corrupt = Buffer.from(bytes);
    corrupt[nameEnd + 20]! ^= 0xff; // a byte inside the first entry's compressed data
    assert.throws(() => [...readZipEntries(corrupt)], /malformed/);
    const renamed = Buffer.from(bytes);
    renamed[35]! ^= 0x01; // a byte of the first entry's local file name
    assert.throws(() => [...readZipEntries(renamed)], /malformed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ *
 * CLI: the refusal happens before credentials, network or writes.
 * No credentials are set, so if the check were missing the CLI would stop
 * at "Set these environment variables first" — it never reaches a source.
 * ------------------------------------------------------------------ */
test('CLI refuses an occupied --out before anything else, with guidance and exit 1', (t) => {
  const out = join(scratch(t), 'out');
  mkdirSync(out);
  writeFileSync(join(out, 'sentinel.txt'), 'keep');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(VANTA|DRATA|ONETRUST|ONELEET|HYPERPROOF|SECUREFRAME)_/.test(k)) delete env[k];

  let stderr = '';
  let status = 0;
  try {
    execFileSync(process.execPath, ['--import', 'tsx', join(ROOT, 'src', 'cli.ts'), 'export', '--source', 'vanta', '--out', out], {
      cwd: ROOT,
      env,
      stdio: 'pipe',
    });
  } catch (e) {
    const err = e as { status: number; stderr: Buffer };
    status = err.status;
    stderr = err.stderr.toString();
  }
  assert.equal(status, 1);
  assert.match(stderr, /already contains files/);
  assert.match(stderr, /Choose a fresh output directory/);
  assert.doesNotMatch(stderr, /environment variables/);
  assert.deepEqual(ls(out), ['sentinel.txt']);
  assert.equal(readFileSync(join(out, 'sentinel.txt'), 'utf8'), 'keep');
});

test('failed rename preserves an existing empty destination and the original error', (t) => {
  const parent = scratch(t);
  const out = join(parent, 'existing');
  mkdirSync(out);
  const ino = statSync(out).ino;
  const staged = stageExport(out, synthShards(1, 1, 8), { writeArchive: false });
  const denied = Object.assign(new Error('rename denied'), { code: 'EPERM' });
  let attempts = 0;
  assert.throws(() => publishStaged(out, staged, () => {
    attempts++;
    throw denied;
  }), (error) => error === denied);
  assert.equal(attempts, 1);
  assert.equal(statSync(out).ino, ino);
  assert.deepEqual(ls(out), []);
  assert.deepEqual(stagingLeftIn(parent), []);
});

test('many shards verify with and without a ZIP', (t) => {
  const parent = scratch(t);
  const shards = synthShards(80, 8, 12);
  assert.equal(shards.length, 80);
  for (const writeArchive of [true, false]) {
    const result = writeExport(join(parent, String(writeArchive)), shards, { writeArchive });
    assert.equal(result.bundles.length, shards.length);
    assert.equal(Boolean(result.archive), writeArchive);
  }
});
