import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fetchInputs } from './catalog-sync.mjs';
import { checkCatalog } from './catalog-sync/guards.mjs';
import { pinMedia } from './catalog-sync/media.mjs';
import { pointerFor, writePointer, writeSnapshot } from './catalog-sync/snapshot.mjs';
import { accept } from '../storefront/catalog-import/import.mjs';
import { readPointer, repoRoot, snapshotsRoot } from '../storefront/products/snapshot-acceptance.mjs';

const args = process.argv.slice(2);
const mode = args.find(arg => arg.startsWith('--mode='))?.slice(7);
if (!['preview', 'production'].includes(mode)) throw new Error('Specify --mode=preview or --mode=production');
if (args.some(arg => /^--(?:input|media)-manifest=/.test(arg))) throw new Error('This command builds from the live catalog');
const id = `local-live-${randomUUID()}`;
const candidateDir = join(repoRoot, 'storefront/catalog-import/candidates', id);
const work = await mkdtemp(join(tmpdir(), 'lady-elka-build-'));
try {
  const inputs = await fetchInputs();
  const feeds = Object.fromEntries(Object.entries(inputs).map(([name, input]) => [name, input.text]));
  const guards = checkCatalog({ next: feeds });
  if (!guards.passed) throw new Error(guards.blocked.join('\n'));

  // Catalog uploads get new URLs. Reuse verified bytes for URLs in the fresh export.
  const media = await pinMedia(feeds, { refreshRemote: false });
  if (media.failures.length) throw new Error(media.failures.map(({ rawURL, error }) => `${rawURL}: ${error}`).join('\n'));
  await accept(inputs, { output: candidateDir });
  const routeFile = join(dirname(readPointer().manifestPath), 'auto-routes.json');
  const autoRoutes = await readFile(routeFile, 'utf8').then(JSON.parse).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const snapshot = await writeSnapshot({
    id, candidateDir, media, autoRoutes,
    acceptance: { kind: 'auto', guards, checkedAt: new Date().toISOString() },
  });
  const pointer = join(work, 'active.json');
  await writePointer(pointer, pointerFor(snapshot));
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['storefront/build.mjs', ...args], {
      cwd: repoRoot,
      env: { ...process.env, LE_CATALOG_ACTIVE_POINTER: pointer },
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Storefront build failed (${signal || code})`));
    });
  });
} finally {
  await Promise.all([work, candidateDir, join(snapshotsRoot, id)].map(path => rm(path, { recursive: true, force: true })));
}
