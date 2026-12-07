import { cn } from "@/lib/utils";

/**
 * "Churn" as the TV and iPhone apps' icon draws it: rounded, heavy, peach,
 * slightly tight, with a soft glow. Size it with a text size class.
 */
export function Wordmark({ className }: { className?: string }) {
  return <span className={cn("churn-wordmark", className)}>Churn</span>;
}
