/**
 * Offline OpenAPI 3.1 structural and semantic validator for the SDK contract
 * suite.
 *
 * Structure and field types (including embedded OpenAPI 3.1 Schema Objects)
 * are checked against the vendored official OpenAPI 3.1 JSON Schemas in
 * `./schemas/oas-3.1/` using `Ajv2020`. Semantic MUST requirements that JSON
 * Schema cannot express (path template / path parameter matching, required
 * path parameters, unique `(name, in)` parameters, equivalent templated paths,
 * unique `operationId`s, unique top-level tag names, and defined security
 * schemes) are checked in a second pass.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { ErrorObject, ValidateFunction } from "ajv";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_DIR = resolve(HERE, "schemas/oas-3.1");
const SCHEMA_BASE_ID = "https://spec.openapis.org/oas/3.1/schema-base/2025-09-15";
const SCHEMA_BASE_SCHEMA_REF = `${SCHEMA_BASE_ID}#/$defs/schema`;

const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"] as const;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const esc = (token: string): string => token.replace(/~/g, "~0").replace(/\//g, "~1");
const unesc = (token: string): string => token.replace(/~1/g, "/").replace(/~0/g, "~");

// RFC 9110 §12.5.1 media-range grammar (with optional parameters).
const TCHAR = "[!#$%&'*+\\-.^_`|~0-9A-Za-z]";
const TOKEN = `${TCHAR}+`;
const OWS = "[ \\t]*";
const QDTEXT = "[\\t \\x21\\x23-\\x5B\\x5D-\\x7E\\x80-\\xFF]";
const QUOTED_PAIR = "\\\\[\\t \\x21-\\x7E\\x80-\\xFF]";
const QUOTED_STRING = `"(?:${QDTEXT}|${QUOTED_PAIR})*"`;
const MEDIA_PARAM = `${OWS};${OWS}${TOKEN}=(?:${TOKEN}|${QUOTED_STRING})`;
const MEDIA_RANGE_RE = new RegExp(`^(?:\\*/\\*|${TOKEN}/(?:\\*|${TOKEN}))(?:${MEDIA_PARAM})*$`);

function isValidMediaRange(value: string): boolean {
  return MEDIA_RANGE_RE.test(value);
}

/**
 * Rewrite `{ "$dynamicRef": "#meta" }` references inside `schema.json` to
 * `$ref` `schema-base.json#/$defs/schema`.
 *
 * Ajv 8 only populates `$dynamicAnchor` when compiling a schema resource root,
 * not inside `$defs`, so an unbound `$dynamicRef: "#meta"` in `schema.json`
 * falls back to the root OpenAPI schema instead of the OAS 3.1 Schema Object
 * dialect. Doing this rewrite in memory keeps the vendored JSON files
 * byte-identical to their upstream sources.
 */
function bindMetaDynamicRef(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(bindMetaDynamicRef);
  if (!isObj(node)) return node;
  const out: Obj = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === "$dynamicRef" && value === "#meta") {
      out.$ref = SCHEMA_BASE_SCHEMA_REF;
    } else {
      out[key] = bindMetaDynamicRef(value);
    }
  }
  return out;
}

let cachedValidator: ValidateFunction | null = null;

function getSchemaValidator(): ValidateFunction {
  if (cachedValidator !== null) return cachedValidator;

  const ajv = new Ajv2020({
    strict: false,
    allErrors: true,
    validateFormats: true,
  });
  addFormats(ajv);
  ajv.addFormat("media-range", isValidMediaRange);

  const readJson = (filename: string): Obj =>
    JSON.parse(readFileSync(resolve(SCHEMA_DIR, filename), "utf8")) as Obj;

  ajv.addSchema(readJson("meta.json"));
  ajv.addSchema(readJson("dialect.json"));
  ajv.addSchema(bindMetaDynamicRef(readJson("schema.json")) as Obj);
  ajv.addSchema(readJson("schema-base.json"));

  const validate = ajv.getSchema(SCHEMA_BASE_ID);
  if (!validate) {
    throw new Error(`OpenAPI 3.1 validator failed to compile ${SCHEMA_BASE_ID}`);
  }
  cachedValidator = validate;
  return validate;
}

