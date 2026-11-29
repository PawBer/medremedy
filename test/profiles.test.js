const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  assertStartupFails,
  readDatabase,
  request,
  tempDatabase,
  withServer,
} = require('./helpers');

const makeProfile = {
  donor: (id, email, name = `Donor ${id}`) => ({ id, role: 'donor', token: `donor-${id}`, name, email }),
  clinic: (id, email, name = `Clinic ${id}`, extra = {}) => ({
    id, role: 'clinic', token: `clinic-${id}`, name, email,
    address: '1 Example Street', is_verified: true, ...extra,
  }),
};
const tables = { donor: 'donors', clinic: 'clinics' };
const admin = { id: 'admin-1', role: 'admin', token: 'admin-token' };
const medication = { drug_name: 'Example medication', serial_number: 'ABC123', expiration_date: '2099-12-31' };

const nothing = async () => {};

test('profile changes in the configuration are saved at the next startup', async t => {
  const database = await tempDatabase(t);

  await withServer([
    makeProfile.donor(1, 'donor-1@example.com'),
    makeProfile.clinic(1, 'clinic-1@example.com', 'Clinic 1', { address: 'Old Street', is_verified: false }),
    admin,
  ], database, nothing);

  assert.deepEqual(readDatabase(database, 'SELECT * FROM clinics'), [{
    id: 1, name: 'Clinic 1', address: 'Old Street', email: 'clinic-1@example.com', is_verified: 0,
  }]);

  await withServer([
    makeProfile.donor(1, 'renamed@example.com', 'Renamed donor'),
    makeProfile.donor(2, 'donor-2@example.com'),
    makeProfile.clinic(1, 'clinic-1@example.com', 'Renamed clinic', { address: 'New Street', is_verified: true }),
    admin,
  ], database, nothing);

  assert.deepEqual(readDatabase(database, 'SELECT * FROM donors ORDER BY id'), [
    { id: 1, name: 'Renamed donor', email: 'renamed@example.com' },
    { id: 2, name: 'Donor 2', email: 'donor-2@example.com' },
  ]);
  assert.deepEqual(readDatabase(database, 'SELECT * FROM clinics'), [{
    id: 1, name: 'Renamed clinic', address: 'New Street', email: 'clinic-1@example.com', is_verified: 1,
  }]);
});

test('a donor and a clinic can share an email address', async t => {
  const database = await tempDatabase(t);
  await withServer([
    makeProfile.donor(1, 'shared@example.com'),
    makeProfile.clinic(1, 'SHARED@example.com'),
  ], database, nothing);

  assert.equal(readDatabase(database, 'SELECT email FROM donors')[0].email, 'shared@example.com');
  assert.equal(readDatabase(database, 'SELECT email FROM clinics')[0].email, 'SHARED@example.com');
});

test('removing an account revokes access but keeps its profile, donations and email', async t => {
  const database = await tempDatabase(t);
  const everyone = [
    makeProfile.donor(1, 'donor-1@example.com'),
    makeProfile.donor(2, 'donor-2@example.com'),
    makeProfile.clinic(1, 'clinic-1@example.com'),
    admin,
  ];
  let donation;

  await withServer(everyone, database, async url => {
    const response = await request('POST', '/donations/register', 'donor-1', medication, url);
    assert.equal(response.status, 201);
    donation = await response.json();
  });

  // Donor 1 disappears from the configuration.
  const withoutDonorOne = everyone.filter(user => user.token !== 'donor-1');
  await withServer(withoutDonorOne, database, async url => {
    const rejected = await request('POST', '/donations/register', 'donor-1', medication, url);
    assert.equal(rejected.status, 401);
    assert.equal((await request('DELETE', `/donations/${donation.id}`, 'donor-1', undefined, url)).status, 401);

    // Other accounts still see the donation and the other donor cannot delete it.
    const listed = await request('GET', '/donations/available', 'clinic-1', undefined, url);
    assert.deepEqual(await listed.json(), [donation]);
    assert.equal((await request('DELETE', `/donations/${donation.id}`, 'donor-2', undefined, url)).status, 403);
  });

  assert.deepEqual(readDatabase(database, 'SELECT id, email FROM donors WHERE id = 1'),
    [{ id: 1, email: 'donor-1@example.com' }]);
  assert.equal(readDatabase(database, 'SELECT COUNT(*) AS count FROM donations')[0].count, 1);

  // The removed profile still owns its email, even when the case differs.
  const newDonors = [makeProfile.donor(3, 'donor-1@example.com'), makeProfile.donor(4, 'DONOR-1@EXAMPLE.COM')];
  for (const newDonor of newDonors) {
    await assertStartupFails([...withoutDonorOne, newDonor], database, /already assigned to a different profile/);
  }
  assert.deepEqual(readDatabase(database, 'SELECT id FROM donors ORDER BY id'), [{ id: 1 }, { id: 2 }]);

  // Restoring the account restores access to the stored donation.
  await withServer(everyone, database, async url => {
    assert.equal((await request('DELETE', `/donations/${donation.id}`, 'donor-1', undefined, url)).status, 204);
  });
  assert.equal(readDatabase(database, 'SELECT COUNT(*) AS count FROM donations')[0].count, 0);
});

