#!/usr/bin/env node
/**
 * Tiny local forward proxy for the opencode-go OpenAI-compatible endpoint.
 *
 * That endpoint requires an `x-opencode-session` header, which OpenMAIC's
 * provider configuration cannot set. This proxy injects it. It is meant for
 * a single-user local installation only: it listens on loopback and takes its
 * upstream key from OPENCODE_GO_API_KEY (never from a file in the repo).
 *
 *   OPENCODE_GO_API_KEY=... node scripts/openmaic-local-proxy.mjs
 *   # then in openmaic.yml:
 *   #   opencode-go:
 *   #     preset: openai-compatible
 *   #     baseUrl: http://127.0.0.1:4141/v1
 */

import { createServer } from 'node:http';

const PORT = Number(process.env.OPENMAIC_GO_PROXY_PORT ?? 4141);
const UPSTREAM = (
  process.env.OPENCODE_GO_BASE_URL ?? 'https://opencode.ai/zen/go/v1'
).replace(/\/$/, '');
const SESSION = process.env.OPENCODE_GO_SESSION ?? 'openmaic-local';
const KEY = process.env.OPENCODE_GO_API_KEY;

if (!KEY) {
  console.error('OPENCODE_GO_API_KEY is required');
  process.exit(1);
}

const server = createServer((req, res) => {
  const upstreamPath = (req.url ?? '/').replace(/^\/v1/, '');
  const headers = { ...req.headers };
  delete headers.host;
  delete headers['content-length'];
  headers.authorization = `Bearer ${KEY}`;
  headers['x-opencode-session'] = SESSION;

  void (async () => {
    try {
      const upstream = await fetch(`${UPSTREAM}${upstreamPath}`, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req,
        // Node 22 accepts a web ReadableStream as the request body.
        duplex: 'half',
      });
      const responseHeaders = {};
      upstream.headers.forEach((value, name) => {
        if (name === 'content-encoding' || name === 'transfer-encoding' || name === 'connection') {
          return;
        }
        responseHeaders[name] = value;
      });
      res.writeHead(upstream.status, responseHeaders);
      if (upstream.body) {
        for await (const chunk of upstream.body) {
          res.write(chunk);
        }
      }
      res.end();
    } catch (error) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error instanceof Error ? error.message : error) }));
    }
  })();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`opencode-go local proxy on http://127.0.0.1:${PORT}/v1 -> ${UPSTREAM}`);
});
