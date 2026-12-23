import {
  PASSWORD_MIN_LENGTH,
  isValidationIssueReason,
  serializeZodIssues,
  type ApiErrorReason,
  type PasswordPolicyCode,
  type ValidationIssue,
  type ValidationIssueReason,
} from "@talorys/shared";
import type { ZodError } from "zod";
import { ApiError } from "../api";
import type { I18n } from "./index";

export function translatePasswordPolicy(code: PasswordPolicyCode, i18n: Pick<I18n, "t">): string {
  switch (code) {
    case "PASSWORD_TOO_SHORT":
      return i18n.t("errors.passwordTooShort", { min: PASSWORD_MIN_LENGTH });
    case "PASSWORD_TOO_LONG":
      return i18n.t("errors.passwordTooLong");
    case "PASSWORD_REPEATED_CHAR":
      return i18n.t("errors.passwordRepeatedChar");
    case "PASSWORD_WEAK_VARIETY":
      return i18n.t("errors.passwordWeakVariety");
    case "PASSWORD_COMMON_WORD":
      return i18n.t("errors.passwordCommonWord");
  }
}

export function translateErrorReason(reason: ApiErrorReason | string, i18n: Pick<I18n, "t">, details?: unknown): string | null {
  const detailObj = typeof details === "object" && details !== null ? (details as Record<string, unknown>) : undefined;
  switch (reason) {
    case "PASSWORD_TOO_SHORT":
    case "PASSWORD_TOO_LONG":
    case "PASSWORD_REPEATED_CHAR":
    case "PASSWORD_WEAK_VARIETY":
    case "PASSWORD_COMMON_WORD":
      return translatePasswordPolicy(reason, i18n);
    case "INCORRECT_PASSWORD":
      return i18n.t("errors.incorrectPassword");
    case "CURRENT_PASSWORD_INCORRECT":
      return i18n.t("errors.currentPasswordIncorrect");
    case "LOGIN_RATE_LIMITED":
      return i18n.t("errors.loginRateLimited");
    case "REMINDER_MESSAGE_REQUIRED":
      return i18n.t("errors.reminderMessageRequired");
    case "AUTOMATION_PROMPT_REQUIRED":
      return i18n.t("errors.automationPromptRequired");
    case "SCHEDULE_TIME_IN_PAST":
      return i18n.t("errors.scheduleTimeInPast");
    case "AUTOMATION_ALREADY_RUNNING":
      return i18n.t("errors.automationAlreadyRunning");
    case "MEMORY_CYCLE":
      return i18n.t("errors.memoryCycle");
    case "MEMORY_ALREADY_REMOVED":
      return i18n.t("errors.memoryAlreadyRemoved");
    case "MEMORY_UNCHANGED":
      return i18n.t("errors.memoryUnchanged");
    case "ACTION_EXPIRED":
      return i18n.t("errors.actionExpired");
    case "ACTION_ALREADY_HANDLED":
      return i18n.t("errors.actionAlreadyHandled");
    case "NOTHING_TO_RETRY":
      return i18n.t("errors.nothingToRetry");
    case "IMPORTED_MESSAGE_NOT_RETRYABLE":
      return i18n.t("errors.importedMessageNotRetryable");
    case "BACKUP_VERSION_UNSUPPORTED":
      return typeof detailObj?.version === "number" ? i18n.t("errors.backupVersionUnsupported", { version: detailObj.version }) : null;
    case "PLAN_ALREADY_CONFIRMED":
      return i18n.t("errors.planAlreadyConfirmed");
    case "PLAN_EXPIRED":
      return i18n.t("errors.planExpired");
    case "PLAN_CANCELLED":
      return i18n.t("errors.planCancelled");
    case "PLAN_STALE":
      return i18n.t("errors.planStale");
    case "PLAN_NO_ADDING_TASKS":
      return i18n.t("errors.planNoAddingTasks");
    case "PLAN_DUPLICATE_TASK":
      return typeof detailObj?.title === "string" ? i18n.t("errors.planDuplicateTask", { title: detailObj.title }) : null;
    case "PLAN_PROJECT_REMOVED":
      return i18n.t("errors.planProjectRemoved");
    case "PLAN_INVALID_DUE_DATE":
      return typeof detailObj?.title === "string" ? i18n.t("errors.planInvalidDueDate", { title: detailObj.title }) : null;
    case "REMOTE_ACCESS_DISABLED":
      return i18n.t("errors.remoteAccessDisabled");
    case "REMOTE_TOKEN_LIMIT_REACHED":
      return typeof detailObj?.max === "number" ? i18n.t("errors.remoteTokenLimitReached", { max: detailObj.max }) : null;
    case "REMOTE_TOKEN_NAME_EXISTS":
      return i18n.t("errors.remoteTokenNameExists");
    case "MCP_URL_INVALID":
      return i18n.t("errors.mcpUrlInvalid");
    case "MCP_URL_HTTPS_REQUIRED":
      return i18n.t("errors.mcpUrlHttpsRequired");
    case "MCP_URL_CREDENTIALS_FORBIDDEN":
      return i18n.t("errors.mcpUrlCredentialsForbidden");
    case "MCP_URL_FRAGMENT_FORBIDDEN":
      return i18n.t("errors.mcpUrlFragmentForbidden");
    case "MCP_URL_PRIVATE_HOST":
      return i18n.t("errors.mcpUrlPrivateHost");
    case "FILES_NOT_CONFIGURED":
      return i18n.t("errors.filesNotConfigured");
    case "FILES_DISABLED":
      return i18n.t("errors.filesDisabled");
    case "FILES_STORAGE_UNAVAILABLE":
      return i18n.t("errors.filesStorageUnavailable");
    case "FILES_QUOTA_EXCEEDED":
      return i18n.t("errors.filesQuotaExceeded");
    case "FILES_COUNT_LIMIT":
      return i18n.t("errors.filesCountLimit");
    case "FILES_UPLOAD_LIMIT":
      return i18n.t("errors.filesUploadLimit");
    case "FILES_DAILY_UPLOAD_LIMIT":
      return i18n.t("errors.filesDailyUploadLimit");
    case "FILES_DAILY_OPS_LIMIT":
      return i18n.t("errors.filesDailyOpsLimit");
    case "FILES_FILE_TOO_LARGE":
      return i18n.t("errors.filesFileTooLarge");
    case "FILES_EMPTY_NOT_SUPPORTED":
      return i18n.t("errors.filesEmptyNotSupported");
    case "FILES_REVISION_CONFLICT":
      return i18n.t("errors.filesRevisionConflict");
    case "FILES_IDEMPOTENCY_CONFLICT":
      return i18n.t("errors.filesIdempotencyConflict");
    case "FILES_UPLOAD_EXPIRED":
      return i18n.t("errors.filesUploadExpired");
    case "FILES_UPLOAD_IN_PROGRESS":
      return i18n.t("errors.filesUploadInProgress");
    case "FILES_UPLOAD_SIZE_MISMATCH":
      return i18n.t("errors.filesUploadSizeMismatch");
    case "FILES_CONTENT_MISSING":
      return i18n.t("errors.filesContentMissing");
    case "FILES_UNSUPPORTED_FORMAT":
      return i18n.t("errors.filesUnsupportedFormat");
    case "FILES_FOLDER_NOT_EMPTY":
      return i18n.t("errors.filesFolderNotEmpty");
    case "FILES_FOLDER_CYCLE":
      return i18n.t("errors.filesFolderCycle");
    case "FILES_FOLDER_DEPTH":
      return i18n.t("errors.filesFolderDepth");
    case "FILES_FOLDER_NAME_EXISTS":
      return i18n.t("errors.filesFolderNameExists");
    case "FILES_LINK_EXISTS":
      return i18n.t("errors.filesLinkExists");
    case "FILES_SOURCE_UNAVAILABLE":
      return i18n.t("errors.filesSourceUnavailable");
    case "FILES_PROCESSING_LIMIT":
      return i18n.t("errors.filesProcessingLimit");
    case "FILES_INDEX_FULL":
      return i18n.t("errors.filesIndexFull");
    case "FILES_PURGE_IMPACT_CHANGED":
      return i18n.t("errors.filesPurgeImpactChanged");
    case "FILES_VERSION_MISMATCH":
      return i18n.t("errors.filesVersionMismatch");
    case "FILES_EXPORT_PINNED":
      return i18n.t("errors.filesExportPinned");
    case "FILES_UPLOAD_INVALID_STREAM":
      return i18n.t("errors.filesUploadInvalidStream");
    case "FILES_CHECKSUM_MISMATCH":
      return i18n.t("errors.filesChecksumMismatch");
    case "FILES_BACKUP_INTEGRITY_ERROR":
      return i18n.t("errors.filesBackupIntegrityError");
    case "FILES_EXPORT_SNAPSHOT_CHANGED":
      return i18n.t("errors.filesExportSnapshotChanged");
    case "FILES_BACKUP_TOO_LARGE":
      return i18n.t("errors.filesBackupTooLarge");
    default:
      return null;
  }
}

