export default function PageHeader({
  title,
  subtitle,
  actions,
  liveSubtitle = false,
}: {
  title: string;
  subtitle?: React.ReactNode;
  actions?: React.ReactNode;
  /** Read out when it changes — a search's result count (S82, D2-12). */
  liveSubtitle?: boolean;
}) {
  return (
    <header className="mb-6 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <h1 className="font-heading text-[1.75rem] leading-tight font-medium tracking-[-0.045em]">{title}</h1>
        {subtitle && (
          <p className="mt-1 text-sm text-muted-foreground" aria-live={liveSubtitle ? "polite" : undefined}>
            {subtitle}
          </p>
        )}
      </div>
      {actions && <div className="flex min-w-0 flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
