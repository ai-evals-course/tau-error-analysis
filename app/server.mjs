import './shared/check-node.mjs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { serveAnnotations } from './analysis/server.mjs';
import { playgroundRoutes } from './playground/server.mjs';
import { downloadDataset } from './shared/dataset.mjs';
import { json } from './shared/http.mjs';
import { findTrace, listTraces, serveCaptures } from './shared/traces.mjs';

// npm run analysis and npm run playground serve one app. npm start serves both.
const apps = { analysis: ['Error analysis', '/analysis/'], playground: ['Playground', '/'] };
const only = process.argv[2];
if (only && !Object.hasOwn(apps, only)) {
  console.error('Usage: node app/server.mjs [analysis|playground]');
  process.exit(1);
}
const serves = app => !only || only === app;

// The playground works without the traces, so it never downloads them.
if (serves('analysis')) await downloadDataset();

// The pages in the bar across the top. A page with a title shows it and a link back instead of the bar's links.
const pages = new Map([
  ['/analysis/', { file: 'analysis/index.html', id: 'read-traces', name: 'Read traces' }],
  ['/analysis/codes', { file: 'analysis/codes.html', id: 'axial-codes', name: 'Analysis' }],
  ['/analysis/queue', { file: 'analysis/queue.html', title: 'Suggested notes', back: 'Read traces' }],
  ['/analysis/settings', { file: 'analysis/settings.html', title: 'Settings', back: 'Error analysis' }],
  ['/', { file: 'playground/index.html', id: 'playground', name: 'Playground', title: 'Playground', back: 'Error analysis' }],
  ['/catalog', { file: 'playground/catalog.html', title: 'Playground', back: 'Error analysis' }],
].filter(([, { file }]) => serves(file.split('/')[0])));

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const include = async name => ['<!-- ' + name.split('/').at(-1) + ' -->', await read(name + '.html')];
const shared = await Promise.all(['shared/navbar', 'shared/trace-list', 'shared/call-review'].map(include));
const live = await Promise.all(['playground/live-audio'].map(include));
const assets = new Set([
  '/playground/app.js', '/playground/agent.mjs', '/playground/capture.mjs', '/playground/style.css',
  '/analysis/app.js', '/analysis/conversation.js', '/analysis/details.js', '/analysis/filters.mjs', '/analysis/codes.js', '/analysis/instructions.mjs', '/analysis/treemap.mjs', '/analysis/notes.js', '/analysis/queue.js', '/analysis/settings.js', '/analysis/style.css',
  '/shared/activity.mjs', '/shared/catalog-trigger.mjs', '/shared/duplex.mjs', '/shared/json-lines.mjs', '/shared/markdown.mjs', '/shared/preferences.mjs',
  '/shared/redact.mjs', '/shared/review.mjs', '/shared/review-data.mjs', '/shared/style.css', '/shared/text.mjs',
  '/shared/theme-init.js', '/shared/trace.mjs', '/shared/trace-list.mjs', '/shared/traffic.mjs',
].filter(path => path.startsWith('/shared/') || serves(path.split('/')[1])));
const contentTypes = { css: 'text/css', js: 'text/javascript', mjs: 'text/javascript' };
let origin;

const backArrow = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13 8H3m4-4-4 4 4 4"/></svg>';
const gearIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 3h4l.7 2.5 2 .9L19 5.2l2 3.5-1.8 1.8v2.9l1.8 1.8-2 3.5-2.3-1.2-2 .9L14 21h-4l-.7-2.6-2-.9L5 18.7l-2-3.5 1.8-1.8v-2.9L3 8.7l2-3.5 2.3 1.2 2-.9z"/><circle cx="12" cy="12" r="3"/></svg>';

async function renderPage({ file, id, title, back }) {
  const app = file.split('/')[0];
  const links = title ? serves('analysis') ? [`<a id="back" href="/analysis/">${backArrow}${back}</a>`] : []
    : [...pages].filter(([, page]) => page.name).map(([path, page]) =>
      `<a id="${page.id}" href="${path}"${page.id === id ? ' aria-current="page"' : ''}>${page.name}</a>`);
  const nav = `<nav aria-label="Pages"><strong>${title ?? 'Error analysis'}</strong>${links.join('')}</nav>`;
  const actions = title ? '' : `<a id="settings-link" href="/analysis/settings" aria-label="Settings" title="Settings">${gearIcon}</a>`;
  let html = await read(file);
  for (const [slot, content] of [...shared, ...live.map(([slot, content]) => [slot, app === 'playground' ? content : '']),
    ['<!-- nav-links -->', nav], ['<!-- nav-actions -->', actions]]) {
    html = html.replace(slot, () => content);
  }
  return html;
}

const server = createServer(async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  const path = request.url.split('?', 1)[0];
  const method = request.method;
  try {
    if (path.startsWith('/api/')) {
      const site = request.headers['sec-fetch-site'];
      if (request.headers.host !== new URL(origin).host || (site && !['same-origin', 'none'].includes(site))
        || (method !== 'GET' && request.headers.origin !== origin)) {
        return json(response, 403, { error: 'Use the local app at ' + origin + '.' });
      }
      response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      const route = serves('playground') && playgroundRoutes.get(method + ' ' + path);
      if (route) return await route(request, response);
      if (method === 'GET' && path === '/api/traces') return json(response, 200, await listTraces());
      if (method === 'GET' && path.startsWith('/api/traces/')) {
        const trace = await findTrace(path.slice('/api/traces/'.length));
        return trace ? json(response, 200, trace) : json(response, 404, { error: 'Trace not found.' });
      }
      if (['GET', 'DELETE'].includes(method) && /^\/api\/captures(?:\/|$)/.test(path)) {
        return await serveCaptures(request, response);
      }
      if (serves('analysis') && ['GET', 'PUT', 'POST'].includes(method) && /^\/api\/annotations(?:\/|$)/.test(path)) {
        return await serveAnnotations(request, response, path);
      }
    }
    if (method === 'GET' && serves('analysis') && (path === '/analysis' || (path === '/' && !serves('playground')))) {
      response.writeHead(302, { Location: '/analysis/' + request.url.slice(path.length) }).end();
      return;
    }
    if (method === 'GET' && pages.has(path)) {
      const html = await renderPage(pages.get(path));
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
      return;
    }
    if (method === 'GET' && assets.has(path)) {
      const file = await readFile(new URL('.' + path, import.meta.url));
      response.writeHead(200, { 'Content-Type': contentTypes[path.split('.').at(-1)] }).end(file);
      return;
    }
    json(response, 404, { error: 'Route not found.' });
  } catch {
    if (!response.headersSent) json(response, 500, { error: 'Local server error.' });
    else response.end();
  }
});
const port = Number(process.env.PORT || 3210);
server.on('error', error => {
  console.error(error.code === 'EADDRINUSE'
    ? `Port ${port} is in use, maybe by another copy of this app. Stop it, or set PORT to another number.` : error.message);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => {
  origin = 'http://localhost:' + server.address().port;
  for (const [app, [name, link]] of Object.entries(apps)) if (serves(app)) console.error(name + ': ' + origin + link);
});
