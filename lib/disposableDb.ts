import { systemDb } from "@/lib/db";

let answer: Promise<boolean> | null = null;

/**
 * Whether the app's database says it is a throwaway one: the
 * `frac.disposable` setting docs/development.md → "Local dev" puts on a
 * laptop's, and no production database has. A tunnel to production is
 * localhost too, so the server is asked, not the URL, and one that doesn't
 * say so is taken for real wherever it is hosted. Asked once.
 */
export function onDisposableDatabase(): Promise<boolean> {
  answer ??= systemDb.$queryRaw<Array<{ disposable: boolean }>>`
    SELECT coalesce(current_setting('frac.disposable', true), '') = 'on' AND to_regproc('aurora_version') IS NULL AS disposable`
    .then(([row]) => row?.disposable === true)
    .catch((e) => {
      answer = null;
      throw e;
    });
  return answer;
}
