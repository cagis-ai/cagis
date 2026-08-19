"use client";
import { WebhookManager } from "@/components/webhook-manager";
import { PageHeader } from "@/components/ui/page-header";
import { Webhook } from "lucide-react";

export default function IntegrationsPage() {
  return (
    <div className="space-y-6">
      <PageHeader
        icon={Webhook}
        title="Integrations"
        description="Send CAGIS governance events — blocked/flagged requests and PII detections — to your own systems via signed webhooks."
      />
      <WebhookManager />
    </div>
  );
}
