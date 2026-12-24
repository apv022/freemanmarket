#!/usr/bin/env node
// Makes public/towns.txt, the town list behind the area field. Only needed when the list should change.
//   In an empty folder: npm i all-the-cities@3.1.0 --ignore-scripts
//   node <this file> <that folder>
// The data is GeoNames (https://www.geonames.org), licensed CC BY 4.0. Keep the credit on the page that uses it.
// One town a line, biggest first: name|country and region|latitude x100|longitude x100
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const cities = createRequire(path.resolve(process.argv[2] || '.', 'x.js'))('all-the-cities');
const NEAR = new Set(['CA', 'US']); // small towns too, because this is where it's used first
const seen = new Set();
const rows = cities
  .filter((c) => c.population >= (NEAR.has(c.country) ? 5000 : 30000) && !c.name.includes('|'))
  .sort((a, b) => b.population - a.population || (a.name < b.name ? -1 : 1))
  .filter((c) => { const k = `${c.name}|${c.country}${NEAR.has(c.country) ? c.adminCode : ''}`; return !seen.has(k) && seen.add(k); })
  .map((c) => [c.name, c.country + (NEAR.has(c.country) ? c.adminCode : ''), Math.round(c.loc.coordinates[1] * 100), Math.round(c.loc.coordinates[0] * 100)].join('|'));
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'towns.txt');
fs.writeFileSync(out, `${rows.join('\n')}\n`);
console.log(`${rows.length} towns, ${fs.statSync(out).size} bytes`);
