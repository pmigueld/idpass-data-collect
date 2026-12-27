/*
 * Licensed to the Association pour la cooperation numerique (ACN) under one
 * or more contributor license agreements. See the NOTICE file
 * distributed with this work for additional information
 * regarding copyright ownership. The ACN licenses this file
 * to you under the Apache License, Version 2.0 (the
 * "License"); you may not use this file except in compliance
 * with the License. You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing,
 * software distributed under the License is distributed on an
 * "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY
 * KIND, either express or implied.  See the License for the
 * specific language governing permissions and limitations
 * under the License.
 */

import { randomBytes, randomUUID } from "crypto";
import path from "path";
import { Router } from "express";
import { z } from "zod";
import { AuthenticatedRequest, authenticateJWT, createAuthAdminMiddleware } from "../middlewares/authentication";
import { AppError, asyncHandler } from "../middlewares/errorHandlers";
import { verifyRoleFromDatabase } from "../middlewares/rbac";
import { AppConfig, AppConfigStore, AppInstanceStore, Role, UserStore } from "../types";
import multer from "multer";
import fs from "fs/promises";
import { generatePublicArtifacts, getPublicArtifactPaths, resolvePublicBaseUrl } from "../utils/publicArtifacts";
import {
  FORM_VERSION_MAX_LENGTH,
  FormVersionError,
  reconcileEntityForms,
  type AssignedFormVersion,
} from "../utils/entityFormVersions";
import rateLimit from "express-rate-limit";
import { SYNC_SCOPE_SCHEMA } from "../middlewares/syncScopeSchema";
import { isNewerProgramVersion, validateExternalSyncConfig } from "@idpass/data-collect-core";
import { createLogger } from "../utils/logger";
import { createIpRateLimiter, RATE_LIMITS } from "../middlewares/rateLimit";

const log = createLogger("appConfigRoutes");
const isTest = process.env.NODE_ENV === "test" || process.env.JEST_WORKER_ID !== undefined;

const VALID_SUBMIT_VIA_MODES = new Set(["direct", "change-request"]);

/**
 * Validate `submitVia` on `openspp-v2-adapter` externalSync configs across
 * `adapterConfig`, top-level `externalSync.submitVia`, and legacy `extraFields`.
 * Returns an error message when an invalid value is supplied, or `null` if valid.
 */
function validateOpenSppV2SubmitVia(externalSync: AppConfig["externalSync"]): string | null {
  if (!externalSync || externalSync.type !== "openspp-v2-adapter") {
    return null;
  }
  const candidates: unknown[] = [];
  if (externalSync.adapterConfig && "submitVia" in externalSync.adapterConfig) {
    candidates.push(externalSync.adapterConfig.submitVia);
  }
  const topLevel = (externalSync as unknown as Record<string, unknown>).submitVia;
  if (topLevel !== undefined) {
    candidates.push(topLevel);
  }
  if (Array.isArray(externalSync.extraFields)) {
    for (const field of externalSync.extraFields) {
      if (field && typeof field === "object" && field.name === "submitVia") {
        candidates.push(field.value);
      }
    }
  }
  for (const candidate of candidates) {
    if (candidate !== undefined && (typeof candidate !== "string" || !VALID_SUBMIT_VIA_MODES.has(candidate))) {
      return `Invalid submitVia value for openspp-v2-adapter: expected "direct" or "change-request"`;
    }
  }
  return null;
}

/**
 * Persist-then-activate helper for the create/update endpoints.
 *
 * The config is the source of truth and is already committed by the caller.
 * Starting the runtime instance and (re)generating public artifacts are
 * best-effort side effects: if they fail we must NOT turn a committed write
 * into a 500 — that produced the "save errored but the program is there on
 * refresh" bug. Failures are logged and returned as advisory `warnings`.
 */
