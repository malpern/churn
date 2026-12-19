import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import swagger from "@fastify/swagger";
import type { OpenAPIV3_1 } from "openapi-types";

import { registerDeploymentSchemas } from "../src/api-contract.js";
import { CURRENT_API_VERSION } from "../src/api-version.js";
import { SESSION_COOKIE_NAME } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";

export const OPENAPI_PATH = fileURLToPath(new URL("../../openapi.json", import.meta.url));

/**
 * Version of the API, not of churn. Releases only bump the Cargo files, so a
 * release number here would leave the committed document stale every time.
 */
const API_VERSION = String(CURRENT_API_VERSION);

/** Normalize the generated document for clients and reproducible builds. */
function tidy(document: Partial<OpenAPIV3_1.Document>): Partial<OpenAPIV3_1.Document> {
  const paths: OpenAPIV3_1.PathsObject = {};
  for (const [url, item] of Object.entries(document.paths ?? {})) {
    for (const operation of Object.values(item ?? {}) as OpenAPIV3_1.OperationObject[]) {
      // Fastify's wildcard needs a real parameter name.
      for (const parameter of operation.parameters ?? []) {
        if ("name" in parameter && parameter.name === "*") {
          parameter.name = "path";
        }
      }
      // A body that may be null may also be left out.
      const body = operation.requestBody;
      if (body && "content" in body) {
        const schema = body.content["application/json"]?.schema;
        if (schema && "anyOf" in schema) {
          body.required = !schema.anyOf?.some(
            (option) => "type" in option && option.type === "null",
          );
        }
      }
    }
    paths[url.replace("{*}", "{path}")] = item;
  }
  // Imports can register named models in a different order in tests and the CLI.
  const schemas = document.components?.schemas;
  if (schemas && document.components) {
    document.components.schemas = Object.fromEntries(
      Object.entries(schemas).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  }
  return { ...document, paths };
}

/** Build the OpenAPI document from the routes the server registers. */
export async function buildOpenApi(): Promise<string> {
  // An empty directory and environment keep local keys and services out of it.
  const serverDir = mkdtempSync(path.join(tmpdir(), "churn-openapi-"));
  try {
    const config = loadConfig({
      serverDir,
      env: {},
      readDotEnv: false,
      detectLan: () => undefined,
    });
    const app = await buildServer(config, {
      beforeRoutes: async (instance) => {
        registerDeploymentSchemas(instance);
        await instance.register(swagger, {
          openapi: {
            openapi: "3.1.0",
            info: {
              title: "churn",
              version: API_VERSION,
              description:
                "Generated from the route schemas in server/backend/src. Run `npm run openapi` in server/ to update it.",
            },
            servers: [{ url: "/api" }, { url: `/api/v${API_VERSION}` }],
            security: [{ session: [] }, { device: [] }],
            components: {
              securitySchemes: {
                device: { type: "http", scheme: "bearer", description: "Paired device token." },
                session: { type: "apiKey", in: "cookie", name: SESSION_COOKIE_NAME },
              },
            },
          },
          // Use the schema's own name; the default is def-0, def-1, ...
          refResolver: {
            buildLocalReference: (json, _baseUri, _fragment, index) =>
              typeof json.$id === "string" ? json.$id : `def-${index}`,
          },
          transformObject: (document) =>
            "openapiObject" in document
              ? tidy(document.openapiObject as Partial<OpenAPIV3_1.Document>)
              : document.swaggerObject,
          transform: ({ schema, url }) => ({
            schema: schema?.operationId ? schema : { ...schema, hide: true },
            url,
          }),
        });
      },
    });
    try {
      await app.ready();
      return `${JSON.stringify(app.swagger(), null, 2)}\n`;
    } finally {
      await app.close();
    }
  } finally {
    rmSync(serverDir, { recursive: true, force: true });
  }
}
