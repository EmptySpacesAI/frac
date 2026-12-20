// The exports whose headings are known for certain. Pure data, client-safe.
import type { Role, Treatment } from "@/lib/tools/formats";

/** How a file's columns add up to its net: what each column does to it, and what "Sales" already holds. */
export type Reading = {
  /** 1: the column is signed, and added as it is. -1: it is what was taken off, and is subtracted. "off": it takes off a sale, whichever way it is written, and is given back with a refund. */
  discounts: 1 | -1 | "off";
  refunds: 1 | -1 | "off";
  fees: 1 | -1 | "off";
  /** The Sales column already has these in it. */
  includes: { tax: boolean; tips: boolean; shipping: boolean };
};

export type Preset = {
  /** Headings that together mean this export and no other. */
  needs: string[];
  columns: Partial<Record<Role, string[]>>;
  reading: Reading;
  /** What each value of the type column is, in lower case. Any other is guessed or asked about. */
  types?: Record<string, Treatment>;
  /** Rows sharing a number and a day are one sale, a line of it each. */
  byId?: boolean;
  /** What this file can't say, for the person importing it. */
  notes?: string[];
};

export const PRESETS: Record<string, Preset[]> = {};
