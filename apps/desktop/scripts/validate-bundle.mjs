// pnpm validate-bundle <dir>: re-checks a Master Board export bundle (SPEC §J).
// zod-validates manifest.json with the shared schema (bundled on the fly), then checks
// every listed file's size and sha256, and that no unlisted payload file exists.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = process.argv[2];
if (!dir) {
  console.error('usage: pnpm validate-bundle <bundle-dir>');
  process.exit(2);
}
const bundleDir = path.resolve(dir);
const manifestPath = path.join(bundleDir, 'manifest.json');
if (!existsSync(manifestPath)) {
  console.error(`INVALID: ${manifestPath} not found`);
  process.exit(1);
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'openclicky-validate-'));
const out = path.join(tmp, 'schemas.mjs');
const res = await build({
  entryPoints: [path.join(root, 'src/shared/schemas.ts')],
  bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'error',
});
writeFileSync(out, res.outputFiles[0].text);
const { ExportManifestSchema } = await import(pathToFileURL(out).href);
rmSync(tmp, { recursive: true, force: true });

const errors = [];
const parsed = ExportManifestSchema.safeParse(JSON.parse(readFileSync(manifestPath, 'utf8')));
if (!parsed.success) errors.push(`manifest schema: ${parsed.error.message}`);
const files = parsed.success ? parsed.data.files : [];
for (const f of files) {
  const p = path.join(bundleDir, f.path);
  if (!existsSync(p)) { errors.push(`missing ${f.path}`); continue; }
  const buf = readFileSync(p);
  if (buf.length !== f.bytes) errors.push(`${f.path}: ${buf.length} bytes, manifest says ${f.bytes}`);
  const h = createHash('sha256').update(buf).digest('hex');
  if (h !== f.sha256) errors.push(`${f.path}: sha256 mismatch`);
}
const listed = new Set(files.map((f) => f.path));
const walk = (d, rel = '') => readdirSync(d).flatMap((n) => {
  const r = rel ? `${rel}/${n}` : n;
  return statSync(path.join(d, n)).isDirectory() ? walk(path.join(d, n), r) : [r];
});
for (const r of walk(bundleDir)) {
  if (r !== 'manifest.json' && r !== 'sync-request.json' && !listed.has(r)) errors.push(`unlisted file ${r}`);
}

if (errors.length) {
  console.error(`INVALID: ${bundleDir}\n- ${errors.join('\n- ')}`);
  process.exit(1);
}
console.log(`VALID: ${bundleDir} (${files.length} files)`);
