"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { apiJson } from "@/lib/api";
import { Dialog } from "@/components/ui/dialog";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";
import { Loader2, ArrowRight } from "lucide-react";

export type DrillColumn = { header: string; cell: (row: any) => React.ReactNode; align?: "right" };

// Reusable drill-down: click a stat → see the underlying rows. Give it either a `path` (fetched via
// apiJson; accepts an array or a { rows } envelope) or in-memory `rows`, a column spec, and an optional
// "View all →" deep-link to the full page. Handles loading / empty / error. Widens the base Dialog so a
// table fits. This is the single shared pattern behind every clickable tile/row.
export function DrillDown({
  open, onClose, title, description, path, rows: staticRows, columns, viewAllHref, viewAllLabel = "View all", emptyText = "Nothing to show for this window.",
}: {
  open: boolean; onClose: () => void; title: string; description?: React.ReactNode;
  path?: string; rows?: any[]; columns: DrillColumn[]; viewAllHref?: string; viewAllLabel?: string; emptyText?: string;
}) {
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (!open) return;
    if (staticRows) { setRows(staticRows); setTotal(staticRows.length); setLoading(false); setErr(""); return; }
    if (!path) return;
    setLoading(true); setErr(""); setTotal(null);
    apiJson<any>(path)
      .then((d) => { const rs = Array.isArray(d) ? d : d.rows || []; setRows(rs); setTotal(typeof d?.total === "number" ? d.total : rs.length); })
      .catch((e) => setErr(e.message))
      .finally(() => setLoading(false));
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [open, path]);

  return (
    <Dialog open={open} onClose={onClose} title={title} description={description} className="max-w-3xl">
      {loading ? (
        <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</div>
      ) : err ? (
        <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{err}</div>
      ) : rows.length === 0 ? (
        <div className="py-10 text-center text-sm text-muted-foreground">{emptyText}</div>
      ) : (
        <div className="max-h-[55vh] overflow-y-auto rounded-md border">
          <Table>
            <THead><TR className="border-b">{columns.map((c, i) => <TH key={i} className={c.align === "right" ? "text-right" : ""}>{c.header}</TH>)}</TR></THead>
            <TBody>
              {rows.map((r, ri) => (
                <TR key={r.id ?? ri}>{columns.map((c, ci) => <TD key={ci} className={c.align === "right" ? "text-right tabular-nums" : ""}>{c.cell(r)}</TD>)}</TR>
              ))}
            </TBody>
          </Table>
        </div>
      )}
      {(viewAllHref || total != null) && (
        <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
          <span>{total != null && rows.length > 0 ? `Showing ${rows.length}${total > rows.length ? ` of ${total}` : ""}` : ""}</span>
          {viewAllHref && (
            <Link href={viewAllHref} className="inline-flex items-center gap-1 text-sm text-primary hover:underline" onClick={onClose}>
              {viewAllLabel} <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          )}
        </div>
      )}
    </Dialog>
  );
}
