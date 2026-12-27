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

import { RetryableError } from "./MockRegistryClient.js";
import { isNewer } from "./timestamps.js";
import type { PaginatedResponse } from "./types.js";

/** Page size for list endpoints. */
const PAGE_SIZE = 100;

/** Safety cap that stops the loop on a server that never ends its list. */
const MAX_PAGES = 10_000;

export interface FeedQuery {
  updatedSince?: string;
  limit: number;
  offset: number;
}

/**
 * Read every record modified after `since`, oldest change first.
 *
 * A record that changes while the feed is read moves to the end of the list and
 * shifts the ones behind it, so a plain offset would step over a record. The
 * next page therefore starts after the last fully read modification time. Only a
 * page whose records all share one time continues by offset.
 */
export async function* readFeed<T extends { uuid: string; updated_at?: string }>(
  list: (query: FeedQuery) => Promise<PaginatedResponse<T>>,
  since: string | undefined,
): AsyncGenerator<T> {
  const seen = new Set<string>();
  let updatedSince = since;
  let offset = 0;

  for (let page = 0; page < MAX_PAGES; page++) {
    const response = await list({ updatedSince, limit: PAGE_SIZE, offset });
    if (!Array.isArray(response?.items)) {
      throw new RetryableError("Malformed list response from the registry");
    }

    for (const item of response.items) {
      const key = `${item?.uuid}|${item?.updated_at}`;
      if (seen.has(key)) continue;
      seen.add(key);
      yield item;
    }

    if (response.items.length === 0 || response.next_offset === null || response.next_offset === undefined) {
      return;
    }

    const last = response.items[response.items.length - 1]?.updated_at;
    let settled: string | undefined;
    for (const item of response.items) {
      if (isNewer(last, item?.updated_at) && isNewer(item?.updated_at, settled)) settled = item.updated_at;
    }
    if (settled) {
      updatedSince = settled;
      offset = 0;
    } else {
      offset = response.next_offset;
    }
  }

  throw new RetryableError(`Registry list did not end after ${MAX_PAGES} pages`);
}
