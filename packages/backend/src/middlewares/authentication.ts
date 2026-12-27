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

import { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import type { SyncScopeOverride } from "@idpass/data-collect-core";
import { AppInstanceStore, Role, UserStore } from "../types";
import { createLogger } from "../utils/logger";

const log = createLogger("authentication");

export interface DecodedPayload {
  id: string;
  email: string;
  role?: Role;
  tenantIds?: string[];
  // JWT now carries `syncScopeOverride` so scopeContext
  // middleware can narrow tenant scope without an extra DB round-trip.
  roleAssignments?: Array<{
    tenantId: string;
    role: string;
    areaId?: string;
    syncScopeOverride?: SyncScopeOverride;
  }>;
}

export interface AuthenticatedRequest extends Request {
  user: DecodedPayload;
}

/**
 * Extracts and verifies a Bearer JWT from the request's Authorization header.
 * Returns the raw token and decoded payload, or null if extraction/verification fails.
 */
export function extractBearerToken(req: Request): { token: string; decoded: DecodedPayload } | null {
  const authHeader = req.headers.authorization;
  if (!authHeader) return null;

  const [authType, token] = authHeader.split(" ");
  if (authType.toLowerCase() !== "bearer" || !token) return null;

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET!) as DecodedPayload & { type?: string };
    if (decoded.type === "refresh") {
      return null;
    }
    return { token, decoded };
  } catch {
    return null;
  }
}

export const authenticateJWT = async (req: Request, res: Response, next: NextFunction) => {
  const result = extractBearerToken(req);
  if (!result) {
    res.status(401).json({ error: "Invalid token" });
    return;
  }

  // Self-service scoped tokens must not be accepted on admin/sync/entity routes
  if ((result.decoded as DecodedPayload & { scope?: string }).scope === "self-service") {
    res.status(403).json({ error: "Forbidden: self-service tokens cannot access this endpoint" });
    return;
  }

  (req as AuthenticatedRequest).user = result.decoded;
  next();
};
export async function authenticateJWTBackend(token: string): Promise<DecodedPayload | null> {
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET!) as DecodedPayload & { type?: string };
    if (decoded.type === "refresh") {
      return null;
    }
    return decoded;
  } catch (error) {
    log.error({ err: error }, "JWT backend authentication failed");
    return null;
  }
}

export function createDynamicAuthMiddleware(appInstanceStore: AppInstanceStore) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authHeader = req.headers.authorization;
      let isValid = false;
      if (!authHeader) {
        res.status(401).json({ error: "Authorization header missing" });
        return;
      }

      const [authType, token] = authHeader.split(" ");
      if (authType.toLowerCase() === "bearer") {
        try {
          const decoded = jwt.verify(token, process.env.JWT_SECRET!) as DecodedPayload & { type?: string };
          if (decoded.type === "refresh") {
            res.status(401).json({ error: "Invalid token" });
            return;
          }
          (req as AuthenticatedRequest).user = decoded;
        } catch {
          res.status(401).json({ error: "Invalid token" });
          return;
        }
      }

      // get app instance from request
      const configId = req.body?.configId || req.query.configId || "default";
      
      const appInstance = await appInstanceStore.getAppInstance(configId as string);
      if (!appInstance) {
        res.status(400).json({ error: "App instance not found" });
        return;
      }
    
      isValid = await appInstance.edm.validateToken(authType, token);

      if (isValid) {
        // Basic auth succeeded; mark the request so downstream middleware
        // (validateTenantAccess) knows auth was handled upstream.
        // Also store the validated configId so tenant access is scoped.
        (req as AuthenticatedRequest & { basicAuthValidated?: boolean; basicAuthConfigId?: string }).basicAuthValidated = true;
        (req as AuthenticatedRequest & { basicAuthConfigId?: string }).basicAuthConfigId = configId as string;
      }

      if (!isValid) {
        const decoded = await authenticateJWTBackend(token);
        if (decoded && (decoded as DecodedPayload & { scope?: string }).scope !== "self-service") {
          isValid = true;
          (req as AuthenticatedRequest).user = decoded;
        }
      }
      if (!isValid) {
        res.status(401).json({ error: "Invalid token" });
        return;
      }

      next();
    } catch (error) {
      log.error({ err: error }, "Dynamic auth middleware failed");
      res.status(401).json({ error: "Invalid token" });
    }
  };
}

export function createAuthAdminMiddleware(userStore: UserStore) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = extractBearerToken(req);
      if (!result) {
        res.status(401).json({ error: "Invalid token" });
        return;
      }

      const user = await userStore.getUser(result.decoded.email);

      if (!user || user.role !== Role.ADMIN) {
        res.status(403).json({ error: "Forbidden: Admin access required" });
        return;
      }

      (req as AuthenticatedRequest).user = result.decoded;
      next();
    } catch (error) {
      log.error({ err: error }, "Admin auth middleware failed");
      res.status(401).json({ error: "Invalid token" });
    }
  };
}

type TenantAuthorizedRequest = Request & { authorizedConfigId?: string };

/**
 * Returns the configId that {@link validateTenantAccess} authorized for this request.
 *
 * Handlers behind the guard read the program from here rather than from the query
 * or body, so the program they open is the one that was checked.
 *
 * @throws {Error} When the route is not behind `validateTenantAccess`.
 */
export function getAuthorizedConfigId(req: Request): string {
  const { authorizedConfigId } = req as TenantAuthorizedRequest;
  if (!authorizedConfigId) {
    throw new Error("validateTenantAccess must run before the authorized configId is read");
  }
  return authorizedConfigId;
}

/**
 * Resolves the configId a request targets: query string, then body.
 * Returns null when a supplied value is not a string or the two sources disagree.
 * An omitted value means `"default"`.
 */
function resolveConfigId(req: Request): string | null {
  const supplied = [req.query.configId, (req.body as Record<string, unknown> | undefined)?.configId].filter(
    (value) => value !== undefined && value !== null && value !== "",
  );
  if (supplied.some((value) => typeof value !== "string") || new Set(supplied).size > 1) {
    return null;
  }
  return (supplied[0] as string | undefined) ?? "default";
}

/**
 * Guard for endpoints that address a program by configId.
 *
 * The program is resolved once. Query and body must name the same program when
 * both are present. Non-admin users must be a member of that program, and of
 * every tenantId the request names in its query, body or path.
 */
export function validateTenantAccess(req: Request, res: Response, next: NextFunction): void {
  const user = (req as AuthenticatedRequest).user;
  const extReq = req as AuthenticatedRequest & { basicAuthValidated?: boolean; basicAuthConfigId?: string };

  if (!user && !extReq.basicAuthValidated) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const configId = resolveConfigId(req);
  if (configId === null) {
    res.status(400).json({ error: "configId must be a single string value" });
    return;
  }

  if (!user) {
    if (extReq.basicAuthConfigId && configId !== extReq.basicAuthConfigId) {
      res.status(403).json({ error: "Forbidden: No access to this tenant" });
      return;
    }
    log.debug("validateTenantAccess: no JWT user, request authenticated via basic auth");
  } else if (user.role !== Role.ADMIN) {
    const memberships: unknown[] = user.tenantIds ?? [];
    const named = [
      configId,
      req.query.tenantId,
      (req.body as Record<string, unknown> | undefined)?.tenantId,
      req.params?.tenantId,
    ].filter((value) => value !== undefined && value !== null && value !== "");

    if (!named.every((value) => memberships.includes(value))) {
      res.status(403).json({ error: "Forbidden: No access to this tenant" });
      return;
    }
  }

  (req as TenantAuthorizedRequest).authorizedConfigId = configId;
  next();
}
