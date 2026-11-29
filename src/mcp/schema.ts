import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import { canonicalBytes, isObject } from "../wire/json.js";
import type { JsonObject } from "../wire/json.js";
import { MAX_TOOL_BYTES } from "../wire/messages.js";

export type JsonSchema = JsonObject & { type: "object" };
// No remote resolution, custom keywords, or mutation of inputs.
const ajv = new Ajv2020({ strict: true, validateFormats: false, allErrors: false, addUsedSchema: false });
export function compileSchema(schema: JsonSchema): ValidateFunction {
  if (!isObject(schema) || schema.type !== "object" || canonicalBytes(schema).length > MAX_TOOL_BYTES)
    throw new TypeError("Invalid input schema");
  function walk(node: unknown): void {
    if (!isObject(node)) return;
    for (const [k, v] of Object.entries(node)) {
      // Disallow potentially unbounded recursive or regular-expression validation.
      if (k === "$dynamicRef" || k === "pattern" || k === "patternProperties" || k === "format" ||
        k === "$id" || k === "$anchor" || k === "$ref")
        throw new TypeError("Unsupported schema keyword");
      // Property names and literal data in enums/defaults are not schema keywords.
      if (["properties", "$defs", "dependentSchemas"].includes(k) && isObject(v)) Object.values(v).forEach(walk);
      else if (["allOf", "anyOf", "oneOf", "prefixItems"].includes(k) && Array.isArray(v)) v.forEach(walk);
      else if (["items", "contains", "additionalProperties", "unevaluatedProperties", "unevaluatedItems",
        "propertyNames", "not", "if", "then", "else"].includes(k)) walk(v);
    }
  }
  walk(schema);
  return ajv.compile(schema);
}
