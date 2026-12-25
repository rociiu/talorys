import { describe, expect, it } from "vitest";
import {
  BACKUP_EXIT_CODES,
  DEFAULT_FILE_SETTINGS,
  FILE_BACKUP_FORMAT,
  FILE_BACKUP_MULTIPART_VERSION,
  FILE_BACKUP_PART_FORMAT,
  FILE_BACKUP_VERSION,
  FILE_LIMITS,
  chatAttachmentInputSchema,
  chatAttachmentsListSchema,
  chatRequestSchema,
  evaluateBackupCompletion,
  evaluateRestoreCompletion,
  exitCodeForCompletion,
  fileBackupIndexSchema,
  fileBackupManifestSchema,
  fileBackupPartSchema,
  fileLinkCreateSchema,
  fileNameSchema,
  fileProcessRequestSchema,
  filePurgeSchema,
  fileSettingsSchema,
  fileUploadInitSchema,
  fileUuidSchema,
  folderCreateSchema,
  folderNameSchema,
  planSourceFileSchema,
  proposedPlanInputSchema,
  settingsSchema,
  taskCreateSchema,
  utf8ByteLength,
  validateFileBackupIndexStructure,
} from "../src";

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const UUID_3 = "33333333-3333-4333-8333-333333333333";
const UUID_4 = "44444444-4444-4444-8444-444444444444";
const UUID_5 = "55555555-5555-4555-8555-555555555555";
const UUID_6 = "66666666-6666-4666-8666-666666666666";

