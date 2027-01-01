const ALIASES: Record<string, string> = {
  guilds: 'list_allowed_guilds',
  server: 'get_server_info',
  roles: 'list_roles',
  channels: 'list_channels',
  snapshot: 'get_server_snapshot',
  'audit-permissions': 'audit_permissions',
  'member-permissions': 'get_member_permissions',
  'create-role': 'create_role',
  'update-role': 'update_role',
  'set-role-positions': 'set_role_positions',
  'create-channel': 'create_channel',
  'update-channel': 'update_channel',
  'set-role-overwrite': 'set_role_channel_permissions',
  'sync-roles': 'sync_roles',
  audit: 'get_admin_audit',
};

async function main(): Promise<void> {
  const [command, rawJson] = process.argv.slice(2);
  if (!command) {
    console.error('Usage: npm run admin -- <health|tools|guilds|server|roles|channels|snapshot|audit-permissions|member-permissions|create-role|update-role|set-role-positions|create-channel|update-channel|set-role-overwrite|sync-roles|audit> [jsonArgs]');
    process.exitCode = 1;
    return;
  }

  const host = process.env.ADMIN_MCP_HOST?.trim() || '127.0.0.1';
  const port = Number(process.env.ADMIN_MCP_PORT || 8792);
  const baseUrl = `http://${host}:${port}`;

  if (command === 'health') {
    const res = await fetch(`${baseUrl}/health`);
    const body = await res.text();
    console.log(body);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  const apiKey = process.env.ADMIN_MCP_API_KEY?.trim() || '';
  if (!apiKey) {
    console.error('Missing ADMIN_MCP_API_KEY in environment (.env).');
    process.exitCode = 1;
    return;
  }

  const callRpc = async (method: string, params: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text}`);
    return JSON.parse(text) as {
      result?: { content?: Array<{ text?: string }>; isError?: boolean; tools?: unknown };
      error?: { message?: string };
    };
  };

  if (command === 'tools') {
    const resp = await callRpc('tools/list', {});
    if (resp.error) throw new Error(resp.error.message || 'MCP error');
    console.log(JSON.stringify(resp.result?.tools ?? [], null, 2));
    return;
  }

  const toolName = ALIASES[command] ?? command;
  let parsedArgs: Record<string, unknown> = {};
  if (rawJson) {
    const value = JSON.parse(rawJson) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('jsonArgs must be a JSON object.');
    }
    parsedArgs = value as Record<string, unknown>;
  }

  const resp = await callRpc('tools/call', { name: toolName, arguments: parsedArgs });
  if (resp.error) throw new Error(resp.error.message || 'MCP error');
  const text = resp.result?.content?.[0]?.text ?? JSON.stringify(resp.result ?? null, null, 2);
  if (resp.result?.isError) {
    console.error(text);
    process.exitCode = 1;
    return;
  }
  console.log(text);
}

main().catch((error) => {
  console.error(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
});
