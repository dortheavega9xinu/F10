import type { IncomingMessage, ServerResponse } from 'http';

type RequestHandler = (req: IncomingMessage, res: ServerResponse) => unknown;

let cachedApp: RequestHandler | null = null;
let initError: Error | null = null;

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/api/health' && req.method === 'GET') {
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (!cachedApp && !initError) {
    try {
      const mod = await import('./_metaApp.js');
      cachedApp = mod.createMetaApiApp() as unknown as RequestHandler;
    } catch (err) {
      initError =
        err instanceof Error ? err : new Error('Failed to initialize API handler.');
    }
  }

  if (initError || !cachedApp) {
    res.statusCode = 500;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(
      JSON.stringify({
        error: initError?.message || 'API handler failed to initialize.',
      })
    );
    return;
  }

  await cachedApp(req, res);
}
