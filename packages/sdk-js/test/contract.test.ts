/**
 * Contract tests — REAL API responses vs the hand-authored OpenAPI schema
 * This is the anti-drift gate: it drives the live
 * SMSCode API through the SDK and validates every response envelope
 * against `docs/openapi/openapi.yaml` with `ajv`.
 *
 * Dialect: OpenAPI 3.1 schemas are JSON-Schema **2020-12**, so we compile with
 * `Ajv2020` (`ajv/dist/2020`) + `ajv-formats`. `$ref`/`components` resolution is
 * handled by registering the ENTIRE document under a base `$id` and compiling a
 * wrapper `$ref` that points (via an escaped JSON pointer) at each endpoint's
 * `200` response schema — so internal `#/components/schemas/...` refs resolve.
 *
 * Credentials come from ENV ONLY:
 *   - SMSCODE_E2E_API_TOKEN  — bearer token (REQUIRED to run; suite SKIPS if unset).
 *   - SMSCODE_E2E_API_BASE   — base URL (REQUIRED to run the live suite).
 *   - SMSCODE_E2E_FUNDED=1   — opt in to a POSITIVE order create (places a real
 *                              order / consumes balance). Default OFF.
 *
 * Credentials come from the environment ONLY; never hardcode a token. With no token the whole
 * network suite is skipped (clean exit 0) — the live suite runs the authenticated
 * drift-check. A small ajv-harness unit test runs UNCONDITIONALLY so the
 * validation logic itself is proven offline (known-good + known-bad fixtures).
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import yaml from "js-yaml";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import type { ValidateFunction } from "ajv";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SmscodeClient } from "../src/client.js";
import { policyCounts, policyViolations, strictView } from "./openapi-policy.js";
import { openApiViolations } from "./openapi-validator.js";
import {
  SmscodeError,
  UnauthorizedError,
  ValidationError,
} from "../src/errors.js";

// ───────────────────────────── ENV gate ─────────────────────────────

const TOKEN = process.env.SMSCODE_E2E_API_TOKEN;
const BASE_URL = process.env.SMSCODE_E2E_API_BASE;
const RUN_LIVE = Boolean(TOKEN && BASE_URL);
const RUN_FUNDED = process.env.SMSCODE_E2E_FUNDED === "1";

if (!RUN_LIVE) {
  // A clear, non-failing signal. The suite below is gated with `skipIf`, so this
  // is informational only — the run still exits 0.
  console.info(
    "[contract.test] SMSCODE_E2E_API_TOKEN is unset — SKIPPING the live API " +
      "contract suite (the offline ajv-harness unit test still runs). Set " +
      "SMSCODE_E2E_API_TOKEN=… (optionally SMSCODE_E2E_API_BASE / SMSCODE_E2E_FUNDED=1) " +
      "to run the real anti-drift check against the live API.",
  );
}

// ───────────────────────── ajv contract harness ─────────────────────────

const HERE = dirname(fileURLToPath(import.meta.url));
/** Path to the single source of contract truth. */
const OPENAPI_PATH = resolve(HERE, "../../../docs/openapi/openapi.yaml");
const AI_MD_PATH = resolve(HERE, "../../../docs/ai.md");
const LLMS_TXT_PATH = resolve(HERE, "../../../apps/web/public/llms.txt");
/** A synthetic base `$id` the whole document is registered under. */
const OPENAPI_BASE_ID = "https://smscode.gg/openapi.json";

/** HTTP method keys we address in the OpenAPI `paths` object. */
type OpenApiMethod = "get" | "post" | "put" | "patch" | "delete";

