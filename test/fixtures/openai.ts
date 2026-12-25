import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after } from "node:test";
import { defaultConfig } from "../../src/config.ts";
import { OpenAIProvider } from "../../src/providers/openai/provider.ts";
import { ProviderRegistry } from "../../src/providers/registry.ts";
import { ProviderStore } from "../../src/providers/store.ts";

interface Received {
  path: string;
  auth: string | undefined;
  body: Record<string, unknown> | undefined;
}

type Handler = (req: Received, res: ServerResponse) => void;

const servers: Array<ReturnType<typeof createServer>> = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

/** An OpenAI-compatible server that lists `models` and answers chats with `chat`. */
export async function fakeServer(models: unknown[], chat: Handler) {
  const received: Received[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const r: Received = {
        path: req.url ?? "",
        auth: req.headers.authorization,
        body: text ? (JSON.parse(text) as Record<string, unknown>) : undefined,
      };
      received.push(r);
      if (r.path === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: models }));
      } else if (r.path === "/v1/chat/completions") {
        chat(r, res);
      } else {
        res.writeHead(404).end();
      }
    });
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", () => ok()));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, received };
}

export function sse(res: ServerResponse, chunks: unknown[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end("data: [DONE]\n\n");
}

export const delta = (d: Record<string, unknown>, finish: string | null = null) => ({
  choices: [{ index: 0, delta: d, finish_reason: finish }],
});

export function setup(...logins: Array<{ name: string; baseUrl: string; apiKey?: string }>) {
  const store = new ProviderStore(
    path.join(mkdtempSync(path.join(tmpdir(), "conduit-openai-")), "providers.json"),
  );
  const entries = logins.map((l) => store.add({ type: "openai", ...l }));
  const registry = new ProviderRegistry(store, defaultConfig());
  const provider = new OpenAIProvider(defaultConfig().openai, registry);
  return { store, registry, provider, entries };
}
