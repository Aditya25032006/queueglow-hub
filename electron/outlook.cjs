const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');

const identity = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const scope = 'https://graph.microsoft.com/Mail.Read';

const cleanText = (value, limit = 300) =>
  String(value || '')
    .replace(/[\r\n\0]/g, ' ')
    .trim()
    .slice(0, limit);

class OutlookBridge {
  constructor({ clientId, file, safeStorage, openExternal, onChange = () => {} }) {
    this.oauth = {
      name: 'Microsoft',
      authUrl: identity + '/authorize',
      tokenUrl: identity + '/token',
      scope,
      requestScope: `offline_access https://graph.microsoft.com/User.Read ${scope}`,
      params: { prompt: 'select_account' },
      loopbackHost: '127.0.0.1',
    };
    this.clientId = String(clientId || '').trim();
    this.file = file;
    this.safeStorage = safeStorage;
    this.openExternal = openExternal;
    this.onChange = onChange;
    this.tokens = null;
    this.view = {
      configured: Boolean(this.clientId),
      connected: false,
      loading: false,
      email: '',
      messages: [],
      error: '',
    };
  }

  state() {
    return { ...this.view, messages: this.view.messages.map((message) => ({ ...message })) };
  }

  publish(patch = {}) {
    this.view = { ...this.view, ...patch, configured: Boolean(this.clientId) };
    this.onChange(this.state());
    return this.state();
  }

  async initialize() {
    if (!this.clientId || !fs.existsSync(this.file)) return this.state();
    if (
      !this.safeStorage.isEncryptionAvailable() ||
      this.safeStorage.getSelectedStorageBackend?.() === 'basic_text'
    )
      return this.publish({ error: 'Secure credential storage is unavailable.' });
    try {
      this.tokens = JSON.parse(this.safeStorage.decryptString(fs.readFileSync(this.file)));
      return await this.refresh();
    } catch {
      this.clearLocal();
      return this.publish({
        connected: false,
        email: '',
        messages: [],
        error: `Reconnect your ${this.oauth.name} account to continue.`,
      });
    }
  }

  async connect() {
    if (!this.clientId) throw new Error('Outlook needs a Microsoft Entra application client ID.');
    if (
      !this.safeStorage.isEncryptionAvailable() ||
      this.safeStorage.getSelectedStorageBackend?.() === 'basic_text'
    )
      throw new Error('Secure credential storage is unavailable.');
    if (this.view.loading) return this.state();
    this.publish({ loading: true, error: '' });
    try {
      const result = await this.authorize();
      const tokens = await this.exchangeCode(result.code, result.redirectUri, result.verifier);
      if (
        !String(tokens.scope || '')
          .split(' ')
          .some(
            (scope) => scope === this.oauth.scope || scope === this.oauth.scope.split('/').at(-1),
          )
      )
        throw new Error(`${this.oauth.name} did not grant read-only inbox access.`);
      if (!tokens.refresh_token)
        throw new Error(
          `${this.oauth.name} did not return an offline access token. Disconnect and sign in again.`,
        );
      this.tokens = { ...tokens, expires_at: Date.now() + (tokens.expires_in || 3600) * 1000 };
      this.persist();
      return await this.refresh();
    } catch (error) {
      this.publish({
        loading: false,
        error: cleanText(error.message, 220) || `${this.oauth.name} sign-in failed.`,
      });
      throw error;
    }
  }

