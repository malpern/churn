import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Ajv, type ValidateFunction } from "ajv";

import addFormats from "ajv-formats";
import type { ServedResponse } from "../../src/server.js";

const openApiPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../openapi.json");

interface OpenApiDocument {
  components: { schemas: Record<string, unknown> };
}

/**
 * Checks every JSON response a test server sends against the contract in
 * `openapi.json`: successful responses against their route's type, errors
 * against the error envelope. Call `assertClean()` after each test.
 */
export function createContractChecker() {
  const violations: string[] = [];
  const document = JSON.parse(readFileSync(openApiPath, "utf8")) as OpenApiDocument;
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats.default(ajv);
  ajv.addSchema({ $id: "openapi.json", ...document });
  const validators = new Map<string, ValidateFunction>();
  let checked = 0;

  function check(response: ServedResponse): void {
    if (!response.contentType.includes("application/json") || typeof response.payload !== "string") return;
    if (!response.route?.startsWith("/api/")) return;
    let body: unknown;
    try {
      body = JSON.parse(response.payload);
    } catch {
      violations.push(`${response.method} ${response.route}: response is not JSON`);
      return;
    }
    const route = response.route.slice(4).replace(/:(\w+)/g, "{$1}").replace("/*", "/{path}");
    const pointer = response.statusCode >= 400
      ? "/components/schemas/ErrorResponse"
      : `/paths/${route.replaceAll("/", "~1")}/${response.method.toLowerCase()}/responses/${response.statusCode}/content/application~1json/schema`;
    let validate = validators.get(pointer);
    if (!validate) {
      validate = ajv.compile({ $ref: `openapi.json#${pointer}` });
      validators.set(pointer, validate);
    }
    checked += 1;
    if (!validate(body)) {
      const errors = (validate.errors ?? [])
        .map((error) => `${error.instancePath || "/"} ${error.message}${error.params ? ` ${JSON.stringify(error.params)}` : ""}`)
        .join("; ");
      violations.push(`${response.method} ${response.route} ${response.statusCode}: ${errors}`);
    }
  }

  return {
    check,
    /** How many JSON responses have been checked; for tests of the checker. */
    get checked(): number {
      return checked;
    },
    assertClean(): void {
      const found = violations.splice(0);
      if (found.length > 0) {
        throw new Error(`Responses that don't match the API contract:\n${found.join("\n")}`);
      }
    },
  };
}