async function activateConfigSideEffects(
  startInstance: () => Promise<unknown>,
  generateArtifacts: () => Promise<unknown>,
  configId: string,
): Promise<string[]> {
  const warnings: string[] = [];
  try {
    await startInstance();
  } catch (err) {
    log.warn({ err, configId }, "Config saved but runtime instance init failed");
    warnings.push(
      `Program saved, but starting its runtime instance failed: ${err instanceof Error ? err.message : "unknown error"}. External sync may be disabled until corrected.`,
    );
  }
  try {
    await generateArtifacts();
  } catch (err) {
    log.warn({ err, configId }, "Config saved but public artifact generation failed");
    warnings.push(
      `Program saved, but public artifact generation failed: ${err instanceof Error ? err.message : "unknown error"}.`,
    );
  }
  return warnings;
}

const AppConfigSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().nullish(),
  version: z.string().nullish(),
  url: z.string().nullish(),
  syncScope: SYNC_SCOPE_SCHEMA.nullish(),
  entityForms: z.array(z.object({
    id: z.string(),
    name: z.string(),
    title: z.string(),
    version: z.string().max(FORM_VERSION_MAX_LENGTH).nullish(),
    formHash: z.string().nullish(),
    dependsOn: z.string().nullish(),
    entityType: z.enum(["group", "individual", "record"]).optional(),
    nameField: z.string().nullish(),
    formio: z.record(z.string(), z.unknown()),
  })).nullish(),
  entityFormHistory: z.array(z.object({
    id: z.string(),
    name: z.string(),
    title: z.string(),
    version: z.string().trim().min(1).max(FORM_VERSION_MAX_LENGTH),
    formHash: z.string(),
    archivedAt: z.string().nullish(),
    dependsOn: z.string().nullish(),
    entityType: z.enum(["group", "individual", "record"]).optional(),
    nameField: z.string().nullish(),
    formio: z.record(z.string(), z.unknown()),
  })).nullish(),
  entityData: z.array(z.object({
    name: z.string(),
    data: z.array(z.object({
      id: z.string(),
      name: z.string(),
    }).passthrough()),
  })).nullish(),
  externalSync: z.record(z.string(), z.unknown()).nullish(),
  authConfigs: z.array(z.object({
    type: z.string(),
    fields: z.record(z.string(), z.string()),
  })).nullish(),
  selfService: z.object({
    enabled: z.boolean(),
    authMethods: z.array(z.enum(["otp", "id", "qr", "oidc"])),
    allowedForms: z.array(z.string()),
    languages: z.array(z.string()),
    requireReview: z.boolean(),
    oidcConfig: z.object({
      authority: z.string().url(),
      clientId: z.string().min(1),
      redirectUri: z.string().url(),
      scope: z.string().min(1),
      acrValues: z.string().nullish(),
      entityMapping: z.object({
        primaryClaim: z.string().min(1),
        fallbackClaim: z.string().nullish(),
        entityField: z.string().min(1),
        fallbackField: z.string().nullish(),
      }),
    }).nullish(),
  }).nullish(),
  /**
   * Programs offered for enrolment via the OpenSPP `assign_program` CR
   * workflow. Mobile clients use this to render the "Enrol in Program"
   * picker. The `id` is the OpenSPP `spp.program` PK sent as
   * `detail.program_id` on the CR.
   */
  programs: z.array(z.object({
    id: z.number().int(),
    name: z.string().min(1),
    code: z.string().nullish(),
  })).nullish(),
  /**
   * Claim-169 tenant-level trust anchors + enable flag. See type Claim169Config.
   */
  claim169: z.object({
    enabled: z.boolean().default(false),
    trustedIssuers: z.array(z.object({
      issuerId: z.string().min(1),
      publicKey: z.object({
        ed25519: z.string().nullish(),
        es256: z.string().nullish(),
      }),
    })).default([]),
  }).nullish(),
  /**
   * Inji wallet per-field verification trust anchors + templates. See type InjiConfig.
   */
  inji: z.object({
    enabled: z.boolean().default(false),
    trustedIssuers: z.array(z.object({
      issuerId: z.string().min(1),
      kid: z.string().nullish(),
      publicKey: z.object({
        ed25519: z.string().nullish(),
        es256: z.string().nullish(),
      }),
    })).default([]),
    credentialTemplates: z.array(z.object({
      id: z.string().min(1),
      matchTypes: z.array(z.string()).default([]),
      expectedFormat: z.enum(["jwt-vc", "sd-jwt", "ldp_vc"]),
      allowedIssuers: z.array(z.string()).nullish(),
      claimLabel: z.string().nullish(),
    })).default([]),
  }).nullish(),
  /**
   * Backend sync endpoint the mobile/admin clients use for this tenant.
   * Persisted (was previously accepted-but-dropped). Mobile reads it from
   * the downloaded tenant config to construct its sync URLs; without it the
   * AuthManager throws `Cannot read properties of undefined (reading 'startsWith')`.
   */
  syncServerUrl: z.string().nullish(),
  // Extra fields present in downloaded artifacts — accepted on upload but not persisted
  artifactId: z.string().nullish(),
  archivedAt: z.unknown().nullish(),
});

