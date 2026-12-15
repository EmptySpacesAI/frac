// Plain-English "what is this report for" line shown under the PageHeader on
// each Reports page. Aimed at a non-accountant founder — should answer
// "when would I open this?" in one sentence.
export default function ReportIntro({ children }: { children: React.ReactNode }) {
  return <p className="mb-6 max-w-3xl text-sm leading-relaxed text-muted-foreground">{children}</p>;
}
