import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { z } from "zod";
import {
  EditRecordSchema,
  OcrOptionsSchema,
  OcrPageSchema,
  OcrRecordSchema,
  parseOcrOptions,
  parseOcrPage,
  parseTranslatePageRequest,
  parseTranslatePageResponse,
  parseWorkerError,
  parseWorkerHealth,
  TranslatePageRequestSchema,
  TranslatePageResponseSchema,
  TranslationRecordSchema,
  validateTranslationCoverage,
  WorkerErrorResponseSchema,
  WorkerHealthResponseSchema,
} from "../src/contracts/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const contractsDir = path.join(repoRoot, "contracts", "v1");
const validFixturesDir = path.join(contractsDir, "fixtures", "valid");
const invalidFixturesDir = path.join(contractsDir, "fixtures", "invalid");

interface SchemaEntry {
  filename: string;
  schema: z.ZodTypeAny;
}

const SCHEMA_ENTRIES: SchemaEntry[] = [
  { filename: "ocr-options.schema.json", schema: OcrOptionsSchema },
  { filename: "ocr-page.schema.json", schema: OcrPageSchema },
  { filename: "worker-health.schema.json", schema: WorkerHealthResponseSchema },
  { filename: "worker-error.schema.json", schema: WorkerErrorResponseSchema },
  { filename: "translate-page-request.schema.json", schema: TranslatePageRequestSchema },
  { filename: "translate-page-response.schema.json", schema: TranslatePageResponseSchema },
  { filename: "ocr-record.schema.json", schema: OcrRecordSchema },
  { filename: "translation-record.schema.json", schema: TranslationRecordSchema },
  { filename: "edit-record.schema.json", schema: EditRecordSchema },
];

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

function generateSchemaObject(schema: z.ZodTypeAny): unknown {
  const jsonSchema = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    unrepresentable: "any",
  });
  return sortKeysDeep(jsonSchema);
}

function generateSchemaText(schema: z.ZodTypeAny): string {
  return `${JSON.stringify(generateSchemaObject(schema), null, 2)}\n`;
}

function resolveFixtureKind(filename: string): string {
  const dotIdx = filename.indexOf(".");
  if (dotIdx === -1) {
    throw new Error(`Fixture filename must follow "<kind>.<variant>.json": ${filename}`);
  }
  return filename.slice(0, dotIdx);
}

function readJson(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
}

function main(): void {
  const writeMode = process.argv.includes("--write");
  const ajv = new Ajv2020.default({ allErrors: true, strict: false });
  addFormats.default(ajv);

  const validators = new Map<string, ReturnType<typeof ajv.compile>>();
  const expectedSchemaFiles = new Set<string>();

  for (const entry of SCHEMA_ENTRIES) {
    expectedSchemaFiles.add(entry.filename);
    const expectedObject = generateSchemaObject(entry.schema);
    const expectedText = generateSchemaText(entry.schema);
    const schemaPath = path.join(contractsDir, entry.filename);

    if (writeMode) {
      writeFileSync(schemaPath, expectedText, "utf8");
    } else {
      if (!existsSync(schemaPath)) {
        throw new Error(`Missing committed JSON Schema: ${path.relative(repoRoot, schemaPath)}`);
      }
      const actualObject = sortKeysDeep(readJson(schemaPath));
      if (JSON.stringify(actualObject) !== JSON.stringify(expectedObject)) {
        throw new Error(
          `JSON Schema drift detected in ${path.relative(repoRoot, schemaPath)}. Run with --write to update intentionally.`,
        );
      }
    }

    const parsedSchema = expectedObject as Record<string, unknown>;
    const kind = entry.filename.replace(".schema.json", "");
    validators.set(kind, ajv.compile(parsedSchema));
  }

  // Ensure no undocumented extra schema files exist
  const committedSchemas = readdirSync(contractsDir).filter((name) =>
    name.endsWith(".schema.json"),
  );
  for (const file of committedSchemas) {
    if (!expectedSchemaFiles.has(file)) {
      throw new Error(`Unexpected extra JSON Schema file: contracts/v1/${file}`);
    }
  }

  // Validate all valid fixtures
  const validFiles = readdirSync(validFixturesDir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  if (validFiles.length === 0) {
    throw new Error("No valid contract fixtures found under contracts/v1/fixtures/valid/");
  }

  for (const file of validFiles) {
    const filePath = path.join(validFixturesDir, file);
    const data = readJson(filePath);
    const kind = resolveFixtureKind(file);

    if (kind === "translation-coverage") {
      const pair = data as { request: unknown; response: unknown };
      const req = parseTranslatePageRequest(pair.request);
      const res = parseTranslatePageResponse(pair.response);
      validateTranslationCoverage(req, res);
      continue;
    }

    const validateJsonSchema = validators.get(kind);
    if (!validateJsonSchema) {
      throw new Error(`Unknown fixture kind "${kind}" in ${file}`);
    }
    if (!validateJsonSchema(data)) {
      throw new Error(
        `Valid fixture ${file} failed JSON Schema validation: ${ajv.errorsText(validateJsonSchema.errors)}`,
      );
    }

    switch (kind) {
      case "ocr-options":
        parseOcrOptions(data);
        break;
      case "ocr-page":
        parseOcrPage(data);
        break;
      case "worker-health":
        parseWorkerHealth(data);
        break;
      case "worker-error":
        parseWorkerError(data);
        break;
      case "translate-page-request":
        parseTranslatePageRequest(data);
        break;
      case "translate-page-response":
        parseTranslatePageResponse(data);
        break;
      default:
        throw new Error(`No Zod parser mapped for valid fixture kind "${kind}"`);
    }
  }

  // Validate all invalid fixtures are rejected
  const invalidFiles = readdirSync(invalidFixturesDir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  if (invalidFiles.length === 0) {
    throw new Error("No invalid contract fixtures found under contracts/v1/fixtures/invalid/");
  }

  for (const file of invalidFiles) {
    const filePath = path.join(invalidFixturesDir, file);
    const data = readJson(filePath);
    const kind = resolveFixtureKind(file);

    let rejected = false;
    try {
      switch (kind) {
        case "ocr-options":
          parseOcrOptions(data);
          break;
        case "ocr-page":
          parseOcrPage(data);
          break;
        case "worker-health":
          parseWorkerHealth(data);
          break;
        case "worker-error":
          parseWorkerError(data);
          break;
        case "translate-page-request":
          parseTranslatePageRequest(data);
          break;
        case "translate-page-response":
          parseTranslatePageResponse(data);
          break;
        case "translation-coverage": {
          const pair = data as { request: unknown; response: unknown };
          const req = parseTranslatePageRequest(pair.request);
          const res = parseTranslatePageResponse(pair.response);
          validateTranslationCoverage(req, res);
          break;
        }
        default:
          throw new Error(`No parser mapped for invalid fixture kind "${kind}"`);
      }
    } catch {
      rejected = true;
    }

    if (!rejected) {
      throw new Error(`Invalid fixture ${file} unexpectedly passed validation!`);
    }
  }

  console.log(
    `contracts:check passed (${SCHEMA_ENTRIES.length} schemas, ${validFiles.length} valid fixtures, ${invalidFiles.length} invalid fixtures).`,
  );
}

main();
