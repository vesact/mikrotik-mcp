#!/usr/bin/env node
/**
 * Measure which RouterOS menus the read tools cover, on a real device.
 *
 *   npm run build && npm run coverage:menus -- [--json out.json]
 *
 * Device from TEST_DEVICE_1_HOST/_USER/_PASS/_PORT/_SCHEME (as the
 * integration tests). Read-only: it only calls /console/inspect, which lists
 * the menu tree, never a command.
 *
 * A menu is readable when it has a `print` command. It is covered when a
 * get_* section maps to it; reachable when get_menu can read it.
 */

import { writeFileSync } from 'node:fs';
import { SECTIONS } from '../dist/tools/read.js';

const host = process.env.TEST_DEVICE_1_HOST;
if (!host) {
  process.stderr.write('Set TEST_DEVICE_1_HOST (and _USER, _PASS, _PORT, _SCHEME).\n');
  process.exit(2);
}
const scheme = process.env.TEST_DEVICE_1_SCHEME ?? 'http';
const port = process.env.TEST_DEVICE_1_PORT ?? (scheme === 'https' ? '443' : '80');
const auth = Buffer.from(
  `${process.env.TEST_DEVICE_1_USER ?? 'admin'}:${process.env.TEST_DEVICE_1_PASS ?? ''}`,
).toString('base64');
const jsonOut = process.argv.includes('--json')
  ? process.argv[process.argv.indexOf('--json') + 1]
  : undefined;

/** Children of a menu node; the first entry RouterOS returns is the node itself. */
async function children(path) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${scheme}://${host}:${port}/rest/console/inspect`, {
        method: 'POST',
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ request: 'child', path: path.join(',') }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return (await res.json()).slice(1);
    } catch (err) {
      if (attempt === 3) throw new Error(`inspect ${path.join('/') || '/'}: ${err}`);
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
}

/** Walk the menu tree breadth-first, two requests at a time (small routers drop bursts). */
async function crawl() {
  const menus = new Map();
  let frontier = [[]];
  while (frontier.length) {
    const next = [];
    for (let i = 0; i < frontier.length; i += 2) {
      const batch = frontier.slice(i, i + 2);
      const results = await Promise.all(batch.map(children));
      batch.forEach((path, j) => {
        const kids = results[j];
        if (path.length) {
          menus.set(
            `/${path.join('/')}`,
            kids.filter((k) => k['node-type'] === 'cmd').map((k) => k.name),
          );
        }
        for (const k of kids) {
          if (k['node-type'] === 'dir' || k['node-type'] === 'path') next.push([...path, k.name]);
        }
      });
    }
    frontier = next;
  }
  return menus;
}

const menus = await crawl();
const readable = [...menus].filter(([, cmds]) => cmds.includes('print')).map(([p]) => p).sort();
const covered = new Set(['/log']);
for (const sections of Object.values(SECTIONS)) {
  for (const s of Object.values(sections)) covered.add(s.path);
}
const curated = readable.filter((p) => covered.has(p));
const missing = readable.filter((p) => !covered.has(p));
const notOnDevice = [...covered].filter((p) => !menus.has(p)).sort();

const pct = (n, d) => `${Math.round((100 * n) / d)}%`;
const lines = [
  '# RouterOS menu coverage',
  '',
  `Device ${host}: ${readable.length} readable menus.`,
  '',
  `- Curated sections (get_* tools): ${curated.length} (${pct(curated.length, readable.length)})`,
  `- Readable through get_menu: ${readable.length} (100%)`,
  `- Sections absent on this device: ${notOnDevice.join(', ') || 'none'}`,
  '',
  '## Menus without a curated section, by area',
  '',
];
const byArea = Object.groupBy(missing, (p) => p.split('/').slice(1, 3).join('/'));
for (const [area, paths] of Object.entries(byArea).sort((a, b) => b[1].length - a[1].length)) {
  lines.push(`- **/${area}** (${paths.length}): ${paths.map((p) => p.slice(area.length + 1) || '.').join(', ')}`);
}
process.stdout.write(`${lines.join('\n')}\n`);
if (jsonOut) {
  writeFileSync(jsonOut, JSON.stringify({ readable, curated, missing, notOnDevice }, null, 1));
}
