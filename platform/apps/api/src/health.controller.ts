import { Controller, Get } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Org } from "./models";

@Controller("healthz")
export class HealthController {
  constructor(@InjectModel(Org) private readonly orgs: typeof Org) {}

  @Get()
  async health() {
    // Proves the API booted AND Sequelize can read the existing DB.
    const orgs = await this.orgs.count();
    // Build provenance (baked into the image by the Dockerfile) so a deploy is verifiable in one curl:
    // `curl .../healthz | jq .commit` must equal the merged commit once ArgoCD has rolled the new image.
    // The commit is a short SHA of a PRIVATE repo — not sensitive on its own, and the operational value
    // (no more "is it actually live?" guessing) is worth exposing on the unauthenticated probe.
    return { ok: true, db: "connected", orgs, commit: (process.env.GIT_SHA || "dev").slice(0, 12), builtAt: process.env.BUILD_TIME || null };
  }
}
