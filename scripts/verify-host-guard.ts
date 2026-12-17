/**
 * Checks the local-server lockdown in src/server/hostGuard.ts.
 * Run: npm run verify:host-guard
 */
import assert from 'node:assert/strict';
import {
  buildHostGuardConfig,
  checkHostGuard,
  isLoopbackHost,
  normalizeHostname,
} from '../src/server/hostGuard.ts';

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const defaults = buildHostGuardConfig({});
const withLan = buildHostGuardConfig({ ALLOWED_HOSTS: ' 192.168.1.20 , Editor.Lan:8080 ' });

check('normalizes ports, case and IPv6 brackets', () => {
  assert.equal(normalizeHostname('Localhost:3000'), 'localhost');
  assert.equal(normalizeHostname('[::1]:3000'), '::1');
  assert.equal(normalizeHostname('::1'), '::1');
  assert.equal(normalizeHostname('127.0.0.1'), '127.0.0.1');
});

check('loopback detection', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('127.4.5.6'), true);
  assert.equal(isLoopbackHost('0.0.0.0'), false);
  assert.equal(isLoopbackHost('192.168.1.20'), false);
});

check('same-computer requests pass', () => {
  assert.deepEqual(checkHostGuard({ host: 'localhost:3000' }, defaults), { ok: true });
  assert.deepEqual(checkHostGuard({ host: '127.0.0.1:3000' }, defaults), { ok: true });
  assert.deepEqual(checkHostGuard({ host: '[::1]:3000' }, defaults), { ok: true });
  assert.deepEqual(
    checkHostGuard({ host: 'localhost:3000', origin: 'http://localhost:3000' }, defaults),
    { ok: true }
  );
});

check('other devices are refused unless listed', () => {
  assert.equal(checkHostGuard({ host: '192.168.1.20:3000' }, defaults).ok, false);
  assert.equal(checkHostGuard({ host: '192.168.1.20:3000' }, withLan).ok, true);
  assert.equal(checkHostGuard({ host: 'editor.lan:3000' }, withLan).ok, true);
  assert.equal(checkHostGuard({}, defaults).ok, false);
});

check('DNS rebinding host names are refused', () => {
  assert.equal(checkHostGuard({ host: 'evil.example:3000' }, defaults).ok, false);
});

check('other websites are refused', () => {
  assert.equal(
    checkHostGuard({ host: 'localhost:3000', origin: 'https://evil.example' }, defaults).ok,
    false
  );
  assert.equal(
    checkHostGuard({ host: 'localhost:3000', origin: 'http://localhost:5173' }, defaults).ok,
    false
  );
  assert.equal(checkHostGuard({ host: 'localhost:3000', origin: 'null' }, defaults).ok, false);
  assert.equal(checkHostGuard({ host: 'localhost:3000', origin: 'not a url' }, defaults).ok, false);
});

console.log(`\nHost guard: ${passed} checks passed.`);
