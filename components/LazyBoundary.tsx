"use client";

import { Component, type ReactNode } from "react";

/**
 * A file that couldn't be fetched: the connection dropped, or a deploy took
 * the file away since the page loaded. Webpack names the error; the others
 * only word it.
 */
function isLoadFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "ChunkLoadError" || /loading (css )?chunk|failed to load chunk|dynamically imported module/i.test(error.message))
  );
}

/**
 * Around a part fetched the first time it is opened (next/dynamic). A fetch
 * that fails is thrown while the part is drawn, and with nothing nearer to
 * catch it the whole app gives way to the error page, a half-written form
 * with it: a toast-sized problem, as lib/runAction.ts says of an action that
 * throws. Here the part is left out and `onError` is told, to close what was
 * opening and say so. Any other error is not this one's to hide, and goes on up.
 */
export default class LazyBoundary extends Component<{ onError: () => void; children: ReactNode }, { failed: boolean; error: unknown }> {
  state = { failed: false, error: null as unknown };

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, error };
  }

  componentDidCatch(error: unknown) {
    if (isLoadFailure(error)) this.props.onError();
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (!isLoadFailure(this.state.error)) throw this.state.error;
    return null;
  }
}
