import { toolRisk } from "./server.js";
import type { ConfirmRequest, ToolRisk } from "./server.js";

/** The parts of a confirmation request the summary reads. `risk` defaults to `toolRisk(definition.annotations)`. */
export type ConfirmSummaryInput = Pick<ConfirmRequest, "name" | "arguments" | "definition"> & { risk?: ToolRisk };
export interface ConfirmSummaryField { field: string; value: string }
export interface ConfirmSummary {
  /** The tool's display title, or its name when it has none. */
  tool: string;
  risk: ToolRisk;
  /** Localized risk label, e.g. "Change" / "変更" / "修改". */
  riskLabel: string;
  /** The argument that identifies what the call acts on, if one was recognized. */
  target?: ConfirmSummaryField;
  /** Every other argument, in the order given. */
  changes: ConfirmSummaryField[];
  /** Ready-to-show multi-line text combining the parts above. */
  text: string;
}
export interface ConfirmSummaryOptions { /** Maximum characters per value before truncation. Default 80. */ maxValueLength?: number }

const labels = {
  en: { read: "Read", write: "Change", destructive: "Destructive change", target: "Target", changes: "Changes",
    args: "Details", none: "(none)", sep: ": ", list: ", " },
  ja: { read: "読み取り", write: "変更", destructive: "破壊的な変更", target: "対象", changes: "変更内容",
    args: "詳細", none: "なし", sep: "：", list: "、" },
  zh: { read: "读取", write: "修改", destructive: "破坏性修改", target: "目标", changes: "修改内容",
    args: "详情", none: "无", sep: "：", list: "，" },
};

const TARGET_KEYS = ["id", "target", "path", "uri", "url", "key", "slug"];

function formatValue(value: unknown, max: number): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  const flat = raw.replace(/[\u0000-\u001f\u007f]+/g, " ");
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join("")}…` : flat;
}

function findTarget(args: Record<string, unknown>): string | undefined {
  const keys = Object.keys(args);
  const primitive = (k: string) => ["string", "number"].includes(typeof args[k]);
  return TARGET_KEYS.find((k) => k in args && primitive(k))
    ?? keys.find((k) => /(Id|_id)$/.test(k) && primitive(k));
}

/**
 * Describe a tool call for a confirmation prompt: the tool, its risk, what it
 * acts on and which values it sends. Labels are in English (`en`), Japanese
 * (`ja`) or Chinese (`zh`); other languages use English.
 */
export function confirmSummary(request: ConfirmSummaryInput, lang: string, options: ConfirmSummaryOptions = {}): ConfirmSummary {
  const l = lang === "ja" || lang === "zh" ? labels[lang] : labels.en;
  const max = Math.max(1, options.maxValueLength ?? 80);
  const risk = request.risk ?? toolRisk(request.definition.annotations);
  const tool = request.definition.title ?? request.definition.annotations?.title ?? request.name;
  const args = request.arguments as Record<string, unknown>;
  const targetKey = findTarget(args);
  const field = (k: string): ConfirmSummaryField => ({ field: formatValue(k, max), value: formatValue(args[k], max) });
  const target = targetKey === undefined ? undefined : field(targetKey);
  const changes = Object.keys(args).filter((k) => k !== targetKey).map(field);
  const pair = (f: ConfirmSummaryField) => `${f.field} = ${f.value}`;
  const heading = tool === request.name ? tool : `${tool} (${request.name})`;
  const text = [
    `${l[risk]}${l.sep}${heading}`,
    `${l.target}${l.sep}${target ? pair(target) : l.none}`,
    `${risk === "read" ? l.args : l.changes}${l.sep}${changes.length ? changes.map(pair).join(l.list) : l.none}`,
  ].join("\n");
  return { tool, risk, riskLabel: l[risk], ...(target ? { target } : {}), changes, text };
}
