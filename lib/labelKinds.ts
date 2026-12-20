// The three kinds of label and their words. Apart from lib/labels.ts, which
// reads the database, so a client component can use them.

export const LABEL_KINDS = ["CLASS", "LOCATION", "TAG"] as const;
export type LabelKind = (typeof LABEL_KINDS)[number];

export const LABEL_WORDS: Record<LabelKind, { one: string; many: string; title: string }> = {
  CLASS: { one: "class", many: "classes", title: "Classes" },
  LOCATION: { one: "location", many: "locations", title: "Locations" },
  TAG: { one: "tag", many: "tags", title: "Tags" },
};

export type LabelOption = { id: string; kind: LabelKind; name: string; isArchived: boolean };

/** In a filter, the transactions with no class, or with no location. */
export const NO_LABEL = "none";