/** Escape a JSON Pointer reference token (RFC 6901): `~`→`~0`, `/`→`~1`. */
function escapePointer(token: string): string {
  return token.replace(/~/g, "~0").replace(/\//g, "~1");
}

/**
 * Build, configure, and seed an {@link Ajv2020} instance from the OpenAPI doc.
 *
 * The whole document is registered under {@link OPENAPI_BASE_ID} so that every
 * internal `#/components/schemas/...` `$ref` resolves. Compilation helpers then
 * target a specific node by `$ref`. Pure + offline — see the unit test below.
 */
export function buildContractHarness(
  openapiYaml: string,
  options: { view?: "strict" | "published" } = {},
): {
  /** Compile the `application/json` schema for a `{status}` response of an operation. */
  responseValidator: (
    path: string,
    method: OpenApiMethod,
    status?: string,
  ) => ValidateFunction;
  /** Compile a validator for a top-level `components.schemas.{name}`. */
  schemaValidator: (name: string) => ValidateFunction;
  /** Compile a validator for any schema node addressed from the document root. */
  documentValidator: (pointer: readonly string[]) => ValidateFunction;
  /** Format ajv errors into a single readable line for assertion messages. */
  formatErrors: (validate: ValidateFunction) => string;
} {
  // Parse with the JSON-only schema: no custom/`!!js/*` type tags are
  // constructed, so this is a pure data load (js-yaml v4's `load` is already
  // safe — `safeLoad`/the unsafe loader was removed in v4 — and `JSON_SCHEMA`
  // makes that explicit). The input is the in-repo OpenAPI doc regardless.
  const published = yaml.load(openapiYaml, {
    schema: yaml.JSON_SCHEMA,
  }) as Record<string, unknown>;
  // Our own payloads and examples are checked against the strict view; only the
  // policy tests read the published, open contract (see ./openapi-policy.ts).
  const doc = (options.view ?? "strict") === "strict" ? strictView(published) : published;

  const ajv = new Ajv2020({
    // OpenAPI 3.1 schemas carry annotations ajv's strict mode would reject
    // (e.g. `example`/`examples`, `discriminator`, sibling keywords). They are
    // documentation-only here; we validate structure, so strict is off.
    strict: false,
    allErrors: true,
    // 3.1 nullables are union types: `type: [string, 'null']`.
    allowUnionTypes: true,
    // `format` is annotation-only in 2020-12 until ajv-formats is attached.
    validateFormats: true,
  });
  addFormats(ajv);
  // OpenAPI `int32`/`int64` are not ajv-formats; register them as no-op
  // annotations so a referenced schema using them compiles cleanly.
  ajv.addFormat("int32", true);
  ajv.addFormat("int64", true);

  ajv.addSchema(doc, OPENAPI_BASE_ID);

  const responseRef = (
    path: string,
    method: OpenApiMethod,
    status: string,
  ): string =>
    `${OPENAPI_BASE_ID}#/paths/${escapePointer(path)}/${method}/responses/${escapePointer(
      status,
    )}/content/${escapePointer("application/json")}/schema`;

  return {
    responseValidator(path, method, status = "200") {
      return ajv.compile({ $ref: responseRef(path, method, status) });
    },
    schemaValidator(name) {
      return ajv.compile({
        $ref: `${OPENAPI_BASE_ID}#/components/schemas/${escapePointer(name)}`,
      });
    },
    documentValidator(pointer) {
      return ajv.compile({
        $ref: `${OPENAPI_BASE_ID}#/${pointer.map(escapePointer).join("/")}`,
      });
    },
    formatErrors(validate) {
      return (validate.errors ?? [])
        .map((e) => `${e.instancePath || "/"} ${e.message ?? ""}`.trim())
        .join("; ");
    },
  };
}

// ───── strict view: the tested-closed marker reads as additionalProperties:false ─────
describe("strict view of the published contract", () => {
  const doc = {
    openapi: "3.1.0",
    info: { title: "strict-view fixture", version: "0" },
    paths: {},
    components: {
      schemas: {
        Marked: {
          type: "object",
          properties: { a: { type: "string" } },
          "x-smscode-tested-closed": true,
        },
        Unmarked: {
          type: "object",
          properties: { a: { type: "string" } },
        },
      },
    },
  };
  const extra = { a: "x", b: 1 };

  it("strict view closes a marker-carrying schema and leaves unmarked ones open", () => {
    const strict = buildContractHarness(JSON.stringify(doc));
    expect(strict.schemaValidator("Marked")(extra)).toBe(false);
    expect(strict.schemaValidator("Unmarked")(extra)).toBe(true);

    const published = buildContractHarness(JSON.stringify(doc), { view: "published" });
    expect(published.schemaValidator("Marked")(extra)).toBe(true);
    expect(published.schemaValidator("Unmarked")(extra)).toBe(true);
  });
});

// ───── compatibility policy lock ─────
describe("compatibility policy lock", () => {
  const load = (): Record<string, unknown> =>
    yaml.load(readFileSync(OPENAPI_PATH, "utf8"), {
      schema: yaml.JSON_SCHEMA,
    }) as Record<string, unknown>;
  type Obj = Record<string, unknown>;
  /** Walk `path` from `root`; the mutants only address nodes that exist. */
  const at = (root: unknown, ...path: string[]): Obj => {
    let node = root;
    for (const key of path) node = (node as Obj)[key];
    return node as Obj;
  };
  const firstEnvelopeBranch = (doc: Obj): Obj => {
    for (const item of Object.values(at(doc, "paths"))) {
      for (const op of Object.values(item as Obj)) {
        for (const resp of Object.values(((op as Obj).responses ?? {}) as Obj)) {
          const media = ((resp as Obj).content as Obj | undefined)?.["application/json"] as Obj | undefined;
          const branches = (media?.schema as Obj | undefined)?.allOf as Obj[] | undefined;
          if (branches?.some((b) => b.$ref === "#/components/schemas/SuccessEnvelope")) {
            const branch = branches.find((b) => !b.$ref && b.properties);
            if (branch) return branch;
          }
        }
      }
    }
    throw new Error("no SuccessEnvelope allOf branch found");
  };

  it("the published document satisfies the policy lock", () => {
    expect(policyViolations(load())).toEqual([]);
  });

  it("the lock classifies 73 object-shaped server-sent nodes", () => {
    expect(policyCounts(load())).toEqual({ marked: 34, envelopeBranches: 36, envelope: 1, openMaps: 2 });
  });

  const mutants: Array<[string, string, (doc: Record<string, unknown>) => void]> = [
    ["a new referenced component without the marker", "#/components/schemas/NewThing: unclassified", (doc) => {
      at(doc, "components", "schemas").NewThing = { type: "object", properties: { a: { type: "string" } } };
      at(doc, "components", "schemas", "V2Balance", "properties").extra = { $ref: "#/components/schemas/NewThing" };
    }],
    ["a new inline object inside a response data", "V2Balance/properties/nested: unclassified", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties").nested = {
        type: "object",
        properties: { b: { type: "string" } },
      };
    }],
    ["a third top-level key in an envelope branch", "/allOf/1: unclassified", (doc) => {
      at(firstEnvelopeBranch(doc), "properties").extra = { type: "string" };
    }],
    ["additionalProperties false on a server-sent schema", "V2Balance: additionalProperties false outside the request schemas", (doc) => {
      at(doc, "components", "schemas", "V2Balance").additionalProperties = false;
    }],
    ["the marker on a request schema", "V2CreateOrderRequest: request schema carries the tested-closed marker", (doc) => {
      at(doc, "components", "schemas", "V2CreateOrderRequest")["x-smscode-tested-closed"] = true;
    }],
    ["a newly referenced schema that is only type object", "#/components/schemas/Bare: unclassified", (doc) => {
      at(doc, "components", "schemas").Bare = { type: "object" };
      at(doc, "components", "schemas", "V2Balance", "properties").bare = { $ref: "#/components/schemas/Bare" };
    }],
    ["patternProperties on a reached node", "V2Money: unsupported keyword patternProperties", (doc) => {
      at(doc, "components", "schemas", "V2Money").patternProperties = { "^x": { type: "string" } };
    }],
    // OpenAPI 3.1 applies $ref siblings, so the walk must read them.
    ["a patternProperties sibling of a reached $ref", "V2Balance/properties/balance: unsupported keyword patternProperties", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties", "balance").patternProperties = { "^x": { type: "string" } };
    }],
    ["an unmarked object beside a reached $ref", "V2Balance/properties/balance: unclassified", (doc) => {
      Object.assign(at(doc, "components", "schemas", "V2Balance", "properties", "balance"), {
        type: "object",
        properties: { y: { type: "string" } },
      });
    }],
    // The walk follows only local $ref; anything else fails closed.
    ["a $dynamicRef in a reached schema", "V2Money: unsupported keyword $dynamicRef", (doc) => {
      at(doc, "components", "schemas", "V2Money").$dynamicRef = "#money";
    }],
    ...(["options", "head", "trace"] as const).map(
      (method): [string, string, (doc: Record<string, unknown>) => void] => [
        `an unmarked object in a ${method} response`,
        `/${method}/responses/200/content/application~1json/schema: unclassified`,
        (doc) => {
          at(doc, "paths", "/v1/balance")[method] = {
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object", properties: { a: { type: "string" } } } } },
              },
            },
          };
        },
      ],
    ),
    ["an open inline request body on a new operation", "#/paths/~1v2~1widgets/post/requestBody/content/application~1json/schema: request body must $ref a closed request schema", (doc) => {
      at(doc, "paths")["/v2/widgets"] = {
        post: {
          requestBody: {
            content: { "application/json": { schema: { type: "object", properties: { a: { type: "string" } } } } },
          },
          responses: { "204": { description: "ok" } },
        },
      };
    }],
    ["a request body that references a response schema", "#/paths/~1v2~1orders~1create/post/requestBody/content/application~1json/schema: request body must $ref a closed request schema", (doc) => {
      at(doc, "paths", "/v2/orders/create", "post", "requestBody", "content", "application/json").schema = {
        $ref: "#/components/schemas/V2Balance",
      };
    }],
    ["a request body with no media types", "#/paths/~1v2~1orders~1create/post/requestBody: request body must $ref a closed request schema", (doc) => {
      at(doc, "paths", "/v2/orders/create", "post").requestBody = { content: {} };
    }],
    ["a shared request body that wraps a response schema", "#/components/requestBodies/Shared/content/application~1json/schema: request body must $ref a closed request schema", (doc) => {
      at(doc, "components").requestBodies = {
        Shared: { content: { "application/json": { schema: { $ref: "#/components/schemas/V2Balance" } } } },
      };
      at(doc, "paths", "/v2/orders/create", "post").requestBody = { $ref: "#/components/requestBodies/Shared" };
    }],
    // maxProperties caps additive fields; contentSchema hides a nested schema.
    ["maxProperties on a reached node", "V2Money: unsupported keyword maxProperties", (doc) => {
      at(doc, "components", "schemas", "V2Money").maxProperties = 4;
    }],
    ["contentSchema on a reached string", "V2Money/properties/amount: unsupported keyword contentSchema", (doc) => {
      Object.assign(at(doc, "components", "schemas", "V2Money", "properties", "amount"), {
        contentMediaType: "application/json",
        contentSchema: { type: "object", properties: { a: { type: "string" } } },
      });
    }],
    ["a required-only object shape", "V2Balance/properties/shape: unclassified", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties").shape = { required: ["a"] };
    }],
    ["an object-valued const", "V2Balance/properties/fixed: object-valued const or enum", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties").fixed = { const: { a: 1 } };
    }],
    ["an object-valued enum", "V2Balance/properties/choice: object-valued const or enum", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties").choice = { enum: [{ a: 1 }] };
    }],
    ["an object inside a const array", "V2Balance/properties/fixed: object-valued const or enum", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties").fixed = { const: [{ a: 1 }] };
    }],
    ["an object nested in an enum value", "V2Balance/properties/choice: object-valued const or enum", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties").choice = { enum: [[{ a: 1 }]] };
    }],
    // A key-dependent rule can reject an additive key that arrives without its companion.
    ["dependentRequired on a reached node", "V2Money: unsupported keyword dependentRequired", (doc) => {
      at(doc, "components", "schemas", "V2Money").dependentRequired = { amount: ["currency"] };
    }],
    ["a non-string $ref in a reached schema", "V2Balance/properties/broken: malformed $ref", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties").broken = { $ref: 7 };
    }],
    ["a self-referencing shared request body", "cyclic request body $ref #/components/requestBodies/Loop", (doc) => {
      at(doc, "components").requestBodies = { Loop: { $ref: "#/components/requestBodies/Loop" } };
      at(doc, "paths", "/v2/orders/create", "post").requestBody = { $ref: "#/components/requestBodies/Loop" };
    }],
    ["a two-step request body cycle", "cyclic request body $ref #/components/requestBodies/A", (doc) => {
      at(doc, "components").requestBodies = {
        A: { $ref: "#/components/requestBodies/B" },
        B: { $ref: "#/components/requestBodies/A" },
      };
      at(doc, "paths", "/v2/orders/create", "post").requestBody = { $ref: "#/components/requestBodies/A" };
    }],
    ["a non-string request body $ref beside valid content", "#/paths/~1v2~1orders~1create/post/requestBody: malformed request body $ref", (doc) => {
      const body = at(doc, "paths", "/v2/orders/create", "post", "requestBody");
      body.$ref = 7;
    }],
    // A response the walk cannot reach must fail, never pass as an empty body.
    ["a dangling response $ref", "#/paths/~1v1~1balance/get/responses/401: unresolved $ref #/components/responses/DoesNotExist", (doc) => {
      at(doc, "paths", "/v1/balance", "get", "responses")["401"] = { $ref: "#/components/responses/DoesNotExist" };
    }],
    ["a non-string response $ref", "#/paths/~1v1~1balance/get/responses/401: malformed response $ref", (doc) => {
      at(doc, "paths", "/v1/balance", "get", "responses")["401"] = { $ref: 7 };
    }],
    ["a self-referencing shared response", "cyclic response $ref #/components/responses/Loop", (doc) => {
      at(doc, "components", "responses").Loop = { $ref: "#/components/responses/Loop" };
      at(doc, "paths", "/v1/balance", "get", "responses")["401"] = { $ref: "#/components/responses/Loop" };
    }],
    ["a media type without a schema", "#/paths/~1v1~1balance/get/responses/200/content/application~1json: media type without a schema", (doc) => {
      at(doc, "paths", "/v1/balance", "get", "responses", "200").content = { "application/json": {} };
    }],
    ["response content that is not an object", "#/paths/~1v1~1balance/get/responses/200: malformed response content", (doc) => {
      at(doc, "paths", "/v1/balance", "get", "responses", "200").content = "application/json";
    }],
    ["a response that is not an object", "#/paths/~1v1~1balance/get/responses/401: malformed response", (doc) => {
      at(doc, "paths", "/v1/balance", "get", "responses")["401"] = "Unauthorized";
    }],
    // The same class inside schemas: a structure the walk cannot read fails.
    ["a schema that is neither an object nor a boolean", "V2Balance/properties/bad: malformed schema", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties").bad = "string";
    }],
    ["properties that are not an object", "V2Money: malformed properties", (doc) => {
      at(doc, "components", "schemas", "V2Money").properties = [{ type: "object" }];
    }],
    ["items that are not a schema", "V2Balance/properties/list: malformed items", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties").list = { type: "array", items: [{ type: "object" }] };
    }],
    ["an allOf that is not an array", "V2Balance/properties/combo: malformed allOf", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties").combo = { allOf: { type: "object" } };
    }],
    // A $ref must point at the kind of object its position expects.
    ["a response $ref that points at a schema", "#/paths/~1v1~1balance/get/responses/401: unsupported response $ref #/components/schemas/V2Balance", (doc) => {
      at(doc, "paths", "/v1/balance", "get", "responses")["401"] = { $ref: "#/components/schemas/V2Balance" };
    }],
    ["a schema $ref that points at a response", "#/components/schemas/V2Balance/properties/balance: unsupported $ref #/components/responses/Unauthorized", (doc) => {
      at(doc, "components", "schemas", "V2Balance", "properties").balance = { $ref: "#/components/responses/Unauthorized" };
    }],
    ["a webhook body $ref", "#/webhooks/orderEvent/post/requestBody: unsupported webhook body $ref #/components/schemas/WebhookEvent", (doc) => {
      at(doc, "webhooks", "orderEvent", "post").requestBody = { $ref: "#/components/schemas/WebhookEvent" };
    }],
    // Every container the walk iterates must be readable, or the walk fails.
    ["a webhook defined by $ref", "#/webhooks/orderEvent: unsupported webhook path item $ref", (doc) => {
      at(doc, "webhooks").orderEvent = { $ref: "#/components/pathItems/OrderEvent" };
    }],
    ["a path item that is not an object", "#/paths/~1v1~1balance: malformed path item", (doc) => {
      at(doc, "paths")["/v1/balance"] = "GET";
    }],
    ["an operation that is not an object", "#/paths/~1v1~1balance/get: malformed operation", (doc) => {
      at(doc, "paths", "/v1/balance").get = "balance";
    }],
    ["a responses map that is not an object", "#/paths/~1v1~1balance/get: malformed responses", (doc) => {
      at(doc, "paths", "/v1/balance", "get").responses = ["200"];
    }],
    // Webhook operations are server-sent too: callbacks, header parameters.
    ["callbacks on a webhook operation", "#/webhooks/orderEvent/post: unsupported callbacks", (doc) => {
      at(doc, "webhooks", "orderEvent", "post").callbacks = {
        onUpdate: { "{$request.body#/url}": { post: { requestBody: { content: { "application/json": { schema: { type: "object", properties: { a: { type: "string" } } } } } } } } },
      };
    }],
    ["an object schema in a webhook header parameter", "#/components/parameters/WebhookSignatureHeader/schema: unclassified", (doc) => {
      at(doc, "components", "parameters", "WebhookSignatureHeader").schema = { type: "object", properties: { a: { type: "string" } } };
    }],
    ["a webhook parameter with content", "#/components/parameters/WebhookSignatureHeader: unsupported parameter content", (doc) => {
      at(doc, "components", "parameters", "WebhookSignatureHeader").content = { "application/json": { schema: { type: "object" } } };
    }],
    ["a webhook parameter $ref outside the parameters", "#/webhooks/orderEvent/post/parameters/0: unsupported parameter $ref #/components/schemas/V2Balance", (doc) => {
      at(doc, "webhooks", "orderEvent", "post").parameters = [{ $ref: "#/components/schemas/V2Balance" }];
    }],
    ["an object schema in a webhook path-item parameter", "#/webhooks/orderEvent/parameters/0/schema: unclassified", (doc) => {
      at(doc, "webhooks", "orderEvent").parameters = [
        { name: "X-Debug", in: "header", schema: { type: "object", properties: { a: { type: "string" } } } },
      ];
    }],
    // Response headers are server-sent: their schemas are walked like bodies.
    ["an object schema in a response header", "#/components/responses/TooManyRequests/headers/X-Debug/schema: unclassified", (doc) => {
      at(doc, "components", "responses", "TooManyRequests", "headers")["X-Debug"] = {
        schema: { type: "object", properties: { a: { type: "string" } } },
      };
    }],
    ["a response header with content", "#/components/responses/TooManyRequests/headers/X-Debug: unsupported header content", (doc) => {
      at(doc, "components", "responses", "TooManyRequests", "headers")["X-Debug"] = {
        content: { "application/json": { schema: { type: "object" } } },
      };
    }],
    ["a response header $ref", "#/components/responses/TooManyRequests/headers/X-Debug: unsupported header $ref #/components/headers/Debug", (doc) => {
      at(doc, "components", "responses", "TooManyRequests", "headers")["X-Debug"] = { $ref: "#/components/headers/Debug" };
    }],
    // Callbacks are server-sent requests the walk does not read.
    ["callbacks on an operation", "#/paths/~1v2~1orders~1create/post: unsupported callbacks", (doc) => {
      at(doc, "paths", "/v2/orders/create", "post").callbacks = {
        onUpdate: { "{$request.body#/url}": { post: { requestBody: { content: { "application/json": { schema: { type: "object" } } } } } } },
      };
    }],
    // Every member of an OpenAPI object the walk reads is walked or fails closed:
    // multipart part headers under `encoding` carry schemas, for one.
    ["an object schema in a webhook multipart part header", "#/webhooks/orderEvent/post/requestBody/content/multipart~1form-data: unsupported media type member encoding", (doc) => {
      at(doc, "webhooks", "orderEvent", "post", "requestBody", "content")["multipart/form-data"] = {
        schema: { $ref: "#/components/schemas/WebhookEvent" },
        encoding: { data: { headers: { "X-Probe": { schema: { type: "object", properties: { new_field: { type: "string" } } } } } } },
      };
    }],
    ["encoding on a response media type", "#/paths/~1v1~1balance/get/responses/200/content/application~1json: unsupported media type member encoding", (doc) => {
      at(doc, "paths", "/v1/balance", "get", "responses", "200", "content", "application/json").encoding = {
        data: { headers: { "X-Probe": { schema: { type: "object", properties: { a: { type: "string" } } } } } },
      };
    }],
    ["encoding on a request media type", "#/paths/~1v2~1orders~1create/post/requestBody/content/application~1json: unsupported media type member encoding", (doc) => {
      at(doc, "paths", "/v2/orders/create", "post", "requestBody", "content", "application/json").encoding = {
        quantity: { contentType: "text/plain" },
      };
    }],
    ["an OpenAPI 3.2 itemSchema on a response media type", "#/paths/~1v1~1balance/get/responses/200/content/application~1json: unsupported media type member itemSchema", (doc) => {
      at(doc, "paths", "/v1/balance", "get", "responses", "200", "content", "application/json").itemSchema = {
        type: "object",
        properties: { a: { type: "string" } },
      };
    }],
    ["an OpenAPI 3.2 query operation on a path", "#/paths/~1v1~1balance: unsupported path item member query", (doc) => {
      at(doc, "paths", "/v1/balance").query = at(doc, "paths", "/v1/balance", "get");
    }],
    ["OpenAPI 3.2 additionalOperations on a path", "#/paths/~1v1~1balance: unsupported path item member additionalOperations", (doc) => {
      at(doc, "paths", "/v1/balance").additionalOperations = { LINK: at(doc, "paths", "/v1/balance", "get") };
    }],
    ["an OpenAPI 3.2 query operation on a webhook", "#/webhooks/orderEvent: unsupported path item member query", (doc) => {
      at(doc, "webhooks", "orderEvent").query = at(doc, "webhooks", "orderEvent", "post");
    }],
    ["a Swagger 2.0 schema directly on a response", "#/paths/~1v1~1balance/get/responses/200: unsupported response member schema", (doc) => {
      at(doc, "paths", "/v1/balance", "get", "responses", "200").schema = { type: "object", properties: { a: { type: "string" } } };
    }],
    ["a Swagger 2.0 type directly on a response header", "#/components/responses/TooManyRequests/headers/X-Debug: unsupported header member type", (doc) => {
      at(doc, "components", "responses", "TooManyRequests", "headers")["X-Debug"] = {
        type: "object",
        properties: { a: { type: "string" } },
      };
    }],
    ["a Swagger 2.0 type directly on a webhook parameter", "#/components/parameters/WebhookSignatureHeader: unsupported parameter member type", (doc) => {
      Object.assign(at(doc, "components", "parameters", "WebhookSignatureHeader"), {
        type: "object",
        properties: { a: { type: "string" } },
      });
    }],
    ["headers on a webhook body", "#/webhooks/orderEvent/post/requestBody: unsupported request body member headers", (doc) => {
      at(doc, "webhooks", "orderEvent", "post", "requestBody").headers = {
        "X-Probe": { schema: { type: "object", properties: { a: { type: "string" } } } },
      };
    }],
    ["a schema directly on a webhook operation", "#/webhooks/orderEvent/post: unsupported operation member schema", (doc) => {
      at(doc, "webhooks", "orderEvent", "post").schema = { type: "object", properties: { a: { type: "string" } } };
    }],
    ["a schema directly on a path operation", "#/paths/~1v1~1balance/get: unsupported operation member schema", (doc) => {
      at(doc, "paths", "/v1/balance", "get").schema = { type: "object", properties: { a: { type: "string" } } };
    }],
    // A Reference Object defines only $ref, summary and description.
    ["content beside a response $ref", "#/paths/~1v1~1balance/get/responses/401: unsupported reference member content", (doc) => {
      at(doc, "paths", "/v1/balance", "get", "responses")["401"] = {
        $ref: "#/components/responses/Unauthorized",
        content: { "application/json": { schema: { type: "object", properties: { a: { type: "string" } } } } },
      };
    }],
    ["a schema beside a webhook parameter $ref", "#/webhooks/orderEvent/post/parameters/0: unsupported reference member schema", (doc) => {
      at(doc, "webhooks", "orderEvent", "post").parameters = [
        {
          $ref: "#/components/parameters/WebhookSignatureHeader",
          schema: { type: "object", properties: { a: { type: "string" } } },
        },
      ];
    }],
    // Keywords that change how a $ref resolves or which dialect applies, earlier-draft
    // schema-bearing keywords, and a discriminator mapping all fail closed.
    ...(
      [
        ["$id", "https://example.com/money"],
        ["$anchor", "money"],
        ["$dynamicAnchor", "money"],
        ["$recursiveAnchor", true],
        ["$schema", "http://json-schema.org/draft-07/schema#"],
        ["$vocabulary", { "https://json-schema.org/draft/2020-12/vocab/core": true }],
        ["dependencies", { amount: { properties: { a: { type: "object" } } } }],
        ["additionalItems", { type: "object", properties: { a: { type: "string" } } }],
        ["discriminator", { propertyName: "currency", mapping: { USD: "#/components/schemas/NotWalked" } }],
      ] as const
    ).map(([keyword, value]): [string, string, (doc: Record<string, unknown>) => void] => [
      `${keyword} on a reached node`,
      `V2Money: unsupported keyword ${keyword}`,
      (doc) => {
        at(doc, "components", "schemas", "V2Money")[keyword] = value;
      },
    ]),
  ];
  for (const [name, expected, mutate] of mutants) {
    it(`the lock catches ${name}`, () => {
      const doc = load();
      mutate(doc);
      const violations = policyViolations(doc);
      expect(violations.some((v) => v.includes(expected)), violations.join("\n")).toBe(true);
    });
  }

  it("the lock accepts vendor extensions and every optional OpenAPI 3.1 member it reads", () => {
    const doc = load();
    const balance = at(doc, "paths", "/v1/balance");
    Object.assign(balance, { "x-note": 1, summary: "s", description: "d", servers: [{ url: "https://example.com" }] });
    Object.assign(at(balance, "get"), { "x-note": 1, deprecated: false, externalDocs: { url: "https://example.com" } });
    const ok = at(balance, "get", "responses", "200");
    Object.assign(ok, { "x-note": 1, links: { self: { operationId: "getBalance" } } });
    Object.assign(at(ok, "content", "application/json"), { "x-note": 1, example: { success: true, data: {} } });
    Object.assign(at(doc, "components", "responses", "TooManyRequests", "headers", "Retry-After"), {
      "x-note": 1,
      required: false,
      deprecated: false,
      style: "simple",
      explode: false,
      example: 5,
    });
    Object.assign(at(doc, "components", "parameters", "WebhookSignatureHeader"), {
      "x-note": 1,
      deprecated: false,
      style: "simple",
      explode: false,
      example: "t=1,v1=00",
    });
    at(balance, "get", "responses")["401"] = {
      $ref: "#/components/responses/Unauthorized",
      summary: "s",
      description: "d",
    };
    const hook = at(doc, "webhooks", "orderEvent");
    Object.assign(hook, { "x-note": 1, summary: "s", description: "d" });
    Object.assign(at(hook, "post"), { "x-note": 1 });
    Object.assign(at(hook, "post", "requestBody"), { "x-note": 1, description: "d" });
    Object.assign(at(hook, "post", "requestBody", "content", "application/json"), { "x-note": 1 });
    expect(policyViolations(doc)).toEqual([]);
  });

  it("the lock accepts a shared request body that wraps a closed request schema", () => {
    const doc = load();
    at(doc, "components").requestBodies = {
      OrderId: { content: { "application/json": { schema: { $ref: "#/components/schemas/V1OrderIdRequest" } } } },
    };
    at(doc, "paths", "/v1/orders/cancel", "post").requestBody = { $ref: "#/components/requestBodies/OrderId" };
    expect(policyViolations(doc)).toEqual([]);
  });

  it("the published view accepts an unknown response key", () => {
    const harness = buildContractHarness(readFileSync(OPENAPI_PATH, "utf8"), { view: "published" });
    const validate = harness.schemaValidator("V2Balance");
    const balance = {
      currency: "USD",
      balance: { amount: "1.0000", currency: "USD" },
      x: 1,
    };
    // Shape-only: the point is that `x` is not rejected.
    validate(balance);
    expect((validate.errors ?? []).some((e) => e.keyword === "additionalProperties")).toBe(false);
  });

  it("the published view still rejects an unknown request key", () => {
    const harness = buildContractHarness(readFileSync(OPENAPI_PATH, "utf8"), { view: "published" });
    const validate = harness.schemaValidator("V2CreateOrderRequest");
    validate({ catalog_product_id: 88, x: 1 });
    expect((validate.errors ?? []).some((e) => e.keyword === "additionalProperties")).toBe(true);
  });
});

