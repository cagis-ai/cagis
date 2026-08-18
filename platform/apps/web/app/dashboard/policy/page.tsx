"use client";
import { PolicyManager } from "@/components/policy-manager";
import { PermissionManager } from "@/components/permission-manager";
import { ThreatRulesManager } from "@/components/threat-rules-manager";
import { PageHeader } from "@/components/ui/page-header";
import { ScrollText } from "lucide-react";

export default function PolicyPage() {
  return (
    <div className="space-y-6">
      <PageHeader
        icon={ScrollText}
        title="Policy"
        description="Auto-allow safe calls, deny risky ones, and flag the rest for review."
      />
      <PolicyManager />
      <ThreatRulesManager />
      <PermissionManager />
    </div>
  );
}
