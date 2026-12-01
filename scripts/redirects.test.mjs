// Run with: node --test scripts/redirects.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import redirects from '../redirects.js';

const source = 'well-lit-paths/foundations/workload-autoscaling';
const target = 'operations/autoscaling';
const entries = redirects.flatMap(({ from, to }) =>
  [from].flat().map((path) => ({ from: path, to })),
);

test('old autoscaling URLs redirect within the latest and dev docs', () => {
  for (const prefix of ['/docs', '/docs/dev']) {
    assert.deepEqual(
      entries.filter(({ from }) => from === `${prefix}/${source}`),
      [{ from: `${prefix}/${source}`, to: `${prefix}/${target}` }],
    );
  }
});

test('archived autoscaling pages are not redirected', () => {
  assert.ok(!entries.some(({ from }) =>
    /^\/docs\/\d[^/]*\//.test(from) && from.endsWith(`/${source}`),
  ));
});
