const { GmailBridge, cleanText } = require('./gmail.cjs');

const identity = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const scope = 'https://graph.microsoft.com/Mail.Read';

class OutlookBridge extends GmailBridge {
  constructor(options) {
    super(options);
    this.oauth = {
      name: 'Microsoft',
      authUrl: identity + '/authorize',
      tokenUrl: identity + '/token',
      scope,
      requestScope: `offline_access https://graph.microsoft.com/User.Read ${scope}`,
      params: { prompt: 'select_account' },
      loopbackHost: '127.0.0.1',
    };
  }

  async connect() {
    if (!this.clientId) throw new Error('Outlook needs a Microsoft Entra application client ID.');
    return super.connect();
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
}

module.exports = { OutlookBridge };
