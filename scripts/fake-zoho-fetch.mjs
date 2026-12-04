// Test-only network boundary. Every Next process shares the standalone provider.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (/\.(zohoapis|zoho)\.[a-z.]+$/i.test(url.hostname)) {
    return realFetch('http://127.0.0.1:4319/proxy', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: url.href, method: request.method,
        body: ['GET', 'HEAD'].includes(request.method) ? null : await request.text() }),
      signal: request.signal,
    });
  }
  if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && ['3006', '4319'].includes(url.port)) return realFetch(request);
  throw new Error(`[isolated Zoho QA] Refusing external fetch: ${url.origin}`);
};
