#!/usr/bin/env node
// @ts-check
/**
 * @file Build declarations when the dev toolchain is present.
 * @version 0.26.0
 *
 * @description
 * `prepare` runs on a git/file install. A production-only install has no
 * `typescript`, and a hard `tsc` would fail the whole install; that install
 * still gets the tarball's `dist/types` when it comes from the registry. Exit 0
 * when the toolchain is absent; otherwise build exactly what `build:types` does.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
/** @type {string} */
let tsc;
try {
    // The package exports map blocks `typescript/bin/tsc`; the compiler entry
    // next to the resolved main module is the stable path.
    tsc = join(dirname(require.resolve('typescript')), 'tsc.js');
} catch {
    process.exit(0);
}
if (!existsSync(tsc)) process.exit(0);
const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], { stdio: 'inherit' });
process.exit(result.status ?? 1);
