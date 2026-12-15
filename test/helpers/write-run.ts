/**
 * Child-process helper for the simultaneous-writer test in output.test.ts: one
 * synthetic export run, written with the real writeExport, to argv[2], tagged
 * with argv[3] so the test can tell which run's files ended up on disk.
 * Exit 0 on success, 3 when the destination was taken. No network.
 */
import { makeBundle, shardBundle } from '../../src/bundle.js';
import { OutputDirOccupied, writeExport } from '../../src/output.js';

const [outDir, tag] = process.argv.slice(2) as [string, string];
const files = Array.from({ length: 6 }, (_, i) => {
  const bytes = Buffer.alloc(8 * 1024, i + 1);
  return {
    externalId: `${tag}-f${i}`,
    kind: 'evidence' as const,
    refExternalId: null,
    name: `synthetic-${i}.bin`,
    contentType: 'application/octet-stream',
    sizeBytes: bytes.length,
    sha256: '0'.repeat(64),
    contentBase64: bytes.toString('base64'),
    description: null,
    collectedAt: null,
  };
});
const bundle = makeBundle(tag, '0.0.0-test', { vendors: [], risks: [], people: [], policies: [], files }, '2026-01-01T00:00:00.000Z');
try {
  writeExport(outDir, shardBundle(bundle, 24 * 1024), { writeArchive: true });
  process.exit(0);
} catch (e) {
  if (e instanceof OutputDirOccupied) process.exit(3);
  console.error(e);
  process.exit(1);
}
