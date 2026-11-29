import { access, readFile } from 'node:fs/promises';

const required = [
  'README.md',
  'package.json',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'docs/architecture/overview.md',
  'docs/roadmap/README.md',
];

for (const file of required) {
  await access(new URL(`../${file}`, import.meta.url));
}

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
if (pkg.license !== 'Apache-2.0') throw new Error('Expected Apache-2.0 license');

console.log(`Foundation validation passed (${required.length} required files).`);
