import { PASSWORD_MIN_LENGTH, type ApiErrorReason, type PasswordPolicyCode } from "@talorys/shared";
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

export function translateErrorReason(reason: ApiErrorReason, i18n: Pick<I18n, "t">, details?: unknown): string | null {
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
  }
}

export function translateApiError(error: unknown, i18n: Pick<I18n, "t">, fallback: string): string {
  if (error instanceof ApiError && error.reason) {
    const translated = translateErrorReason(error.reason, i18n, error.details);
    if (translated) return translated;
  }
  return error instanceof Error ? error.message : fallback;
}
