"use client";
import { PolicyManager } from "@/components/policy-manager";
import { PermissionManager } from "@/components/permission-manager";

export default function PolicyPage() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">Policy</h1>
        <p className="text-muted-foreground">Auto-allow safe calls, deny risky ones, and flag the rest for review.</p>
      </div>
      <PolicyManager />
      <PermissionManager />
    </div>
  );
}