  authorize() {
    const verifier = crypto.randomBytes(48).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    const state = crypto.randomBytes(24).toString('base64url');
    return new Promise((resolve, reject) => {
      let settled = false;
      let redirectUri = '';
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (server.listening) server.close();
        error ? reject(error) : resolve(value);
      };
      const server = http.createServer((request, response) => {
        const callback = new URL(request.url, 'http://127.0.0.1');
        if (request.method !== 'GET' || callback.pathname !== '/') {
          response.writeHead(404).end();
          return;
        }
        if (callback.searchParams.get('state') !== state) {
          response.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
          response.end(
            '<!doctype html><title>Queueglow sign-in</title><p>Sign-in could not be verified. Return to Queueglow and try again.</p>',
          );
          finish(new Error(`${this.oauth.name} sign-in could not be verified.`));
          return;
        }
        const denied = callback.searchParams.get('error');
        const code = callback.searchParams.get('code');
        response.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        response.end(
          '<!doctype html><meta charset="utf-8"><title>Queueglow sign-in</title><p>You can close this tab and return to Queueglow.</p>',
        );
        if (denied) finish(new Error(`${this.oauth.name} sign-in was cancelled.`));
        else if (code) finish(null, { code, redirectUri, verifier });
        else finish(new Error(`${this.oauth.name} did not return an authorization code.`));
      });
      const timer = setTimeout(
        () => finish(new Error(`${this.oauth.name} sign-in timed out.`)),
        5 * 60 * 1000,
      );
      server.once('error', (error) => finish(error));
      server.listen(0, '127.0.0.1', async () => {
        const address = server.address();
        redirectUri = `http://${this.oauth.loopbackHost}:${address.port}`;
        const authorization = new URL(this.oauth.authUrl);
        authorization.search = new URLSearchParams({
          client_id: this.clientId,
          redirect_uri: redirectUri,
          response_type: 'code',
          scope: this.oauth.requestScope || this.oauth.scope,
          ...this.oauth.params,
          state,
          code_challenge: challenge,
          code_challenge_method: 'S256',
        });
        try {
          await this.openExternal(authorization.href);
        } catch {
          finish(new Error('Could not open your default browser.'));
        }
      });
    });
  }

  async exchangeCode(code, redirectUri, verifier) {
    const body = new URLSearchParams({
      client_id: this.clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    });
    return this.requestToken(body);
  }

  async requestToken(body) {
    const response = await fetch(this.oauth.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok)
      throw new Error(
        data.error_description || data.error || `${this.oauth.name} token request failed.`,
      );
    return data;
  }

  async accessToken() {
    if (!this.tokens) throw new Error(`Connect a ${this.oauth.name} account first.`);
    if (this.tokens.access_token && this.tokens.expires_at > Date.now() + 60000)
      return this.tokens.access_token;
    if (!this.tokens.refresh_token)
      throw new Error(`Reconnect your ${this.oauth.name} account to continue.`);
    const data = await this.requestToken(
      new URLSearchParams({
        client_id: this.clientId,
        refresh_token: this.tokens.refresh_token,
        grant_type: 'refresh_token',
      }),
    );
    this.tokens = {
      ...this.tokens,
      ...data,
      refresh_token: data.refresh_token || this.tokens.refresh_token,
      expires_at: Date.now() + (data.expires_in || 3600) * 1000,
    };
    this.persist();
    return this.tokens.access_token;
  }

  async refresh() {
    this.publish({ loading: true, error: '' });
    try {
      const token = await this.accessToken();
      const get = async (endpoint) => {
        const response = await fetch('https://graph.microsoft.com/v1.0/me' + endpoint, {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15000),
        });
        if (response.status === 401) throw new Error('Outlook sign-in expired.');
        if (!response.ok) throw new Error('Microsoft Graph could not load the inbox.');
        return response.json();
      };
      const [profile, inbox] = await Promise.all([
        get('?$select=mail,userPrincipalName'),
        get(
          '/mailFolders/inbox/messages?$top=5&$select=id,from,subject,receivedDateTime,bodyPreview,webLink&$orderby=receivedDateTime%20desc',
        ),
      ]);
      return this.publish({
        connected: true,
        loading: false,
        error: '',
        email: cleanText(profile.mail || profile.userPrincipalName, 160),
        messages: (inbox.value || []).map((message) => ({
          id: cleanText(message.id, 512),
          from: cleanText(
            message.from?.emailAddress?.name || message.from?.emailAddress?.address,
            120,
          ),
          subject: cleanText(message.subject || '(no subject)', 160),
          date: cleanText(message.receivedDateTime, 80),
          snippet: cleanText(message.bodyPreview, 220),
          webLink: message.webLink,
        })),
      });
    } catch (error) {
      if (/invalid_grant|expired/i.test(error.message)) this.clearLocal();
      const connected = Boolean(this.tokens?.refresh_token);
      return this.publish({
        connected,
        loading: false,
        error: cleanText(error.message, 220),
        ...(connected ? {} : { email: '', messages: [] }),
      });
    }
  }

  messageUrl(id) {
    const message = this.view.messages.find((item) => item.id === id);
    try {
      const url = new URL(message?.webLink);
      if (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        [
          'outlook.office.com',
          'outlook.office365.com',
          'outlook.live.com',
          'outlook.cloud.microsoft',
        ].includes(url.hostname)
      )
        return url.href;
    } catch {}
    return null;
  }

  async disconnect() {
    this.clearLocal();
    return this.publish({ connected: false, loading: false, email: '', messages: [], error: '' });
  }

  persist() {
    fs.writeFileSync(this.file, this.safeStorage.encryptString(JSON.stringify(this.tokens)));
  }

  clearLocal() {
    this.tokens = null;
    fs.rmSync(this.file, { force: true });
  }
}

module.exports = { OutlookBridge };
