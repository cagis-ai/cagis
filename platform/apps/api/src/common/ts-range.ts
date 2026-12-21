import { BadRequestException } from "@nestjs/common";
import { Op } from "sequelize";

// Longest bound we will try to parse. An ISO-8601 date-time with milliseconds and an offset is ~29 chars;
// anything far past that is not a date, so refuse it without handing it to the Date parser.
const MAX_BOUND_LEN = 64;

export type TsRange = { [Op.gte]?: Date; [Op.lte]?: Date };

// The inclusive [from, to] timestamp window behind the dashboard's date filters, as a Sequelize operator
// object for a timestamptz column (`where.ts`, or `where.date` on the connector day tables), or undefined
// when neither bound was given (so the caller applies no date filter).
//
// Callers MUST branch on the return value, never on Object.keys() of a range: Op.gte / Op.lte are Symbol
// keys, which Object.keys skips — the bug that silently dropped every from/to filter this replaces.
//
// Validated at the boundary (fail loud): an absent or empty bound (?from=) means "no bound", but a present,
// unparseable one (not a string, too long, or not a date) is a 400 naming the field and the expected format,
// so an Invalid Date never reaches Postgres. The message never echoes the caller's value.
export function tsRange(from?: unknown, to?: unknown): TsRange | undefined {
  const gte = parseBound("from", from);
  const lte = parseBound("to", to);
  if (!gte && !lte) return undefined;
  const range: TsRange = {};
  if (gte) range[Op.gte] = gte;
  if (lte) range[Op.lte] = lte;
  return range;
}

function parseBound(field: "from" | "to", v: unknown): Date | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const d = typeof v === "string" && v.length <= MAX_BOUND_LEN ? new Date(v) : null;
  if (!d || Number.isNaN(d.getTime())) {
    throw new BadRequestException(`invalid ${field}: expected an ISO-8601 date or date-time, e.g. ?${field}=2026-12-01T00:00:00Z`);
  }
  return d;
}