/** Best effort: by the time this runs the outcome is decided, and a leftover file must not change it. */
async function removeUpload(file: Express.Multer.File): Promise<void> {
  await fs.unlink(file.path).catch((err) => log.warn({ err }, "Could not remove an uploaded config file"));
}

export function createAppConfigRoutes(appConfigStore: AppConfigStore, appInstanceStore: AppInstanceStore, userStore?: UserStore): Router {
  const router = Router();
  const CONFIG_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
  // Admin middleware for mutation routes; falls back to authenticateJWT when
  // userStore is not provided (e.g. in tests that predate the admin guard).
  const adminAuth = userStore ? createAuthAdminMiddleware(userStore) : authenticateJWT;
  const memberAuth = userStore ? [authenticateJWT, verifyRoleFromDatabase(userStore)] : [authenticateJWT];
  const configWriteLimiter = createIpRateLimiter(RATE_LIMITS.appConfigWrite);

  const ensureValidConfigId = (id: unknown) => {
    if (typeof id !== "string" || !CONFIG_ID_PATTERN.test(id)) {
      throw new AppError("Invalid config id. Use alphanumeric characters, hyphen or underscore.", 400);
    }
  };

  const generateArtifactId = () => randomBytes(16).toString("hex");

  const requireStored = (stored: AppConfig | null, id: string): AppConfig => {
    if (!stored) throw new Error(`Config with id ${id} not found`);
    return stored;
  };

  /** Changes only the given parts of a stored config. */
  const patchConfig = (id: string, changes: Partial<AppConfig>): Promise<void> =>
    appConfigStore.updateConfig(id, (stored) => ({ ...requireStored(stored, id), ...changes }));

  /** Reads the config again, so a slow save cannot publish over a newer one that overlapped it. */
  const publishArtifacts = async (baseUrl: string, id: string) =>
    generatePublicArtifacts(baseUrl, await appConfigStore.getConfig(id));

  // Configure multer for JSON file uploads
  const uploadDestination = path.resolve(__dirname, "../../uploads");
  const upload = multer({
    storage: multer.diskStorage({
      destination: uploadDestination,
      filename: (req, file, cb) => {
        // Clients all send the same filename, so uploads that arrive together need names of their own.
        cb(null, `${randomUUID()}.json`);
      },
    }),
    limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
    fileFilter: (req, file, cb) => {
      if (file.mimetype === "application/json") {
        cb(null, true);
      } else {
        cb(new Error("Only JSON files are allowed"));
      }
    },
  });

  router.get(
    "/",
    memberAuth,
    asyncHandler(async (req, res) => {
      const {
        page = "1",
        pageSize = "12",
        sortBy = "name",
        sortOrder = "asc",
        search,
        includeArchived,
      } = req.query;

      const pageNumber = Math.max(parseInt(page as string, 10) || 1, 1);
      const pageSizeNumber = Math.min(Math.max(parseInt(pageSize as string, 10) || 12, 1), 100);
      const sortKey = typeof sortBy === "string" ? sortBy : "name";
      const order = typeof sortOrder === "string" && sortOrder.toLowerCase() === "desc" ? "desc" : "asc";
      const searchTerm = typeof search === "string" ? search.trim().toLowerCase() : "";

      const allConfigs = await appConfigStore.getConfigs(includeArchived === "true");

      // Non-admin users only see programs they are assigned to
      const user = (req as AuthenticatedRequest).user;
      const appConfigs = user.role === Role.ADMIN
        ? allConfigs
        : allConfigs.filter((c) => (user.tenantIds ?? []).includes(c.id));

      const appsWithCounts = await Promise.all(
        appConfigs.map(async (config) => {
          const appInstance = await appInstanceStore.getAppInstance(config.id);
          const entities = await appInstance?.edm.getAllEntities();

          return {
            id: config.id,
            artifactId: config.artifactId,
            name: config.name,
            version: config.version || "",
            externalSync: config.externalSync || {},
            entitiesCount: entities?.length || 0,
            description: config.description || "",
            archivedAt: config.archivedAt || null,
          };
        }),
      );

      const filteredApps = searchTerm
        ? appsWithCounts.filter((app) =>
            [app.name, app.id, app.version].some((value) => {
              const lowered = value ? value.toLowerCase() : "";
              return lowered.includes(searchTerm);
            }),
          )
        : appsWithCounts;

      const sortedApps = [...filteredApps].sort((a, b) => {
        const direction = order === "asc" ? 1 : -1;

        switch (sortKey) {
          case "entitiesCount":
            return direction * (a.entitiesCount - b.entitiesCount);
          case "id":
            return direction * a.id.localeCompare(b.id, undefined, { sensitivity: "base" });
          case "name":
          default:
            return direction * a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
        }
      });

      const total = sortedApps.length;
      const totalPages = total > 0 ? Math.ceil(total / pageSizeNumber) : 0;
      const currentPage = totalPages > 0 ? Math.min(pageNumber, totalPages) : 1;
      const start = totalPages > 0 ? (currentPage - 1) * pageSizeNumber : 0;
      const end = start + pageSizeNumber;
      const paginatedApps = totalPages > 0 ? sortedApps.slice(start, end) : [];

      res.json({
        data: paginatedApps,
        meta: {
          total,
          page: currentPage,
          pageSize: pageSizeNumber,
          totalPages,
          sortBy: sortKey,
          sortOrder: order,
          search: searchTerm,
        },
      });
    }),
  );

  router.get(
    "/:id",
    memberAuth,
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      const user = (req as AuthenticatedRequest).user;
      if (user.role !== Role.ADMIN && !(user.tenantIds ?? []).includes(id)) {
        res.status(403).json({ error: "You do not have permission to view this program." });
        return;
      }
      try {
        const appConfig = await appConfigStore.getConfig(id);
        res.json(appConfig);
      } catch (error) {
        // getConfig throws a plain "not found" Error; surface it as 404 rather
        // than a 500 (mirrors the /:id/public handler below).
        if (error instanceof Error && error.message.includes("not found")) {
          return res.status(404).json({ error: "Configuration not found" });
        }
        throw error;
      }
    }),
  );

  // Public config endpoint — unauthenticated, returns only safe-to-expose fields
  const publicConfigLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: isTest ? 1000 : 60,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { error: "Too many requests, please try again later" },
  });

  router.get(
    "/:id/public",
    publicConfigLimiter,
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      let appConfig;
      try {
        appConfig = await appConfigStore.getConfig(id);
      } catch (error) {
        if (error instanceof Error && error.message.includes("not found")) {
          res.status(404).json({ error: "Configuration not found" });
          return;
        }
        throw error;
      }

      const publicConfig: Record<string, unknown> = {
        name: appConfig.name,
        description: appConfig.description,
      };

      if (appConfig.selfService) {
        publicConfig.selfService = {
          enabled: appConfig.selfService.enabled,
          authMethods: appConfig.selfService.authMethods,
          languages: appConfig.selfService.languages || ["en"],
          ...(appConfig.selfService.oidcConfig ? {
            oidcConfig: {
              authority: appConfig.selfService.oidcConfig.authority,
              clientId: appConfig.selfService.oidcConfig.clientId,
              redirectUri: appConfig.selfService.oidcConfig.redirectUri,
              scope: appConfig.selfService.oidcConfig.scope,
              acrValues: appConfig.selfService.oidcConfig.acrValues,
            },
          } : {}),
        };
      }

      if (appConfig.authConfigs) {
        publicConfig.authConfigs = appConfig.authConfigs.map((c) => ({ type: c.type }));
      }

      res.json(publicConfig);
    }),
  );

  router.post(
    "/",
    configWriteLimiter,
    adminAuth,
    upload.single("config"),
    asyncHandler(async (req, res) => {
      if (!req.file) {
        return res.status(400).json({ error: "No JSON file uploaded" });
      }

      try {
        // Read the uploaded JSON file
        const fileContent = await fs.readFile(req.file.path, "utf-8");
        const rawConfig = JSON.parse(fileContent);
        const parseResult = AppConfigSchema.safeParse(rawConfig);
        if (!parseResult.success) {
          await fs.unlink(req.file.path).catch(() => {});
          return res.status(400).json({ error: "Invalid app config JSON", details: parseResult.error.issues });
        }
        // Use validated data structure but cast to AppConfig since the Zod schema
        // validates the shape while the runtime object carries the full type information
        const appConfig = parseResult.data as unknown as AppConfig;
        ensureValidConfigId(appConfig.id);

        // Validate the external-sync adapter config BEFORE persisting, so an
        // invalid config is rejected with 400 and nothing is half-created.
        // (createAppInstance would otherwise throw on the same config AFTER
        // the write committed, surfacing a misleading 500.)
        if (appConfig.externalSync) {
          const submitViaError = validateOpenSppV2SubmitVia(appConfig.externalSync);
          if (submitViaError) {
            await fs.unlink(req.file.path).catch(() => {});
            return res.status(400).json({ error: submitViaError });
          }
          const syncValidation = validateExternalSyncConfig(appConfig.externalSync);
          if (!syncValidation.valid) {
            await fs.unlink(req.file.path).catch(() => {});
            return res.status(400).json({ error: syncValidation.message });
          }
        }

        // Uploading over an existing id updates that program in place, and its entities stay. Keep its
        // form history, and give changed forms the next version (uploads usually carry none).
        let assignedFormVersions: AssignedFormVersion[] = [];
        let devicesWillRefuse = false;
        await appConfigStore.updateConfig(appConfig.id, (stored) => {
          const { forms, assigned } = reconcileEntityForms(stored, appConfig, "assign");
          assignedFormVersions = assigned;
          devicesWillRefuse =
            stored !== null && assigned.length > 0 && !isNewerProgramVersion(appConfig.version, stored.version);
          return { ...appConfig, ...forms, artifactId: generateArtifactId() };
        });

        // Clean up - delete the uploaded file
        await removeUpload(req.file);

        const baseUrl = resolvePublicBaseUrl(req);
        const persistedConfig = await appConfigStore.getConfig(appConfig.id);
        // Best-effort side effects — never 500 a committed write (see helper).
        const warnings = await activateConfigSideEffects(
          async () => {
            await appInstanceStore.createAppInstance(appConfig.id);
            await appInstanceStore.loadEntityData(appConfig.id);
          },
          () => publishArtifacts(baseUrl, appConfig.id),
          appConfig.id,
        );
        if (devicesWillRefuse) {
          warnings.unshift(
            `The forms changed, but program version ${appConfig.version || "(none)"} is not newer than before. Devices that already have this program will not accept the update until you raise its version.`,
          );
        }

        res.json({
          status: "success",
          artifactId: persistedConfig.artifactId,
          ...(assignedFormVersions.length > 0 && { assignedFormVersions }),
          ...(warnings.length > 0 && { warnings }),
        });
      } catch (error) {
        // Clean up on error
        if (req.file) {
          await fs.unlink(req.file.path).catch(() => {});
        }
        if (error instanceof FormVersionError) {
          return res.status(400).json({ error: error.message });
        }
        throw error;
      }
    }),
  );

  router.put(
    "/:id",
    configWriteLimiter,
    adminAuth,
    upload.single("config"),
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      if (!req.file) {
        return res.status(400).json({ error: "No JSON file uploaded" });
      }

      try {
        // Read the uploaded JSON file
        const fileContent = await fs.readFile(req.file.path, "utf-8");
        const rawConfig = JSON.parse(fileContent);
        const parseResult = AppConfigSchema.safeParse(rawConfig);
        if (!parseResult.success) {
          await fs.unlink(req.file.path).catch(() => {});
          return res.status(400).json({ error: "Invalid app config JSON", details: parseResult.error.issues });
        }
        // Use validated data structure but cast to AppConfig since the Zod schema
        // validates the shape while the runtime object carries the full type information
        const updatedAppConfig = parseResult.data as unknown as AppConfig;
        ensureValidConfigId(updatedAppConfig.id);
        if (updatedAppConfig.id !== id) {
          throw new AppError("Config id mismatch between payload and URL", 400);
        }

        // Reject an invalid external-sync adapter config up front (see POST).
        if (updatedAppConfig.externalSync) {
          const submitViaError = validateOpenSppV2SubmitVia(updatedAppConfig.externalSync);
          if (submitViaError) {
            await fs.unlink(req.file.path).catch(() => {});
            return res.status(400).json({ error: submitViaError });
          }
          const syncValidation = validateExternalSyncConfig(updatedAppConfig.externalSync);
          if (!syncValidation.valid) {
            await fs.unlink(req.file.path).catch(() => {});
            return res.status(400).json({ error: syncValidation.message });
          }
        }

        await appConfigStore.updateConfig(id, (stored) => ({
          ...updatedAppConfig,
          ...reconcileEntityForms(requireStored(stored, id), updatedAppConfig, "reject").forms,
          artifactId: stored?.artifactId ?? generateArtifactId(),
        }));

        // Clean up - delete the uploaded file
        await removeUpload(req.file);

        const baseUrl = resolvePublicBaseUrl(req);
        const persistedConfig = await appConfigStore.getConfig(id);
        // Best-effort side effects — never 500 a committed write (see helper).
        const warnings = await activateConfigSideEffects(
          () => appInstanceStore.updateAppInstance(id),
          () => publishArtifacts(baseUrl, id),
          id,
        );

        res.json({
          status: "success",
          artifactId: persistedConfig.artifactId,
          ...(warnings.length > 0 && { warnings }),
        });
      } catch (error) {
        // Clean up on error
        if (req.file) {
          await fs.unlink(req.file.path).catch(() => {});
        }
        if (error instanceof FormVersionError) {
          return res.status(400).json({ error: error.message });
        }
        throw error;
      }
    }),
  );

  // JSON-body PATCH for editing only the syncScope policy. Avoids re-uploading
  // the full config file from the admin UI for a small scoped diff.
  // Body: `{ syncScope: SyncScopePolicy | null }` — null clears the policy.
  router.patch(
    "/:id/syncScope",
    adminAuth,
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      ensureValidConfigId(id);

      const SyncScopePatchSchema = z.object({
        syncScope: SYNC_SCOPE_SCHEMA.nullable(),
      });
      const parsed = SyncScopePatchSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: "Invalid syncScope payload", details: parsed.error.issues });
      }

      await patchConfig(id, { syncScope: parsed.data.syncScope ?? undefined });
      await appInstanceStore.updateAppInstance(id);

      res.json({ status: "success", syncScope: parsed.data.syncScope });
    }),
  );

  // JSON-body PATCH for editing only the programs[] linkage. Mobile reads
  // programs from the public artifact, so regenerate after saving — this is
  // the divergence from the syncScope PATCH.
  // Body: `{ programs: AppProgram[] | null }` — null clears the list.
  router.patch(
    "/:id/programs",
    adminAuth,
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      ensureValidConfigId(id);

      const ProgramsPatchSchema = z.object({
        programs: z
          .array(
            z.object({
              id: z.number().int(),
              name: z.string().min(1),
              code: z.string().nullish(),
            }),
          )
          .nullable(),
      });
      const parsed = ProgramsPatchSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: "Invalid programs payload", details: parsed.error.issues });
      }

      const normalisedPrograms = parsed.data.programs?.map((p) => ({
        id: p.id,
        name: p.name,
        ...(p.code ? { code: p.code } : {}),
      }));
      await patchConfig(id, { programs: normalisedPrograms });
      await appInstanceStore.updateAppInstance(id);

      const baseUrl = resolvePublicBaseUrl(req);
      const persistedConfig = await appConfigStore.getConfig(id);
      await generatePublicArtifacts(baseUrl, persistedConfig);

      res.json({ status: "success", programs: persistedConfig.programs ?? [] });
    }),
  );

  // JSON-body PATCH for editing only the claim169 block. Mobile reads
  // claim169 from the public artifact, so regenerate after saving (same
  // pattern as the programs PATCH).
  // Body: `{ claim169: Claim169Config | null }` — null clears the block.
  router.patch(
    "/:id/claim169",
    adminAuth,
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      ensureValidConfigId(id);

      const Claim169PatchSchema = z.object({
        claim169: z
          .object({
            enabled: z.boolean(),
            trustedIssuers: z.array(z.object({
              issuerId: z.string().min(1),
              publicKey: z.object({
                ed25519: z.string().nullish(),
                es256: z.string().nullish(),
              }),
            })),
          })
          .nullable(),
      });
      const parsed = Claim169PatchSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: "Invalid claim169 payload", details: parsed.error.issues });
      }

      // Zod `.nullish()` lets clients omit `ed25519`/`es256` as either `null`
      // or `undefined`; normalise to `undefined` so the persisted shape
      // matches the `Claim169Config` interface (which omits the field
      // entirely when no key is provided).
      const normalisedClaim169 = parsed.data.claim169
        ? {
            enabled: parsed.data.claim169.enabled,
            trustedIssuers: parsed.data.claim169.trustedIssuers.map((issuer) => ({
              issuerId: issuer.issuerId,
              publicKey: {
                ...(issuer.publicKey.ed25519 ? { ed25519: issuer.publicKey.ed25519 } : {}),
                ...(issuer.publicKey.es256 ? { es256: issuer.publicKey.es256 } : {}),
              },
            })),
          }
        : null;

      await patchConfig(id, { claim169: normalisedClaim169 });
      await appInstanceStore.updateAppInstance(id);

      const baseUrl = resolvePublicBaseUrl(req);
      const persistedConfig = await appConfigStore.getConfig(id);
      await generatePublicArtifacts(baseUrl, persistedConfig);

      res.json({ status: "success", claim169: persistedConfig.claim169 ?? null });
    }),
  );

  // JSON-body PATCH for editing only the inji block. Mobile reads inji from
  // the public artifact, so regenerate after saving (same pattern as the
  // claim169 PATCH). Body: `{ inji: InjiConfig | null }` — null clears it.
  router.patch(
    "/:id/inji",
    adminAuth,
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      ensureValidConfigId(id);

      const InjiPatchSchema = z.object({
        inji: z
          .object({
            enabled: z.boolean(),
            trustedIssuers: z.array(z.object({
              issuerId: z.string().min(1),
              kid: z.string().nullish(),
              publicKey: z.object({
                ed25519: z.string().nullish(),
                es256: z.string().nullish(),
              }),
            })),
            credentialTemplates: z.array(z.object({
              id: z.string().min(1),
              matchTypes: z.array(z.string()),
              expectedFormat: z.enum(["jwt-vc", "sd-jwt", "ldp_vc"]),
              allowedIssuers: z.array(z.string()).nullish(),
              claimLabel: z.string().nullish(),
            })),
          })
          .nullable(),
      });
      const parsed = InjiPatchSchema.safeParse(req.body);
      if (!parsed.success) {
        return res
          .status(400)
          .json({ error: "Invalid inji payload", details: parsed.error.issues });
      }

      // Normalise `.nullish()` fields to omitted-when-absent so the persisted
      // shape matches the InjiConfig interface.
      const normalisedInji = parsed.data.inji
        ? {
            enabled: parsed.data.inji.enabled,
            trustedIssuers: parsed.data.inji.trustedIssuers.map((issuer) => ({
              issuerId: issuer.issuerId,
              ...(issuer.kid ? { kid: issuer.kid } : {}),
              publicKey: {
                ...(issuer.publicKey.ed25519 ? { ed25519: issuer.publicKey.ed25519 } : {}),
                ...(issuer.publicKey.es256 ? { es256: issuer.publicKey.es256 } : {}),
              },
            })),
            credentialTemplates: parsed.data.inji.credentialTemplates.map((tpl) => ({
              id: tpl.id,
              matchTypes: tpl.matchTypes,
              expectedFormat: tpl.expectedFormat,
              ...(tpl.allowedIssuers ? { allowedIssuers: tpl.allowedIssuers } : {}),
              ...(tpl.claimLabel ? { claimLabel: tpl.claimLabel } : {}),
            })),
          }
        : null;

      await patchConfig(id, { inji: normalisedInji });
      await appInstanceStore.updateAppInstance(id);

      const baseUrl = resolvePublicBaseUrl(req);
      const persistedConfig = await appConfigStore.getConfig(id);
      await generatePublicArtifacts(baseUrl, persistedConfig);

      res.json({ status: "success", inji: persistedConfig.inji ?? null });
    }),
  );

  router.delete(
    "/:id",
    adminAuth,
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      await appConfigStore.archiveConfig(id);
      res.json({ status: "success" });
    }),
  );

  // Restore an archived config
  router.post(
    "/:id/restore",
    adminAuth,
    asyncHandler(async (req, res) => {
      const { id } = req.params;
      await appConfigStore.restoreConfig(id);
      res.json({ status: "success" });
    }),
  );

  // Hard delete — development only, for cleaning up test programs
  if (process.env.NODE_ENV !== "production") {
    router.delete(
      "/:id/purge",
      adminAuth,
      asyncHandler(async (req, res) => {
        const { id } = req.params;
        let artifactId: string | undefined;
        try {
          const config = await appConfigStore.getConfig(id);
          artifactId = config.artifactId;
        } catch {
          // Config may already be archived; try to delete by id directly
        }
        await appConfigStore.deleteConfig(id);
        await appInstanceStore.clearAppInstance(id);
        await deletePublicArtifacts(artifactId);
        res.json({ status: "success", warning: "Program permanently deleted. This endpoint is for development only." });
      }),
    );
  }

  async function deletePublicArtifacts(artifactId?: string) {
    if (!artifactId) {
      return;
    }
    const { jsonPath, qrPath } = getPublicArtifactPaths(artifactId);
    await fs.unlink(jsonPath).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    });
    await fs.unlink(qrPath).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    });
  }

  return router;
}
