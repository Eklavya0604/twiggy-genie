export function setupAgentConnections(api) {
  const byId = id => document.getElementById(id);
  const dialog = byId('agent-dialog');
  const notice = byId('agent-notice');
  const list = byId('agent-connections');
  const value = byId('agent-value');
  let displayedId;
  let view = 0;

  function forgetSecret() {
    displayedId = null;
    value.value = '';
    byId('agent-secret').hidden = true;
  }

  async function refresh(current) {
    const connections = await api('/agent-tokens');
    if (current !== view) return;
    list.replaceChildren();
    if (!connections.length) list.textContent = 'No tokens yet.';
    for (const connection of connections) {
      const row = document.createElement('div');
      row.className = 'line';
      const label = document.createElement('span');
      const expiry = new Date(connection.expires_at);
      label.textContent = `${connection.name} · ${expiry <= Date.now() ? 'expired' : 'expires'} ${expiry.toLocaleString()}`;
      const revoke = document.createElement('button');
      revoke.className = 'quiet';
      revoke.textContent = 'Revoke';
      revoke.setAttribute('aria-label', `Revoke ${connection.name}`);
      revoke.onclick = async () => {
        revoke.disabled = true;
        try {
          await api(`/agent-tokens/${connection.id}`, { method: 'DELETE' });
          if (current !== view) return;
          if (displayedId === connection.id) forgetSecret();
          notice.textContent = `${connection.name} disconnected.`;
          await refresh(current);
        } catch (error) { if (current === view) notice.textContent = error.message; }
        finally { revoke.disabled = false; }
      };
      row.append(label, revoke);
      list.append(row);
    }
  }

  byId('connect-agent').onclick = async () => {
    const current = ++view;
    const mcpUrl = new URL('/mcp', location.origin).href;
    forgetSecret();
    byId('agent-url').value = mcpUrl;
    byId('agent-config').textContent = JSON.stringify({
      mcpServers: {
        twiggy: {
          command: 'npx',
          args: ['-y', 'mcp-remote', mcpUrl, '--header', 'Authorization: Bearer <YOUR_TOKEN>'],
        },
      },
    }, null, 2);
    byId('agent-name').value = '';
    byId('generate-agent').disabled = false;
    notice.textContent = '';
    list.textContent = 'Loading connections…';
    dialog.showModal();
    try { await refresh(current); }
    catch (error) { if (current === view) notice.textContent = error.message; }
  };
  byId('agent-form').onsubmit = async event => {
    event.preventDefault();
    const current = view;
    byId('generate-agent').disabled = true;
    forgetSecret();
    try {
      const result = await api('/agent-tokens', { body: { name: byId('agent-name').value.trim() } });
      if (current !== view) return;
      displayedId = result.id;
      value.value = result.token;
      byId('agent-secret').hidden = false;
      notice.textContent = 'Token generated. Copy it before closing.';
      await refresh(current);
    } catch (error) { if (current === view) notice.textContent = error.message; }
    finally { if (current === view) byId('generate-agent').disabled = false; }
  };
  for (const [button, field] of [['copy-agent-url', 'agent-url'], ['copy-agent-token', 'agent-value']]) {
    byId(button).onclick = async () => {
      try {
        await navigator.clipboard.writeText(byId(field).value);
        notice.textContent = 'Copied.';
      } catch {
        byId(field).focus();
        byId(field).select();
        notice.textContent = 'Text selected. Use your device’s copy command.';
      }
    };
  }
  byId('copy-agent-config').onclick = async () => {
    try {
      await navigator.clipboard.writeText(byId('agent-config').textContent);
      notice.textContent = 'Claude Desktop config copied.';
    } catch {
      notice.textContent = 'Select the config block and copy it manually.';
    }
  };
  byId('agent-done').onclick = () => dialog.close();
  dialog.onclose = () => { view++; forgetSecret(); list.replaceChildren(); };
}
