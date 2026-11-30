import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const OMIT_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.vercel', '.turbo', '.vite']);
const ROOM_CODE = /(?<![A-Za-z0-9])[A-Z0-9]{3}-[A-Z0-9]{3}-[A-Z0-9]{3}(?![A-Za-z0-9])/gi;
const SOURCE = /\.(?:[cm]?[jt]sx?|mdx?|jsonc?|ya?ml|toml|sql|txt|html?|css|sh|ps1|py|xml|svg|example|env|conf|ini|properties|lock|webmanifest|vercelignore)$/i;
const NON_ROOM_LITERALS = new Map([
  ['api/delete-room-blobs.ts', new Set([['500', 'MSG', 'CAP'].join('-')])],
  ['packages/upstash-client/test/hostClaim.test.ts', new Set([['NOT', 'THE', 'KEY'].join('-')])],
]);
const CONFIG = /^(?:LICENSE|Dockerfile|Makefile|\.gitignore|\.npmrc|\.editorconfig|\.nvmrc)$/;

// Reserved documentation examples and existing synthetic fixtures. Never add a
// production room code here. Reuse ABC-DEF-GHJ for new examples.
const EXAMPLES = new Set([
  'AAA-111-222',
  'AAA-111-BBB',
  'AAA-AAA-AAA',
  'AAA-BBB-CCC',
  'AB1-DEF-GHJ',
  'ABC-DEF-123',
  'ABC-DEF-GH0',
  'ABC-DEF-GHI',
  'ABC-DEF-GHJ',
  'ABC-DEF-GHK',
  'ABC-DEF-GHM',
  'ABC-DEF-GHN',
  'ABC-DEF-GHP',
  'ABC-DEF-GHQ',
  'ABC-DEF-GHR',
  'ACR-TUW-XYZ',
  'ARC-HVW-234',
  'AUT-MEM-BER',
  'BBB-111-222',
  'BBB-333-444',
  'BBB-BBB-BBB',
  'CHP-555-666',
  'CHT-111-AAA',
  'CHT-MTG-ABC',
  'DKX-JNK-567',
  'END-HST-234',
  'EXP-333-444',
  'GEM-111-222',
  'LES-TST-001',
  'MIS-SIN-GXY',
  'MOD-ROO-M01',
  'NEW-222-BBB',
  'OFF-CSE-234',
  'OLD-111-AAA',
  'PGS-ATM-CLM',
  'PGS-ATM-HOF',
  'PGS-AUT-MEM',
  'PGS-PTY-234',
  'PGS-TSK-LES',
  'PGS-TST-234',
  'QRS-TUV-WXY',
  'QWE-RTY-234',
  'RVW-111-222',
  'SEQ-HBT-001',
  'SEQ-ROO-M01',
  'TDA-111-222',
  'TST-CDE-FGH',
  'XXX-XXX-XXX',
  'XYZ-123-ABC',
  'ZZZ-ZZZ-ZZY',
  'ZZZ-ZZZ-ZZZ',
]);

function scanDirectory(path: string, violations: string[]): void {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory() && !OMIT_DIRS.has(entry.name)) {
      scanDirectory(child, violations);
    } else if (entry.isFile() && (SOURCE.test(entry.name) || CONFIG.test(entry.name))) {
      const relativePath = relative(ROOT, child).replaceAll('\\', '/');
      const nonRoom = NON_ROOM_LITERALS.get(relativePath);
      readFileSync(child, 'utf8').split(/\r?\n/).forEach((line, index) => {
        if (Array.from(line.matchAll(ROOM_CODE)).some(match => !EXAMPLES.has(match[0].toUpperCase()) && !nonRoom?.has(match[0].toUpperCase()))) {
          violations.push(`${relativePath}:${index + 1}`);
        }
      });
    }
  }
}

it('keeps room-code literals in source and docs to reserved examples', () => {
  const violations: string[] = [];
  scanDirectory(ROOT, violations);
  expect(violations.sort(), 'Replace these room-like literals with a reserved example').toEqual([]);
});
