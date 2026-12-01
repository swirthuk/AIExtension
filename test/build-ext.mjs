/* Build a temporary copy of the extension for browser tests. */
import fs from 'node:fs/promises';
import path from 'node:path';

export const ROOT = path.resolve('.');
export const EXT_DIR = path.join(ROOT, 'test', '.ext');

export async function buildTempExtension() {
  await fs.rm(EXT_DIR, { recursive: true, force: true });
  await fs.mkdir(EXT_DIR, { recursive: true });
  const entries = await fs.readdir(ROOT, { withFileTypes: true });
  for (const entry of entries) {
    if (['test', 'tools', 'docs', '.git', '.gitignore', 'README.md'].includes(entry.name)) continue;
    await fs.cp(path.join(ROOT, entry.name), path.join(EXT_DIR, entry.name), { recursive: true });
  }
  const manifestPath = path.join(EXT_DIR, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  // Test-only stand-in for the activeTab grant a toolbar click would provide.
  manifest.host_permissions = [...new Set([...(manifest.host_permissions || []), 'http://127.0.0.1/*'])];
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  return EXT_DIR;
}
