"use client";
import { PolicyManager } from "@/components/policy-manager";

export default function PolicyPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Policy</h1>
        <p className="text-muted-foreground">Auto-decide common calls; everything else escalates for approval.</p>
      </div>
      <PolicyManager />
    </div>
  );
}
