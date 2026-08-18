"use client";
import { useState } from "react";
import { CheckCircle2, ArrowRight, Loader2 } from "lucide-react";

const API = process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8091";
const FIELD = "w-full rounded-lg border border-input bg-card px-3.5 py-2.5 text-sm shadow-card outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/20";

export function ContactForm() {
  const [sent, setSent] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ name: "", email: "", company: "", agents: "", message: "", website: "" });
  const set = (k: string) => (e: any) => setForm((f) => ({ ...f, [k]: e.target.value }));

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      const res = await fetch(`${API}/v1/contact`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(form),
      });
      if (!res.ok) {
        const msg = await res.json().catch(() => null);
        setError(msg?.message || "Something went wrong — please try again, or email us directly.");
        setLoading(false);
        return;
      }
      setSent(true);
    } catch {
      setError("Couldn't reach the server. Please try again in a moment.");
      setLoading(false);
    }
  }

  if (sent) {
    return (
      <div className="rounded-2xl border border-success/30 bg-success/5 p-8 text-center shadow-card">
        <div className="mx-auto grid h-12 w-12 place-items-center rounded-full bg-success/15 text-success"><CheckCircle2 className="h-7 w-7" /></div>
        <h3 className="mt-4 font-display text-xl font-bold">Thanks — we'll be in touch.</h3>
        <p className="mx-auto mt-2 max-w-sm text-sm text-muted-foreground">
          A CAGIS.ai security engineer will reach out within one business day to scope a demo around your
          environment and outcomes.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="rounded-2xl border border-border bg-card p-6 shadow-card sm:p-8">
      {error && <div className="mb-4 rounded-lg bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive">{error}</div>}
      {/* honeypot — hidden from users; bots that fill it are dropped server-side */}
      <input type="text" name="website" tabIndex={-1} autoComplete="off" value={form.website} onChange={set("website")} className="hidden" aria-hidden="true" />
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="text-sm font-medium">
          Full name
          <input required value={form.name} onChange={set("name")} className={`mt-1.5 ${FIELD}`} placeholder="Jane Doe" />
        </label>
        <label className="text-sm font-medium">
          Work email
          <input required type="email" value={form.email} onChange={set("email")} className={`mt-1.5 ${FIELD}`} placeholder="jane@company.com" />
        </label>
        <label className="text-sm font-medium">
          Company
          <input value={form.company} onChange={set("company")} className={`mt-1.5 ${FIELD}`} placeholder="Company, Inc." />
        </label>
        <label className="text-sm font-medium">
          AI agents to govern
          <select value={form.agents} onChange={set("agents")} className={`mt-1.5 ${FIELD}`}>
            <option value="">Select a range</option>
            <option>1–25</option>
            <option>26–100</option>
            <option>101–500</option>
            <option>500+</option>
          </select>
        </label>
      </div>
      <label className="mt-4 block text-sm font-medium">
        What are you looking to protect or govern?
        <textarea value={form.message} onChange={set("message")} rows={4} className={`mt-1.5 ${FIELD} resize-none`} placeholder="Secrets in prompts, dangerous shell actions, AI spend, compliance coverage…" />
      </label>
      <button type="submit" disabled={loading} className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-brand-gradient px-6 py-3 text-sm font-semibold text-white shadow-card transition-transform hover:-translate-y-0.5 disabled:opacity-70 sm:w-auto">
        {loading ? <><Loader2 className="h-4 w-4 animate-spin" /> Sending…</> : <>Request a demo <ArrowRight className="h-4 w-4" /></>}
      </button>
      <p className="mt-3 text-xs text-muted-foreground">No spam. We'll only use your details to arrange the demo.</p>
    </form>
  );
}
