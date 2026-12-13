import test from 'node:test';
import assert from 'node:assert/strict';
import { locationMatches } from '../locations.mjs';

test('location matching retains explicit country and region conflicts', () => {
  assert.equal(locationMatches('Berlin, DE','Berlin, Connecticut, US'), false);
  assert.equal(locationMatches('Berlin, Germany','Berlin, US'), false);
  assert.equal(locationMatches('Berlin, Connecticut, US','Berlin, New Hampshire, US'), false);
  assert.equal(locationMatches('Berlin, Connecticut, US','Berlin, US'), false);
});

test('country aliases match without changing city or seniority-independent location identity', () => {
  assert.equal(locationMatches('Berlin, Germany','Berlin, DE'), true);
  assert.equal(locationMatches('Berlin, Deutschland','Berlin, Berlin, DE'), true);
  assert.equal(locationMatches('Berlin','Berlin, DE'), true);
  assert.equal(locationMatches('Remote Germany','Remote Germany'), true);
  assert.equal(locationMatches('Berlin, DE','Munich, DE'), false);
  assert.equal(locationMatches('Berlin, US','Berlin, CA, US'), true);
  assert.equal(locationMatches('Berlin, CA','Berlin, CA, US'), false);
});
