import test from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { extractVehicle, parseStatus } from '../src/extract.mjs';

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
    // "Pickup" can be the vehicle, and a dash or "no longer" can start the item's own status: still sold.
    ['Ford F-150 Pickup - No longer available', 'sold'], ['Pickup unavailable', 'sold'], ['Crew Cab Pickup: Unavailable', 'sold'],
    ['Best price - no longer available', 'sold'], ['Best price not available', 'sold'], ['Clean Carfax - Unavailable', 'sold'],
    ['Vehicle details: Not available', 'sold'], ['No longer available for test drives or purchase', 'sold'],
    ['Not available for delivery or sale', 'sold'], ['Vehicle no longer available for test drive', 'sold'],
    ['Not available for pickup', null],
    // Both in one text: the item's own status decides.
    ['In stock. Delivery unavailable', 'available'], ['Available. Financing not available in all states', 'available'],
    ['Sold. Financing not available', 'sold'], ['Price unavailable. Vehicle no longer available', 'sold'],
    ['Price: $20,000 Status: Not available', 'sold'], ['Delivery available. Vehicle unavailable', 'sold'],
  ];
  for (const [input, want] of cases) assert.equal(parseStatus(input), want, `parseStatus(${JSON.stringify(input)})`);
});

test('a priced listing: only its own negation makes it sold (#37)', () => {
  const status = text => extractVehicle(load(`<h1>2021 Ford F-150</h1><div class="price">$30,000</div><div class="status">${text}</div>`), 'https://dealer.test/1').status;
  for (const text of ['Ford F-150 Pickup - No longer available', 'Pickup unavailable', 'Vehicle no longer available for test drive', 'Not available']) assert.equal(status(text), 'sold', text);
  for (const text of ['Available', 'Financing not available in all states', 'Not available for test drive']) assert.equal(status(text), 'available', text);
});
