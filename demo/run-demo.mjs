#!/usr/bin/env node
/**
 * node demo/run-demo.mjs           walk the acceptance criteria headlessly
 * node demo/run-demo.mjs --serve   keep a host up with the demo shop opened, and print the window URL
 */
import { execFile } from 'node:child_process';
import path from 'node:path';
import { recorded, ROOT, shopWithPullRequest, start, walkthrough } from './scenario.mjs';

if (process.argv.includes('--serve')) {
  const { host, tmp, stop } = await start();
  const shop = shopWithPullRequest(tmp);
  const { url, windowId } = host.windowUrl('test');
  const cli = (...a) => new Promise((resolve, reject) => execFile(process.execPath, [path.join(ROOT, 'agent', 'bin', 'lets-test.mjs'), ...a, '--window', windowId], { env: process.env }, (e, out) => (e ? reject(new Error(out)) : resolve(out))));
  await cli('open', path.join(ROOT, 'demo', 'maps', 'shop.map.json'), '--project', shop);
  await cli('experiment', path.join(ROOT, 'demo', 'maps', 'shop.experiment.json'));
  console.log(`${recorded('shop.map.json').title} demo\n  project: ${shop}\n  window:  ${url}\nCtrl+C to stop.`);
  process.on('SIGINT', () => { stop(); process.exit(0); });
} else {
  const { done } = await walkthrough({ log: console.log });
  console.log(`${done.length} of 15 acceptance criteria demonstrated.`);
}
