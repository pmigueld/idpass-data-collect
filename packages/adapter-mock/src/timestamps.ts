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

const ZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** ISO timestamp with an explicit zone. The registry works in UTC, so a missing zone means UTC. */
export function withUtcZone(timestamp: string): string {
  return timestamp.includes("T") && !ZONE.test(timestamp) ? `${timestamp}Z` : timestamp;
}

/** Sortable UTC form that keeps the registry's microseconds, which `Date` would drop. */
function sortKey(timestamp: string): string {
  const time = Date.parse(withUtcZone(timestamp));
  if (Number.isNaN(time)) return timestamp;
  const fraction = /\.(\d+)/.exec(timestamp)?.[1] ?? "";
  return new Date(time).toISOString().slice(0, 23) + fraction.slice(3, 6).padEnd(3, "0");
}

/** Whether `timestamp` is later than `reference`. Anything is later than no reference. */
export function isNewer(timestamp: string | undefined, reference: string | undefined): boolean {
  if (!timestamp) return false;
  return !reference || sortKey(timestamp) > sortKey(reference);
}
