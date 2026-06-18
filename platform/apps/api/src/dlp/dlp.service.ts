import { BadRequestException, Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Detection, Org } from "../models";
import { generateId } from "../common/crypto";
import { DETECTORS, scanText, scanWith } from "./detectors";
import { Op } from "sequelize";

const slug = (s: string) => "cd_" + String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 32);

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

  // --- custom detectors (admin-defined, per org) ---
  async customDetectors(orgId: string): Promise<{ id: string; name: string; category: string; pattern: string; flags?: string }[]> {
    const org = await this.orgs.findByPk(orgId);
    return Array.isArray(org?.customDetectors) ? (org!.customDetectors as any) : [];
  }

  private compile(custom: any[]): { id: string; name: string; category: string; rx: RegExp }[] {
    const out: any[] = [];
    for (const c of custom || []) {
      let flags = String(c.flags || "g");
      if (!flags.includes("g")) flags += "g";
      try { out.push({ id: c.id, name: c.name, category: c.category === "secret" ? "secret" : "pii", rx: new RegExp(c.pattern, flags) }); } catch { /* skip bad regex */ }
    }
    return out;
  }

  async addCustomDetector(orgId: string, d: { name?: string; category?: string; pattern?: string; flags?: string }) {
    const name = String(d?.name || "").trim();
    const pattern = String(d?.pattern || "");
    if (!name || !pattern) throw new BadRequestException("name and pattern required");
    try { new RegExp(pattern, d?.flags || "g"); } catch { throw new BadRequestException("invalid regex pattern"); }
    const org = await this.orgs.findByPk(orgId);
    const list = Array.isArray(org?.customDetectors) ? [...(org!.customDetectors as any[])] : [];
    let id = slug(name); let n = 1;
    while (list.some((x) => x.id === id) || DETECTORS.some((b) => b.id === id)) id = slug(name) + "_" + ++n;
    list.push({ id, name, category: d?.category === "secret" ? "secret" : "pii", pattern, flags: d?.flags || undefined });
    await this.orgs.update({ customDetectors: list }, { where: { id: orgId } });
    return { id, name, category: d?.category === "secret" ? "secret" : "pii", pattern };
  }

  async removeCustomDetector(orgId: string, id: string) {
    const org = await this.orgs.findByPk(orgId);
    const list = (Array.isArray(org?.customDetectors) ? (org!.customDetectors as any[]) : []).filter((x) => x.id !== id);
    await this.orgs.update({ customDetectors: list }, { where: { id: orgId } });
  }

  async detectorList(orgId?: string) {
    const builtin = DETECTORS.map((d) => ({ id: d.id, name: d.name, category: d.category, custom: false }));
    const custom = orgId ? (await this.customDetectors(orgId)).map((d) => ({ id: d.id, name: d.name, category: d.category, custom: true })) : [];
    return [...builtin, ...custom];
  }

  // Raw per-detector override map { detectorId: action }. Absent detector = default baseline.
  async getPolicy(orgId: string): Promise<Record<string, string>> {
    const org = await this.orgs.findByPk(orgId);
    return (org?.dlpPolicy as any) || {};
  }

  // Detectors (built-in + custom) annotated with their effective action — for the UI.
  async policyView(orgId: string) {
    const overrides = await this.getPolicy(orgId);
    const dets = await this.detectorList(orgId);
    return dets.map((d) => ({ ...d, action: overrides[d.id] || "default" }));
  }

  // Set (action in DLP_ACTIONS) or clear (action "default"/null/empty) one detector's override.
  async setDetectorAction(orgId: string, detector: string, action: string | null) {
    const known = DETECTORS.some((d) => d.id === detector) || (await this.customDetectors(orgId)).some((d) => d.id === detector);
    if (!known) throw new BadRequestException("unknown detector");
    const org = await this.orgs.findByPk(orgId);
    const map = { ...((org?.dlpPolicy as any) || {}) };
    if (action && DLP_ACTIONS.includes(action)) map[detector] = action;
    else if (action && action !== "default") throw new BadRequestException("invalid action");
    else delete map[detector]; // "default"/null → remove the override
    await this.orgs.update({ dlpPolicy: map }, { where: { id: orgId } });
    return map;
  }

  // Built-in + org custom detectors, compiled for scanWith().
  async allDetectorRx(orgId?: string) {
    return [...DETECTORS, ...(orgId ? this.compile(await this.customDetectors(orgId)) : [])];
  }

  async scan(text: string, orgId?: string) {
    return scanWith(text, await this.allDetectorRx(orgId));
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
