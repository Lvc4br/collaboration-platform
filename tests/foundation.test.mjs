import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('package metadata identifies project and license', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.name, 'collaboration-platform');
  assert.equal(pkg.license, 'Apache-2.0');
  assert.ok(pkg.engines.node.includes('22'));
});

test('README marks project as pre-alpha', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /foundation \/ pre-alpha/i);
  assert.match(readme, /not production-ready/i);
});
