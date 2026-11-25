const test = require('node:test');
const assert = require('node:assert/strict');
const { OutlookBridge } = require('../electron/outlook.cjs');

test('Outlook requires a configured public client ID', async () => {
  let opened = false;
  const bridge = new OutlookBridge({
    clientId: '',
    file: 'unused',
    safeStorage: { isEncryptionAvailable: () => true },
    openExternal: async () => {
      opened = true;
    },
  });

  assert.equal(bridge.state().configured, false);
  assert.equal(bridge.state().connected, false);
  await assert.rejects(bridge.connect(), /Microsoft Entra application client ID/);
  assert.equal(opened, false);
});

test('desktop sign-in uses a random loopback callback and PKCE S256', async () => {
  const bridge = new OutlookBridge({
    clientId: '11111111-2222-4333-8444-555555555555',
    file: 'unused',
    safeStorage: { isEncryptionAvailable: () => true },
    openExternal: async (href) => {
      const authorization = new URL(href);
      assert.equal(authorization.hostname, 'login.microsoftonline.com');
      assert.match(authorization.searchParams.get('scope'), /Mail.Read/);
      const redirect = new URL(authorization.searchParams.get('redirect_uri'));
      assert.equal(redirect.hostname, '127.0.0.1');
      assert.notEqual(redirect.port, '');
      assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
      assert.ok(authorization.searchParams.get('code_challenge'));
      const callback = new URL(redirect.href);
      callback.searchParams.set('state', authorization.searchParams.get('state'));
      callback.searchParams.set('code', 'test-code');
      const response = await fetch(callback);
      assert.equal(response.status, 200);
    },
  });

  const result = await bridge.authorize();
  assert.equal(result.code, 'test-code');
  assert.ok(result.verifier.length >= 43);
});
