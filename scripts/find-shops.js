import { spawnSync } from 'node:child_process';

// Runs the four search steps one after another: node scripts/find-shops.js <country> [city]
const [country = 'greece', city] = process.argv.slice(2);

const STEPS = [
  ['1 of 4: searching Google', ['scripts/discover-country.js', country, ...(city ? [city] : [])]],
  ['2 of 4: finding emails', ['scripts/enrich.js']],
  ['3 of 4: rating shops', ['scripts/run-score.js']],
  ['4 of 4: checking emails', ['scripts/run-validate.js']],
];

for (const [title, args] of STEPS) {
  console.log(`\n=== Step ${title} ===`);
  const { status } = spawnSync('node', args, { stdio: 'inherit' });
  if (status !== 0) {
    console.log(`\nStopped at step ${title}.`);
    process.exit(1);
  }
}
console.log('\nAll four steps finished.');
