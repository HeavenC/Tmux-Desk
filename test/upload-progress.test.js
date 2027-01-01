const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const { join } = require('node:path');
const test = require('node:test');

const {
  createSpeedMeter, fractionOf, secondsLeft, summarizeUploads,
} = require('../src/webapp/upload-progress');

const MB = 1024 * 1024;

test('speed is a sliding average, and stays blank until there is enough to measure', () => {
  const meter = createSpeedMeter();
  assert.equal(meter.rate(0), null);
  meter.start(1000);
  meter.add(MB, 1020);
  assert.equal(meter.rate(1020), null, '20ms of data is not a rate');
  for (let at = 1100; at <= 3000; at += 100) meter.add(MB / 10, at);
  assert.ok(Math.abs(meter.rate(3000) - (MB + 2 * MB) / 2) < 1);
});

test('speed follows a change of pace instead of averaging the whole upload', () => {
  const meter = createSpeedMeter();
  meter.start(0);
  for (let at = 100; at <= 10000; at += 100) meter.add(MB, at); // 10 MB/s
  for (let at = 10100; at <= 14000; at += 100) meter.add(MB / 10, at); // 1 MB/s
  assert.ok(Math.abs(meter.rate(14000) - MB) < MB * 0.05, `got ${meter.rate(14000) / MB} MB/s`);
});

test('a stalled upload decays to zero without any further progress events', () => {
  const meter = createSpeedMeter();
  meter.start(0);
  for (let at = 100; at <= 2000; at += 100) meter.add(MB / 10, at);
  const moving = meter.rate(2000);
  const slowing = meter.rate(4000);
  assert.ok(slowing < moving && slowing > 0);
  assert.equal(meter.rate(6000), 0);
});

test('starting a new run forgets the previous one', () => {
  const meter = createSpeedMeter();
  meter.start(0);
  meter.add(100 * MB, 1000);
  meter.start(1500);
  assert.ok(meter.rate(2000) > 0, 'a second file joining does not restart the clock');
  meter.reset();
  assert.equal(meter.rate(60000), null);
  meter.start(60000);
  meter.add(MB, 61000);
  assert.equal(meter.rate(61000), MB);
});

test('time left needs a live rate', () => {
  assert.equal(secondsLeft(10 * MB, MB), 10);
  assert.equal(secondsLeft(1, MB), 1);
  assert.equal(secondsLeft(MB, 0), null);
  assert.equal(secondsLeft(MB, null), null);
  assert.equal(secondsLeft(0, MB), null);
});

test('batch totals skip canceled files and let the bar finish despite a failure', () => {
  const summary = summarizeUploads([
    { status: 'done', loaded: 100, total: 100 },
    { status: 'failed', loaded: 30, total: 400 },
    { status: 'canceled', loaded: 10, total: 999 },
    { status: 'running', loaded: 50, total: 200 },
    { status: 'queued', loaded: 0, total: 100 },
  ]);
  assert.deepEqual(summary, {
    count: 4, settled: 2, done: 1, failed: 1, active: 2, loaded: 150, total: 400, fraction: 0.375, position: 3,
  });
  const finished = summarizeUploads([
    { status: 'done', loaded: 100, total: 100 },
    { status: 'failed', loaded: 30, total: 400 },
  ]);
  assert.equal(finished.fraction, 1);
  assert.equal(finished.position, 2);
  assert.equal(summarizeUploads([]).fraction, 0);
  assert.equal(fractionOf(0, 0), 0);
});

test('every upload string exists in both languages', async () => {
  const { MESSAGES } = require('../src/webapp/i18n');
  const app = await readFile(join(__dirname, '..', 'src', 'webapp', 'app.js'), 'utf8');
  const keys = [...app.matchAll(/\bt\('((?:uploads|files|toast)\.[\w]+)'/g)].map((match) => match[1]);
  assert.ok(keys.some((key) => key.startsWith('uploads.')));
  for (const key of new Set(keys)) {
    assert.ok(MESSAGES.zh[key], `zh is missing ${key}`);
    assert.ok(MESSAGES.en[key], `en is missing ${key}`);
  }
});
