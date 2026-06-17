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
    return { ok: true, db: "connected", orgs };
  }
}
