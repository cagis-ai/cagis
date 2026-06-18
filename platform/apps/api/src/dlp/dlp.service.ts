import { BadRequestException, Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Detection, Org } from "../models";
import { generateId } from "../common/crypto";
import { DETECTORS, scanText } from "./detectors";
import { Op } from "sequelize";

// Per-detector enforcement actions an admin can set. "default" (or absent) = built-in baseline
// (secret → block on prompt / tokenize on output / escalate on action; PII → log).
export const DLP_ACTIONS = ["allow", "log", "mask", "redact", "tokenize", "block"];

// DLP scan engine (metadata-only logging — never persists the matched value) + the per-org
// detector-action policy that the dashboard edits and the hooks enforce.
@Injectable()
export class DlpService {
  constructor(
    @InjectModel(Detection) private readonly detections: typeof Detection,
    @InjectModel(Org) private readonly orgs: typeof Org,
  ) {}

  detectorList() {
    return DETECTORS.map((d) => ({ id: d.id, name: d.name, category: d.category }));
  }

  // Raw per-detector override map { detectorId: action }. Absent detector = default baseline.
  async getPolicy(orgId: string): Promise<Record<string, string>> {
    const org = await this.orgs.findByPk(orgId);
    return (org?.dlpPolicy as any) || {};
  }

  // Detectors annotated with their effective action ("default" when no override) — for the UI.
  async policyView(orgId: string) {
    const overrides = await this.getPolicy(orgId);
    return DETECTORS.map((d) => ({ id: d.id, name: d.name, category: d.category, action: overrides[d.id] || "default" }));
  }

  // Set (action in DLP_ACTIONS) or clear (action "default"/null/empty) one detector's override.
  async setDetectorAction(orgId: string, detector: string, action: string | null) {
    if (!DETECTORS.some((d) => d.id === detector)) throw new BadRequestException("unknown detector");
    const org = await this.orgs.findByPk(orgId);
    const map = { ...((org?.dlpPolicy as any) || {}) };
    if (action && DLP_ACTIONS.includes(action)) map[detector] = action;
    else if (action && action !== "default") throw new BadRequestException("invalid action");
    else delete map[detector]; // "default"/null → remove the override
    await this.orgs.update({ dlpPolicy: map }, { where: { id: orgId } });
    return map;
  }

  scan(text: string) {
    return scanText(text);
  }

  async record(orgId: string, source: string, userEmail: string | null, hits: { detector: string; count: number }[], action = "logged") {
    const now = new Date();
    const rows = hits.map((h) => ({ id: generateId(), orgId, ts: now, source, channel: source, detector: h.detector, action, count: h.count, userEmail, meta: null }));
    if (rows.length) await this.detections.bulkCreate(rows as any);
  }

  async list(orgId: string, days = 30) {
    const since = new Date(Date.now() - days * 86400000);
    return this.detections.findAll({ where: { orgId, ts: { [Op.gte]: since } }, order: [["ts", "DESC"]], limit: 500 });
  }
}
