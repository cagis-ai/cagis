import { Fragment } from "react";
import { cn } from "@/lib/utils";

/**
 * Inline code that wraps only at its spaces. A browser may break a line after any hyphen, which splits a flag
 * like --all-agents into "--" / "all-agents" on a phone; each word here is kept whole (copying the text still
 * yields exactly `children`). Plain JSX children — React escapes them.
 */
export function InlineCode({ children, className }: { children: string; className?: string }) {
  return (
    <code className={cn("rounded bg-secondary px-1 py-0.5 font-mono", className)}>
      {children.split(" ").map((word, i) => (
        <Fragment key={i}>
          {i > 0 && " "}
          <span className="whitespace-nowrap">{word}</span>
        </Fragment>
      ))}
    </code>
  );
}
