#!/usr/bin/env node
/**
 * One-shot: add the outbox panels `verify-observability.mjs` found missing.
 *
 * The event outbox is the seam every domain event in the system passes through,
 * and its delivery counters were charted nowhere — money's not at all, payments'
 * only for backlog. Delivery is the half that tells you events are *moving*;
 * backlog tells you they are piling up, which is the same fact arriving later
 * and angrier.
 *
 * Written as a script rather than hand-edited JSON so the two dashboards get
 * identical panels from one definition, and so the grid arithmetic is done once.
 * Idempotent: running it twice replaces its own panels rather than duplicating
 * them.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DASH = join(ROOT, 'infra', 'docker-compose', 'grafana', 'dashboards');

/** Panels are identified by title so a re-run replaces rather than appends. */
const ROW_TITLE = 'Event outbox';

function outboxPanels(prefix, startId, y) {
  const m = (suffix) => `finfusion_${prefix}${suffix}`;
  return [
    {
      id: startId,
      type: 'row',
      title: ROW_TITLE,
      gridPos: { h: 1, w: 24, x: 0, y },
      collapsed: false,
      panels: [],
    },
    {
      id: startId + 1,
      type: 'timeseries',
      title: 'Events delivered per second',
      description:
        'The transactional outbox drains here. Every domain event in this service is written in the same transaction as the state change and relayed afterwards, so this line is the whole event system moving.\n\nA flat zero while the service is busy means the relay loop has stopped — which produces no errors at all, just events that never arrive.',
      gridPos: { h: 7, w: 8, x: 0, y: y + 1 },
      targets: [
        { expr: `sum by (topic) (rate(${m('outbox_delivered_total')}[5m]))`, legendFormat: '{{topic}}', refId: 'A' },
      ],
      fieldConfig: { defaults: { unit: 'reqps', decimals: 3, color: { mode: 'thresholds' } } },
    },
    {
      id: startId + 2,
      type: 'timeseries',
      title: 'Delivery failures per second',
      description:
        'Failures are retried, so a transient bump is the system working. A sustained rate with a flat delivered line is a sink that is down and a backlog that has not grown large enough to notice yet.',
      gridPos: { h: 7, w: 8, x: 8, y: y + 1 },
      targets: [
        { expr: `sum by (topic) (rate(${m('outbox_delivery_failures_total')}[5m]))`, legendFormat: '{{topic}}', refId: 'A' },
      ],
      fieldConfig: {
        defaults: {
          unit: 'reqps',
          decimals: 3,
          thresholds: {
            mode: 'absolute',
            steps: [
              { color: 'green', value: null },
              { color: 'yellow', value: 0.01 },
            ],
          },
        },
      },
    },
    {
      id: startId + 3,
      type: 'timeseries',
      title: 'Outbox backlog',
      description:
        'Undelivered events, and ones that exhausted their retries. Pending should return to zero between relay passes; any dead-lettered row is an event that will never arrive and needs a person, which is why the threshold is 1.',
      gridPos: { h: 7, w: 8, x: 16, y: y + 1 },
      targets: [
        { expr: m('outbox_pending'), legendFormat: 'pending', refId: 'A' },
        { expr: m('outbox_dead_lettered'), legendFormat: 'dead-lettered', refId: 'B' },
      ],
      fieldConfig: {
        defaults: {
          unit: 'short',
          decimals: 0,
          thresholds: {
            mode: 'absolute',
            steps: [
              { color: 'green', value: null },
              { color: 'red', value: 1 },
            ],
          },
        },
      },
    },
  ];
}

/** Non-ASCII as \uXXXX, matching the house style of the existing dashboards. */
function write(file, doc) {
  const json = JSON.stringify(doc, null, 2).replace(/[-￿]/g, (c) =>
    '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  writeFileSync(file, json + '\n');
}

/*
 * `cards.json` was added in P5.10, when the card relay finally had outbox
 * metrics to chart.
 *
 * It had none for the whole of M05, and that is not a cosmetic gap: the relay
 * spent the entire phase posting every card event to a route that does not
 * exist, retrying, and saying nothing. `delivery_failures` labelled by topic
 * would have been *every card topic at once* from the first deploy — the shape
 * that names the cause — and `pending` would have climbed in a straight line.
 * Instead it was found by a live walk written three chunks later.
 *
 * Two of the three relays in this platform had these panels. The third is the
 * one where the bug lived. That is not a coincidence worth leaving in place.
 */
for (const [name, prefix] of [
  ['money-core.json', ''],
  ['payments.json', 'payments_'],
  ['cards.json', 'card_'],
]) {
  const file = join(DASH, name);
  const doc = JSON.parse(readFileSync(file, 'utf8'));

  // Drop a previous run's panels, and any panel already charting the same
  // series, so payments' existing hand-written backlog panel does not survive
  // alongside the one this adds.
  const outboxSeries = new RegExp(`finfusion_${prefix}outbox_`);
  doc.panels = doc.panels.filter((p) => {
    if (p.type === 'row' && p.title === ROW_TITLE) return false;
    const exprs = (p.targets ?? []).map((t) => t.expr ?? '').join(' ');
    return !outboxSeries.test(exprs);
  });

  const bottom = Math.max(0, ...doc.panels.map((p) => p.gridPos.y + p.gridPos.h));
  const nextId = Math.max(0, ...doc.panels.map((p) => p.id)) + 1;
  doc.panels.push(...outboxPanels(prefix, nextId, bottom));

  write(file, doc);
  console.log(`${name}: outbox row at y=${bottom}, ids ${nextId}-${nextId + 3}`);
}
