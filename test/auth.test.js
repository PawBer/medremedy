const assert = require('node:assert/strict');
const { after, before, test } = require('node:test');
const { call, register, startApp } = require('./helpers');

let app;

before(async () => {
  app = await startApp();
});

after(() => app?.close());

const medication = { drug_name: 'Example medication', serial_number: 'ABC123', expiration_date: '2099-12-31' };
const protectedEndpoints = [
  ['POST', '/donations/register', medication],
  ['GET', '/donations/available'],
  ['PUT', '/clinics/claim/1'],
  ['DELETE', '/donations/1'],
];

async function assertUnauthenticated(response, label) {
  assert.equal(response.status, 401, label);
  assert.equal(response.headers.get('www-authenticate'), 'Bearer', label);
  assert.deepEqual(await response.json(), { error: 'Authentication required.' }, label);
}

test('every protected endpoint answers 401 with a Bearer challenge without a valid token', async () => {
  for (const token of [undefined, 'unknown-token']) {
    for (const [method, path, body] of protectedEndpoints) {
      const response = await call(method, path, { token, body });
      await assertUnauthenticated(response, `${method} ${path} with ${token ?? 'no token'}`);
    }
  }
});

test('malformed Authorization headers are rejected', async () => {
  const headers = [
    'Basic clinic-one',
    'Token clinic-one',
    'Bearerclinic-one',
    'Bearer',
    'Bearer clinic-one extra',
    'Bearer  clinic-one',
    'Bearer\tclinic-one',
    'clinic-one',
  ];

  for (const header of headers) {
    const response = await call('GET', '/donations/available', { headers: { Authorization: header } });
    await assertUnauthenticated(response, JSON.stringify(header));
  }
});

test('the Bearer scheme is case-insensitive but the token is not', async () => {
  for (const header of ['bearer clinic-one', 'BEARER clinic-one', 'BeArEr clinic-one']) {
    const response = await call('GET', '/donations/available', { headers: { Authorization: header } });
    assert.equal(response.status, 200, header);
  }

  for (const token of ['CLINIC-ONE', 'Clinic-one', 'clinic-on', 'clinic-one0']) {
    const response = await call('GET', '/donations/available', { token });
    await assertUnauthenticated(response, token);
  }
});

test('tokens are accepted only in the Authorization header', async () => {
  const attempts = [
    ['GET', '/donations/available?token=clinic-one', { headers: {} }],
    ['GET', '/donations/available?access_token=clinic-one', { headers: {} }],
    ['GET', '/donations/available', { headers: { 'X-Api-Key': 'clinic-one' } }],
    ['GET', '/donations/available', { headers: { Cookie: 'token=clinic-one' } }],
    ['POST', '/donations/register', { body: { ...medication, token: 'donor-one' } }],
  ];

  for (const [method, path, options] of attempts) {
    await assertUnauthenticated(await call(method, path, options), `${method} ${path}`);
  }
});

test('authentication is checked before the request is validated', async () => {
  await assertUnauthenticated(await call('POST', '/donations/register', { body: {} }), 'register');
  await assertUnauthenticated(await call('PUT', '/clinics/claim/abc'), 'claim');
  await assertUnauthenticated(await call('DELETE', '/donations/abc'), 'delete');

  const forbidden = await call('POST', '/donations/register', { token: 'clinic-one', body: {} });
  assert.equal(forbidden.status, 403);
  assert.equal((await call('PUT', '/clinics/claim/abc', { token: 'donor-one' })).status, 403);
  assert.equal((await call('DELETE', '/donations/abc', { token: 'clinic-one' })).status, 403);
});

test('a valid token with the wrong role gets 403 without a Bearer challenge', async () => {
  const attempts = [
    ['donor-one', 'GET', '/donations/available'],
    ['admin-one', 'GET', '/donations/available'],
    ['clinic-one', 'POST', '/donations/register', medication],
    ['admin-one', 'POST', '/donations/register', medication],
    ['donor-one', 'PUT', '/clinics/claim/1'],
    ['admin-one', 'PUT', '/clinics/claim/1'],
    ['clinic-one', 'DELETE', '/donations/1'],
  ];

  for (const [token, method, path, body] of attempts) {
    const response = await call(method, path, { token, body });
    const label = `${token} ${method} ${path}`;
    assert.equal(response.status, 403, label);
    assert.equal(response.headers.get('www-authenticate'), null, label);
    assert.deepEqual(await response.json(), { error: 'Insufficient permissions.' }, label);
  }
});

test('each configured token authenticates as its own account', async () => {
  const first = await (await register('donor-one')).json();
  const second = await (await register('donor-two')).json();
  assert.equal(first.donor_id, 1);
  assert.equal(second.donor_id, 2);
});
