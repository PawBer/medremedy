// Shared fixtures and helpers for the test files. node --test also loads this
// file, but it defines no tests and has no side effects.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const serverPath = require.resolve('../src/server');

const users = [
  { id: 1, role: 'donor', token: 'donor-one', name: 'First donor', email: 'donor-one@example.com' },
  { id: 2, role: 'donor', token: 'donor-two', name: 'Second donor', email: 'donor-two@example.com' },
  {
    id: 1, role: 'clinic', token: 'clinic-one', name: 'First clinic',
    email: 'clinic-one@example.com', address: '1 Example Street', is_verified: true,
  },
  {
    id: 2, role: 'clinic', token: 'clinic-two', name: 'Second clinic',
    email: 'clinic-two@example.com', address: '2 Example Street', is_verified: false,
  },
  { id: 'admin-1', role: 'admin', token: 'admin-one' },
];

let appUrl;

// Starts the Express app inside the test process with an in-memory database.
// Each test file runs in its own process, so every file gets a fresh app.
async function startApp(configuredUsers = users) {
  process.env.MEDREMEDY_USERS = JSON.stringify(configuredUsers);
  process.env.MEDREMEDY_DB_PATH = ':memory:';
  const server = require('../src/app').listen(0, '127.0.0.1');
  await once(server, 'listening');
  appUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    url: appUrl,
    close: () => (server.listening ? new Promise(resolve => server.close(resolve)) : undefined),
  };
}

// Sends a request. A string body is sent as is; any other body is sent as JSON.
function call(method, path, { token, headers = {}, body, url = appUrl } = {}) {
  const allHeaders = { ...headers };
  if (token) allHeaders.Authorization = `Bearer ${token}`;

  let payload = body;
  if (body !== undefined && typeof body !== 'string') {
    payload = JSON.stringify(body);
    allHeaders['Content-Type'] = 'application/json';
  }
  return fetch(`${url}${path}`, { method, headers: allHeaders, body: payload });
}

function request(method, path, token, body, url) {
  return call(method, path, { token, body, url });
}

function register(token, expirationDate = '2099-12-31', fields = {}) {
  return request('POST', '/donations/register', token, {
    drug_name: 'Example medication',
    serial_number: 'ABC123',
    expiration_date: expirationDate,
    ...fields,
  });
}

// Starts src/server.js as a child process. `started` resolves with the base URL
// once the server is listening and rejects if the process exits first.
function startServer(configuredUsers, databasePath) {
  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      MEDREMEDY_USERS: JSON.stringify(configuredUsers),
      MEDREMEDY_DB_PATH: databasePath,
      PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });

  const closed = once(child, 'close');
  let timer;
  const started = new Promise((resolve, reject) => {
    child.stdout.on('data', data => {
      const port = /port (\d+)/.exec(data.toString())?.[1];
      if (port) resolve(`http://127.0.0.1:${port}`);
    });
    closed.then(([code]) => reject(new Error(`Server exited during startup (${code}).\n${stderr}`)), reject);
    timer = setTimeout(() => reject(new Error('Server did not start within 10 seconds.')), 10_000);
  });

  return {
    started,
    async stop() {
      clearTimeout(timer);
      child.kill();
      await closed;
    },
  };
}

async function withServer(configuredUsers, databasePath, run) {
  const server = startServer(configuredUsers, databasePath);
  try {
    await run(await server.started);
  } finally {
    await server.stop();
  }
}

async function assertStartupFails(configuredUsers, databasePath, pattern) {
  const server = startServer(configuredUsers, databasePath);
  try {
    await assert.rejects(server.started, pattern);
  } finally {
    await server.stop();
  }
}

async function tempDatabase(t) {
  const directory = await mkdtemp(join(tmpdir(), 'medremedy-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 3 }));
  return join(directory, 'test.sqlite');
}

// Reads rows from a database file that no server is currently using.
function readDatabase(databasePath, query, ...parameters) {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return database.prepare(query).all(...parameters).map(row => ({ ...row }));
  } finally {
    database.close();
  }
}

module.exports = {
  assertStartupFails,
  call,
  readDatabase,
  register,
  request,
  startApp,
  tempDatabase,
  users,
  withServer,
};
