// Part of the build: records which tag or branch, and which commit, dist/ was built from.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

function git(...args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return ''; // no git, or not a checkout
  }
}

const version = {
  // A tag on this exact commit wins over the branch name.
  ref: git('describe', '--tags', '--exact-match') || git('branch', '--show-current'),
  commit: git('rev-parse', '--short', 'HEAD'),
};
writeFileSync(new URL('../dist/version.json', import.meta.url), JSON.stringify(version));
console.log(`version: ${[version.ref, version.commit].filter(Boolean).join(' ') || 'unknown'}`);
