/**
 * Local output handling for an export run: where the files go, and making sure
 * that what is on disk after a "Done." is exactly one complete run.
 *
 * WHY A RUN NEVER WRITES INTO AN OCCUPIED DIRECTORY
 * -------------------------------------------------
 * The bundle file names are fixed (`migration-bundle.json`,
 * `migration-bundle-002.json`, …, `keel-migration-bundle.zip`). Writing a second
 * run over a first one only replaces the names the second run happens to use, so
 * a small re-export over a large one leaves the large one's extra shards and its
 * zip behind. The directory then holds a fresh `migration-bundle.json` next to a
 * stale archive that disagrees with it, and nothing on disk says which is which.
 * Rather than guess what to delete, a run refuses a non-empty destination before
 * it writes anything, and the operator picks a fresh directory.
 *
 * HOW A RUN STAYS ALL-OR-NOTHING
 * ------------------------------
 * Files are written into a private staging directory created next to the
 * destination (same parent, so the same filesystem), the archive is re-read and
 * checked against the loose files, and only then is the staging directory renamed
 * into place. A rename onto a non-empty directory fails, so of two simultaneous
 * runs aimed at one destination exactly one wins and the other reports failure;
 * neither mixes files with the other. A run that fails part-way removes only its
 * own staging directory and leaves the destination untouched.
 *
 * Owner-private by default where the platform supports POSIX modes: the output
 * directory is 0700 and every file 0600. A bundle holds a company's risk
 * register, staff list and policy documents. On Windows the modes are ignored and
 * the directory inherits the parent's ACLs.
 */
import { createHash } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { ZipBuilder, crc32 } from './archive.js';
import { ARCHIVE_FILE_NAME, shardFileName, type MigrationBundle } from './bundle.js';

export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;
const STAGING_PREFIX = '.keel-migrate-staging-';

/** The destination cannot be used for this run. Nothing was written. */
export class OutputDirOccupied extends Error {
  constructor(
    readonly outDir: string,
    readonly reason: 'not-empty' | 'not-a-directory' | 'taken-by-another-run',
  ) {
    const abs = resolve(outDir);
    const why =
      reason === 'not-a-directory'
        ? `${abs} exists and is not a directory.`
        : reason === 'taken-by-another-run'
          ? `${abs} was filled by another process while this export was running.`
          : `${abs} already contains files.`;
    super(
      `${why}\n` +
        'keel-migrate writes each export to its own empty directory so the bundle files\n' +
        'in it always come from one run. Nothing was written or changed.\n' +
        `Choose a fresh output directory, for example:\n  --out ${suggestFreshDir(outDir)}`,
    );
    this.name = 'OutputDirOccupied';
  }
}

/** A sibling path that includes the current UTC time, e.g. ./out-20261215T045700Z. */
export function suggestFreshDir(outDir: string, now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const parent = dirname(outDir);
  const name = `${basename(resolve(outDir))}-${stamp}`;
  return parent === '.' ? `./${name}` : join(parent, name);
}

/**
 * Throw OutputDirOccupied when `outDir` cannot take a fresh run: it exists and is
 * a non-directory or a non-empty directory. Windows requires a missing directory.
 * Reads only; call it before any network or disk work so a refusal costs nothing.
 */
