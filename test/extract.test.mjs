import test from 'node:test';
import assert from 'node:assert/strict';
import { parseStatus } from '../src/extract.mjs';

test('parseStatus: schema.org values, plain text, negations and unknowns', () => {
  const cases = [
    ['InStock', 'available'],
    ['https://schema.org/InStock', 'available'],
    ['http://schema.org/InStock', 'available'],
    ['In stock', 'available'],
    ['OutOfStock', 'sold'],
    ['https://schema.org/OutOfStock', 'sold'],
    ['SoldOut', 'sold'],
    ['https://schema.org/SoldOut', 'sold'],
    ['Discontinued', 'sold'],
    ['PreOrder', 'available'],
    ['https://schema.org/OnlineOnly', 'available'],
    ['https://schema.org/LimitedAvailability', 'available'],
    ['Currently unavailable', 'sold'],
    ['Unavailable', 'sold'],
    ['Not available', 'sold'],
    ['No longer available', 'sold'],
    ['Sold', 'sold'],
    ['foo', null],
    ['', null],
    [null, null],
    [undefined, null],
  ];
  for (const [input, want] of cases) assert.equal(parseStatus(input), want, `parseStatus(${JSON.stringify(input)})`);
});

test('parseStatus: more wordings for a vehicle that is gone (#37)', () => {
  for (const text of ['Not currently available', 'Not in stock', 'No longer in stock', 'Not currently in stock', 'Not for sale', 'No longer for sale', 'Sale pending', 'Off the market', 'Out  of\n stock', 'Not\u00a0available', 'StatusNot available', 'AvailabilityNo longer available']) assert.equal(parseStatus(text), 'sold', text);
  for (const text of ['Available', 'Vehicle available', 'Still available', 'In stock', 'For sale', 'Status: Available', 'In  stock']) assert.equal(parseStatus(text), 'available', text);
});
