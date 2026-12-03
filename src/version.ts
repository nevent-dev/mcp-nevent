/**
 * Package version, read once at module load and cached for the process
 * lifetime. Single source for `serverInfo.version`, `/health`, the manifest and
 * the discovery documents, so the deployed container always reports the
 * version it was built from.
 *
 * @module version
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/** Semantic version string from `package.json`. */
export const PKG_VERSION: string = (() => {
  // src/version.ts and dist/version.js both sit one level below the package root.
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '../package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version: string };
  return pkg.version;
})();
