const byId = id => document.getElementById(id);

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const methodClass = method => ({
  GET: 'docs-m get',
  POST: 'docs-m post',
  PUT: 'docs-m put',
  PATCH: 'docs-m patch',
  DELETE: 'docs-m del',
}[method] ?? 'docs-m');

let spec = null;

function renderDocs(filter = '') {
  const container = byId('docs-list');
  container.replaceChildren();
  const q = filter.trim().toLowerCase();
  const groups = new Map();

  for (const [path, ops] of Object.entries(spec.paths)) {
    for (const [methodRaw, op] of Object.entries(ops)) {
      const method = methodRaw.toUpperCase();
      const tag = op.tags?.[0] ?? 'Other';
      const hay = `${method} ${path} ${tag} ${op.summary ?? ''} ${op.description ?? ''}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      if (!groups.has(tag)) groups.set(tag, []);
      groups.get(tag).push({ method, path, op });
    }
  }

  if (!groups.size) {
    container.append(el('p', 'No endpoints match your filter.', 'muted fine'));
    return;
  }

  for (const [tag, entries] of groups) {
    const section = el('section', undefined, 'docs-group');
    const desc = spec.tags?.find(t => t.name === tag)?.description ?? '';
    section.append(el('h2', tag));
    if (desc) section.append(el('p', desc, 'muted fine'));
    for (const { method, path, op } of entries) {
      const row = el('details', undefined, 'docs-ep');
      const summary = el('summary', undefined, 'docs-ep-sum');
      summary.append(el('span', method, methodClass(method)), el('code', path, 'docs-path'), el('span', op.summary ?? '', 'docs-ep-title'));
      if (Array.isArray(op.security) && op.security.length === 0) {
        summary.append(el('span', 'Public', 'badge delivered'));
      }
      row.append(summary);

      const body = el('div', undefined, 'docs-ep-body');
      if (op.description) body.append(el('p', op.description, 'fine'));
      const statuses = Object.entries(op.responses ?? {})
        .map(([code, res]) => `${code}: ${res.description ?? ''}`)
        .join(' · ');
      if (statuses) body.append(el('p', `Responses — ${statuses}`, 'muted fine'));
      const cmd = `curl -X ${method} "${location.origin}${path}"`;
      body.append(el('pre', cmd, 'docs-curl'));
      row.append(body);
      section.append(row);
    }
    container.append(section);
  }
}

async function runLiveTest(path) {
  const out = byId('docs-live-out');
  out.hidden = false;
  out.textContent = `GET ${path} …`;
  try {
    const res = await fetch(path);
    const data = await res.json();
    out.textContent = `HTTP ${res.status} ${path}\n${JSON.stringify(data, null, 2)}`;
  } catch (error) {
    out.textContent = `Failed: ${error.message}`;
  }
}

byId('try-health').addEventListener('click', () => runLiveTest('/health'));
byId('try-cities').addEventListener('click', () => runLiveTest('/api/cities'));
byId('docs-search').addEventListener('input', event => renderDocs(event.currentTarget.value));

spec = await (await fetch('/api/openapi.json')).json();
const count = Object.values(spec.paths).reduce((sum, ops) => sum + Object.keys(ops).length, 0);
byId('docs-meta').textContent = `OpenAPI ${spec.openapi} · ${count} operations · Streamable HTTP MCP (13 tools)`;
renderDocs();
