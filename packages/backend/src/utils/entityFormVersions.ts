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

import { bumpFormVersion, computeFormHash } from "@idpass/data-collect-core";
import type { AppConfig, EntityForm, EntityFormHistoryEntry } from "../types";

/**
 * Longest form version a program config may publish. `/api/sync/push` accepts the same length, so
 * an event stamped with a published version can always be pushed.
 */
export const FORM_VERSION_MAX_LENGTH = 128;

type ProgramForms = Pick<AppConfig, "entityForms" | "entityFormHistory">;

/** A form version the server chose because the upload did not bring a usable one. */
export interface AssignedFormVersion {
  name: string;
  version: string;
  /** The version it replaces. Missing for a form that is new to the program. */
  previousVersion?: string;
}

/** The forms of a save were refused. The message says which form and why. */
export class FormVersionError extends Error {}
type VersionedForm = EntityForm & { version: string; formHash: string };

const keyOf = (form: { name: string; version: string }): string => JSON.stringify([form.name, form.version]);

/** Hashes are always derived from the definition. Forms saved before versioning count as 1.0.0. */
function withVersion<T extends EntityForm>(form: T): T & { version: string; formHash: string } {
  const formHash = computeFormHash(form);
  return { ...form, formHash, version: form.version?.trim() || bumpFormVersion(undefined, formHash) };
}

/**
 * The next version after `previous` for this definition. Version labels in an upload are arbitrary, so
 * one that already names another definition is skipped.
 */
function nextFreeVersion(
  name: string,
  previous: string | undefined,
  formHash: string,
  knownHashes: ReadonlyMap<string, string>,
): string {
  let version = bumpFormVersion(previous, formHash);
  for (;;) {
    const knownHash = knownHashes.get(keyOf({ name, version }));
    if (knownHash === undefined || knownHash === formHash) return version;
    const next = bumpFormVersion(version, formHash);
    if (next === version) {
      // Not semver, so there is no next one to try.
      throw new FormVersionError(
        `Form '${name}' needs a new version, but '${version}' already belongs to a different definition. Give the form a new version.`,
      );
    }
    version = next;
  }
}

/**
 * Merges the forms of an incoming program config into the stored ones so that a `(name, version)`
 * pair identifies exactly one definition, on every device and for good.
 *
 * - A changed form needs a new version. The version it replaces is archived.
 * - A form that is removed from the program is archived, so its entities keep a definition.
 * - Going back to an archived definition under its own version takes it out of the archive.
 * - What the server already stores wins. History sent by a client can only add unknown versions.
 *
 * @param stored The program as currently stored, or null when it is new.
 * @param incoming The program being saved. Omitted `entityForms` leave the stored forms as they are.
 * @param onMissingBump What to do with a changed form that does not bring a new version: `"reject"` it,
 *   for clients that manage versions, or `"assign"` the next version, for whole-program uploads such
 *   as seed files and imported configs, which usually carry none.
 * @throws {FormVersionError} When a form is rejected.
 */
export function reconcileEntityForms(
  stored: ProgramForms | null,
  incoming: ProgramForms,
  onMissingBump: "reject" | "assign",
): { forms: ProgramForms; assigned: AssignedFormVersion[] } {
  const current = (stored?.entityForms ?? []).map(withVersion);
  const archived = (stored?.entityFormHistory ?? []).map(withVersion);
  const storedKeys = new Set([...archived, ...current].map(keyOf));
  const imported = (incoming.entityFormHistory ?? [])
    .map(withVersion)
    .filter((entry) => !storedKeys.has(keyOf(entry)));

  const knownHashes = new Map([...imported, ...archived, ...current].map((form) => [keyOf(form), form.formHash]));
  const active: VersionedForm[] = [];
  const assigned: AssignedFormVersion[] = [];

  for (const form of incoming.entityForms ?? stored?.entityForms ?? []) {
    const formHash = computeFormHash(form);
    const claimed = form.version?.trim() || undefined;
    const sameName = current.filter((candidate) => candidate.name === form.name);
    const unchanged = sameName.find((candidate) => candidate.formHash === formHash);
    const previous = unchanged ?? sameName[0];

    let version = claimed ?? unchanged?.version;
    const knownHash = version && knownHashes.get(keyOf({ name: form.name, version }));
    const needsNewVersion = version ? knownHash !== undefined && knownHash !== formHash : previous !== undefined;
    if (needsNewVersion) {
      if (onMissingBump === "reject") {
        throw new FormVersionError(
          !version || version === previous?.version
            ? `Form '${form.name}' changed without bumping version`
            : `Form '${form.name}' version '${version}' already exists in history with a different definition`,
        );
      }
      version = undefined;
    }
    if (!version) {
      version = nextFreeVersion(form.name, previous?.version ?? claimed, formHash, knownHashes);
      assigned.push({ name: form.name, version, ...(previous && { previousVersion: previous.version }) });
    }

    if (version.length > FORM_VERSION_MAX_LENGTH) {
      throw new FormVersionError(
        `The next version of form '${form.name}' would be longer than ${FORM_VERSION_MAX_LENGTH} characters. Give the form a shorter version.`,
      );
    }

    knownHashes.set(keyOf({ name: form.name, version }), formHash);
    active.push({ ...form, formHash, version });
  }

  // Oldest first: readers fall back to the last entry of a form that is no longer active.
  const archivedAt = new Date().toISOString();
  const activeKeys = new Set(active.map(keyOf));
  const history = new Map<string, EntityFormHistoryEntry>();
  for (const entry of [...archived, ...imported, ...current.map((form) => ({ ...form, archivedAt }))]) {
    const key = keyOf(entry);
    if (!activeKeys.has(key) && !history.has(key)) {
      history.set(key, entry);
    }
  }

  return {
    forms: { entityForms: active, entityFormHistory: history.size > 0 ? [...history.values()] : undefined },
    assigned,
  };
}