describe("shared Files schemas and contracts", () => {
  it("validates file and folder names strictly against traversal and control characters", () => {
    expect(fileNameSchema.parse("  quarterly-report.pdf  ")).toBe("quarterly-report.pdf");
    expect(folderNameSchema.parse("  Project Specs  ")).toBe("Project Specs");

    for (const bad of ["", "   ", ".", "..", "a/b.txt", "a\\b.txt", "bad\u0000name.txt", "line\nbreak.txt", "a".repeat(256)]) {
      expect(fileNameSchema.safeParse(bad).success, `expected invalid filename: ${JSON.stringify(bad)}`).toBe(false);
    }

    for (const bad of ["", "  ", ".", "..", "dir/sub", "dir\\sub", "tab\tname", "a".repeat(121)]) {
      expect(folderNameSchema.safeParse(bad).success, `expected invalid folder name: ${JSON.stringify(bad)}`).toBe(false);
    }
  });

  it("enforces strict UUID format on file and folder IDs", () => {
    expect(fileUuidSchema.safeParse(UUID_1).success).toBe(true);
    for (const bad of ["not-a-uuid", "../secret", "11111111-1111-1111-1111-11111111111", ""]) {
      expect(fileUuidSchema.safeParse(bad).success).toBe(false);
    }
    expect(folderCreateSchema.safeParse({ name: "Docs", parent_id: null }).success).toBe(true);
    expect(folderCreateSchema.safeParse({ name: "Docs", parent_id: "invalid" }).success).toBe(false);
  });

  it("enforces upload init size caps and replace-version revision pairing", () => {
    const valid = fileUploadInitSchema.safeParse({
      idempotency_key: "upload-key-0001",
      name: "notes.md",
      mime_type: "text/markdown",
      size_bytes: 1024,
    });
    expect(valid.success).toBe(true);

    // Reject zero or oversized uploads, or short idempotency keys
    expect(fileUploadInitSchema.safeParse({ idempotency_key: "short", name: "a.txt", size_bytes: 10 }).success).toBe(false);
    expect(fileUploadInitSchema.safeParse({ idempotency_key: "upload-key-0002", name: "a.txt", size_bytes: 0 }).success).toBe(false);
    expect(
      fileUploadInitSchema.safeParse({
        idempotency_key: "upload-key-0003",
        name: "a.txt",
        size_bytes: FILE_LIMITS.maxOriginalBytes + 1,
      }).success,
    ).toBe(false);

    // Reject replace without expected_file_revision, and expected_file_revision without replace_file_id
    expect(
      fileUploadInitSchema.safeParse({
        idempotency_key: "upload-key-0004",
        name: "v2.pdf",
        size_bytes: 100,
        replace_file_id: UUID_1,
      }).success,
    ).toBe(false);
    expect(
      fileUploadInitSchema.safeParse({
        idempotency_key: "upload-key-0005",
        name: "v1.pdf",
        size_bytes: 100,
        expected_file_revision: 1,
      }).success,
    ).toBe(false);
    expect(
      fileUploadInitSchema.safeParse({
        idempotency_key: "upload-key-0006",
        name: "v2.pdf",
        size_bytes: 100,
        replace_file_id: UUID_1,
        expected_file_revision: 3,
      }).success,
    ).toBe(true);
  });

  it("validates purge confirmation and impact counts", () => {
    expect(filePurgeSchema.safeParse({ confirm: "PURGE", expected_revision: 2, expected_link_count: 1 }).success).toBe(true);
    expect(filePurgeSchema.safeParse({ confirm: "DELETE", expected_revision: 2 }).success).toBe(false);
    expect(filePurgeSchema.safeParse({ confirm: "PURGE", expected_revision: 0 }).success).toBe(false);
  });

  it("rejects duplicate chat attachments and enforces max attachment count", () => {
    expect(chatAttachmentInputSchema.safeParse({ file_id: UUID_1, version_id: UUID_2 }).success).toBe(true);
    expect(
      chatAttachmentsListSchema.safeParse([
        { file_id: UUID_1, version_id: UUID_2 },
        { file_id: UUID_1, version_id: UUID_2 },
      ]).success,
    ).toBe(false);
    // Max 5 attachments; 6 must fail
    expect(
      chatAttachmentsListSchema.safeParse([
        { file_id: UUID_1, version_id: UUID_1 },
        { file_id: UUID_2, version_id: UUID_2 },
        { file_id: UUID_3, version_id: UUID_3 },
        { file_id: UUID_4, version_id: UUID_4 },
        { file_id: UUID_5, version_id: UUID_5 },
        { file_id: UUID_6, version_id: UUID_6 },
      ]).success,
    ).toBe(false);
    expect(
      chatRequestSchema.safeParse({
        message: "Summarize this",
        attachments: [{ file_id: UUID_1, version_id: UUID_2 }],
        project_id: UUID_3,
      }).success,
    ).toBe(true);
  });

  it("validates link creation, extraction request, task file_ids, and plan source_files", () => {
    expect(fileLinkCreateSchema.safeParse({ file_id: UUID_1 }).success).toBe(true);
    expect(fileProcessRequestSchema.safeParse({ acknowledged_ai_processing: true }).success).toBe(true);
    expect(taskCreateSchema.safeParse({ title: "Review", file_ids: [UUID_1, UUID_2] }).success).toBe(true);
    expect(planSourceFileSchema.safeParse({ file_id: UUID_1, version_id: UUID_2, name: "spec.md" }).success).toBe(true);
    expect(
      proposedPlanInputSchema.safeParse({
        title: "Ship release",
        tasks: [{ title: "Write tests" }, { title: "Update docs" }],
        source_files: [{ file_id: UUID_1, version_id: UUID_2, name: "spec.md" }],
      }).success,
    ).toBe(true);
  });

  it("applies safe defaults and bounds to fileSettingsSchema and settingsSchema", () => {
    expect(fileSettingsSchema.parse(DEFAULT_FILE_SETTINGS)).toEqual(DEFAULT_FILE_SETTINGS);
    const parsedSettings = settingsSchema.parse({
      agentName: "Talorys",
      timezone: "UTC",
      theme: "system",
      model: "@cf/zai-org/glm-4.7-flash",
      temperature: 0.7,
      limits: {
        maxOutputTokens: 1024,
        maxContextTokens: 8192,
        maxToolCalls: 6,
        maxAgentIterations: 4,
        maxAiRequestsPerDay: 100,
        maxScheduledAiRunsPerDay: 20,
      },
      autoMemory: false,
      demoMode: false,
      memoryHistory: { conflictReview: true, aiConflictCheck: false },
      updateCheck: true,
    });
    expect(parsedSettings.files).toEqual(DEFAULT_FILE_SETTINGS);
    expect(
      fileSettingsSchema.safeParse({
        ...DEFAULT_FILE_SETTINGS,
        maxStorageBytes: FILE_LIMITS.maxStorageBytesCeiling + 1,
      }).success,
    ).toBe(false);
  });

  it("validates versioned file backup manifests and never retains object keys", () => {
    const validManifest = {
      format: FILE_BACKUP_FORMAT,
      version: FILE_BACKUP_VERSION,
      snapshot_id: "snap-1",
      exported_at: "2026-12-22T10:00:00.000Z",
      metadata_only: false,
      folders: [],
      files: [],
      versions: [
        {
          id: UUID_2,
          file_id: UUID_1,
          version_number: 1,
          declared_mime: "text/plain",
          detected_mime: "text/plain",
          size_bytes: 12,
          sha256: "a".repeat(64),
          state: "ready",
          created_at: "2026-12-22T10:00:00.000Z",
        },
      ],
      links: [],
      missing_versions: [],
    };
    const parsed = fileBackupManifestSchema.parse({
      ...validManifest,
      versions: [{ ...validManifest.versions[0], object_key: "talorys/x/objects/y" }],
    });
    expect(parsed.versions).toHaveLength(1);
    expect("object_key" in parsed.versions[0]!).toBe(false);
  });

  it("validates v2 multipart backup index/part schemas and UTF-8 byte lengths", () => {
    expect(utf8ByteLength("abc")).toBe(3);
    expect(utf8ByteLength("中文")).toBe(6);
    expect(utf8ByteLength("🚀")).toBe(4);

    const part = fileBackupPartSchema.parse({
      format: FILE_BACKUP_PART_FORMAT,
      version: FILE_BACKUP_MULTIPART_VERSION,
      snapshot_id: "snap-mp-1",
      part_index: 1,
      part_id: "part-0001",
      exported_at: "2026-12-22T10:00:00.000Z",
      metadata_only: false,
      records: { folders: [], files: [], versions: [], links: [] },
      counts: { folders: 0, files: 0, versions: 0, links: 0 },
      records_sha256: "b".repeat(64),
    });
    expect(part.part_index).toBe(1);

    const idx = fileBackupIndexSchema.parse({
      format: FILE_BACKUP_FORMAT,
      version: FILE_BACKUP_MULTIPART_VERSION,
      multipart: true,
      snapshot_id: "snap-mp-1",
      exported_at: "2026-12-22T10:00:00.000Z",
      metadata_only: false,
      part_max_bytes: 4096,
      total_parts: 1,
      totals: {
        folders: 0,
        files: 0,
        versions: 0,
        ready_versions: 0,
        missing_versions: 0,
        unverified_versions: 0,
        links: 0,
        total_binary_bytes: 0,
      },
      parts: [
        {
          part_index: 1,
          part_id: "part-0001",
          filename: "talorys-files-manifest-part-0001.json",
          byte_length: 256,
          sha256: "a".repeat(64),
          records_sha256: "b".repeat(64),
          counts: { folders: 0, files: 0, versions: 0, links: 0 },
        },
      ],
      manifest_sha256: "c".repeat(64),
    });
    expect(validateFileBackupIndexStructure(idx)).toBeNull();
    expect(validateFileBackupIndexStructure({ ...idx, total_parts: 2 })).toMatch(/total_parts/);
  });

  it("evaluates backup and restore completion statuses and exit codes consistently", () => {
    const cleanBackup = evaluateBackupCompletion({
      metadataPartsExported: 2,
      metadataPartsTotal: 2,
      exported: 3,
      reused: 1,
      knownMissingSource: 0,
      unexpectedMissingR2: 0,
      integrityMismatches: 0,
      failedTransfers: 0,
      unverified: 0,
      cancelled: false,
    });
    expect(cleanBackup.status).toBe("complete");
    expect(exitCodeForCompletion(cleanBackup.status)).toBe(BACKUP_EXIT_CODES.COMPLETE);

    const partialKnownMissing = evaluateBackupCompletion({
      metadataPartsExported: 1,
      metadataPartsTotal: 1,
      exported: 2,
      reused: 0,
      knownMissingSource: 1,
      unexpectedMissingR2: 0,
      integrityMismatches: 0,
      failedTransfers: 0,
      unverified: 0,
      cancelled: false,
    });
    expect(partialKnownMissing.status).toBe("partial");
    expect(exitCodeForCompletion(partialKnownMissing.status)).toBe(BACKUP_EXIT_CODES.PARTIAL);
    expect(exitCodeForCompletion(partialKnownMissing.status, { allowPartial: true })).toBe(BACKUP_EXIT_CODES.COMPLETE);

    const failedShaBackup = evaluateBackupCompletion({
      metadataPartsExported: 1,
      metadataPartsTotal: 1,
      exported: 0,
      reused: 0,
      knownMissingSource: 0,
      unexpectedMissingR2: 0,
      integrityMismatches: 1,
      failedTransfers: 0,
      unverified: 0,
      cancelled: false,
    });
    expect(failedShaBackup.status).toBe("failed");
    expect(exitCodeForCompletion(failedShaBackup.status, { allowPartial: true })).toBe(BACKUP_EXIT_CODES.FAILED);

    const partialRestoreConflict = evaluateRestoreCompletion({
      metadataPartsUploaded: 2,
      metadataPartsTotal: 2,
      foldersImported: 0,
      filesImported: 1,
      linksImported: 0,
      restored: 0,
      reused: 1,
      knownMissingSource: 0,
      missingLocal: 0,
      integrityMismatches: 0,
      failedTransfers: 0,
      conflicts: 1,
      skippedLinks: 0,
      unverified: 0,
      cancelled: false,
    });
    expect(partialRestoreConflict.status).toBe("partial");
    expect(exitCodeForCompletion(partialRestoreConflict.status)).toBe(BACKUP_EXIT_CODES.PARTIAL);
  });
});
