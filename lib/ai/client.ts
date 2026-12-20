import Anthropic from "@anthropic-ai/sdk";
import { Refused } from "@/lib/result";
import { aiConfig } from "./config";

/**
 * The client both features use. The key and the address are passed outright:
 * left out, the SDK looks for them in other variables and in the machine's own
 * Claude sign-in, and a developer's would be used in place of the server's.
 */
export function aiClient(): Anthropic {
  const { apiKey, baseURL } = aiConfig();
  if (!apiKey) throw new Refused(NOT_CONFIGURED);
  return new Anthropic({ apiKey, baseURL, maxRetries: 1 });
}

const NOT_CONFIGURED = "AI isn't set up on this server.";

export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/**
 * When the model's safety checks decline a request that is only bookkeeping,
 * Anthropic answers it with another of its models instead. Haiku has no such
 * fallback and older models don't know the parameter, so only the models that
 * take it are sent it.
 */
export function fallbackFor(model: string): { betas: string[]; fallbacks: "default" } | Record<string, never> {
  return /^claude-(opus-5|sonnet-5-5|fable-5)/.test(model) ? { betas: [FALLBACK_BETA], fallbacks: "default" } : {};
}

/**
 * Little thinking: both features are quick questions. Models before Claude 4.6
 * refuse the setting (Opus 4.5 aside), and do without it.
 */
export function effortFor(model: string): { effort: "low" } | Record<string, never> {
  return /^claude-(3|haiku-4|sonnet-4-5|sonnet-4-2|sonnet-4-0|opus-4-[01]|opus-4-2)/.test(model) ? {} : { effort: "low" };
}

export const TOO_LONG = "Claude took too long to answer. Try again in a minute.";
export const DECLINED = "Claude declined that one. Try asking in other words.";

/**
 * What to tell the person when a call fails, and the cause in the log: the
 * status and the request's id, never what was asked. Null when the failure
 * isn't the API's, which is then the caller's to report.
 */
export function aiFailure(e: unknown): string | null {
  if (e instanceof Refused) return e.message;
  if (!(e instanceof Anthropic.AnthropicError)) return null;
  const status = e instanceof Anthropic.APIError ? e.status : undefined;
  const id = e instanceof Anthropic.APIError ? e.requestID : undefined;
  console.error(`[ai] ${e.constructor.name}${status ? ` ${status}` : ""}${id ? ` (${id})` : ""}`);
  // Ours first: a deadline passed (an abort), then the SDK's own timeout.
  if (e instanceof Anthropic.APIUserAbortError || e instanceof Anthropic.APIConnectionTimeoutError) {
    return TOO_LONG;
  }
  if (e instanceof Anthropic.APIConnectionError) return "Couldn't reach Claude. Try again in a minute.";
  if (status === 401 || status === 402 || status === 403 || status === 404) {
    return "AI isn't working on this server right now: Anthropic turned the request away. Whoever runs it will find why in its log.";
  }
  if (status === 429 || status === 529) return "Claude is busy right now. Try again in a minute.";
  return "Claude had a problem answering. Try again in a minute.";
}

/**
 * Whether a failed call can have cost anything. One refused outright, or that
 * never got through, didn't; one cut off partway may have.
 */
export function mayHaveCost(e: unknown): boolean {
  if (e instanceof Anthropic.APIUserAbortError || e instanceof Anthropic.APIConnectionTimeoutError) return true;
  if (e instanceof Anthropic.APIError && e.status !== undefined) return false;
  // Never connected, so never asked.
  for (let cause: unknown = e; cause instanceof Error; cause = cause.cause) {
    if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(String((cause as { code?: unknown }).code))) return false;
  }
  return true;
}
