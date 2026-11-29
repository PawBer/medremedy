const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const usersModule = require.resolve('../src/config/users');

const donor = { id: 1, role: 'donor', token: 'donor-token', name: 'Donor', email: 'donor@example.com' };
const clinic = {
  id: 1, role: 'clinic', token: 'clinic-token', name: 'Clinic', email: 'clinic@example.com',
  address: '1 Example Street', is_verified: true,
};
const admin = { id: 'admin-1', role: 'admin', token: 'admin-token' };

// Loads src/config/users.js in a fresh process, the way the server does at startup.
function load(configuration) {
  const env = { ...process.env };
  delete env.MEDREMEDY_USERS;
  if (configuration !== undefined) {
    env.MEDREMEDY_USERS = typeof configuration === 'string' ? configuration : JSON.stringify(configuration);
  }
  return spawnSync(process.execPath, ['-e', 'require(process.argv[1])', usersModule], {
    env,
    encoding: 'utf8',
  });
}

function assertRejected(configuration, pattern, label) {
  const result = load(configuration);
  assert.equal(result.status, 1, `${label}: expected startup to fail\n${result.stderr}`);
  assert.match(result.stderr, pattern, label);
}

function assertAccepted(configuration, label) {
  const result = load(configuration);
  assert.equal(result.status, 0, `${label}: expected startup to succeed\n${result.stderr}`);
}

test('the configuration must be valid JSON containing an array', () => {
  assertRejected('not json', /SyntaxError/, 'invalid JSON');
  assertRejected('[{"role":', /SyntaxError/, 'truncated JSON');
  for (const value of ['{}', '"text"', 'null', '1', 'true']) {
    assertRejected(value, /must be a JSON array/, value);
  }
});

test('every entry needs a known role and a valid bearer token', () => {
  const pattern = /role and valid bearer token/;
  const cases = {
    'null entry': [null],
    'numeric entry': [42],
    'array entry': [[]],
    'missing role': [{ ...donor, role: undefined }],
    'unknown role': [{ ...donor, role: 'nurse' }],
    'role with different case': [{ ...donor, role: 'Donor' }],
    'missing token': [{ ...donor, token: undefined }],
    'numeric token': [{ ...donor, token: 12345 }],
    'empty token': [{ ...donor, token: '' }],
    'token with a space': [{ ...donor, token: 'bad token' }],
    'token with a quote': [{ ...donor, token: 'bad"token' }],
    'token with an exclamation mark': [{ ...donor, token: 'tok!en' }],
    'token with a non-ASCII letter': [{ ...donor, token: 'tokén' }],
    'token with padding in the middle': [{ ...donor, token: 'to=ken' }],
    'token of only padding': [{ ...donor, token: '===' }],
  };

  for (const [label, configuration] of Object.entries(cases)) {
    assertRejected(configuration, pattern, label);
  }
});

test('tokens must be unique across all accounts', () => {
  const pattern = /unique tokens/;
  const sharedToken = 'shared-token';
  assertRejected([donor, { ...donor, id: 2, email: 'other@example.com' }], pattern, 'two donors');
  assertRejected([donor, { ...clinic, token: donor.token }], pattern, 'donor and clinic');
  assertRejected([clinic, { ...admin, token: clinic.token }], pattern, 'clinic and admin');
  assertRejected([{ ...donor, token: sharedToken }, { ...admin, token: sharedToken }], pattern, 'donor and admin');
});

test('donors and clinics need a positive 32-bit integer id, a name and an email', () => {
  const pattern = /positive integer id, name and email/;
  const cases = {
    'string id': { id: '1' },
    'missing id': { id: undefined },
    'zero id': { id: 0 },
    'negative id': { id: -1 },
    'fractional id': { id: 1.5 },
    'id above 32 bits': { id: 2147483648 },
    'missing name': { name: undefined },
    'empty name': { name: '' },
    'blank name': { name: '   ' },
    'numeric name': { name: 5 },
    'missing email': { email: undefined },
    'empty email': { email: '' },
    'blank email': { email: '  ' },
    'numeric email': { email: 5 },
  };

  for (const [label, changes] of Object.entries(cases)) {
    assertRejected([{ ...donor, ...changes }], pattern, `donor with ${label}`);
    assertRejected([{ ...clinic, ...changes }], pattern, `clinic with ${label}`);
  }
});

test('donor and clinic ids and emails must be unique within each role', () => {
  const pattern = /ids and emails must be unique/;
  const second = { token: 'second-token', name: 'Second' };

  for (const profile of [donor, clinic]) {
    assertRejected([profile, { ...profile, ...second, email: 'other@example.com' }], pattern,
      `${profile.role} with a repeated id`);
    assertRejected([profile, { ...profile, ...second, id: 2 }], pattern,
      `${profile.role} with a repeated email`);
    assertRejected([profile, { ...profile, ...second, id: 2, email: profile.email.toUpperCase() }], pattern,
      `${profile.role} with an email differing in case`);
    assertRejected([profile, { ...profile, ...second, id: 2, email: `  ${profile.email} ` }], pattern,
      `${profile.role} with an email differing in whitespace`);
  }
});

test('clinics need an address and a boolean is_verified', () => {
  const pattern = /address and a boolean is_verified/;
  const cases = {
    'missing address': { address: undefined },
    'empty address': { address: '' },
    'blank address': { address: '   ' },
    'numeric address': { address: 10 },
    'missing is_verified': { is_verified: undefined },
    'string is_verified': { is_verified: 'true' },
    'numeric is_verified': { is_verified: 1 },
    'null is_verified': { is_verified: null },
  };

  for (const [label, changes] of Object.entries(cases)) {
    assertRejected([{ ...clinic, ...changes }], pattern, label);
  }
});

test('administrators need a unique nonblank string id', () => {
  const pattern = /unique string id/;
  const second = { token: 'second-token' };
  const cases = {
    'missing id': [{ ...admin, id: undefined }],
    'numeric id': [{ ...admin, id: 1 }],
    'empty id': [{ ...admin, id: '' }],
    'blank id': [{ ...admin, id: '   ' }],
    'repeated id': [admin, { ...admin, ...second }],
  };

  for (const [label, configuration] of Object.entries(cases)) {
    assertRejected(configuration, pattern, label);
  }
});

test('valid configurations are accepted', () => {
  assertAccepted(undefined, 'unset variable');
  assertAccepted([], 'empty array');
  assertAccepted([donor, clinic, admin], 'one account per role');
  assertAccepted([{ ...donor, is_verified: 'ignored for donors' }], 'extra donor fields');
  assertAccepted([donor, { ...donor, id: 2, token: 'second-token', email: 'second@example.com' }], 'two donors');
  assertAccepted([donor, { ...clinic, email: donor.email }], 'a donor and a clinic with the same id and email');
  assertAccepted([{ ...admin, id: '1' }, { ...donor, token: 'other-token' }], 'admin id equal to a donor id');
  assertAccepted([{ ...donor, token: 'aZ09._~+/-' }, { ...clinic, token: 'abc123==' }], 'all allowed token characters');
  assertAccepted([clinic, { ...clinic, id: 2, token: 'other-token', email: 'other@example.com', is_verified: false }],
    'verified and unverified clinics');
});