export function assertDestinationFree(outDir: string): void {
  let st;
  try {
    st = statSync(outDir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  if (!st.isDirectory()) throw new OutputDirOccupied(outDir, 'not-a-directory');
  if (readdirSync(outDir).length > 0) throw new OutputDirOccupied(outDir, 'not-empty');
  if (process.platform === 'win32') {
    throw new Error('Windows requires a new output directory. Choose a fresh path with --out.');
  }
}

export interface WrittenFile {
  name: string;
  /** Absolute path in the published output directory. */
  path: string;
  bytes: number;
  sha256: string;
  /** Inlined document count; null for the archive. */
  files: number | null;
}

export interface ExportResult {
  /** Absolute path of the published output directory. */
  outDir: string;
  bundles: WrittenFile[];
  archive: WrittenFile | null;
}

export interface WriteExportOptions {
  writeArchive: boolean;
  /** Archive timestamp; the CLI passes the bundle's exportedAt. */
  modifiedAt?: Date;
  /**
   * Test seam: replaces the low-level file write so a failure part-way through a
   * run can be simulated. Defaults to an exclusive-create, fsynced, 0600 write.
   */
  writeFile?: (path: string, data: Buffer) => void;
  /** Test seam: runs after staging and verification, just before publishing. */
  beforePublish?: (stagingDir: string) => void;
}

function writePrivateFile(path: string, data: Buffer): void {
  // 'wx': never follow or reuse an existing name, even inside our own staging dir.
  const fd = openSync(path, 'wx', FILE_MODE);
  try {
    let off = 0;
    while (off < data.length) off += writeSync(fd, data, off, data.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A staged run that has been written and verified but not yet published. */
export interface StagedExport {
  stagingDir: string;
  bundles: Omit<WrittenFile, 'path'>[];
  archive: Omit<WrittenFile, 'path'> | null;
}

/**
 * Write every shard (and the archive, if asked) into a new private staging
 * directory beside `outDir`, then verify the archive against the loose files. On
 * any error the staging directory is removed and the error rethrown.
 */
export function stageExport(
  outDir: string,
  shards: MigrationBundle[],
  opts: WriteExportOptions,
): StagedExport {
  const parent = dirname(resolve(outDir));
  mkdirSync(parent, { recursive: true });
  // mkdtemp creates the directory 0700 with a name no other run can share.
  const stagingDir = mkdtempSync(join(parent, STAGING_PREFIX));
  const write = opts.writeFile ?? writePrivateFile;
  try {
    // Deflate each shard as it is written so only the compressed copy is retained;
    // the JSON string is released before the next shard is serialized.
    const zip = opts.writeArchive ? new ZipBuilder(opts.modifiedAt ?? new Date()) : null;
    const bundles: StagedExport['bundles'] = [];
    for (let i = 0; i < shards.length; i++) {
      const name = shardFileName(i + 1);
      let data: Buffer;
      try {
        data = Buffer.from(JSON.stringify(shards[i], null, 2), 'utf8');
      } catch {
        throw new Error(
          'A shard was too large to write as a single JSON file (it exceeded the runtime string ' +
            'limit). Re-run with a smaller --max-bundle-mb.',
        );
      }
      write(join(stagingDir, name), data);
      if (zip) zip.add(name, data);
      bundles.push({ name, bytes: data.length, sha256: sha256(data), files: shards[i]!.counts.files });
    }

    let archive: StagedExport['archive'] = null;
    if (zip) {
      const bytes = zip.finish();
      write(join(stagingDir, ARCHIVE_FILE_NAME), bytes);
      archive = { name: ARCHIVE_FILE_NAME, bytes: bytes.length, sha256: sha256(bytes), files: null };
    }

    verifyStaged(stagingDir, bundles, archive);
    return { stagingDir, bundles, archive };
  } catch (e) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Re-read what was staged from disk: each loose file must hash to what was
 * written, and the archive must list exactly the loose files, in order, with
 * matching CRC-32 and identical bytes once inflated.
 */
function verifyStaged(
  stagingDir: string,
  bundles: StagedExport['bundles'],
  archive: StagedExport['archive'],
): void {
  const present = readdirSync(stagingDir).sort();
  const expected = [...bundles.map((b) => b.name), ...(archive ? [archive.name] : [])].sort();
  if (present.join('\n') !== expected.join('\n')) {
    throw new Error(`Output check failed: staged files [${present.join(', ')}] do not match the run.`);
  }
  for (const b of bundles) {
    const data = readFileSync(join(stagingDir, b.name));
    if (data.length !== b.bytes || sha256(data) !== b.sha256) {
      throw new Error(`Output check failed: ${b.name} on disk differs from what was written.`);
    }
  }
  if (!archive) return;
  const zipBytes = readFileSync(join(stagingDir, archive.name));
  if (sha256(zipBytes) !== archive.sha256) {
    throw new Error(`Output check failed: ${archive.name} on disk differs from what was written.`);
  }
  // Compare one inflated entry at a time against the verified loose-file digest.
  let index = 0;
  for (const e of readZipEntries(zipBytes)) {
    const expectedEntry = bundles[index++];
    if (!expectedEntry || expectedEntry.name !== e.name) {
      throw new Error(`Output check failed: unexpected archive entry ${e.name}.`);
    }
    if (sha256(e.data) !== expectedEntry.sha256) {
      throw new Error(`Output check failed: ${e.name} inside ${archive.name} differs from the loose file.`);
    }
  }
  if (index !== bundles.length) throw new Error('Output check failed: missing archive entries.');
}

/**
 * Move a verified staging directory into place as `outDir`. Fails with
 * OutputDirOccupied, leaving `outDir` untouched and removing the staging
 * directory, if `outDir` has become non-empty since the run started.
 */
export function publishStaged(
  outDir: string,
  staged: StagedExport,
  rename: typeof renameSync = renameSync,
): ExportResult {
  const target = resolve(outDir);
  try {
    // Never remove a caller-owned directory to emulate atomic replacement.
    rename(staged.stagingDir, target);
  } catch (error) {
    rmSync(staged.stagingDir, { recursive: true, force: true });
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') {
      throw new OutputDirOccupied(outDir, 'taken-by-another-run');
    }
    if (code === 'EPERM' && process.platform === 'win32') {
      let occupied = false;
      try {
        occupied = readdirSync(target).length > 0;
      } catch {
        // Preserve the original rename error when the destination cannot be read.
      }
      if (occupied) throw new OutputDirOccupied(outDir, 'taken-by-another-run');
    }
    throw error;
  }
  return {
    outDir: target,
    bundles: staged.bundles.map((b) => ({ ...b, path: join(target, b.name) })),
    archive: staged.archive ? { ...staged.archive, path: join(target, staged.archive.name) } : null,
  };
}

/** Stage, verify and publish one export run. All-or-nothing; see the file header. */
export function writeExport(
  outDir: string,
  shards: MigrationBundle[],
  opts: WriteExportOptions,
): ExportResult {
  assertDestinationFree(outDir);
  const staged = stageExport(outDir, shards, opts);
  if (opts.beforePublish) {
    try {
      opts.beforePublish(staged.stagingDir);
    } catch (e) {
      rmSync(staged.stagingDir, { recursive: true, force: true });
      throw e;
    }
  }
  return publishStaged(outDir, staged);
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Read a ZIP by its central directory, inflating each entry from its local
 * header and checking size and CRC-32. Throws on anything malformed. Reads only
 * the profile ZipBuilder writes (deflate, no ZIP64, no data descriptors).
 */
export function* readZipEntries(buf: Buffer): Generator<{ name: string; data: Buffer }> {
  const bad = (why: string): never => {
    throw new Error(`Output check failed: archive is malformed (${why}).`);
  };
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) bad('no end-of-central-directory record');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) bad('central header');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (method !== 8) bad(`${name} is not deflated`);
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) bad(`${name} local header`);
    const localNameLen = buf.readUInt16LE(local + 26);
    if (buf.toString('utf8', local + 30, local + 30 + localNameLen) !== name) bad(`${name} local name`);
    const start = local + 30 + localNameLen + buf.readUInt16LE(local + 28);
    if (start + csize > buf.length) bad(`${name} runs past the end of the archive`);
    let data: Buffer;
    try {
      data = inflateRawSync(buf.subarray(start, start + csize));
    } catch {
      return bad(`${name} does not inflate`);
    }
    if (data.length !== usize) bad(`${name} size`);
    if (crc32(data) !== crc) bad(`${name} CRC-32`);
    yield { name, data };
    p += 46 + nameLen + extraLen + commentLen;
  }
}
