import { Pool, type PoolClient, type PoolConfig } from "pg";

/** Past this long unused, a connection is asked whether it is still there before it is given out. */
const ASK_AFTER_MS = 10_000;
const ANSWER_WITHIN_MS = 3_000;

type Done = (release?: Error | boolean) => void;
type Callback = (err: Error | undefined, client: PoolClient | undefined, done: Done) => void;

/**
 * A pool for a serverless host, which freezes the process between requests:
 * no timer runs meanwhile, so a connection the database has long since closed
 * is still in the pool on waking, and the first query on it fails. One that
 * has sat unused is tried first, and replaced if it doesn't answer.
 */
export class ThawingPool extends Pool {
  private lastUsed = new WeakMap<PoolClient, number>();

  constructor(config: PoolConfig) {
    super(config);
    this.on("release", (_err, client) => this.lastUsed.set(client, Date.now()));
    // An idle connection dropped by the server is the pool's to forget, not a crash.
    this.on("error", (e) => console.warn("[db] an idle connection closed:", e.message));
  }

  connect(): Promise<PoolClient>;
  connect(callback: Callback): void;
  connect(callback?: Callback): Promise<PoolClient> | void {
    const client = this.live();
    if (!callback) return client;
    client.then(
      (c) => callback(undefined, c, c.release.bind(c)),
      (e: Error) => callback(e, undefined, () => {})
    );
  }

  private async live(): Promise<PoolClient> {
    for (;;) {
      const client = await super.connect();
      const used = this.lastUsed.get(client);
      if (used === undefined || Date.now() - used < ASK_AFTER_MS) return client;
      if (await answers(client)) return client;
      client.release(true);
    }
  }
}

async function answers(client: PoolClient): Promise<boolean> {
  // The pool stops listening once it gives a connection out, and an "error"
  // nobody hears ends the process. A dead one keeps this: it may fail again.
  const heard = () => {};
  client.on("error", heard);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), ANSWER_WITHIN_MS);
  });
  const asked = client.query("SELECT 1").then(
    () => true,
    () => false
  );
  try {
    const alive = await Promise.race([asked, late]);
    if (alive) client.removeListener("error", heard);
    return alive;
  } finally {
    clearTimeout(timer);
  }
}
