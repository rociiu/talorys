import type { ZodError } from "zod";

export const VALIDATION_ISSUE_REASONS = [
  "INVALID_TIMEZONE",
  "INVALID_MODEL_ID",
  "SCHEDULE_INVALID_TIME",
  "SCHEDULE_INVALID_DATETIME",
  "SCHEDULE_INVALID_DATE",
  "SCHEDULE_NO_DAYS",
  "PLAN_INVALID_DUE",
  "PLAN_DUPLICATE_TASK_ID",
  "MCP_BEARER_TOKEN_REQUIRED",
  "EVENT_INVALID_FIELD_PATH",
  "EVENT_INVALID_TYPE_PATTERN",
  "EVENT_INVALID_TYPE",
  "EVENT_CONDITION_DEPTH",
  "EVENT_CONDITION_LIMIT",
  "EVENT_INVALID_NAVIGATION_PATH",
  "INVALID_BASE64URL",
  "FILE_INVALID_NAME",
  "FILE_DUPLICATE_ATTACHMENT",
] as const;

export type ValidationIssueReason = (typeof VALIDATION_ISSUE_REASONS)[number];

const REASON_SET = new Set<string>(VALIDATION_ISSUE_REASONS);

export function isValidationIssueReason(value: unknown): value is ValidationIssueReason {
  return typeof value === "string" && REASON_SET.has(value);
}

export const VALIDATION_ISSUE_ORIGINS = ["string", "number", "array", "set", "date"] as const;
export type ValidationIssueOrigin = (typeof VALIDATION_ISSUE_ORIGINS)[number];
const ORIGIN_SET = new Set<string>(VALIDATION_ISSUE_ORIGINS);

export const VALIDATION_EXPECTED_TYPES = ["string", "number", "int", "boolean", "array", "object", "date"] as const;
export type ValidationExpectedType = (typeof VALIDATION_EXPECTED_TYPES)[number];
const EXPECTED_SET = new Set<string>(VALIDATION_EXPECTED_TYPES);

export const VALIDATION_FORMATS = ["datetime", "date", "time", "url", "email", "uuid", "regex"] as const;
export type ValidationFormat = (typeof VALIDATION_FORMATS)[number];
const FORMAT_SET = new Set<string>(VALIDATION_FORMATS);

/**
 * Safe, structured representation of a Zod validation issue.
 * Contains only schema constraints and stable codes — never raw user input, credentials,
 * regex internals, or unvalidated objects.
 */
export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
  reason?: ValidationIssueReason;
  origin?: ValidationIssueOrigin;
  minimum?: number;
  maximum?: number;
  inclusive?: boolean;
  expected?: ValidationExpectedType;
  format?: ValidationFormat;
  options?: string[];
  required?: boolean;
}

const MAX_OPTIONS = 10;

function readOrigin(issue: Record<string, unknown>): ValidationIssueOrigin | undefined {
  const raw = typeof issue.origin === "string" ? issue.origin : typeof issue.type === "string" ? issue.type : undefined;
  return raw && ORIGIN_SET.has(raw) ? (raw as ValidationIssueOrigin) : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readOptions(values: unknown): string[] | undefined {
  if (!Array.isArray(values)) return undefined;
  const out = values
    .filter((v): v is string | number => typeof v === "string" || typeof v === "number")
    .slice(0, MAX_OPTIONS)
    .map((v) => String(v));
  return out.length > 0 ? out : undefined;
}

/**
 * Converts a ZodError into safe, serializable `ValidationIssue` entries suitable for API
 * responses and client-side localization.
 */
export function serializeZodIssues(error: ZodError): ValidationIssue[] {
  return error.issues.map((raw) => {
    const issue = raw as unknown as Record<string, unknown>;
    const out: ValidationIssue = {
      path: raw.path.map(String).join("."),
      code: raw.code,
      message: raw.message,
    };

    const params = typeof issue.params === "object" && issue.params !== null ? (issue.params as Record<string, unknown>) : undefined;
    if (params && isValidationIssueReason(params.reason)) {
      out.reason = params.reason;
      const limit = readFiniteNumber(params.limit);
      if (limit !== undefined) out.maximum = limit;
    }

    switch (raw.code) {
      case "too_small": {
        const origin = readOrigin(issue);
        if (origin) out.origin = origin;
        const minimum = readFiniteNumber(issue.minimum);
        if (minimum !== undefined) out.minimum = minimum;
        if (typeof issue.inclusive === "boolean") out.inclusive = issue.inclusive;
        break;
      }
      case "too_big": {
        const origin = readOrigin(issue);
        if (origin) out.origin = origin;
        const maximum = readFiniteNumber(issue.maximum);
        if (maximum !== undefined) out.maximum = maximum;
        if (typeof issue.inclusive === "boolean") out.inclusive = issue.inclusive;
        break;
      }
      case "invalid_type": {
        if (typeof issue.expected === "string" && EXPECTED_SET.has(issue.expected)) {
          out.expected = issue.expected as ValidationExpectedType;
        }
        if (/received undefined$/i.test(raw.message)) {
          out.required = true;
        }
        break;
      }
      case "invalid_format": {
        if (typeof issue.format === "string" && FORMAT_SET.has(issue.format)) {
          out.format = issue.format as ValidationFormat;
        }
        break;
      }
      case "invalid_value": {
        const options = readOptions(issue.values);
        if (options) out.options = options;
        break;
      }
      default:
        break;
    }

    return out;
  });
}
