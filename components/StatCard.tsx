import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { cn } from "@/lib/utils";

export default function StatCard({
  label,
  value,
  emphasized,
  className,
  children,
}: {
  label: string;
  value: React.ReactNode;
  /** The figure the section is about — drawn a little heavier. */
  emphasized?: boolean;
  className?: string;
  /** Detail under the figure (a comparison, a breakdown). */
  children?: React.ReactNode;
}) {
  return (
    <Card size="sm" className={cn(emphasized && "ring-foreground/20", className)}>
      <CardHeader>
        <CardDescription>{label}</CardDescription>
        {/* The size="sm" card sets its title to text-sm with a group-data variant,
            which outranks a plain text-2xl — so override at the same variant. */}
        <CardTitle
          className={cn(
            // Large figures in Geist set tight, as on the Overview (S83).
            "text-2xl tracking-[-0.045em] group-data-[size=sm]/card:text-2xl",
            emphasized ? "font-semibold" : "font-medium"
          )}
        >
          {value}
        </CardTitle>
        {children && <div className="text-xs text-muted-foreground">{children}</div>}
      </CardHeader>
    </Card>
  );
}
