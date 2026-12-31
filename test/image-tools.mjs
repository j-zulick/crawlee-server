// Checks a built image: it holds no package manager. The server never runs one, and npm brings packages of its own
// (tar, promzard) whose security advisories would then count for this image.
// It also loads the page reader, which needs the vendor/ folder: a folder forgotten in the Dockerfile stops here, not on the server.
// Needs Docker, so it is no part of `npm test`: node test/image-tools.mjs <image>
import { spawnSync } from 'node:child_process';

const image = process.argv[2];
if (!image) { console.error('usage: node test/image-tools.mjs <image>'); process.exit(2); }
const look = `set -e
cd /app && node -e "import('cheerio').then(c => { if (c.load('<p>a<b>c')('p > b').text() !== 'c') process.exit(1) })"
for c in npm npx corepack yarn yarnpkg pnpm pnpx; do command -v "$c" || true; done
find / -xdev \\( -path /proc -o -path /sys \\) -prune -o \\( -path '*/node_modules/npm' -o -path '*/node_modules/corepack' \\
  -o -path '*/node_modules/yarn' -o -path '*/node_modules/pnpm' -o -path '/opt/yarn*' \\) -prune -print
find / -xdev \\( -path /proc -o -path /sys \\) -prune -o -path '*/bin/*' \\( -name npm -o -name npx -o -name corepack -o -name 'yarn*' -o -name 'pnp[mx]' \\) -print
find / -xdev \\( -path /proc -o -path /sys \\) -prune -o -name package.json -type f -exec grep -lE '^(  |\t)?"name": *"(npm|corepack|yarn|pnpm|tar|promzard)"' {} \\;
echo "looked with node $(node -v)"`;
// As root, so that no folder is skipped because it can't be read.
const r = spawnSync('docker', ['run', '--rm', '--network', 'none', '--user', '0', '--entrypoint', 'sh', image, '-c', look], { encoding: 'utf8' });
const lines = (r.stdout ?? '').trim().split('\n');
const end = lines.pop();
if (r.status !== 0 || !/^looked with node v\d+/.test(end)) {
  console.error(`FAIL: could not look into ${image}: ${(r.stderr || r.error?.message || end).trim()}`); process.exit(1);
}
if (lines.length) { console.error(`FAIL: ${image} holds a package manager or one of npm's packages:\n  ${lines.join('\n  ')}`); process.exit(1); }
console.log(`PASS: no package manager in ${image} (${end})`);
