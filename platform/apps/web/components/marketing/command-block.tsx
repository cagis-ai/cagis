"use client";
import { useState } from "react";
import { Check, Copy } from "lucide-react";

// A copyable terminal block for the marketing pages. `lines` render (with simple # comment dimming);
// `copyText` is what the Copy button puts on the clipboard (defaults to the joined lines).
export function CommandBlock({ lines, copyText }: { lines: string[]; copyText?: string }) {
  const [copied, setCopied] = useState(false);
  const text = copyText ?? lines.join("\n");
  return (
    <div className="relative min-w-0 max-w-full rounded-xl border border-border bg-sidebar p-5 font-mono text-sm text-white/90 shadow-card">
      <button
        type="button"
        onClick={() => { navigator.clipboard?.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }}
        aria-label="Copy commands"
        className="absolute right-3 top-3 inline-flex items-center gap-1 rounded-md border border-white/20 px-2 py-1 text-[11px] text-white/80 transition-colors hover:bg-white/10"
      >
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />} {copied ? "Copied" : "Copy"}
      </button>
      {/* overflow-wrap:anywhere (not break-word): only `anywhere` lowers the block's MIN-content width, so a
          long URL or flag can wrap instead of forcing a grid/flex parent wider than a phone screen. */}
      <pre className="overflow-x-auto whitespace-pre-wrap pr-16 leading-relaxed [overflow-wrap:anywhere]">
        {lines.map((l, i) => (
          <div key={i} className={l.trimStart().startsWith("#") ? "text-sidebar-muted" : undefined}>{l || " "}</div>
        ))}
      </pre>
    </div>
  );
}
