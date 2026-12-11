#!/usr/bin/env node
// Checks that the Node.js major version of the container image (Dockerfile) is still supported upstream.
//   fails   when it reaches its end of life within WARN_DAYS (or already has)
//   warns   when a newer LTS line is available
// Data: the official release schedule of the Node.js project. Used by .github/workflows/security.yml.
import { readFileSync } from 'node:fs';

const WARN_DAYS = 120;
const SCHEDULE_URL = 'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json';

const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
const majors = [...new Set([...dockerfile.matchAll(/^FROM\s+(?:--platform=\S+\s+)?node:(\d+)/gm)].map((m) => Number(m[1])))];
if (majors.length !== 1) {
  console.error(`::error::Expected exactly one Node.js major version in the Dockerfile, found: ${majors.join(', ') || 'none'}`);
  process.exit(1);
}
const major = majors[0];

const res = await fetch(SCHEDULE_URL, { signal: AbortSignal.timeout(20_000) });
if (!res.ok) throw new Error(`Could not load the Node.js release schedule (${res.status})`);
const schedule = await res.json();

const today = new Date().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d) + n * 86_400_000).toISOString().slice(0, 10);
const line = schedule[`v${major}`];
if (!line) {
  console.error(`::error::Node.js ${major} is not in the release schedule.`);
  process.exit(1);
}

// LTS lines that are released as LTS today, newest first
const ltsLines = Object.entries(schedule)
  .filter(([, l]) => l.lts && l.lts <= today && l.end > today)
  .map(([v]) => Number(v.slice(1)))
  .sort((a, b) => b - a);

console.log(`Container image: Node.js ${major} – LTS since ${line.lts ?? 'never'}, maintenance from ${line.maintenance ?? '?'}, end of life ${line.end}`);
console.log(`Current LTS lines: ${ltsLines.join(', ')}`);

if (!line.lts) {
  console.error(`::error::Node.js ${major} is not an LTS line. Use one of: ${ltsLines.join(', ')}.`);
  process.exit(1);
}
if (line.end <= addDays(today, WARN_DAYS)) {
  console.error(`::error::Node.js ${major} reaches its end of life on ${line.end} (no more security fixes). Switch the Dockerfile to Node.js ${ltsLines[0]}.`);
  process.exit(1);
}
if (ltsLines[0] > major) {
  console.log(`::warning::Node.js ${ltsLines[0]} is the newest LTS line; the image still uses ${major} (supported until ${line.end}).`);
}
console.log('OK');
