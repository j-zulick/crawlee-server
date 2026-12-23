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

test('parseStatus: a negation about something else is not read as sold (#37)', () => {
  const cases = [
    // Clear statuses keep their reading.
    ['Status: Available', 'available'], ['Vehicle available', 'available'], ['Still available', 'available'],
    ['This vehicle is available', 'available'], ['Currently unavailable', 'sold'], ['No longer available', 'sold'],
    ['Status: Unavailable', 'sold'], ['Vehicle not available', 'sold'], ['This vehicle is no longer available', 'sold'],
    ['Not available at this time', 'sold'], ['Not available for sale', 'sold'], ['Not currently available', 'sold'],
    ['Financing available', 'available'],
    // The negation is about something else.
    ['Financing not available in all states', null], ['Not available for test drive', null], ['Price unavailable', null],
    ['Price: unavailable', null], ['Photos currently unavailable', null], ['Not available for delivery', null],
    ['Price\n  not available', null],
    // Both in one text: the item's own status decides.
    ['In stock. Delivery unavailable', 'available'], ['Available. Financing not available in all states', 'available'],
    ['Sold. Financing not available', 'sold'], ['Price unavailable. Vehicle no longer available', 'sold'],
    ['Price: $20,000 Status: Not available', 'sold'], ['Delivery available. Vehicle unavailable', 'sold'],
  ];
  for (const [input, want] of cases) assert.equal(parseStatus(input), want, `parseStatus(${JSON.stringify(input)})`);
});
