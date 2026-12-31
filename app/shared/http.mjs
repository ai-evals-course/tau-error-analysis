export function json(response, status, payload) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(payload));
}

export async function readJson(request, limit) {
  if (request.headers['content-type']?.split(';', 1)[0] !== 'application/json') {
    return { status: 415, error: 'Send a JSON request.' };
  }
  let body = '';
  request.setEncoding('utf8');
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > limit) return { status: 413, error: 'The request is too large.' };
  }
  try {
    return { body: JSON.parse(body) };
  } catch {
    return { status: 400, error: 'Invalid JSON in the request.' };
  }
}

export function startJsonLines(response) {
  response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' });
  return item => response.write(JSON.stringify(item) + '\n');
}
