import { Injectable } from "@nestjs/common";
import { InjectModel } from "@nestjs/sequelize";
import { Detection } from "../models";
import { generateId } from "../common/crypto";
import { DETECTORS, scanText } from "./detectors";
import { Op } from "sequelize";

// DLP scan engine (metadata-only logging — never persists the matched value). Used by the
// /dlp/test playground now; the PreToolUse hook will call scan() on tool inputs (action-DLP)
// and record() detections in a follow-up.
@Injectable()
export class DlpService {
  constructor(@InjectModel(Detection) private readonly detections: typeof Detection) {}

  detectorList() {
    return DETECTORS.map((d) => ({ id: d.id, name: d.name, category: d.category }));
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
