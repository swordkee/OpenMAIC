/**
 * Embedded PostgreSQL (PGlite) adapter for OpenMAIC's server persistence.
 *
 * OpenMAIC's persistence layer speaks the `pg` Pool surface: `query(text,
 * params)`, `connect()` -> client with `query()`/`release()`, `end()` and
 * `on()`. PGlite is a full PostgreSQL compiled to WASM: it accepts the same
 * `$1` placeholders, SQL, types, advisory locks and PL/pgSQL, so no SQL
 * translation is needed. This file only supplies the Pool-shaped surface and
 * keeps one PGlite instance per data directory per process.
 *
 * Use a file URL as DATABASE_URL, for example:
 *   DATABASE_URL=file:/home/swordkee/OpenMAIC/.data/pglite
 * `pglite:` and `sqlite:` are accepted as aliases so the same deployment can
 * be described without naming a PostgreSQL server.
 */

import { mkdir } from 'node:fs/promises';
import path from 'node:path';

interface PgliteInstance {
  // The concrete type is imported dynamically below; keeping it structural
  // avoids pulling WASM into every server bundle that imports this module.
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }>;
  close(): Promise<void>;
}

interface PgliteModule {
  PGlite: (new (dataDir?: string) => PgliteInstance) & {
    create?: (dataDir?: string) => Promise<PgliteInstance>;
  };
}

interface SocketServer {
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** Data directory for an embedded-DB URL, or undefined for a TCP PostgreSQL URL. */
export function pgliteDataDir(connectionString: string): string | undefined {
  const raw = connectionString.trim();
  if (raw === '') return undefined;
  if (/^(pglite|file|sqlite):/i.test(raw)) {
    try {
      // `pglite:` / `sqlite:` are aliases for the same file-backed engine.
      const normalized = raw.replace(/^(pglite|sqlite):/i, 'file:');
      const url = new URL(normalized);
      const pathname = decodeURIComponent(url.pathname);
      // A Windows drive letter in a file URL (`file:C:/x` or `file:///C:/x`)
      // becomes `/C:/x` as a URL path. Resolving that as POSIX would produce
      // `C:\C:\x` on Windows. Keep the drive letter instead.
      const drivePath = pathname.match(/^\/([A-Za-z]:\/.*)$/);
      if (drivePath) return path.resolve(drivePath[1]);
      const host = url.hostname && url.hostname !== '.' ? url.hostname : '';
      return path.resolve(host ? `/${host}${pathname}` : pathname || '/');
    } catch {
      return undefined;
    }
  }
  // A bare Windows path is also accepted (the desktop launcher uses this form).
  if (/^[A-Za-z]:[\\/]/.test(raw)) return path.resolve(raw);
  if (raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../')) {
    return path.resolve(process.cwd(), raw);
  }
  return undefined;
}

export const isPgliteConnectionString = (connectionString: string): boolean =>
  pgliteDataDir(connectionString) !== undefined;

interface InstanceHandle {
  promise: Promise<PgliteInstance>;
  refs: number;
  socketServer?: SocketServer;
}

const instances = new Map<string, InstanceHandle>();

function openInstance(dataDir: string): Promise<PgliteInstance> {
  const existing = instances.get(dataDir);
  if (existing) {
    existing.refs += 1;
    return existing.promise;
  }
  const opening = (async () => {
    await mkdir(dataDir, { recursive: true });
    const mod: PgliteModule = await import('@electric-sql/pglite');
    const db = mod.PGlite.create
      ? await mod.PGlite.create(dataDir)
      : new mod.PGlite(dataDir);
    // PGlite queues queries until its WASM/FS is ready, but awaiting the
    // readiness here gives a clear error at boot instead of at first request.
    // 0.6.x exposes `waitReady` as a promise; older builds exposed a function.
    const ready = (db as unknown as { waitReady?: unknown }).waitReady;
    if (typeof ready === 'function') {
      await (ready as () => Promise<void>).call(db);
    } else if (ready && typeof (ready as Promise<void>).then === 'function') {
      await ready;
    }
    // Optional PostgreSQL wire endpoint for read-only GUI clients (e.g. DBeaver/dbx).
    // It serves the SAME instance, so no second process opens the data directory.
    const socketPort = Number(process.env.OPENMAIC_PGLITE_SOCKET_PORT ?? 0);
    if (socketPort > 0) {
      const socketMod = await import('@electric-sql/pglite-socket');
      const SocketServerCtor = (socketMod as unknown as {
        PGLiteSocketServer?: new (options: {
          db: PgliteInstance;
          port: number;
          host: string;
        }) => SocketServer;
      }).PGLiteSocketServer;
      if (SocketServerCtor) {
        const server = new SocketServerCtor({ db, port: socketPort, host: '127.0.0.1' });
        await server.start();
        instances.get(dataDir)!.socketServer = server;
        console.info(`[pglite] PostgreSQL wire endpoint on 127.0.0.1:${socketPort}`);
      }
    }
    return db;
  })().catch((error) => {
    instances.delete(dataDir);
    throw error;
  });
  instances.set(dataDir, { promise: opening, refs: 1 });
  return opening;
}

/**
 * A minimal `pg.Pool`-compatible surface backed by one PGlite instance.
 *
 * Deliberately does NOT expose `totalCount`/`idleCount`/`waitingCount`: the
 * storage migration runner uses those to tell a real pool from a single
 * connection, and PGlite is the latter. `nodePostgresTransaction` still gets
 * a client through `connect()`; PGlite serializes its statements, and this
 * deployment is a single-user local install.
 */
export class PglitePool {
  readonly options = { max: 1 };

  private constructor(
    private readonly dbPromise: Promise<PgliteInstance>,
    private readonly dataDir: string,
  ) {}

  static create(connectionString: string): PglitePool {
    const dataDir = pgliteDataDir(connectionString);
    if (!dataDir) throw new Error(`Not an embedded PGlite URL: ${connectionString}`);
    return new PglitePool(openInstance(dataDir), dataDir);
  }

  on(): this {
    return this;
  }

  query<T extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[] }> {
    return this.dbPromise.then((db) => db.query<T>(text, params));
  }

  async connect(): Promise<{ query: PglitePool['query']; release(): void }> {
    const db = await this.dbPromise;
    return {
      query: <T extends Record<string, unknown> = Record<string, unknown>>(
        text: string,
        params?: unknown[],
      ) => db.query<T>(text, params),
      release: () => {},
    };
  }

  async end(): Promise<void> {
    const handle = instances.get(this.dataDir);
    if (!handle) return;
    handle.refs -= 1;
    if (handle.refs > 0) return;
    instances.delete(this.dataDir);
    await handle.promise.catch(() => undefined);
    await handle.socketServer?.stop().catch(() => {});
    const db = await handle.promise.catch(() => undefined);
    if (db) await db.close();
  }
}

/** Flush and close every embedded instance. Call once during process shutdown. */
export async function closeAllPglite(): Promise<void> {
  const pending = [...instances.values()];
  instances.clear();
  for (const handle of pending) {
    await handle.promise.catch(() => undefined);
    await handle.socketServer?.stop().catch(() => {});
    const db = await handle.promise.catch(() => undefined);
    if (db) await db.close();
  }
}