function formatAjvError(error: ErrorObject): string {
  const path = error.instancePath || "/";
  const base = error.message ?? error.keyword;
  const params = error.params as Record<string, unknown>;
  if (typeof params.unevaluatedProperty === "string") {
    return `schema: ${path} ${base} (${params.unevaluatedProperty})`;
  }
  if (typeof params.missingProperty === "string") {
    return `schema: ${path} ${base} (${params.missingProperty})`;
  }
  return `schema: ${path} ${base}`;
}

interface ParsedTemplate {
  names: Set<string>;
  normalized: string;
  errors: string[];
}

function parsePathTemplate(pathKey: string): ParsedTemplate {
  const names = new Set<string>();
  const errors: string[] = [];
  let normalized = "";
  let inBrace = false;
  let exprStart = -1;

  for (let i = 0; i < pathKey.length; i++) {
    const ch = pathKey[i]!;
    if (ch === "{") {
      if (inBrace) {
        errors.push(`invalid path template ${pathKey}: nested '{'`);
      } else {
        inBrace = true;
        exprStart = i;
      }
    } else if (ch === "}") {
      if (!inBrace) {
        errors.push(`invalid path template ${pathKey}: unmatched '}'`);
      } else {
        const name = pathKey.slice(exprStart + 1, i);
        inBrace = false;
        if (name.length === 0) {
          errors.push(`invalid path template ${pathKey}: empty expression '{}'`);
        } else if (name.includes("/")) {
          errors.push(`invalid path template ${pathKey}: expression '{${name}}' contains '/'`);
        } else if (names.has(name)) {
          errors.push(`invalid path template ${pathKey}: duplicate expression '{${name}}'`);
        } else {
          names.add(name);
        }
        normalized += "{}";
      }
    } else if (!inBrace) {
      normalized += ch;
    }
  }
  if (inBrace) {
    errors.push(`invalid path template ${pathKey}: unclosed '{'`);
  }
  return { names, normalized, errors };
}

interface ResolvedParameter {
  name: string;
  in: string;
  required: unknown;
}

