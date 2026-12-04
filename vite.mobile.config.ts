import { defineConfig } from 'vite';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createCloudApp } from './src/cloud/worker.ts';
import type { D1DatabaseLike, D1PreparedStatementLike, D1ResultLike } from './src/cloud/d1Types.ts';

function localCloudPreview(): Plugin {
  const MAX_DEV_BODY_BYTES = 128 * 1024;

  return {
    name: 'detour-local-cloud-preview',
    configureServer(server) {
      const sqlite = new DatabaseSync(':memory:');
      sqlite.exec(readFileSync(new URL('./migrations/0001_init.sql', import.meta.url), 'utf8'));
      sqlite.exec(readFileSync(new URL('./migrations/0002_recovery_codes.sql', import.meta.url), 'utf8'));

      const makeStmt = (query: string, params: unknown[] = []): D1PreparedStatementLike => ({
        bind: (...values) => makeStmt(query, values),
        async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
          const row = sqlite.prepare(query).get(...(params as never[])) as Record<string, unknown> | undefined;
          if (!row) return null;
          return (column ? row[column] : row) as T;
        },
        async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
          return { results: sqlite.prepare(query).all(...(params as never[])) as T[], success: true };
        },
        async run(): Promise<D1ResultLike> {
          sqlite.prepare(query).run(...(params as never[]));
          return { results: [], success: true };
        },
      });

      const db: D1DatabaseLike = {
        prepare: (query) => makeStmt(query),
        async batch<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<D1ResultLike<T>[]> {
          sqlite.exec('BEGIN');
          try {
            const results: D1ResultLike<T>[] = [];
            for (const stmt of statements) results.push((await stmt.run()) as D1ResultLike<T>);
            sqlite.exec('COMMIT');
            return results;
          } catch (error) {
            sqlite.exec('ROLLBACK');
            throw error;
          }
        },
      };

      const cloudApp = createCloudApp({
        DB: db,
        JWT_SECRET: 'local-mobile-preview-secret-key-0123456789',
        COMMUNITY_NAME: 'One Small Detour',
      });

      server.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith('/api/')) { next(); return; }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let oversized = false;
        req.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_DEV_BODY_BYTES) {
            oversized = true;
            res.statusCode = 413;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Request payload is too large.', code: 'payload_too_large' }));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('error', (error: unknown) => {
          console.error('Local cloud preview request stream error:', error);
          if (!res.writableEnded) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Request stream failed.' }));
          }
        });
        req.on('end', () => {
          if (oversized || res.writableEnded) return;
          const url = new URL(req.url!, `http://${req.headers.host ?? '127.0.0.1'}`);
          const headers = new Headers();
          for (const [k, v] of Object.entries(req.headers)) {
            if (typeof v === 'string') headers.set(k, v);
          }
          const body = chunks.length && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
          const request = new Request(url, { method: req.method ?? 'GET', headers, ...(body ? { body } : {}) });
          void Promise.resolve(cloudApp.fetch(request)).then(async (response) => {
            res.statusCode = response.status;
            response.headers.forEach((value, key) => res.setHeader(key, value));
            res.end(Buffer.from(await response.arrayBuffer()));
          }).catch((error: unknown) => {
            console.error('Local cloud preview handler error:', error);
            res.statusCode = 500;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'Internal preview server error.' }));
          });
        });
      });
    },
  };
}

export default defineConfig({
  root: 'src/client',
  base: './',
  publicDir: '../../public',
  define: {
    'import.meta.env.VITE_STANDALONE': JSON.stringify('true'),
  },
  plugins: [react(), localCloudPreview()],
  build: {
    outDir: '../../dist/mobile',
    emptyOutDir: true,
    rollupOptions: {
      input: 'src/client/index.html',
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5190,
    strictPort: true,
  },
});
