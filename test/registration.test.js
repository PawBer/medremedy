const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { call, register, request, startApp } = require('./helpers');

let app;

before(async () => {
  app = await startApp();
});

after(() => app?.close());

async function availableDonations() {
  const response = await request('GET', '/donations/available', 'clinic-one');
  assert.equal(response.status, 200);
  return response.json();
}

async function assertRejected(response, error, label) {
  assert.equal(response.status, 400, label);
  assert.match(response.headers.get('content-type'), /application\/json/, label);
  assert.deepEqual(await response.json(), { error }, label);
}

test('registration requires nonblank string drug_name and serial_number', async () => {
  const error = 'drug_name and serial_number are required.';
  const invalidValues = [undefined, null, '', '   ', '\t\n', 42, true, ['Aspirin'], { name: 'Aspirin' }];
  const before = await availableDonations();

  for (const field of ['drug_name', 'serial_number']) {
    for (const value of invalidValues) {
      const response = await register('donor-one', undefined, { [field]: value });
      await assertRejected(response, error, `${field}: ${JSON.stringify(value)}`);
    }
  }

  assert.deepEqual(await availableDonations(), before);
});

test('registration rejects malformed and impossible expiration dates', async () => {
  const format = 'expiration_date must use YYYY-MM-DD format.';
  const valid = 'expiration_date must be a valid date.';
  const cases = [
    [undefined, format],
    [null, format],
    [20991231, format],
    [['2099-12-31'], format],
    ['', format],
    ['2099-1-1', format],
    ['31-12-2099', format],
    ['2099/12/31', format],
    ['20991231', format],
    [' 2099-12-31', format],
    ['2099-12-31 ', format],
    ['2099-12-31T00:00:00Z', format],
    ['2099-13-01', valid],
    ['2099-00-10', valid],
    ['2099-12-32', valid],
    ['2099-12-00', valid],
    ['2099-02-30', valid],
    ['2099-02-29', valid],
    ['2099-04-31', valid],
  ];
  const before = await availableDonations();

  for (const [value, error] of cases) {
    // Passing the value through `fields` keeps `undefined` from falling back to the default date.
    const response = await register('donor-one', undefined, { expiration_date: value });
    await assertRejected(response, error, `expiration_date: ${JSON.stringify(value)}`);
  }

  assert.deepEqual(await availableDonations(), before);
});

test('registration accepts a leap day', async () => {
  const response = await register('donor-one', '2096-02-29');
  assert.equal(response.status, 201);
  assert.equal((await response.json()).expiration_date, '2096-02-29');
});

test('registration trims drug_name and serial_number before storing them', async () => {
  const response = await register('donor-one', undefined, {
    drug_name: '  Aspirin 100 mg \t',
    serial_number: '\n SN-001  ',
  });
  assert.equal(response.status, 201);
  const donation = await response.json();
  assert.equal(donation.drug_name, 'Aspirin 100 mg');
  assert.equal(donation.serial_number, 'SN-001');

  const listed = (await availableDonations()).find(item => item.id === donation.id);
  assert.deepEqual(listed, donation);
});

test('registration without a usable JSON object is rejected', async () => {
  const error = 'drug_name and serial_number are required.';
  const before = await availableDonations();
  const requests = {
    'no body': call('POST', '/donations/register', { token: 'donor-one' }),
    'plain text body': call('POST', '/donations/register', {
      token: 'donor-one',
      headers: { 'Content-Type': 'text/plain' },
      body: 'drug_name=Aspirin&serial_number=SN-1&expiration_date=2099-12-31',
    }),
    'form body': call('POST', '/donations/register', {
      token: 'donor-one',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'drug_name=Aspirin&serial_number=SN-1&expiration_date=2099-12-31',
    }),
    'empty object': call('POST', '/donations/register', { token: 'donor-one', body: {} }),
    'JSON array': call('POST', '/donations/register', { token: 'donor-one', body: [] }),
  };

  for (const [label, pending] of Object.entries(requests)) {
    await assertRejected(await pending, error, label);
  }

  assert.deepEqual(await availableDonations(), before);
});

test('registration accepts the largest 32-bit quantity', async () => {
  const response = await register('donor-one', undefined, { quantity: 2147483647 });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).quantity, 2147483647);
});

test('registration ignores server-controlled fields sent by the donor', async () => {
  const response = await register('donor-one', undefined, {
    id: 999999,
    donor_id: 2,
    sealed: false,
    status: 'claimed',
    claim: { clinic_id: 2 },
    extra: 'ignored',
  });
  assert.equal(response.status, 201);
  const donation = await response.json();

  assert.notEqual(donation.id, 999999);
  assert.deepEqual(donation, {
    id: donation.id,
    donor_id: 1,
    drug_name: 'Example medication',
    serial_number: 'ABC123',
    expiration_date: '2099-12-31',
    quantity: 1,
    sealed: true,
    status: 'available',
  });

  // The donation really is available, so a clinic can see and claim it.
  assert.deepEqual((await availableDonations()).find(item => item.id === donation.id), donation);
  assert.equal((await request('PUT', `/clinics/claim/${donation.id}`, 'clinic-one')).status, 200);
});