function checkSemantics(doc: Obj, violations: string[]): void {
  const components = isObj(doc.components) ? doc.components : {};
  const componentParams = isObj(components.parameters) ? components.parameters : {};
  const componentPathItems = isObj(components.pathItems) ? components.pathItems : {};
  const componentCallbacks = isObj(components.callbacks) ? components.callbacks : {};
  const securitySchemes = isObj(components.securitySchemes) ? components.securitySchemes : {};

  const resolveComponentRef = (
    ref: string,
    section: "parameters" | "callbacks",
    map: Obj,
    pointer: string,
    following: Set<string>,
    onVisit?: (visitedRef: string) => void,
  ): Obj | null => {
    const prefix = `#/components/${section}/`;
    if (!ref.startsWith(prefix)) {
      violations.push(`${pointer}: unsupported ${section} $ref ${ref}`);
      return null;
    }
    const rawToken = ref.slice(prefix.length);
    if (rawToken.length === 0 || rawToken.includes("/")) {
      violations.push(`${pointer}: invalid ${section} $ref ${ref}`);
      return null;
    }
    if (following.has(ref)) {
      violations.push(`${pointer}: cyclic ${section} $ref ${ref}`);
      return null;
    }
    const name = unesc(rawToken);
    if (!Object.hasOwn(map, name)) {
      violations.push(`${pointer}: unresolved ${section} $ref ${ref}`);
      return null;
    }
    const target = map[name];
    if (!isObj(target)) {
      violations.push(`${pointer}: target of $ref ${ref} is not an object`);
      return null;
    }
    onVisit?.(ref);
    if ("$ref" in target) {
      if (typeof target.$ref !== "string") {
        violations.push(`${ref}: malformed $ref`);
        return null;
      }
      const next = new Set(following);
      next.add(ref);
      return resolveComponentRef(target.$ref, section, map, ref, next, onVisit);
    }
    return target;
  };

  const resolveParameter = (entry: unknown, pointer: string): ResolvedParameter | null => {
    if (!isObj(entry)) return null;
    let target: Obj | null = entry;
    if ("$ref" in entry) {
      if (typeof entry.$ref !== "string") return null;
      target = resolveComponentRef(entry.$ref, "parameters", componentParams, pointer, new Set());
      if (target === null) return null;
    }
    if (typeof target.name !== "string" || typeof target.in !== "string") return null;
    return { name: target.name, in: target.in, required: target.required };
  };

  const checkParameterList = (list: unknown, listPointer: string): ResolvedParameter[] => {
    if (!Array.isArray(list)) return [];
    const seen = new Set<string>();
    const resolved: ResolvedParameter[] = [];
    for (let i = 0; i < list.length; i++) {
      const entryPointer = `${listPointer}/${i}`;
      const param = resolveParameter(list[i], entryPointer);
      if (param === null) continue;
      const key = `${param.in}\0${param.name}`;
      if (seen.has(key)) {
        violations.push(`${entryPointer}: duplicate parameter (${param.name}, in: ${param.in})`);
      } else {
        seen.add(key);
      }
      if (param.in === "path" && param.required !== true) {
        violations.push(`${entryPointer}: path parameter "${param.name}" must set required: true`);
      }
      resolved.push(param);
    }
    return resolved;
  };

  const checkSecurityList = (list: unknown, pointer: string): void => {
    if (!Array.isArray(list)) return;
    for (let i = 0; i < list.length; i++) {
      const req = list[i];
      if (!isObj(req)) continue;
      for (const scheme of Object.keys(req)) {
        if (!Object.hasOwn(securitySchemes, scheme)) {
          violations.push(`${pointer}/${i}/${esc(scheme)}: undefined security scheme "${scheme}"`);
        }
      }
    }
  };

  const operationIds = new Map<string, string>();
  const recordOperationId = (op: Obj, opPointer: string): void => {
    if (typeof op.operationId !== "string") return;
    const prev = operationIds.get(op.operationId);
    if (prev !== undefined) {
      violations.push(
        `${opPointer}/operationId: duplicate operationId "${op.operationId}" (already defined at ${prev})`,
      );
    } else {
      operationIds.set(op.operationId, opPointer);
    }
  };

  // Top-level security requirements.
  checkSecurityList(doc.security, "#/security");

  // Unique top-level tag names (OAS 3.1 §4.7.1).
  if (Array.isArray(doc.tags)) {
    const tagNames = new Set<string>();
    for (let i = 0; i < doc.tags.length; i++) {
      const tag = doc.tags[i];
      if (isObj(tag) && typeof tag.name === "string") {
        if (tagNames.has(tag.name)) {
          violations.push(`#/tags/${i}/name: duplicate top-level tag "${tag.name}"`);
        } else {
          tagNames.add(tag.name);
        }
      }
    }
  }

  // Reusable component path parameters must set required: true (OAS 3.1 §4.7.12).
  for (const [key, rawParam] of Object.entries(componentParams)) {
    const ptr = `#/components/parameters/${esc(key)}`;
    const param = resolveParameter(rawParam, ptr);
    if (param !== null && param.in === "path" && param.required !== true) {
      violations.push(`${ptr}: path parameter "${param.name}" must set required: true`);
    }
  }

  const visitedComponentPathItems = new Set<string>();
  const visitedComponentCallbacks = new Set<string>();

  const collectPathItemShape = (ref: string, seen: Set<string>): Set<string> => {
    const keys = new Set<string>();
    const prefix = "#/components/pathItems/";
    if (!ref.startsWith(prefix)) return keys;
    const rawToken = ref.slice(prefix.length);
    if (rawToken.length === 0 || rawToken.includes("/") || seen.has(ref)) return keys;
    const name = unesc(rawToken);
    if (!Object.hasOwn(componentPathItems, name)) return keys;
    const target = componentPathItems[name];
    if (!isObj(target)) return keys;
    if (typeof target.$ref === "string") {
      const next = new Set(seen);
      next.add(ref);
      for (const key of collectPathItemShape(target.$ref, next)) {
        keys.add(key);
      }
    }
    for (const key of Object.keys(target)) {
      if (key !== "$ref") keys.add(key);
    }
    return keys;
  };

  const resolvePathItem = (
    node: Obj,
    pointer: string,
    following: Set<string>,
    activeRefs: Set<string>,
    resolvedRefs: Set<string>,
  ): { effective: Obj; shapeKeys: Set<string> } => {
    let base: Obj = {};
    let baseShapeKeys = new Set<string>();
    if ("$ref" in node) {
      if (typeof node.$ref !== "string") {
        violations.push(`${pointer}: malformed pathItems $ref`);
      } else {
        const ref = node.$ref;
        const prefix = "#/components/pathItems/";
        if (!ref.startsWith(prefix)) {
          violations.push(`${pointer}: unsupported pathItems $ref ${ref}`);
        } else {
          const rawToken = ref.slice(prefix.length);
          if (rawToken.length === 0 || rawToken.includes("/")) {
            violations.push(`${pointer}: invalid pathItems $ref ${ref}`);
          } else if (following.has(ref)) {
            violations.push(`${pointer}: cyclic pathItems $ref ${ref}`);
          } else if (activeRefs.has(ref)) {
            baseShapeKeys = collectPathItemShape(ref, following);
          } else {
            const name = unesc(rawToken);
            if (!Object.hasOwn(componentPathItems, name)) {
              violations.push(`${pointer}: unresolved pathItems $ref ${ref}`);
            } else {
              const target = componentPathItems[name];
              if (!isObj(target)) {
                violations.push(`${pointer}: target of $ref ${ref} is not an object`);
              } else {
                visitedComponentPathItems.add(ref);
                resolvedRefs.add(ref);
                const next = new Set(following);
                next.add(ref);
                const resolved = resolvePathItem(target, ref, next, activeRefs, resolvedRefs);
                base = resolved.effective;
                baseShapeKeys = resolved.shapeKeys;
              }
            }
          }
        }
      }
    }

    const effective: Obj = { ...base };
    const shapeKeys = new Set(baseShapeKeys);
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref") continue;
      if (baseShapeKeys.has(key)) {
        violations.push(
          `${pointer}/${esc(key)}: path item field "${key}" overlaps with referenced ${String(node.$ref)} (undefined behavior)`,
        );
      }
      effective[key] = value;
      shapeKeys.add(key);
    }
    return { effective, shapeKeys };
  };

  const inspectCallback = (
    rawCallback: unknown,
    cbPointer: string,
    activeRefs: Set<string>,
  ): void => {
    if (!isObj(rawCallback)) return;
    const nextActiveRefs = new Set(activeRefs);
    if (cbPointer.startsWith("#/components/callbacks/")) {
      nextActiveRefs.add(cbPointer);
    }

    let callbackObj: Obj = rawCallback;
    if ("$ref" in rawCallback) {
      if (typeof rawCallback.$ref !== "string") {
        violations.push(`${cbPointer}: malformed callbacks $ref`);
        return;
      }
      if (activeRefs.has(rawCallback.$ref)) return;
      const initialFollowing = cbPointer.startsWith("#/components/callbacks/")
        ? new Set([cbPointer])
        : new Set<string>();
      const resolved = resolveComponentRef(
        rawCallback.$ref,
        "callbacks",
        componentCallbacks,
        cbPointer,
        initialFollowing,
        (ref) => {
          visitedComponentCallbacks.add(ref);
          nextActiveRefs.add(ref);
        },
      );
      if (resolved === null) return;
      callbackObj = resolved;
    }

    for (const [expr, cbPathItem] of Object.entries(callbackObj)) {
      if (expr.startsWith("x-")) continue;
      inspectPathItem(cbPathItem, `${cbPointer}/${esc(expr)}`, null, null, false, nextActiveRefs);
    }
  };

  const inspectPathItem = (
    rawItem: unknown,
    itemPointer: string,
    template: ParsedTemplate | null,
    pathKey: string | null,
    isWebhook: boolean,
    activeRefs: Set<string> = new Set(),
  ): void => {
    if (!isObj(rawItem)) return;
    const initialFollowing = itemPointer.startsWith("#/components/pathItems/")
      ? new Set([itemPointer])
      : new Set<string>();
    const resolvedRefs = new Set<string>();
    const { effective: item } = resolvePathItem(
      rawItem,
      itemPointer,
      initialFollowing,
      activeRefs,
      resolvedRefs,
    );
    const nextActiveRefs = new Set(activeRefs);
    if (itemPointer.startsWith("#/components/pathItems/")) {
      nextActiveRefs.add(itemPointer);
    }
    for (const ref of resolvedRefs) {
      nextActiveRefs.add(ref);
    }

    const itemParams = checkParameterList(item.parameters, `${itemPointer}/parameters`);
    const itemPathParamNames = new Set<string>();
    for (const p of itemParams) {
      if (p.in !== "path") continue;
      if (isWebhook) {
        violations.push(`${itemPointer}/parameters: path parameter "${p.name}" is not valid on a webhook`);
      } else if (template !== null && pathKey !== null && !template.names.has(p.name)) {
        violations.push(
          `${itemPointer}/parameters: path parameter "${p.name}" does not appear in path template ${pathKey}`,
        );
      }
      itemPathParamNames.add(p.name);
    }

    let opCount = 0;
    for (const method of METHODS) {
      if (!Object.hasOwn(item, method)) continue;
      const op = item[method];
      if (!isObj(op)) continue;
      opCount += 1;
      const opPointer = `${itemPointer}/${method}`;

      recordOperationId(op, opPointer);
      checkSecurityList(op.security, `${opPointer}/security`);

      const opParams = checkParameterList(op.parameters, `${opPointer}/parameters`);
      const effectivePathParams = new Set(itemPathParamNames);
      for (const p of opParams) {
        if (p.in !== "path") continue;
        if (isWebhook) {
          violations.push(`${opPointer}/parameters: path parameter "${p.name}" is not valid on a webhook`);
        } else if (template !== null && pathKey !== null && !template.names.has(p.name)) {
          violations.push(
            `${opPointer}/parameters: path parameter "${p.name}" does not appear in path template ${pathKey}`,
          );
        }
        effectivePathParams.add(p.name);
      }

      if (template !== null && template.errors.length === 0) {
        for (const expr of template.names) {
          if (!effectivePathParams.has(expr)) {
            violations.push(
              `${opPointer}: path template expression "{${expr}}" has no matching path parameter`,
            );
          }
        }
      }

      if (isObj(op.callbacks)) {
        for (const [cbName, rawCb] of Object.entries(op.callbacks)) {
          inspectCallback(rawCb, `${opPointer}/callbacks/${esc(cbName)}`, nextActiveRefs);
        }
      }
    }

    if (
      opCount === 0 &&
      Object.keys(item).length > 0 &&
      template !== null &&
      template.errors.length === 0
    ) {
      for (const expr of template.names) {
        if (!itemPathParamNames.has(expr)) {
          violations.push(
            `${itemPointer}: path template expression "{${expr}}" has no matching path parameter`,
          );
        }
      }
    }
  };

  // Paths: template syntax, equivalent templated paths, parameter/template coverage.
  if (isObj(doc.paths)) {
    const normalizedPaths = new Map<string, string>();
    for (const [pathKey, pathItem] of Object.entries(doc.paths)) {
      if (pathKey.startsWith("x-")) continue;
      const itemPointer = `#/paths/${esc(pathKey)}`;
      const parsed = parsePathTemplate(pathKey);
      for (const err of parsed.errors) {
        violations.push(`${itemPointer}: ${err}`);
      }
      if (parsed.errors.length === 0) {
        const existing = normalizedPaths.get(parsed.normalized);
        if (existing !== undefined) {
          violations.push(`${itemPointer}: equivalent templated path to ${existing}`);
        } else {
          normalizedPaths.set(parsed.normalized, pathKey);
        }
      }
      inspectPathItem(pathItem, itemPointer, parsed, pathKey, false);
    }
  }

  // Webhooks: duplicate parameters, operationId uniqueness, security schemes, no path params.
  if (isObj(doc.webhooks)) {
    for (const [name, webhookItem] of Object.entries(doc.webhooks)) {
      if (name.startsWith("x-")) continue;
      inspectPathItem(webhookItem, `#/webhooks/${esc(name)}`, null, null, true);
    }
  }

  // Unreferenced components.pathItems and components.callbacks: check parameters,
  // operationIds, security schemes, and nested callbacks.
  const referencedPathItems = new Set<string>();
  const referencedCallbacks = new Set<string>();
  for (const pathItem of Object.values(componentPathItems)) {
    if (!isObj(pathItem)) continue;
    if (typeof pathItem.$ref === "string") {
      referencedPathItems.add(pathItem.$ref);
    }
    for (const method of METHODS) {
      const op = pathItem[method];
      if (!isObj(op) || !isObj(op.callbacks)) continue;
      for (const rawCb of Object.values(op.callbacks)) {
        if (isObj(rawCb) && typeof rawCb.$ref === "string") {
          referencedCallbacks.add(rawCb.$ref);
        }
      }
    }
  }
  for (const cb of Object.values(componentCallbacks)) {
    if (!isObj(cb)) continue;
    if (typeof cb.$ref === "string") {
      referencedCallbacks.add(cb.$ref);
    } else {
      for (const [expr, cbPathItem] of Object.entries(cb)) {
        if (expr.startsWith("x-")) continue;
        if (isObj(cbPathItem) && typeof cbPathItem.$ref === "string") {
          referencedPathItems.add(cbPathItem.$ref);
        }
      }
    }
  }

  for (const [name, pathItem] of Object.entries(componentPathItems)) {
    const ptr = `#/components/pathItems/${esc(name)}`;
    if (visitedComponentPathItems.has(ptr) || referencedPathItems.has(ptr)) continue;
    visitedComponentPathItems.add(ptr);
    inspectPathItem(pathItem, ptr, null, null, false);
  }
  for (const [name, cb] of Object.entries(componentCallbacks)) {
    const ptr = `#/components/callbacks/${esc(name)}`;
    if (visitedComponentCallbacks.has(ptr) || referencedCallbacks.has(ptr)) continue;
    visitedComponentCallbacks.add(ptr);
    inspectCallback(cb, ptr, new Set());
  }
  for (const [name, pathItem] of Object.entries(componentPathItems)) {
    const ptr = `#/components/pathItems/${esc(name)}`;
    if (visitedComponentPathItems.has(ptr)) continue;
    visitedComponentPathItems.add(ptr);
    inspectPathItem(pathItem, ptr, null, null, false);
  }
  for (const [name, cb] of Object.entries(componentCallbacks)) {
    const ptr = `#/components/callbacks/${esc(name)}`;
    if (visitedComponentCallbacks.has(ptr)) continue;
    visitedComponentCallbacks.add(ptr);
    inspectCallback(cb, ptr, new Set());
  }
}

/**
 * Validate a parsed OpenAPI 3.1 document against the vendored official
 * OpenAPI 3.1 JSON Schema (structure, field types, and embedded Schema
 * Objects) plus the OpenAPI 3.1 semantic rules that JSON Schema cannot
 * express.
 *
 * Returns one human-readable violation string per failure; an empty array
 * means the document is valid.
 */
export function openApiViolations(doc: unknown): string[] {
  const violations: string[] = [];
  const validate = getSchemaValidator();
  const schemaOk = validate(doc);
  if (!schemaOk && validate.errors) {
    for (const error of validate.errors) {
      violations.push(formatAjvError(error));
    }
  }
  if (isObj(doc)) {
    checkSemantics(doc, violations);
  }
  return violations;
}
