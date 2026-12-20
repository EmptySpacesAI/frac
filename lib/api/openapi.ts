import { z } from "zod/v4";
import { BRAND } from "@/lib/brand";
import { ERROR_CODES, type ErrorCode } from "@/lib/api/errors";
import { OPERATIONS, type Operation } from "@/lib/api/operations";
import { ErrorBody } from "@/lib/api/schemas";

// The OpenAPI 3.1 document, written from the operations themselves, so there
// is no second description to keep in step. 3.1 takes JSON Schema as it is.

type Json = Record<string, unknown>;

/** A schema, with every named one inside it moved to components and pointed at. */
function schemaOf(schema: z.ZodType, components: Json, io: "input" | "output"): Json {
  const { $schema: _, $defs, ...rest } = z.toJSONSchema(schema, { io, target: "draft-2020-12" }) as Json & { $defs?: Json };
  const repoint = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(repoint);
    if (!v || typeof v !== "object") return v;
    const o = v as Json;
    return Object.fromEntries(
      Object.entries(o)
        .filter(([k]) => k !== "id" || typeof o.id !== "string")
        .map(([k, x]) => [k, k === "$ref" && typeof x === "string" ? x.replace("#/$defs/", "#/components/schemas/") : repoint(x)])
    );
  };
  for (const [name, def] of Object.entries($defs ?? {})) components[name] = repoint(def);
  // A named schema used whole comes back inlined, with its name as `id`.
  if (typeof rest.id === "string") {
    components[rest.id] = repoint(rest);
    return { $ref: `#/components/schemas/${rest.id}` };
  }
  return repoint(rest) as Json;
}

function parameters(op: Operation): Json[] {
  const of = (schema: z.ZodObject | undefined, where: "path" | "query") =>
    Object.entries(schema?.shape ?? {}).map(([name, field]) => {
      // What the value is, once read from the text it arrives as.
      const { description, ...schema } = schemaOf(field as z.ZodType, {}, "output");
      const required = where === "path" || !(field as z.ZodType).safeParse(undefined).success;
      return { name, in: where, required, ...(description ? { description } : {}), schema };
    });
  return [...of(op.params, "path"), ...of(op.query, "query")];
}

const ERROR_SAYS: Partial<Record<ErrorCode, string>> = {
  invalid_json: "The body isn't JSON.",
  unauthorized: "No token, or one that is unknown, revoked or expired.",
  read_only: "The token can only read.",
  not_found: "Nothing in this company has that id.",
  too_large: "The body is too big.",
  invalid_request: "Something sent isn't right (invalid_request, with param), or a rule of the books said no (refused).",
  rate_limited: "Too many requests with this token. Retry-After says how many seconds to wait.",
  internal: "Something went wrong. Nothing was saved.",
  unavailable: "The books are busy or waking up. Nothing was saved. Try again in a few seconds.",
};

export function openApiDocument(server: string): Json {
  const components: Json = {};
  const error = schemaOf(ErrorBody, components, "output");
  const paths: Record<string, Json> = {};
  for (const op of OPERATIONS) {
    const errors: ErrorCode[] = [
      ...(op.body ? (["invalid_json", "too_large"] as const) : []),
      "unauthorized",
      ...(op.access === "write" ? (["read_only"] as const) : []),
      ...(op.params ? (["not_found"] as const) : []),
      "invalid_request",
      "rate_limited",
      "internal",
      "unavailable",
    ];
    const content = { "application/json": { schema: schemaOf(op.response, components, "output") } };
    (paths[op.path] ??= {})[op.method.toLowerCase()] = {
      operationId: op.id,
      tags: [op.tag],
      summary: op.summary,
      ...(op.description ? { description: op.description } : {}),
      parameters: parameters(op),
      ...(op.body ? { requestBody: { required: true, content: { "application/json": { schema: schemaOf(op.body, components, "input") } } } } : {}),
      responses: {
        ...(op.status ? { [op.status]: { description: "Made.", content } } : {}),
        200: { description: op.status ? "Already made by an earlier call with this clientReference." : "OK", content },
        ...Object.fromEntries(
          errors
            .sort((a, b) => ERROR_CODES[a] - ERROR_CODES[b])
            .map((e) => [
              ERROR_CODES[e],
              {
                description: ERROR_SAYS[e],
                ...(e === "rate_limited" ? { headers: { "Retry-After": { description: "Seconds to wait.", schema: { type: "integer" } } } } : {}),
                content: { "application/json": { schema: error } },
              },
            ])
        ),
      },
      "x-access": op.access,
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: `${BRAND.name} API`,
      version: "1.0.0",
      description:
        "A company's books: read them, and add to them. Amounts are whole US cents in fields named for it, dates are YYYY-MM-DD, accounts go by their four-digit code. A token reaches one company.",
    },
    servers: [{ url: server }],
    security: [{ token: [] }],
    tags: [...new Set(OPERATIONS.map((o) => o.tag))].map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: { token: { type: "http", scheme: "bearer", description: "An API token (rbk_…), made on the MCP page: read only, or read and write." } },
      schemas: components,
    },
  };
}
