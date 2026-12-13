const addr = process.env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || '';

const res = await fetch(
  `http://${addr}/exa.language_server_pb.LanguageServerService/RefreshMcpServers`,
  {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-codeium-csrf-token': csrf,
    },
    body: JSON.stringify({ serverName: 'usage-monitor_usage-monitor' }),
  },
);

console.log('[refresh-mcp]', res.status, await res.text());
