#!/usr/bin/env node
/**
 * Tiny local forward proxy for the providers that need a non-standard seam.
 *
 *   /v1/chat/completions   -> opencode-go, injecting x-opencode-session
 *   /v1/images/generations -> Token Plan native image API (OpenAI-shaped reply)
 *   /v1/audio/speech       -> Token Plan native TTS API (audio bytes reply)
 *
 * Loopback only, single-user local installation. Keys come from the
 * environment (.env.local), never from a file in the repo.
 */

import { createServer } from 'node:http';

const PORT = Number(process.env.OPENMAIC_GO_PROXY_PORT ?? 4141);
const GO_ROOT = (process.env.OPENCODE_GO_BASE_URL ?? 'https://opencode.ai/zen/go/v1').replace(/\/$/, '');
const GO_SESSION = process.env.OPENCODE_GO_SESSION ?? 'openmaic-local';
const GO_KEY = process.env.OPENCODE_GO_API_KEY;
const BAILIAN_ROOT = (
  process.env.BAILIAN_BASE_URL ?? 'https://token-plan.cn-beijing.maas.aliyuncs.com'
).replace(/\/$/, '');
const BAILIAN_KEY = process.env.BAILIAN_API_KEY;
const TTS_VOICE = process.env.BAILIAN_TTS_VOICE ?? 'longanhuan_v3.6';
const TTS_MODEL = process.env.BAILIAN_TTS_MODEL ?? 'qwen-audio-3.0-tts-plus';

const json = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
};

const readJson = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
};

const server = createServer((req, res) => {
  const path = (req.url ?? '/').split('?')[0];
  const relative = path.replace(/^\/v1/, '');

  void (async () => {
    try {
      // --- image generation (Token Plan native API, OpenAI-compatible reply) ---
      if (relative.startsWith('/images/generations')) {
        if (!BAILIAN_KEY) return json(res, 500, { error: 'BAILIAN_API_KEY is required' });
        const body = await readJson(req);
        const upstream = await fetch(
          `${BAILIAN_ROOT}/api/v1/services/aigc/multimodal-generation/generation`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${BAILIAN_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: body.model ?? 'qwen-image-3.0-pro',
              input: { messages: [{ role: 'user', content: [{ text: body.prompt }] }] },
              parameters: body.size ? { size: String(body.size).replace('x', '*') } : {},
            }),
            signal: AbortSignal.timeout(120000),
          },
        );
        const native = await upstream.json();
        if (!upstream.ok) return json(res, upstream.status, native);
        const content = native.output?.choices?.[0]?.message?.content ?? [];
        const image = content.find((item) => item.image)?.image;
        if (!image) return json(res, 502, { error: 'No image in upstream response' });
        return json(res, 200, {
          created: Math.floor(Date.now() / 1000),
          data: [{ url: image }],
          usage: native.usage ?? {},
        });
      }

      // --- text to speech (Token Plan native API -> raw audio bytes) ---
      if (relative.startsWith('/audio/speech')) {
        if (!BAILIAN_KEY) return json(res, 500, { error: 'BAILIAN_API_KEY is required' });
        const body = await readJson(req);
        const upstream = await fetch(`${BAILIAN_ROOT}/api/v1/services/audio/tts/SpeechSynthesizer`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${BAILIAN_KEY}`, 'Content-Type': 'application/json' },
          // OpenMAIC's openai-tts preset sends OpenAI's default voice/model
          // names; Token Plan's native API only accepts its own IDs. Always
          // map to the configured Bailian voice/model regardless of what the
          // client asked for.
          body: JSON.stringify({
            model: TTS_MODEL,
            input: {
              text: body.input ?? body.text ?? '',
              voice: TTS_VOICE,
              format: 'mp3',
              sample_rate: 22050,
            },
          }),
          signal: AbortSignal.timeout(120000),
        });
        const native = await upstream.json();
        if (!upstream.ok) return json(res, upstream.status, native);
        const url = native.output?.audio?.url;
        if (!url) return json(res, 502, { error: 'No audio URL in upstream response' });
        const audio = await fetch(url, { signal: AbortSignal.timeout(120000) });
        const bytes = Buffer.from(await audio.arrayBuffer());
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': bytes.length });
        return res.end(bytes);
      }

      // --- chat completions (opencode-go requires x-opencode-session) ---
      if (relative.startsWith('/chat/completions')) {
        if (!GO_KEY) return json(res, 500, { error: 'OPENCODE_GO_API_KEY is required' });
        const headers = { ...req.headers };
        delete headers.host;
        delete headers['content-length'];
        headers.authorization = `Bearer ${GO_KEY}`;
        headers['x-opencode-session'] = GO_SESSION;
        const upstream = await fetch(`${GO_ROOT}${relative}`, {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req,
          duplex: 'half',
        });
        const responseHeaders = {};
        upstream.headers.forEach((value, name) => {
          if (['content-encoding', 'transfer-encoding', 'connection'].includes(name)) return;
          responseHeaders[name] = value;
        });
        res.writeHead(upstream.status, responseHeaders);
        if (upstream.body) for await (const chunk of upstream.body) res.write(chunk);
        return res.end();
      }

      return json(res, 404, { error: `Unknown route: ${path}` });
    } catch (error) {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error instanceof Error ? error.message : error) }));
    }
  })();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`openmaic local proxy on http://127.0.0.1:${PORT}/v1 (chat / image / tts)`);
});
