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

import type { Identifier, IdentityDocument, Membership } from "./types.js";

/** Deep equality for JSON values. A missing value equals `null`. */
export function sameJson(a: unknown, b: unknown): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const l = left as Record<string, unknown>;
  const r = right as Record<string, unknown>;
  return [...new Set([...Object.keys(l), ...Object.keys(r)])].every((key) => sameJson(l[key], r[key]));
}

/** Whether every field that `expected` defines has the same value in `actual`. */
export function includesFields(actual: object, expected: object): boolean {
  const values = actual as Record<string, unknown>;
  return Object.entries(expected).every(([key, value]) => value === undefined || sameJson(values[key], value));
}

export function sameIdentifier(a: Identifier | undefined, b: Identifier | undefined): boolean {
  return (
    !!a &&
    !!b &&
    a.identifier_scheme_id === b.identifier_scheme_id &&
    a.identifier_type === b.identifier_type &&
    a.identifier_value === b.identifier_value
  );
}

/** Whether the registry's `actual` document already says everything `expected` does. */
export function coversDocument(actual: IdentityDocument, expected: IdentityDocument): boolean {
  const { identifier, ...lifecycle } = expected;
  return sameIdentifier(actual.identifier, identifier) && includesFields(actual, lifecycle);
}

export function isActive(membership: Membership): boolean {
  return !(membership.ended_at ?? membership.end_date);
}
