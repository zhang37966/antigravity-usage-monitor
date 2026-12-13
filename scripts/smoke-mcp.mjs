import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const serverPath = path.resolve(__dirname, '..', 'dist', 'server.mjs');

const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buffer = '';
const responses = new Map();

child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  const lines = buffer.split('\n');
  buffer = lines.pop() ?? '';
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined) {
      responses.set(msg.id, msg);
    }
  }
});

child.stderr.on('data', (d) => process.stderr.write(d));

function send(msg) {
  child.stdin.write(`${JSON.stringify(msg)}\n`);
}

async function waitFor(id, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (responses.has(id)) return responses.get(id);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timeout waiting for response id=${id}`);
}

try {
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'smoke-test', version: '1.0.0' },
    },
  });
  const initRes = await waitFor(1);
  if (initRes.error) throw new Error(JSON.stringify(initRes.error));

  send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

  send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const toolsRes = await waitFor(2);
  const tools = toolsRes.result?.tools ?? [];
  const openTool = tools.find((t) => t.name === 'open_usage_monitor');
  if (!openTool) throw new Error('open_usage_monitor tool not found');

  send({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/read',
    params: { uri: 'ui://usage-monitor/app.html' },
  });
  const resRead = await waitFor(3);
  const html = resRead.result?.contents?.[0]?.text ?? '';
  if (!html.includes('<!doctype html>')) throw new Error('Invalid app.html resource');

  send({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'open_usage_monitor', arguments: {} },
  });
  const callRes = await waitFor(4);
  const snap = callRes.result?.structuredContent;
  if (!snap?.localUsage) throw new Error('Missing structuredContent.localUsage');

  console.log('[smoke] OK:', {
    tools: tools.map((t) => t.name),
    htmlBytes: Buffer.byteLength(html, 'utf8'),
    scannedConversations: snap.localUsage.scannedConversations,
    rolling5hCalls: snap.localUsage.rolling5h.calls,
    rolling5hBillableTokens: snap.localUsage.rolling5h.billableTokens,
    externalAvailable: snap.externalQuota.available,
  });
} finally {
  child.kill();
}