test('a removed clinic keeps its claims and its email stays reserved', async t => {
  const database = await tempDatabase(t);
  const everyone = [
    makeProfile.donor(1, 'donor-1@example.com'),
    makeProfile.clinic(1, 'clinic-1@example.com'),
    makeProfile.clinic(2, 'clinic-2@example.com'),
  ];
  let claimed;

  await withServer(everyone, database, async url => {
    const registration = await request('POST', '/donations/register', 'donor-1', medication, url);
    const { id } = await registration.json();
    const claim = await request('PUT', `/clinics/claim/${id}`, 'clinic-1', undefined, url);
    assert.equal(claim.status, 200);
    claimed = await claim.json();
  });

  const withoutClinicOne = everyone.filter(user => user.token !== 'clinic-1');
  await withServer(withoutClinicOne, database, async url => {
    assert.equal((await request('GET', '/donations/available', 'clinic-1', undefined, url)).status, 401);
    // The claim still blocks the other clinic.
    assert.equal((await request('PUT', `/clinics/claim/${claimed.id}`, 'clinic-2', undefined, url)).status, 409);
  });

  assert.equal(readDatabase(database, 'SELECT clinic_id FROM claims')[0].clinic_id, 1);
  await assertStartupFails(
    [...withoutClinicOne, makeProfile.clinic(3, 'Clinic-1@example.com')],
    database,
    /already assigned to a different profile/,
  );
});

for (const role of ['donor', 'clinic']) {
  test(`swapping ${role} emails fails and rolls back, and works in three steps`, async t => {
    const make = makeProfile[role];
    const table = tables[role];
    const database = await tempDatabase(t);
    const rows = () => readDatabase(database, `SELECT id, name, email FROM ${table} ORDER BY id`);
    const original = [
      { id: 1, name: `${role === 'donor' ? 'Donor' : 'Clinic'} 1`, email: 'a@example.com' },
      { id: 2, name: `${role === 'donor' ? 'Donor' : 'Clinic'} 2`, email: 'b@example.com' },
      { id: 3, name: `${role === 'donor' ? 'Donor' : 'Clinic'} 3`, email: 'c@example.com' },
    ];

    await withServer(
      [make(1, 'a@example.com'), make(2, 'b@example.com'), make(3, 'c@example.com')],
      database,
      nothing,
    );
    assert.deepEqual(rows(), original);

    // Profile 3 is updated first and succeeds; the swap then fails, so the whole startup rolls back.
    await assertStartupFails(
      [make(3, 'c@example.com', 'Renamed'), make(1, 'b@example.com'), make(2, 'a@example.com')],
      database,
      /UNIQUE constraint failed/,
    );
    assert.deepEqual(rows(), original);

    // Emails are compared case-insensitively: profile 2 still holds b@example.com when profile 1 is updated.
    await assertStartupFails(
      [make(1, 'B@EXAMPLE.COM'), make(2, 'x@example.com'), make(3, 'c@example.com')],
      database,
      /UNIQUE constraint failed/,
    );
    assert.deepEqual(rows(), original);

    // Swap through an unused temporary address, restarting after each change.
    const configuration = (first, second) => [make(1, first), make(2, second), make(3, 'c@example.com')];
    await withServer(configuration('temporary@example.com', 'b@example.com'), database, nothing);
    await withServer(configuration('temporary@example.com', 'a@example.com'), database, nothing);
    await withServer(configuration('b@example.com', 'a@example.com'), database, nothing);

    assert.deepEqual(rows().map(row => row.email), ['b@example.com', 'a@example.com', 'c@example.com']);
  });
}
