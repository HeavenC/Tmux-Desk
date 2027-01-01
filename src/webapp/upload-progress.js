'use strict';

/* The arithmetic behind the upload tray, DOM-free so it can be tested: how fast
   bytes are moving right now, and what a whole batch adds up to. */

// Long enough to smooth over the lumps XHR progress arrives in (the browser
// reports what the socket buffer swallowed, not what the host received), short
// enough that a stalled connection visibly drops to 0.
const SPEED_WINDOW_MS = 3000;
// Below this there is no rate worth showing — one early event over a few ms
// reads as hundreds of MB/s, and a connection still ramping up as a crawl.
const SPEED_MIN_SPAN_MS = 600;

/**
 * Sliding-window transfer rate. `rate()` is measured up to *now*, not up to the
 * last event, so a stall decays instead of freezing on the last good number.
 */
function createSpeedMeter({ windowMs = SPEED_WINDOW_MS, minSpanMs = SPEED_MIN_SPAN_MS } = {}) {
  let total = 0;
  let samples = [];
  const prune = (now) => {
    // Keep one sample older than the window: it is the baseline the rest are
    // measured against.
    while (samples.length > 1 && samples[1].at <= now - windowMs) samples.shift();
  };
  return {
    /** Forget everything; there is no rate until the next start(). */
    reset() {
      total = 0;
      samples = [];
    },
    /** Start timing when bytes start moving. No-op if already running, so a
        meter shared by several files times them as one stretch. */
    start(now) {
      if (!samples.length) samples.push({ at: now, total });
    },
    add(bytes, now) {
      this.start(now);
      total += Math.max(0, bytes);
      samples.push({ at: now, total });
      prune(now);
    },
    /** Bytes per second, or null while there is too little to go on. */
    rate(now) {
      if (!samples.length) return null;
      prune(now);
      const span = now - samples[0].at;
      return span < minSpanMs ? null : ((total - samples[0].total) / span) * 1000;
    },
  };
}

/** Whole seconds left, or null when the rate can't support an estimate. */
function secondsLeft(remainingBytes, rate) {
  if (!Number.isFinite(rate) || rate <= 0 || remainingBytes <= 0) return null;
  return Math.ceil(remainingBytes / rate);
}

function fractionOf(loaded, total) {
  return total > 0 ? Math.min(1, loaded / total) : 0;
}

/**
 * Totals for one run of uploads. Canceled files leave the count altogether;
 * failed ones still count as dealt with, but their bytes are dropped from both
 * sides so the bar can reach the end.
 */
function summarizeUploads(transfers) {
  const summary = {
    count: 0, settled: 0, done: 0, failed: 0, active: 0, loaded: 0, total: 0,
  };
  for (const { status, loaded, total } of transfers) {
    if (status === 'canceled') continue;
    summary.count += 1;
    if (status === 'failed') {
      summary.failed += 1;
      summary.settled += 1;
      continue;
    }
    if (status === 'done') {
      summary.done += 1;
      summary.settled += 1;
    } else {
      summary.active += 1;
    }
    summary.loaded += loaded;
    summary.total += total;
  }
  summary.fraction = fractionOf(summary.loaded, summary.total);
  // 1-based position of the file being worked on, for "2/5".
  summary.position = Math.min(summary.count, summary.settled + 1);
  return summary;
}

module.exports = { createSpeedMeter, fractionOf, secondsLeft, summarizeUploads };