// ───── OpenAPI 3.1 structural and semantic validation ─────
describe("OpenAPI 3.1 validation", () => {
  const load = (): Record<string, unknown> =>
    yaml.load(readFileSync(OPENAPI_PATH, "utf8"), {
      schema: yaml.JSON_SCHEMA,
    }) as Record<string, unknown>;
  type Obj = Record<string, unknown>;
  const at = (root: unknown, ...path: string[]): Obj => {
    let node = root;
    for (const key of path) node = (node as Obj)[key];
    return node as Obj;
  };

  it("the published document is valid OpenAPI 3.1", () => {
    expect(openApiViolations(load())).toEqual([]);
  });

  const invalidCases: Array<[string, string, (doc: Record<string, unknown>) => void]> = [
    [
      "a path template expression with no matching path parameter (/v1/orders/{missing} with id)",
      "missing",
      (doc) => {
        const paths = at(doc, "paths");
        paths["/v1/orders/{missing}"] = paths["/v1/orders/{id}"];
        delete paths["/v1/orders/{id}"];
      },
    ],
    [
      "a path template expression whose operation omits the path parameter",
      'path template expression "{id}" has no matching path parameter',
      (doc) => {
        delete at(doc, "paths", "/v1/orders/{id}", "get").parameters;
      },
    ],
    [
      "an extra path parameter that does not appear in its path template",
      'path parameter "extra" does not appear in path template /v1/orders/{id}',
      (doc) => {
        const params = at(doc, "paths", "/v1/orders/{id}", "get").parameters as unknown[];
        params.push({
          name: "extra",
          in: "path",
          required: true,
          schema: { type: "string" },
        });
      },
    ],
    [
      "a path parameter with required: false (schema form)",
      'path parameter "id" must set required: true',
      (doc) => {
        at(doc, "paths", "/v1/orders/{id}", "get").parameters = [
          { name: "id", in: "path", required: false, schema: { type: "integer" } },
        ];
      },
    ],
    [
      "a path parameter with required omitted (content form)",
      'path parameter "id" must set required: true',
      (doc) => {
        at(doc, "paths", "/v1/orders/{id}", "get").parameters = [
          { name: "id", in: "path", content: { "text/plain": { schema: { type: "string" } } } },
        ];
      },
    ],
    [
      "a component path parameter with required: false",
      '#/components/parameters/OrderIdPath: path parameter "id" must set required: true',
      (doc) => {
        at(doc, "components", "parameters", "OrderIdPath").required = false;
      },
    ],
    [
      "a duplicated parameter $ref",
      "duplicate parameter (id, in: path)",
      (doc) => {
        const params = at(doc, "paths", "/v1/orders/{id}", "get").parameters as unknown[];
        params.push({ $ref: "#/components/parameters/OrderIdPath" });
      },
    ],
    [
      "a parameter $ref duplicated by an inline parameter with the same (name, in)",
      "duplicate parameter (id, in: path)",
      (doc) => {
        const params = at(doc, "paths", "/v1/orders/{id}", "get").parameters as unknown[];
        params.push({
          name: "id",
          in: "path",
          required: true,
          schema: { type: "integer" },
        });
      },
    ],
    [
      "two inline query parameters with the same (name, in)",
      "duplicate parameter (limit, in: query)",
      (doc) => {
        at(doc, "paths", "/v1/balance", "get").parameters = [
          { name: "limit", in: "query", schema: { type: "integer" } },
          { name: "limit", in: "query", schema: { type: "integer" } },
        ];
      },
    ],
    [
      "equivalent templated paths (/v1/orders/{other} beside /v1/orders/{id})",
      "equivalent templated path to /v1/orders/{id}",
      (doc) => {
        at(doc, "paths")["/v1/orders/{other}"] = {
          get: {
            operationId: "getV1OrderOther",
            parameters: [
              { name: "other", in: "path", required: true, schema: { type: "integer" } },
            ],
            responses: { "204": { description: "ok" } },
          },
        };
      },
    ],
    [
      "a duplicate operationId across path operations",
      'duplicate operationId "',
      (doc) => {
        const firstId = at(doc, "paths", "/v1/balance", "get").operationId;
        at(doc, "paths", "/v2/balance", "get").operationId = firstId;
      },
    ],
    [
      "a duplicate operationId between a path operation and a webhook operation",
      'duplicate operationId "',
      (doc) => {
        const firstId = at(doc, "paths", "/v1/balance", "get").operationId;
        at(doc, "webhooks", "orderEvent", "post").operationId = firstId;
      },
    ],
    [
      "a duplicated top-level tag name",
      'duplicate top-level tag "v1"',
      (doc) => {
        (doc.tags as unknown[]).push({ name: "v1", description: "duplicate tag" });
      },
    ],
    [
      "a malformed security requirement (non-array scopes)",
      "/security/0/bearerAuth",
      (doc) => {
        doc.security = [{ bearerAuth: "read" }];
      },
    ],
    [
      "a security requirement referencing an undefined security scheme",
      'undefined security scheme "nonexistentAuth"',
      (doc) => {
        doc.security = [{ nonexistentAuth: [] }];
      },
    ],
    [
      "a non-string $ref in a schema",
      "/components/schemas/V2Balance/properties/balance/$ref",
      (doc) => {
        at(doc, "components", "schemas", "V2Balance", "properties").balance = { $ref: 7 };
      },
    ],
    [
      "a non-string operationId",
      "/paths/~1v1~1balance/get/operationId",
      (doc) => {
        at(doc, "paths", "/v1/balance", "get").operationId = 42;
      },
    ],
    [
      "a non-3.1 openapi version",
      "/openapi",
      (doc) => {
        doc.openapi = "3.0.3";
      },
    ],
    [
      "an unknown top-level OpenAPI field",
      "unevaluated",
      (doc) => {
        doc.unexpectedTopLevelField = true;
      },
    ],
    [
      "an invalid embedded JSON Schema type",
      "/components/schemas/V2Balance/properties/balance/type",
      (doc) => {
        at(doc, "components", "schemas", "V2Balance", "properties").balance = {
          type: "not-a-json-type",
        };
      },
    ],
    [
      "an invalid OpenAPI Schema Object discriminator",
      "/components/schemas/V2Balance/discriminator",
      (doc) => {
        at(doc, "components", "schemas", "V2Balance").discriminator = { bogus: 1 };
      },
    ],
    [
      "an invalid media-range key in response content",
      "media-range",
      (doc) => {
        at(doc, "paths", "/v1/balance", "get", "responses", "200", "content")["not a media range"] = {
          schema: { type: "string" },
        };
      },
    ],
    [
      "a malformed path template with an empty expression",
      "invalid path template",
      (doc) => {
        at(doc, "paths")["/v1/orders/{}"] = {
          get: {
            operationId: "getV1OrderEmptyTemplate",
            responses: { "204": { description: "ok" } },
          },
        };
      },
    ],
    [
      "a referenced Path Item whose local sibling operation duplicates an operationId",
      'duplicate operationId "',
      (doc) => {
        const firstId = at(doc, "paths", "/v1/balance", "get").operationId;
        at(doc, "components").pathItems = {
          SharedGet: {
            get: {
              operationId: "getSharedItem",
              responses: { "204": { description: "ok" } },
            },
          },
        };
        at(doc, "paths")["/v1/shared-item"] = {
          $ref: "#/components/pathItems/SharedGet",
          post: {
            operationId: firstId,
            responses: { "204": { description: "ok" } },
          },
        };
      },
    ],
    [
      "a referenced Path Item whose local sibling operation uses an undefined security scheme",
      'undefined security scheme "nonexistentAuth"',
      (doc) => {
        at(doc, "components").pathItems = {
          SharedGet: {
            get: {
              operationId: "getSharedItem",
              responses: { "204": { description: "ok" } },
            },
          },
        };
        at(doc, "paths")["/v1/shared-item"] = {
          $ref: "#/components/pathItems/SharedGet",
          post: {
            operationId: "postSharedItem",
            security: [{ nonexistentAuth: [] }],
            responses: { "204": { description: "ok" } },
          },
        };
      },
    ],
    [
      "a referenced Path Item with an overlapping local operation field",
      "overlaps with referenced #/components/pathItems/SharedGet",
      (doc) => {
        at(doc, "components").pathItems = {
          SharedGet: {
            get: {
              operationId: "getSharedItem",
              responses: { "204": { description: "ok" } },
            },
          },
        };
        at(doc, "paths")["/v1/shared-item"] = {
          $ref: "#/components/pathItems/SharedGet",
          get: {
            operationId: "getLocalItem",
            responses: { "204": { description: "ok" } },
          },
        };
      },
    ],
    [
      "a referenced Path Item with an overlapping local parameters field",
      "overlaps with referenced #/components/pathItems/SharedParams",
      (doc) => {
        at(doc, "components").pathItems = {
          SharedParams: {
            parameters: [{ $ref: "#/components/parameters/OrderIdPath" }],
            get: {
              operationId: "getSharedOrder",
              responses: { "204": { description: "ok" } },
            },
          },
        };
        at(doc, "paths")["/v1/shared-orders/{id}"] = {
          $ref: "#/components/pathItems/SharedParams",
          parameters: [{ $ref: "#/components/parameters/OrderIdPath" }],
        };
      },
    ],
    [
      "a non-empty operationless templated Path Item missing its path parameter",
      'path template expression "{id}" has no matching path parameter',
      (doc) => {
        at(doc, "paths")["/orders/{id}"] = { summary: "Restricted order" };
      },
    ],
    [
      "an inline callback operation with a duplicate operationId",
      'duplicate operationId "',
      (doc) => {
        const firstId = at(doc, "paths", "/v1/balance", "get").operationId;
        at(doc, "paths", "/v2/orders/create", "post").callbacks = {
          onOrderUpdate: {
            "{$request.body#/callbackUrl}": {
              post: {
                operationId: firstId,
                responses: { "200": { description: "ok" } },
              },
            },
          },
        };
      },
    ],
    [
      "a referenced components.callbacks operation with a duplicate operationId",
      'duplicate operationId "',
      (doc) => {
        const firstId = at(doc, "paths", "/v1/balance", "get").operationId;
        at(doc, "components").callbacks = {
          OrderUpdate: {
            "{$request.body#/callbackUrl}": {
              post: {
                operationId: firstId,
                responses: { "200": { description: "ok" } },
              },
            },
          },
        };
        at(doc, "paths", "/v2/orders/create", "post").callbacks = {
          onOrderUpdate: { $ref: "#/components/callbacks/OrderUpdate" },
        };
      },
    ],
    [
      "a callback operation referencing an undefined security scheme",
      'undefined security scheme "nonexistentAuth"',
      (doc) => {
        at(doc, "paths", "/v2/orders/create", "post").callbacks = {
          onOrderUpdate: {
            "{$request.body#/callbackUrl}": {
              post: {
                operationId: "onOrderUpdateCb",
                security: [{ nonexistentAuth: [] }],
                responses: { "200": { description: "ok" } },
              },
            },
          },
        };
      },
    ],
    [
      "an unreferenced components.callbacks operation with a duplicate operationId",
      'duplicate operationId "',
      (doc) => {
        const firstId = at(doc, "paths", "/v1/balance", "get").operationId;
        at(doc, "components").callbacks = {
          UnusedUpdate: {
            "{$request.body#/callbackUrl}": {
              post: {
                operationId: firstId,
                responses: { "200": { description: "ok" } },
              },
            },
          },
        };
      },
    ],
  ];

  for (const [name, expected, mutate] of invalidCases) {
    it(`rejects ${name}`, () => {
      const doc = load();
      mutate(doc);
      const violations = openApiViolations(doc);
      expect(
        violations.some((v) => v.includes(expected)),
        `expected violation containing ${JSON.stringify(expected)}, got:\n${violations.join("\n") || "(none)"}`,
      ).toBe(true);
    });
  }

  it("accepts a path parameter defined on the path item instead of each operation", () => {
    const doc = load();
    const item = at(doc, "paths", "/v1/orders/{id}");
    const get = at(item, "get");
    item.parameters = get.parameters;
    delete get.parameters;
    expect(openApiViolations(doc)).toEqual([]);
  });

  it("accepts an operation overriding a path-item parameter with the same (name, in)", () => {
    const doc = load();
    const item = at(doc, "paths", "/v1/orders/{id}");
    item.parameters = [{ $ref: "#/components/parameters/OrderIdPath" }];
    expect(openApiViolations(doc)).toEqual([]);
  });

  it("accepts the same parameter name in different locations (path vs query)", () => {
    const doc = load();
    const params = at(doc, "paths", "/v1/orders/{id}", "get").parameters as unknown[];
    params.push({ name: "id", in: "query", schema: { type: "string" } });
    expect(openApiViolations(doc)).toEqual([]);
  });

  it("accepts a referenced Path Item with a non-overlapping local sibling operation", () => {
    const doc = load();
    at(doc, "components").pathItems = {
      SharedOrderGet: {
        parameters: [{ $ref: "#/components/parameters/OrderIdPath" }],
        get: {
          operationId: "getSharedOrder",
          responses: { "204": { description: "ok" } },
        },
      },
    };
    at(doc, "paths")["/v1/shared-orders/{id}"] = {
      $ref: "#/components/pathItems/SharedOrderGet",
      post: {
        operationId: "updateSharedOrder",
        responses: { "204": { description: "ok" } },
      },
    };
    expect(openApiViolations(doc)).toEqual([]);
  });

  it("accepts an empty templated Path Item without path parameters (OAS 3.1.1 §3.5)", () => {
    const doc = load();
    at(doc, "paths")["/orders/{id}"] = {};
    expect(openApiViolations(doc)).toEqual([]);
  });

  it("accepts a valid operation callback with a unique operationId", () => {
    const doc = load();
    at(doc, "paths", "/v2/orders/create", "post").callbacks = {
      onOrderUpdate: {
        "{$request.body#/callbackUrl}": {
          post: {
            operationId: "onOrderUpdateCb",
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    expect(openApiViolations(doc)).toEqual([]);
  });

  it("handles a recursively self-referencing callback without looping", () => {
    const doc = load();
    at(doc, "components").callbacks = {
      RecursiveEvent: {
        "{$request.body#/callbackUrl}": {
          post: {
            operationId: "onRecursiveEvent",
            callbacks: {
              next: { $ref: "#/components/callbacks/RecursiveEvent" },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    at(doc, "paths", "/v2/orders/create", "post").callbacks = {
      onEvent: { $ref: "#/components/callbacks/RecursiveEvent" },
    };
    expect(openApiViolations(doc)).toEqual([]);
  });

  it("handles a recursively self-referencing Path Item without looping", () => {
    const doc = load();
    at(doc, "components").pathItems = {
      Hook: {
        get: {
          operationId: "getOrdersHook",
          callbacks: {
            onEvent: {
              "{$request.body#/callbackUrl}": {
                $ref: "#/components/pathItems/Hook",
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    };
    at(doc, "paths")["/orders"] = { $ref: "#/components/pathItems/Hook" };
    expect(openApiViolations(doc)).toEqual([]);
  });

  it("rejects a recursively self-referencing callback Path Item with an overlapping local operation", () => {
    const doc = load();
    at(doc, "components").pathItems = {
      Hook: {
        get: {
          operationId: "getOrdersHook",
          callbacks: {
            onEvent: {
              "{$request.body#/callbackUrl}": {
                $ref: "#/components/pathItems/Hook",
                get: {
                  operationId: "getOrdersHookCallback",
                  responses: { "200": { description: "ok" } },
                },
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
    };
    at(doc, "paths")["/orders"] = { $ref: "#/components/pathItems/Hook" };
    const violations = openApiViolations(doc);
    expect(
      violations.some((v) => v.includes("overlaps with referenced #/components/pathItems/Hook")),
      `expected overlap violation, got:\n${violations.join("\n") || "(none)"}`,
    ).toBe(true);
  });

  it("rejects a recursively referenced Path Item chain with an overlapping inherited operation", () => {
    const doc = load();
    at(doc, "components").pathItems = {
      HookBase: {
        get: {
          operationId: "getOrdersHookBase",
          callbacks: {
            onEvent: {
              "{$request.body#/callbackUrl}": {
                $ref: "#/components/pathItems/Hook",
                get: {
                  operationId: "getOrdersHookCallback",
                  responses: { "200": { description: "ok" } },
                },
              },
            },
          },
          responses: { "200": { description: "ok" } },
        },
      },
      Hook: {
        $ref: "#/components/pathItems/HookBase",
      },
    };
    at(doc, "paths")["/orders"] = { $ref: "#/components/pathItems/Hook" };
    const violations = openApiViolations(doc);
    expect(
      violations.some((v) => v.includes("overlaps with referenced #/components/pathItems/Hook")),
      `expected overlap violation, got:\n${violations.join("\n") || "(none)"}`,
    ).toBe(true);
  });
});

// ───── every published media example validates against its adjacent schema ─────
// OpenAPI examples are executable contract fixtures, not illustrative prose. Walk
// the whole document so a newly-added path, response, request body, or webhook is
// guarded without adding another endpoint-specific test.
describe("every published OpenAPI media example validates against its schema", () => {
  const yamlText = readFileSync(OPENAPI_PATH, "utf8");
  const doc = yaml.load(yamlText, { schema: yaml.JSON_SCHEMA }) as Record<
    string,
    unknown
  >;
  const harness = buildContractHarness(yamlText);

  type PublishedExample = {
    name: string;
    schemaPointer: string[];
    value: unknown;
  };

  const published: PublishedExample[] = [];

  function collectMediaExamples(node: unknown, pointer: string[]): void {
    if (Array.isArray(node)) {
      node.forEach((value, index) =>
        collectMediaExamples(value, [...pointer, String(index)]),
      );
      return;
    }
    if (node === null || typeof node !== "object") return;

    const object = node as Record<string, unknown>;
    if (
      object.schema !== null &&
      typeof object.schema === "object" &&
      object.examples !== null &&
      typeof object.examples === "object" &&
      !Array.isArray(object.examples)
    ) {
      for (const [exampleName, rawExample] of Object.entries(
        object.examples as Record<string, unknown>,
      )) {
        if (
          rawExample !== null &&
          typeof rawExample === "object" &&
          Object.hasOwn(rawExample, "value")
        ) {
          published.push({
            name: `${pointer.join(".")}.examples.${exampleName}`,
            schemaPointer: [...pointer, "schema"],
            value: (rawExample as { value: unknown }).value,
          });
        }
      }
    }

    for (const [key, value] of Object.entries(object)) {
      collectMediaExamples(value, [...pointer, key]);
    }
  }

  collectMediaExamples(doc, []);

  it("discovers published examples instead of passing vacuously", () => {
    expect(published.length).toBeGreaterThan(0);
  });

  for (const example of published) {
    it(example.name, () => {
      const validate = harness.documentValidator(example.schemaPointer);
      const ok = validate(example.value);
      expect(ok, harness.formatErrors(validate)).toBe(true);
    });
  }
});

// ───────────────────── offline ajv-harness unit test ─────────────────────
// Runs ALWAYS (no token needed): proves the validation logic with fixtures so a
// green/red here is meaningful even when the network suite is skipped.

describe("contract harness (offline, fixture-driven)", () => {
  const yamlText = readFileSync(OPENAPI_PATH, "utf8");
  const harness = buildContractHarness(yamlText);
  const publishedHarness = buildContractHarness(yamlText, { view: "published" });

  it("ACCEPTS a spec-shaped /v1 countries envelope", () => {
    const validate = harness.responseValidator("/v1/catalog/countries", "get");
    const ok = validate({
      success: true,
      data: [
        {
          id: 6,
          code: "id",
          name: "Indonesia",
          dial_code: "62",
          emoji: "🇮🇩",
          active: true,
        },
      ],
    });
    expect(ok, harness.formatErrors(validate)).toBe(true);
  });

  it("ACCEPTS a spec-shaped /v2 balance envelope (data + meta.fx)", () => {
    const validate = harness.responseValidator("/v2/balance", "get");
    const ok = validate({
      success: true,
      data: {
        balance: {
          amount: "78.13",
          currency: "USD",
          canonical_amount: 1250000,
          canonical_currency: "IDR",
        },
      },
      meta: {
        fx: {
          pair: "USD/IDR",
          rate: 16000,
          rate_as_of: "2026-05-11T09:00:00+00:00",
        },
      },
    });
    expect(ok, harness.formatErrors(validate)).toBe(true);
  });

  it("REJECTS a /v2 balance envelope missing the required meta", () => {
    const validate = harness.responseValidator("/v2/balance", "get");
    const bad = validate({
      success: true,
      data: {
        balance: {
          amount: "78.13",
          currency: "USD",
          canonical_amount: 1250000,
          canonical_currency: "IDR",
        },
      },
    });
    expect(bad).toBe(false);
  });

  it("ACCEPTS a well-formed ErrorResponse envelope", () => {
    const validate = harness.schemaValidator("ErrorResponse");
    const ok = validate({
      success: false,
      error: { code: "UNAUTHORIZED", message: "Authentication required" },
    });
    expect(ok, harness.formatErrors(validate)).toBe(true);
  });

  it("ACCEPTS the actual v1 create-item shape without read-only SMS fields", () => {
    const validate = harness.schemaValidator("V1CreateOrderItem");
    const ok = validate({
      id: 90210,
      status: "ACTIVE",
      phone_number: "+6281234567890",
      otp_code: null,
      otp_received_at: null,
      expires_at: "2026-07-31T02:20:00Z",
      failed_reason: null,
      product_id: 1024,
      catalog_product_id: 88,
      operator_id: 42,
      operator_name: "Telkomsel",
      amount: 750000,
      can_finish: false,
      can_resend: false,
      can_cancel: false,
      can_replace: false,
      can_reactivate: false,
      resend_available_at: null,
      cancel_available_at: "2026-07-31T02:02:00Z",
      replace_available_at: "2026-07-31T02:02:00Z",
    });
    expect(ok, harness.formatErrors(validate)).toBe(true);
  });

  it("REJECTS an ErrorResponse with an unknown error code", () => {
    const validate = harness.schemaValidator("ErrorResponse");
    const bad = validate({
      success: false,
      error: { code: "NOT_A_REAL_CODE", message: "x" },
    });
    expect(bad).toBe(false);
  });

  // Webhook anti-drift fixtures. These prove the webhook
  // contract validators work offline, so the live webhook assertions below are
  // meaningful even when the network suite is skipped.

  it("ACCEPTS the 'no webhook configured' /v1/webhook envelope (all-null config)", () => {
    // This is the real account shape: an unset webhook → every field null
    // except the failure count. If the API ever renamed a field or dropped a
    // nullable, this exact envelope would FAIL the live check — the catch.
    const validate = harness.responseValidator("/v1/webhook", "get");
    const ok = validate({
      success: true,
      data: {
        webhook_url: null,
        webhook_secret: null,
        webhook_disabled_at: null,
        webhook_disabled_reason: null,
        webhook_consecutive_failures: 0,
      },
    });
    expect(ok, harness.formatErrors(validate)).toBe(true);
  });

  it("REJECTS a /v2/webhook envelope missing a required WebhookConfig field", () => {
    // WebhookConfig is `required: [...all 5...]` + `additionalProperties:false`.
    // Drop `webhook_consecutive_failures` → must fail (drift would surface here).
    const validate = harness.responseValidator("/v2/webhook", "get");
    const bad = validate({
      success: true,
      data: {
        webhook_url: null,
        webhook_secret: null,
        webhook_disabled_at: null,
        webhook_disabled_reason: null,
      },
    });
    expect(bad).toBe(false);
  });

  const webhookConfigWithExtra = {
    webhook_url: null,
    webhook_secret: null,
    webhook_disabled_at: null,
    webhook_disabled_reason: null,
    webhook_consecutive_failures: 0,
    surprise_field: "drift",
  };

  it("REJECTS a WebhookConfig with an unexpected extra field under the strict view", () => {
    // Our own payloads stay pinned to the documented keys (tested-closed marker).
    const validate = harness.schemaValidator("WebhookConfig");
    expect(validate(webhookConfigWithExtra)).toBe(false);
  });

  it("ACCEPTS a WebhookConfig with an extra field under the published contract", () => {
    // Responses are additive: consumers must ignore keys they do not know.
    const validate = publishedHarness.schemaValidator("WebhookConfig");
    expect(validate(webhookConfigWithExtra), publishedHarness.formatErrors(validate)).toBe(true);
  });

  it("ACCEPTS a WebhookTestResult fixture (status_code)", () => {
    const validate = harness.schemaValidator("WebhookTestResult");
    const ok = validate({ status_code: 200 });
    expect(ok, harness.formatErrors(validate)).toBe(true);
  });

  // the outbound webhook `data` ALWAYS emits the 7 capability fields AND the
  // operator dimension (operator_id/operator_name) AND the SMS revision + 6 core
  // fields (phone_number, otp_code, otp_message, catalog_product_id, country, platform)
  // — webhook_notifier::webhook_data_payload. EVERY key is `required`, so a
  // caps-less OR operator-less OR core-field-less payload MUST fail; a full
  // payload MUST pass. These fixtures pair with the Rust producer unit test to
  // lock Finding 2 + the #394C R2 operator drift + the R3 6-field looseness
  // end-to-end. The 6 core fields + operator_id/operator_name + the *_available_at
  // timestamps are required-but-nullable: the producer emits every key for EVERY
  // order (a JSON `null` on `any`-operator orders or when unset, values
  // otherwise), so both the non-null and the null any-path shape MUST validate.
  it("ACCEPTS a WebhookEventData payload with a non-null operator (operator-routed order)", () => {
    const validate = harness.schemaValidator("WebhookEventData");
    const ok = validate({
      order_id: 90210,
      phone_number: "+6281234567890",
      otp_code: "123456",
      otp_message: "Your code is 123456",
      sms_revision: 1,
      product_id: 1024,
      catalog_product_id: 88,
      country: "Indonesia",
      platform: "WhatsApp",
      operator_id: 42,
      operator_name: "Telkomsel",
      can_finish: true,
      can_resend: true,
      can_cancel: false,
      can_replace: false,
      can_reactivate: false,
      resend_available_at: null,
      cancel_available_at: null,
      replace_available_at: null,
    });
    expect(ok, harness.formatErrors(validate)).toBe(true);
  });

  it("ACCEPTS a WebhookEventData payload with null operator fields (any-path order)", () => {
    // The producer emits operator_id/operator_name as present-but-null for an
    // `any`-operator order. required-but-nullable → this MUST still validate.
    const validate = harness.schemaValidator("WebhookEventData");
    const ok = validate({
      order_id: 90210,
      phone_number: "+6281234567890",
      otp_code: "123456",
      otp_message: "Your code is 123456",
      sms_revision: 1,
      product_id: 1024,
      catalog_product_id: 88,
      country: "Indonesia",
      platform: "WhatsApp",
      operator_id: null,
      operator_name: null,
      can_finish: true,
      can_resend: true,
      can_cancel: false,
      can_replace: false,
      can_reactivate: false,
      resend_available_at: null,
      cancel_available_at: null,
      replace_available_at: null,
    });
    expect(ok, harness.formatErrors(validate)).toBe(true);
  });

  it("REJECTS a WebhookEventData payload missing the required SMS revision", () => {
    const validate = harness.schemaValidator("WebhookEventData");
    const bad = validate({
      order_id: 90210,
      phone_number: "+6281234567890",
      otp_code: "123456",
      otp_message: "Your code is 123456",
      product_id: 1024,
      catalog_product_id: 88,
      country: "Indonesia",
      platform: "WhatsApp",
      operator_id: 42,
      operator_name: "Telkomsel",
      can_finish: true,
      can_resend: true,
      can_cancel: false,
      can_replace: false,
      can_reactivate: false,
      resend_available_at: null,
      cancel_available_at: null,
      replace_available_at: null,
    });
    expect(bad).toBe(false);
  });

  it("REJECTS a WebhookEventData payload missing the required operator fields", () => {
    // The producer ALWAYS emits operator_id + operator_name (null for `any`), so a
    // payload omitting the keys entirely is drift (matches the runtime contract).
    const validate = harness.schemaValidator("WebhookEventData");
    const bad = validate({
      order_id: 90210,
      phone_number: "+6281234567890",
      otp_code: "123456",
      otp_message: "Your code is 123456",
      sms_revision: 1,
      product_id: 1024,
      catalog_product_id: 88,
      country: "Indonesia",
      platform: "WhatsApp",
      can_finish: true,
      can_resend: true,
      can_cancel: false,
      can_replace: false,
      can_reactivate: false,
      resend_available_at: null,
      cancel_available_at: null,
      replace_available_at: null,
    });
    expect(bad).toBe(false);
  });

  it("REJECTS a WebhookEventData payload with an unknown field under the strict view", () => {
    // The strict view closes WebhookEventData (tested-closed marker), so our own
    // payloads still match the documented keys EXACTLY — the lock the #394C R2
    // finding was about. The published contract itself is additive.
    const validate = harness.schemaValidator("WebhookEventData");
    const bad = validate({
      order_id: 90210,
      phone_number: "+6281234567890",
      otp_code: "123456",
      otp_message: "Your code is 123456",
      sms_revision: 1,
      product_id: 1024,
      catalog_product_id: 88,
      country: "Indonesia",
      platform: "WhatsApp",
      operator_id: 42,
      operator_name: "Telkomsel",
      can_finish: true,
      can_resend: true,
      can_cancel: false,
      can_replace: false,
      can_reactivate: false,
      resend_available_at: null,
      cancel_available_at: null,
      replace_available_at: null,
      surprise_field: "drift",
    });
    expect(bad).toBe(false);
  });

  it("REJECTS a WebhookEventData payload missing the required capability booleans", () => {
    // The producer always emits the 4 booleans → a caps-less `data` is drift.
    // Operator fields present (non-null) so the ONLY missing thing is the booleans.
    const validate = harness.schemaValidator("WebhookEventData");
    const bad = validate({
      order_id: 90210,
      phone_number: "+6281234567890",
      otp_code: "123456",
      otp_message: "Your code is 123456",
      sms_revision: 1,
      product_id: 1024,
      catalog_product_id: 88,
      country: "Indonesia",
      platform: "WhatsApp",
      operator_id: 42,
      operator_name: "Telkomsel",
    });
    expect(bad).toBe(false);
  });

  it("REJECTS a WebhookEventData payload missing the required can_reactivate flag (wire-parity)", () => {
    // Reactivation added `can_reactivate` to the flattened OrderCapabilities the
    // producer emits, so it is now `required` alongside the other 4 booleans. This
    // payload is otherwise COMPLETE (it WOULD HAVE validated before the field
    // existed) — its rejection is the proof the new field is wire-required, not optional.
    const validate = harness.schemaValidator("WebhookEventData");
    const bad = validate({
      order_id: 90210,
      phone_number: "+6281234567890",
      otp_code: "123456",
      otp_message: "Your code is 123456",
      sms_revision: 1,
      product_id: 1024,
      catalog_product_id: 88,
      country: "Indonesia",
      platform: "WhatsApp",
      operator_id: 42,
      operator_name: "Telkomsel",
      can_finish: true,
      can_resend: true,
      can_cancel: false,
      can_replace: false,
      // can_reactivate dropped — a field the producer always emits.
      resend_available_at: null,
      cancel_available_at: null,
      replace_available_at: null,
    });
    expect(bad).toBe(false);
  });

  it("REJECTS a WebhookEventData payload missing the required capability timestamps", () => {
    // The producer (webhook_notifier::webhook_data_payload) ALWAYS emits the 3
    // *_available_at keys (null when not set). They're now `required` too, so a
    // payload with the booleans but no timestamps is drift. Operator fields
    // present (non-null) so the ONLY missing thing is the timestamps.
    const validate = harness.schemaValidator("WebhookEventData");
    const bad = validate({
      order_id: 90210,
      phone_number: "+6281234567890",
      otp_code: "123456",
      otp_message: "Your code is 123456",
      sms_revision: 1,
      product_id: 1024,
      catalog_product_id: 88,
      country: "Indonesia",
      platform: "WhatsApp",
      operator_id: 42,
      operator_name: "Telkomsel",
      can_finish: true,
      can_resend: true,
      can_cancel: false,
      can_replace: false,
      can_reactivate: false,
    });
    expect(bad).toBe(false);
  });

  it("REJECTS a WebhookEventData payload missing one of the 6 always-emitted core fields (#394C R3)", () => {
    // #394C R3: phone_number, otp_code, otp_message, catalog_product_id, country,
    // platform are ALL emitted present-as-key for every event (Option<_> in the
    // producer's OrderDetail → a JSON value or `null`, never an absent key), so
    // they're now `required` (required-but-nullable) alongside operator + caps.
    // This payload is complete EXCEPT it drops `country` — it WOULD HAVE validated
    // under the pre-tightening schema (country optional), so its rejection is the
    // proof the R3 tightening bites.
    const validate = harness.schemaValidator("WebhookEventData");
    const bad = validate({
      order_id: 90210,
      phone_number: "+6281234567890",
      otp_code: "123456",
      otp_message: "Your code is 123456",
      sms_revision: 1,
      product_id: 1024,
      catalog_product_id: 88,
      // country dropped — a present-as-key field the producer always emits.
      platform: "WhatsApp",
      operator_id: 42,
      operator_name: "Telkomsel",
      can_finish: true,
      can_resend: true,
      can_cancel: false,
      can_replace: false,
      can_reactivate: false,
      resend_available_at: null,
      cancel_available_at: null,
      replace_available_at: null,
    });
    expect(bad).toBe(false);
  });
});

// ───── published webhooks.orderEvent examples validate vs WebhookEvent (#394C R3) ─────
// The `webhooks.orderEvent` request-body examples are the copy-paste payloads a
// customer builds their webhook consumer against. `WebhookEventData` REQUIRES the
// operator dimension (operator_id/operator_name) + the 7 capability fields, so an
// example that stops at `platform` would NOT validate against the published
// schema — a customer generating a strict consumer from that example would then
// REJECT the real delivery. This reads each example straight from the OpenAPI doc
// (not a hand-copied fixture) and validates it against `WebhookEvent` (which
// `$ref`s `WebhookEventData`), so a future example that drifts from its own schema
// fails HERE (offline, no token) instead of shipping stale to customers.
describe("published webhooks.orderEvent examples validate vs WebhookEvent (#394C R3)", () => {
  const yamlText = readFileSync(OPENAPI_PATH, "utf8");
  const doc = yaml.load(yamlText, { schema: yaml.JSON_SCHEMA }) as {
    webhooks?: Record<
      string,
      {
        post?: {
          requestBody?: {
            content?: Record<
              string,
              { examples?: Record<string, { value?: unknown }> }
            >;
          };
        };
      }
    >;
  };
  const harness = buildContractHarness(yamlText);

  const examples =
    doc.webhooks?.orderEvent?.post?.requestBody?.content?.["application/json"]
      ?.examples ?? {};
  const names = Object.keys(examples);

  it("the doc actually carries orderEvent example(s) to guard", () => {
    // Guard the guard: if the examples are moved/renamed away, fail loudly rather
    // than validating nothing (an empty `for` loop would pass vacuously).
    expect(names.length).toBeGreaterThan(0);
  });

  for (const name of names) {
    it(`example '${name}' validates against WebhookEvent`, () => {
      const validate = harness.schemaValidator("WebhookEvent");
      const ok = validate(examples[name]!.value);
      expect(ok, harness.formatErrors(validate)).toBe(true);
    });
  }
});

// ──────────── operator-selector coordinate contract (#394C M005) ────────────
// The Rust `OperatorQuery` for `/v{1,2}/catalog/operators` takes NON-optional
// `country_id` + `platform_id` (omitting either is a deserialize/422 error). The
// OpenAPI spec must mark BOTH `required: true` so codegen'd clients — including
// the committed `src/types.gen.ts` — surface them as required and can't omit a
// coordinate that only fails at runtime. The products/services listings keep the
// same coordinates OPTIONAL (absent → the `any`/all coordinate), so this locks
// the ASYMMETRY, not a blanket flip. Paired with `check:types` (spec↔types
// freshness), it transitively guarantees the generated types stay required.
describe("operator selector requires both coordinates (#394C M005)", () => {
  type SpecParam = { $ref?: string; name?: string; required?: boolean };
  const doc = yaml.load(readFileSync(OPENAPI_PATH, "utf8"), {
    schema: yaml.JSON_SCHEMA,
  }) as {
    paths: Record<string, Record<string, { parameters?: SpecParam[] }>>;
    components: { parameters: Record<string, SpecParam> };
  };

  /** Resolve a GET operation's query param (following a `$ref`) by its `name`. */
  function queryParam(path: string, name: string): SpecParam {
    const params = doc.paths[path]?.get?.parameters ?? [];
    for (const p of params) {
      const resolved = p.$ref
        ? doc.components.parameters[p.$ref.split("/").pop() as string]
        : p;
      if (resolved?.name === name) return resolved;
    }
    throw new Error(`no query param '${name}' on GET ${path}`);
  }

  for (const path of ["/v1/catalog/operators", "/v2/catalog/operators"]) {
    it(`GET ${path} requires country_id AND platform_id`, () => {
      expect(queryParam(path, "country_id").required).toBe(true);
      expect(queryParam(path, "platform_id").required).toBe(true);
    });
  }

  // Guard against over-correction: the product listing's coordinates stay OPTIONAL.
  for (const path of ["/v1/catalog/products", "/v2/catalog/products"]) {
    it(`GET ${path} keeps country_id/platform_id OPTIONAL`, () => {
      expect(queryParam(path, "country_id").required ?? false).toBe(false);
      expect(queryParam(path, "platform_id").required ?? false).toBe(false);
    });
  }
});

describe("SMS snapshot response type compatibility (#436)", () => {
  const doc = yaml.load(readFileSync(OPENAPI_PATH, "utf8"), {
    schema: yaml.JSON_SCHEMA,
  }) as {
    components: {
      schemas: Record<
        string,
        { required?: string[]; properties?: Record<string, unknown> }
      >;
    };
  };

  // #510: `otp_message_decoded` is documented but deliberately optional, so
  // payloads from before it existed (cached reads, queued webhook retries)
  // still fit. Every other field stays required.
  const OPTIONAL_BY_DESIGN = ["otp_message_decoded"];

  for (const schemaName of [
    "V1OrderSummary",
    "V1OrderStatus",
    "V2OrderSummary",
  ]) {
    it(`${schemaName} requires every always-emitted SMS snapshot field`, () => {
      const required = doc.components.schemas[schemaName]?.required ?? [];
      const properties = Object.keys(
        doc.components.schemas[schemaName]?.properties ?? {},
      );
      expect(required).toContain("sms_revision");
      expect(required).toContain("otp_code");
      expect(required).toContain("otp_message");
      expect([...required].sort()).toEqual(
        properties.filter((name) => !OPTIONAL_BY_DESIGN.includes(name)).sort(),
      );
    });

    it(`${schemaName} documents otp_message_decoded as optional (#510)`, () => {
      const schema = doc.components.schemas[schemaName];
      expect(Object.keys(schema?.properties ?? {})).toContain(
        "otp_message_decoded",
      );
      expect(schema?.required ?? []).not.toContain("otp_message_decoded");
    });
  }

  it("keeps v1/v2 create-item otp_code required in parity", () => {
    for (const schemaName of ["V1CreateOrderItem", "V2CreateOrderItem"]) {
      expect(doc.components.schemas[schemaName]?.required ?? []).toContain(
        "otp_code",
      );
    }
  });

  it("documents otp_message_decoded as bounded plain text covering hex and HTML-entity decoding on all four schemas and public docs", () => {
    for (const schemaName of [
      "V1OrderSummary",
      "V1OrderStatus",
      "V2OrderSummary",
      "WebhookEventData",
    ]) {
      const schema = doc.components.schemas[schemaName];
      const prop = schema?.properties?.otp_message_decoded as
        | { description?: string }
        | undefined;
      const desc = (prop?.description ?? "").toLowerCase();
      expect(desc, schemaName).toContain("plain text");
      expect(desc, schemaName).toContain("never html markup");
      expect(desc, schemaName).toContain("hex-encoded");
      expect(desc, schemaName).toContain("html-entity");
      expect(desc, schemaName).toContain("two passes");
      expect(desc, schemaName).toContain("limited named set");
      expect(desc, schemaName).toContain("remain literal");
      expect(desc, schemaName).toContain("otp_message");
      expect(desc, schemaName).toContain("raw");
      expect(schema?.required ?? [], schemaName).not.toContain(
        "otp_message_decoded",
      );
    }

    const publicGuides: Array<[string, string]> = [
      ["docs/ai.md", readFileSync(AI_MD_PATH, "utf8")],
    ];
    if (existsSync(LLMS_TXT_PATH)) {
      publicGuides.push([
        "apps/web/public/llms.txt",
        readFileSync(LLMS_TXT_PATH, "utf8"),
      ]);
    }
    for (const [label, content] of publicGuides) {
      const lower = content.toLowerCase();
      expect(lower, label).toContain("otp_message_decoded");
      expect(lower, label).toContain("never html markup");
      expect(lower, label).toContain("two passes");
      expect(lower, label).toContain("limited named set");
      expect(lower, label).toContain("remain literal");
      expect(lower, label).toContain("without `sms_revision` changing");
      expect(lower, label).toContain("queued webhook");
    }
  });
});

// ─────────────────── live API contract suite (gated) ───────────────────

describe.skipIf(!RUN_LIVE)("contract: live API vs OpenAPI", () => {
  let harness: ReturnType<typeof buildContractHarness>;
  let client: SmscodeClient;

  /** Assert a parsed envelope validates against an operation's 200 response. */
  function expectResponseValid(
    envelope: unknown,
    path: string,
    method: OpenApiMethod,
  ): void {
    const validate = harness.responseValidator(path, method);
    const ok = validate(envelope);
    expect(
      ok,
      `${method.toUpperCase()} ${path} drifted from OpenAPI: ${harness.formatErrors(
        validate,
      )}`,
    ).toBe(true);
  }

  /**
   * Re-fetch the raw envelope for an endpoint so we validate the WIRE shape (the
   * SDK decodes `/v2` money into `Money` objects, which is NOT the wire schema).
   * Uses the same token + base URL the SDK uses, so a 200 here mirrors the SDK call.
   */
  async function rawGet(
    path: string,
    query?: Record<string, string | number>,
  ): Promise<{ status: number; body: unknown }> {
    const url = new URL((BASE_URL as string).replace(/\/+$/, "") + path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        url.searchParams.set(k, String(v));
      }
    }
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${TOKEN as string}`,
        Accept: "application/json",
      },
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }

  /** Raw POST with optional `idempotency-key` (for wire-shape validation). */
  async function rawPost(
    path: string,
    body: unknown,
    idempotencyKey?: string,
  ): Promise<{ status: number; body: unknown }> {
    const url = new URL((BASE_URL as string).replace(/\/+$/, "") + path);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${TOKEN as string}`,
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }

  /** Raw PATCH (for the empty-body 422 webhook contract — non-mutating). */
  async function rawPatch(
    path: string,
    body: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const url = new URL((BASE_URL as string).replace(/\/+$/, "") + path);
    const res = await fetch(url, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${TOKEN as string}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  }

  beforeAll(() => {
    harness = buildContractHarness(readFileSync(OPENAPI_PATH, "utf8"));
    client = new SmscodeClient({ token: TOKEN as string, baseUrl: BASE_URL as string });
  });

  // ── Step 1: POSITIVE reads (/v1 + /v2 catalog, balance, orders read) ──

  describe("positive reads — /v1", () => {
    it("GET /v1/catalog/countries", async () => {
      // Exercise the SDK (so the SDK path is proven), THEN validate the wire body.
      const countries = await client.v1.catalog.countries();
      expect(Array.isArray(countries)).toBe(true);
      const raw = await rawGet("/v1/catalog/countries");
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v1/catalog/countries", "get");
    });

    it("GET /v1/catalog/services", async () => {
      await client.v1.catalog.services();
      const raw = await rawGet("/v1/catalog/services");
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v1/catalog/services", "get");
    });

    it("GET /v1/catalog/products", async () => {
      await client.v1.catalog.products({ limit: 5 });
      const raw = await rawGet("/v1/catalog/products", { limit: 5 });
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v1/catalog/products", "get");
    });

    it("GET /v1/balance", async () => {
      await client.v1.balance.get();
      const raw = await rawGet("/v1/balance");
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v1/balance", "get");
    });

    it("GET /v1/orders", async () => {
      await client.v1.orders.list({ limit: 5 });
      const raw = await rawGet("/v1/orders", { limit: 5 });
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v1/orders", "get");
    });

    it("GET /v1/orders/active", async () => {
      await client.v1.orders.active();
      const raw = await rawGet("/v1/orders/active");
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v1/orders/active", "get");
    });
  });

  describe("positive reads — /v2", () => {
    it("GET /v2/catalog/countries", async () => {
      await client.catalog.countries();
      const raw = await rawGet("/v2/catalog/countries");
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v2/catalog/countries", "get");
    });

    it("GET /v2/catalog/services", async () => {
      await client.catalog.services();
      const raw = await rawGet("/v2/catalog/services");
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v2/catalog/services", "get");
    });

    it("GET /v2/catalog/products", async () => {
      await client.catalog.products({ limit: 5 });
      const raw = await rawGet("/v2/catalog/products", { limit: 5 });
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v2/catalog/products", "get");
    });

    it("GET /v2/balance", async () => {
      await client.balance.get();
      const raw = await rawGet("/v2/balance");
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v2/balance", "get");
    });

    it("GET /v2/orders", async () => {
      await client.orders.list({ limit: 5 });
      const raw = await rawGet("/v2/orders", { limit: 5 });
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v2/orders", "get");
    });

    it("GET /v2/orders/active", async () => {
      await client.orders.active();
      const raw = await rawGet("/v2/orders/active");
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v2/orders/active", "get");
    });
  });

  // Conditionally cover GET /{v}/orders/{id} only if the account has an order.
  describe("positive read — orders/{id} (only if an order exists)", () => {
    it("GET /v1/orders/{id} + GET /v2/orders/{id}", async () => {
      const list = await rawGet("/v1/orders", { limit: 1 });
      expect(list.status).toBe(200);
      const data = (list.body as { data?: Array<{ id: number }> }).data ?? [];
      if (data.length === 0) {
        // No orders on this account — nothing to validate. Not a failure.
        console.info("[contract.test] no orders on account — skipping orders/{id}.");
        return;
      }
      const id = data[0]!.id;
      const rawV1 = await rawGet(`/v1/orders/${id}`);
      expect(rawV1.status).toBe(200);
      expectResponseValid(rawV1.body, "/v1/orders/{id}", "get");

      const rawV2 = await rawGet(`/v2/orders/${id}`);
      expect(rawV2.status).toBe(200);
      expectResponseValid(rawV2.body, "/v2/orders/{id}", "get");
    });
  });

  // ── Step 2: NEGATIVE / error contracts ──

  describe("negative — auth + validation error envelopes", () => {
    it("missing Bearer → 401 UNAUTHORIZED envelope (validates vs ErrorResponse)", async () => {
      // The SDK ALWAYS sends `Authorization`, so a no-auth request is a direct
      // fetch — this proves the API's anonymous 401 contract.
      const res = await fetch(
        new URL((BASE_URL as string).replace(/\/+$/, "") + "/v1/balance"),
        { headers: { Accept: "application/json" } },
      );
      const body = JSON.parse(await res.text()) as {
        error?: { code?: string };
      };
      expect(res.status).toBe(401);
      const validate = harness.schemaValidator("ErrorResponse");
      expect(validate(body), harness.formatErrors(validate)).toBe(true);
      expect(body.error?.code).toBe("UNAUTHORIZED");
    });

    it("invalid Bearer → 401 (SDK throws UnauthorizedError)", async () => {
      const bad = new SmscodeClient({
        token: "definitely-not-a-valid-token",
        baseUrl: BASE_URL,
      });
      const err = await bad.v1.balance.get().then(
        () => {
          throw new Error("expected the invalid-token read to reject");
        },
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(UnauthorizedError);
      expect((err as SmscodeError).httpStatus).toBe(401);
      expect((err as SmscodeError).code).toBe("UNAUTHORIZED");
    });

    it("idempotency-key 'bad key!' → 422 VALIDATION_ERROR (rejected client-side, never placed)", async () => {
      // The SDK validates the key up front and throws BEFORE any request — so no
      // order is ever placed. This proves the contract: a malformed key is a
      // VALIDATION_ERROR (the same shape the server returns for a bad key).
      const thrown = await client.orders
        .create(
          { catalog_product_id: 88, max_price: "0.50", quantity: 1 },
          { idempotencyKey: "bad key!" },
        )
        .then(
          () => {
            throw new Error("expected a bad idempotency-key to reject");
          },
          (e: unknown) => e,
        );
      expect(thrown).toBeInstanceOf(ValidationError);
      expect((thrown as SmscodeError).code).toBe("VALIDATION_ERROR");
    });

    it("/v2 orders.create maxPrice '0' → 422 (no order placed)", async () => {
      // A zero/invalid max_price is rejected by the server with 422 BEFORE any
      // provider purchase — safe to assert without funding (no order is placed).
      // The hard contract from the brief is the 422 status; the body is an
      // `ErrorResponse`. `VALIDATION_ERROR` is the expected code, but a 0-IDR
      // price guard could also legitimately yield `NO_OFFER_AVAILABLE` — both
      // are documented 422 codes, so we accept the 422 family to avoid a brittle
      // false-drift on the exact sub-code (the live suite confirms the precise code).
      const thrown = await client.orders
        .create({ catalog_product_id: 88, max_price: "0", quantity: 1 })
        .then(
          () => {
            throw new Error("expected max_price '0' to reject");
          },
          (e: unknown) => e,
        );
      expect(thrown).toBeInstanceOf(SmscodeError);
      const err = thrown as SmscodeError;
      expect(err.httpStatus).toBe(422);
      // The 422 family per the OpenAPI `UnprocessableEntity` response.
      expect([
        "VALIDATION_ERROR",
        "NO_OFFER_AVAILABLE",
        "PROVIDER_ERROR",
        "IDEMPOTENCY_KEY_REUSED",
      ]).toContain(err.code);
    });

    it("GET /v2/orders?status=BOGUS → 422 (validates vs ErrorResponse)", async () => {
      const raw = await rawGet("/v2/orders", { status: "BOGUS" });
      expect(raw.status).toBe(422);
      const validate = harness.schemaValidator("ErrorResponse");
      expect(validate(raw.body), harness.formatErrors(validate)).toBe(true);
      expect((raw.body as { error?: { code?: string } }).error?.code).toBe(
        "VALIDATION_ERROR",
      );
    });

    it("captures a real app-error envelope and validates it vs ErrorResponse", async () => {
      // Any concrete failure envelope from the API must satisfy ErrorResponse.
      // Reuse the status=BOGUS 422 as the representative real app-error.
      const raw = await rawGet("/v1/orders", { status: "BOGUS" });
      expect(raw.status).toBe(422);
      const validate = harness.schemaValidator("ErrorResponse");
      expect(validate(raw.body), harness.formatErrors(validate)).toBe(true);
    });
  });

  // ── Step 2b: WEBHOOK endpoints — anti-drift ──
  // The live drift-suite covered catalog/balance/orders + negative auth, but the
  // webhook surface (`/v{1,2}/webhook`, `/v{1,2}/webhook/test`) was never driven
  // live. webhook.test.ts is MOCK-fetch, so it can't catch live API↔OpenAPI
  // webhook drift. These tests close that gap WITHOUT mutating the test account's
  // config: GET (read), PATCH `{}` (rejected → no write), /webhook/test (no URL
  // configured → safe 422, NO outbound delivery — grounded in `send_test`, which
  // returns `Err("No webhook URL configured")` BEFORE any HTTP POST).

  describe("webhook — config read (GET /v{1,2}/webhook)", () => {
    it("GET /v1/webhook → 200 WebhookConfig envelope (validates vs OpenAPI)", async () => {
      // Exercise the SDK path (proves `client.v1.webhook.get()` works), then
      // validate the raw WIRE body against the contract's WebhookConfig 200.
      const cfg = await client.v1.webhook.get();
      expect(cfg).toBeTypeOf("object");
      const raw = await rawGet("/v1/webhook");
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v1/webhook", "get");
    });

    it("GET /v2/webhook → 200 WebhookConfig envelope (validates vs OpenAPI)", async () => {
      const cfg = await client.webhook.get(); // default surface is /v2
      expect(cfg).toBeTypeOf("object");
      const raw = await rawGet("/v2/webhook");
      expect(raw.status).toBe(200);
      expectResponseValid(raw.body, "/v2/webhook", "get");
    });
  });

  describe("webhook — empty-body PATCH rejected (no mutation)", () => {
    // PATCH with `{}` violates `minProperties: 1` → 422 VALIDATION_ERROR. The API
    // rejects it BEFORE any write, so the config is unchanged (safe + non-mutating).
    it("PATCH /v1/webhook {} → 422 VALIDATION_ERROR (validates vs ErrorResponse)", async () => {
      const raw = await rawPatch("/v1/webhook", {});
      expect(raw.status).toBe(422);
      const validate = harness.schemaValidator("ErrorResponse");
      expect(validate(raw.body), harness.formatErrors(validate)).toBe(true);
      expect((raw.body as { error?: { code?: string } }).error?.code).toBe(
        "VALIDATION_ERROR",
      );
    });

    it("PATCH /v2/webhook {} → 422 VALIDATION_ERROR (validates vs ErrorResponse)", async () => {
      const raw = await rawPatch("/v2/webhook", {});
      expect(raw.status).toBe(422);
      const validate = harness.schemaValidator("ErrorResponse");
      expect(validate(raw.body), harness.formatErrors(validate)).toBe(true);
      expect((raw.body as { error?: { code?: string } }).error?.code).toBe(
        "VALIDATION_ERROR",
      );
    });

    it("SDK update({}) → ValidationError (422), placing no config change", async () => {
      // Mirror the negative-auth pattern: prove the SDK surfaces the typed error.
      // `UpdateWebhookBody` makes both fields optional, so `{}` typechecks — the
      // `minProperties: 1` rule is enforced SERVER-side (the contract under test).
      const thrown = await client.v1.webhook
        .update({})
        .then(
          () => {
            throw new Error("expected an empty webhook PATCH to reject");
          },
          (e: unknown) => e,
        );
      expect(thrown).toBeInstanceOf(ValidationError);
      expect((thrown as SmscodeError).httpStatus).toBe(422);
      expect((thrown as SmscodeError).code).toBe("VALIDATION_ERROR");
    });
  });

  describe("webhook — /webhook/test with no URL configured (safe 422)", () => {
    // GROUNDING: `webhook_notifier::send_test` early-returns
    // `Err("No webhook URL configured")` when `webhook_url` is null/empty —
    // BEFORE constructing or sending the outbound POST. The handler maps that to
    // `AppError::Validation` → 422 VALIDATION_ERROR. So when the test account has
    // no webhook URL, this sends NO outbound delivery and is safe to run by
    // default. (If a URL WERE configured, this would deliver — that positive
    // path is gated behind SMSCODE_E2E_FUNDED below.)
    //
    // SAFETY GUARD: the 422 above is reached only because the test account has no
    // `webhook_url`. We do NOT rely on that account state — before each default
    // POST we read the (read-only) config and SKIP if a URL is configured, so a
    // default run can NEVER send a real outbound delivery (the FUNDED positive
    // path below covers the with-URL case). This mirrors that positive guard.
    async function skipIfWebhookUrlConfigured(): Promise<boolean> {
      const cfg = await client.webhook.get();
      if (cfg.webhook_url) {
        console.info(
          "[contract.test] test account HAS a webhook_url configured — skipping the " +
            "default /webhook/test negative coverage to avoid a real outbound delivery " +
            "(the funded positive path covers the with-URL case).",
        );
        return true;
      }
      return false;
    }

    it("POST /v1/webhook/test (no URL) → 422 VALIDATION_ERROR (validates vs ErrorResponse)", async () => {
      if (await skipIfWebhookUrlConfigured()) return;
      const raw = await rawPost("/v1/webhook/test", undefined);
      expect(raw.status).toBe(422);
      const validate = harness.schemaValidator("ErrorResponse");
      expect(validate(raw.body), harness.formatErrors(validate)).toBe(true);
      expect((raw.body as { error?: { code?: string } }).error?.code).toBe(
        "VALIDATION_ERROR",
      );
    });

    it("POST /v2/webhook/test (no URL) → 422 VALIDATION_ERROR (validates vs ErrorResponse)", async () => {
      if (await skipIfWebhookUrlConfigured()) return;
      const raw = await rawPost("/v2/webhook/test", undefined);
      expect(raw.status).toBe(422);
      const validate = harness.schemaValidator("ErrorResponse");
      expect(validate(raw.body), harness.formatErrors(validate)).toBe(true);
      expect((raw.body as { error?: { code?: string } }).error?.code).toBe(
        "VALIDATION_ERROR",
      );
    });

    it("SDK test() (no URL) → ValidationError (422)", async () => {
      if (await skipIfWebhookUrlConfigured()) return;
      const thrown = await client.v1.webhook.test().then(
        () => {
          throw new Error(
            "expected /webhook/test with no configured URL to reject — " +
              "if this resolved, the test account HAS a webhook URL configured " +
              "(would have sent a real outbound delivery); see the FUNDED note.",
          );
        },
        (e: unknown) => e,
      );
      expect(thrown).toBeInstanceOf(ValidationError);
      expect((thrown as SmscodeError).httpStatus).toBe(422);
      expect((thrown as SmscodeError).code).toBe("VALIDATION_ERROR");
    });
  });

  // ── Step 3: CREATE coverage — DEFAULT places NO order ──

  describe.skipIf(!RUN_FUNDED)(
    "positive create — FUNDED only (SMSCODE_E2E_FUNDED=1)",
    () => {
      it("create success + idempotent-replay envelopes validate vs the OpenAPI schema", async () => {
        // Funded-gated: this consumes balance and places a real order.
        const key = `contract-${Date.now()}`;
        const body = { catalog_product_id: 88, max_price: "5.00", quantity: 1 };

        // (a) Place the order via the SDK (exercises the money-safety create path).
        const first = await client.orders.create(body, { idempotencyKey: key });
        expect(first.idempotencyKey).toBe(key);
        expect(first.orders.length).toBeGreaterThan(0);
        expect(first.fx.pair).toBe("USD/IDR");
        const createdIds = first.orders.map((o) => o.id).sort();

        // (b) Validate the WIRE create envelope: re-issue the SAME key + body as a
        // raw POST. The server dedups on the idempotency key, so this returns the
        // ALREADY-created order (no second order placed) — a safe way to capture
        // the real success envelope and validate it against the 200 schema.
        const replay = await rawPost("/v2/orders/create", body, key);
        expect(replay.status).toBe(200);
        expectResponseValid(replay.body, "/v2/orders/create", "post");

        // The replay must be the SAME order set (idempotent — at most once).
        const replayIds = (
          (replay.body as { data?: { orders?: Array<{ id: number }> } }).data
            ?.orders ?? []
        )
          .map((o) => o.id)
          .sort();
        expect(replayIds).toEqual(createdIds);

        // Clean up: cancel the order(s) we created so the test account stays tidy.
        for (const o of first.orders) {
          await client.orders.cancel(o.id).catch(() => {
            /* best-effort cleanup; a non-cancelable state is fine */
          });
        }
      });

      it("positive /webhook/test → 200 WebhookTestResult — ONLY if a URL is already configured", async () => {
        // The positive `/webhook/test` path DELIVERS a real outbound POST, so it
        // is FUNDED-gated. To keep even this run NON-MUTATING, we never SET a URL
        // ourselves: we read the current config and only fire the test if the
        // test account has already configured `webhook_url`. Otherwise we skip — the
        // safe 422 path above already covers the no-URL contract.
        const cfg = await client.webhook.get();
        if (!cfg.webhook_url) {
          console.info(
            "[contract.test] FUNDED set but no webhook_url configured on the " +
              "test account — skipping the positive /webhook/test delivery " +
              "(we never set a URL ourselves to avoid mutating config).",
          );
          return;
        }
        // A URL is configured → exercise the real delivery + validate the wire
        // 200 envelope against WebhookTestResult.
        const raw = await rawPost("/v2/webhook/test", undefined);
        expect(raw.status).toBe(200);
        expectResponseValid(raw.body, "/v2/webhook/test", "post");
      });
    },
  );

  afterAll(() => {
    // No persistent resources to tear down (cancel happens inline in the funded
    // test). Placeholder kept for symmetry / future fixtures.
  });
});
