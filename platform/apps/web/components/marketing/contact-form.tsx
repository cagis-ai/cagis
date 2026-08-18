"use client";
import { useState } from "react";
import { CheckCircle2, ArrowRight } from "lucide-react";

const FIELD = "w-full rounded-lg border border-input bg-card px-3.5 py-2.5 text-sm shadow-card outline-none transition-colors focus:border-primary focus:ring-2 focus:ring-primary/20";

export function ContactForm() {
  const [sent, setSent] = useState(false);
  const [form, setForm] = useState({ name: "", email: "", company: "", agents: "", message: "" });
  const set = (k: string) => (e: any) => setForm((f) => ({ ...f, [k]: e.target.value }));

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
    <form
      onSubmit={(e) => { e.preventDefault(); setSent(true); }}
      className="rounded-2xl border border-border bg-card p-6 shadow-card sm:p-8"
    >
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
      <button type="submit" className="mt-5 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-brand-gradient px-6 py-3 text-sm font-semibold text-white shadow-card transition-transform hover:-translate-y-0.5 sm:w-auto">
        Request a demo <ArrowRight className="h-4 w-4" />
      </button>
      <p className="mt-3 text-xs text-muted-foreground">No spam. We'll only use your details to arrange the demo.</p>
    </form>
  );
}