function translateValidationReason(reason: ValidationIssueReason, i18n: Pick<I18n, "t">, issue: Partial<ValidationIssue>): string | null {
  switch (reason) {
    case "INVALID_TIMEZONE":
      return i18n.t("validation.invalidTimezone");
    case "INVALID_MODEL_ID":
      return i18n.t("validation.invalidModelId");
    case "SCHEDULE_INVALID_TIME":
      return i18n.t("validation.scheduleInvalidTime");
    case "SCHEDULE_INVALID_DATETIME":
      return i18n.t("validation.scheduleInvalidDatetime");
    case "SCHEDULE_INVALID_DATE":
      return i18n.t("validation.scheduleInvalidDate");
    case "SCHEDULE_NO_DAYS":
      return i18n.t("validation.scheduleNoDays");
    case "PLAN_INVALID_DUE":
      return i18n.t("validation.planInvalidDue");
    case "PLAN_DUPLICATE_TASK_ID":
      return i18n.t("validation.planDuplicateTaskId");
    case "MCP_BEARER_TOKEN_REQUIRED":
      return i18n.t("validation.mcpBearerTokenRequired");
    case "EVENT_INVALID_FIELD_PATH":
      return i18n.t("validation.eventInvalidFieldPath");
    case "EVENT_INVALID_TYPE_PATTERN":
      return i18n.t("validation.eventInvalidTypePattern");
    case "EVENT_INVALID_TYPE":
      return i18n.t("validation.eventInvalidType");
    case "EVENT_CONDITION_DEPTH":
      return typeof issue.maximum === "number" ? i18n.t("validation.eventConditionDepth", { max: issue.maximum }) : i18n.t("validation.invalidInput");
    case "EVENT_CONDITION_LIMIT":
      return typeof issue.maximum === "number" ? i18n.t("validation.eventConditionLimit", { max: issue.maximum }) : i18n.t("validation.invalidInput");
    case "EVENT_INVALID_NAVIGATION_PATH":
      return i18n.t("validation.eventInvalidNavigationPath");
    case "INVALID_BASE64URL":
      return i18n.t("validation.invalidBase64url");
    case "FILE_INVALID_NAME":
      return i18n.t("validation.fileInvalidName");
    case "FILE_DUPLICATE_ATTACHMENT":
      return i18n.t("validation.fileDuplicateAttachment");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseIssue(raw: unknown): Partial<ValidationIssue> | null {
  if (!isRecord(raw) || typeof raw.code !== "string") return null;
  const out: Partial<ValidationIssue> = {
    path: typeof raw.path === "string" ? raw.path : "",
    code: raw.code,
    message: typeof raw.message === "string" ? raw.message : "",
  };
  if (isValidationIssueReason(raw.reason)) out.reason = raw.reason;
  if (typeof raw.origin === "string") out.origin = raw.origin as ValidationIssue["origin"];
  if (typeof raw.minimum === "number" && Number.isFinite(raw.minimum)) out.minimum = raw.minimum;
  if (typeof raw.maximum === "number" && Number.isFinite(raw.maximum)) out.maximum = raw.maximum;
  if (typeof raw.inclusive === "boolean") out.inclusive = raw.inclusive;
  if (typeof raw.expected === "string") out.expected = raw.expected as ValidationIssue["expected"];
  if (typeof raw.format === "string") out.format = raw.format as ValidationIssue["format"];
  if (Array.isArray(raw.options)) {
    const options = raw.options.filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 10);
    if (options.length > 0) out.options = options;
  }
  if (typeof raw.required === "boolean") out.required = raw.required;
  return out;
}

/** Translates a single structured ValidationIssue, or returns null when unrecognized. */
export function translateValidationIssue(raw: unknown, i18n: Pick<I18n, "t">): string | null {
  const issue = parseIssue(raw);
  if (!issue) return null;

  if (issue.reason) {
    const byReason = translateValidationReason(issue.reason, i18n, issue);
    if (byReason) return byReason;
  }

  const path = issue.path ?? "";
  const isScheduleDay = path === "day" || path === "schedule.day";
  const isScheduleMinutes = path === "minutes" || path === "schedule.minutes";

  if (isScheduleDay && (issue.code === "too_small" || issue.code === "too_big" || issue.code === "invalid_type")) {
    return i18n.t("validation.scheduleDayRange", { min: 1, max: 31 });
  }
  if (isScheduleMinutes && issue.code === "too_small" && typeof issue.minimum === "number") {
    return i18n.t("validation.scheduleIntervalMin", { min: issue.minimum });
  }
  if (isScheduleMinutes && issue.code === "too_big" && typeof issue.maximum === "number") {
    return i18n.t("validation.scheduleIntervalMax", { max: issue.maximum });
  }

  switch (issue.code) {
    case "too_small": {
      const min = issue.minimum;
      if (min === undefined) return i18n.t("validation.invalidInput");
      if (issue.origin === "string") {
        return min <= 1 ? i18n.t("validation.required") : i18n.t("validation.stringMin", { count: min });
      }
      if (issue.origin === "array" || issue.origin === "set") {
        return i18n.t("validation.arrayMin", { count: min });
      }
      if (issue.origin === "number") {
        return i18n.t("validation.numberMin", { min });
      }
      return i18n.t("validation.invalidInput");
    }
    case "too_big": {
      const max = issue.maximum;
      if (max === undefined) return i18n.t("validation.invalidInput");
      if (issue.origin === "string") return i18n.t("validation.stringMax", { count: max });
      if (issue.origin === "array" || issue.origin === "set") return i18n.t("validation.arrayMax", { count: max });
      if (issue.origin === "number") return i18n.t("validation.numberMax", { max });
      return i18n.t("validation.invalidInput");
    }
    case "invalid_type": {
      if (issue.required) return i18n.t("validation.required");
      switch (issue.expected) {
        case "string":
          return i18n.t("validation.expectedString");
        case "number":
          return i18n.t("validation.expectedNumber");
        case "int":
          return i18n.t("validation.expectedInteger");
        case "boolean":
          return i18n.t("validation.expectedBoolean");
        case "array":
          return i18n.t("validation.expectedArray");
        case "object":
          return i18n.t("validation.expectedObject");
        case "date":
          return i18n.t("validation.expectedDate");
        default:
          return i18n.t("validation.invalidType");
      }
    }
    case "invalid_format":
    case "invalid_string": {
      switch (issue.format) {
        case "datetime":
          return i18n.t("validation.invalidDatetime");
        case "date":
          return i18n.t("validation.invalidDate");
        case "time":
          return i18n.t("validation.invalidTime");
        case "url":
          return i18n.t("validation.invalidUrl");
        default:
          return i18n.t("validation.invalidFormat");
      }
    }
    case "invalid_value":
    case "invalid_enum_value":
    case "invalid_literal":
      return issue.options?.length ? i18n.t("validation.invalidOption", { options: issue.options.join(", ") }) : i18n.t("validation.invalidChoice");
    case "invalid_union":
      return i18n.t("validation.invalidInput");
    default:
      return null;
  }
}

/** Translates the first recognized structured issue from a details array, or null. */
export function translateValidationDetails(details: unknown, i18n: Pick<I18n, "t">): string | null {
  if (!Array.isArray(details)) return null;
  for (const item of details) {
    const translated = translateValidationIssue(item, i18n);
    if (translated) return translated;
  }
  return null;
}

/** Translates a client-side ZodError using the shared structured issue pipeline. */
export function translateZodError(error: ZodError, i18n: Pick<I18n, "t">, fallback: string): string {
  const issues = serializeZodIssues(error);
  return translateValidationDetails(issues, i18n) ?? fallback;
}

/**
 * Translates an error for display in the web UI, checking in order:
 * 1. Recognized application-specific ApiError.reason
 * 2. Structured validation issues in ApiError.details (for VALIDATION_ERROR)
 * 3. Existing error.message as backward-compatible fallback
 * 4. Localized generic fallback
 */
export function translateApiError(error: unknown, i18n: Pick<I18n, "t">, fallback: string): string {
  if (error instanceof ApiError) {
    if (error.reason) {
      const translated = translateErrorReason(error.reason, i18n, error.details);
      if (translated) return translated;
    }
    if (error.code === "VALIDATION_ERROR") {
      const validationMessage = translateValidationDetails(error.details, i18n);
      if (validationMessage) return validationMessage;
    }
    return error.message.trim() ? error.message : fallback;
  }
  if (error instanceof Error) {
    return error.message.trim() ? error.message : fallback;
  }
  return fallback;
}
