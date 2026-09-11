"use client";
import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

export type PageNavItem = { id: string; label: string };

// In-page section nav ("On this page") for long dashboard screens — a sticky chip bar that jumps to a
// section instead of scrolling. Each chip targets an element by `id`; give those elements `scroll-mt-24`
// so the sticky bar never covers the heading it lands on. The dashboard scrolls the WINDOW (the sidebar
// is fixed, <main> is only offset), so `sticky top-0` pins to the viewport top cleanly.
//
// Scrollspy: an IntersectionObserver highlights whichever section is nearest the top as you scroll. The
// bar hides itself when there's fewer than two targets (a one-item nav is pointless). Chips are real
// anchors (`<a href="#id">`) so they're keyboard-focusable and work with the browser's find/hash too;
// the click handler adds smooth scrolling + a non-jumping hash update.
export function PageNav({ items, className }: { items: PageNavItem[]; className?: string }) {
  const [active, setActive] = useState<string>("");

  useEffect(() => {
    const els = items.map((i) => document.getElementById(i.id)).filter(Boolean) as HTMLElement[];
    if (els.length < 2) return;
    // Scrollspy: the active section is the LAST one whose top has scrolled up past the sticky bar
    // (offset). Computed from live positions on scroll (rAF-throttled) rather than an IntersectionObserver
    // whose "first intersecting" would wrongly pick the section already scrolled past.
    let raf = 0;
    const OFFSET = 96; // sticky bar height + breathing room (matches the sections' scroll-mt-24)
    const compute = () => {
      raf = 0;
      let cur = els[0].id;
      for (const el of els) if (el.getBoundingClientRect().top - OFFSET <= 1) cur = el.id;
      setActive(cur);
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(compute); };
    compute();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (raf) cancelAnimationFrame(raf);
    };
  }, [items]);

  if (items.length < 2) return null;

  const go = (e: React.MouseEvent, id: string) => {
    e.preventDefault();
    const el = document.getElementById(id);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    setActive(id);
    // Reflect the section in the URL without triggering the browser's own (instant) hash jump.
    if (typeof history !== "undefined") history.replaceState(null, "", `#${id}`);
  };

  return (
    <nav
      aria-label="On this page"
      className={cn(
        "sticky top-0 z-20 mb-4 flex items-center gap-1 overflow-x-auto rounded-xl border bg-background/85 px-2 py-1.5 shadow-card backdrop-blur supports-[backdrop-filter]:bg-background/70",
        className,
      )}
    >
      <span className="shrink-0 pl-1.5 pr-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">On this page</span>
      {items.map((i) => {
        const on = active === i.id;
        return (
          <a
            key={i.id}
            href={`#${i.id}`}
            onClick={(e) => go(e, i.id)}
            aria-current={on ? "true" : undefined}
            className={cn(
              "shrink-0 whitespace-nowrap rounded-full px-3 py-1 text-sm font-medium transition-colors",
              on ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:bg-secondary hover:text-foreground",
            )}
          >
            {i.label}
          </a>
        );
      })}
    </nav>
  );
}
