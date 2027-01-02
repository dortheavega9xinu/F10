import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createMetaApiApp } from './api/_metaApp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function createServer() {
  const app = createMetaApiApp();

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      plugins: [
        {
          name: 'disable-vite-hmr-client',
          enforce: 'post',
          transform(code, id) {
            if (id.includes('vite/dist/client/client.mjs')) {
              return code.replace(
                /async connect\(handlers\)\s*\{[\s\S]*?wsTransport\.send\(data\);\s*\}/,
                'async connect() {}, async disconnect() {}, send() {}'
              );
            }
            return null;
          },
        },
      ],
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname);
    const publicDir = fs.existsSync(path.join(distDir, 'index.html'))
      ? distDir
      : path.resolve(__dirname, 'dist');
    app.use(express.static(publicDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(publicDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`F10 server listening on port ${port}`);
  });

  // Gently drain queued Image Post & Reel Schedule jobs in the background on long-lived Node servers
  const locals = app.locals as {
    runPhotoQueueSweep?: () => Promise<unknown>;
    runReelQueueSweep?: () => Promise<unknown>;
  };
  if (typeof locals.runPhotoQueueSweep === 'function' || typeof locals.runReelQueueSweep === 'function') {
    let sweepInFlight = false;
    const timer = setInterval(() => {
      if (sweepInFlight) return;
      sweepInFlight = true;
      Promise.allSettled([
        locals.runPhotoQueueSweep ? locals.runPhotoQueueSweep() : Promise.resolve(),
        locals.runReelQueueSweep ? locals.runReelQueueSweep() : Promise.resolve(),
      ]).finally(() => {
        sweepInFlight = false;
      });
    }, 30_000);
    timer.unref?.();
  }
}

void createServer();
