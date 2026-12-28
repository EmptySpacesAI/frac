// Classes for the statements that are one wide table (the P&L by column or
// compared, the budget): the pieces are components/ui/table's, set the way a
// statement reads. Each row is ruled above, not below, so a section's heading
// and its total sit flush; and a row's first cell stays put while the figures
// scroll, on the card's own background, so the row hover is off.

/** An account's row, or a total's. */
export const ROW = "border-t border-b-0 hover:bg-transparent";
/** The band that names a section, and the heading cell across it. */
export const SECTION_ROW = "border-b-0 bg-muted/50 hover:bg-muted/50";
export const SECTION_HEAD = "h-auto px-4 py-2 text-xs text-muted-foreground";
/** A column's heading. */
export const COLUMN_HEAD = "h-auto py-2 text-xs text-muted-foreground";
/** For a table body whose last row is ruled: on its own the body drops the last row's border. */
export const LAST_ROW_RULED = "[&_tr:last-child]:border-t";
export const LAST_ROW_RULED_HEAVY = "[&_tr:last-child]:border-t-2";
