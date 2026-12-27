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

export { MockRegistrySyncAdapter } from "./MockRegistrySyncAdapter.js";
export {
  MockRegistryClient,
  AuthError,
  ConflictError,
  NonRetryableError,
  NotFoundError,
  PreconditionFailedError,
  RetryableError,
} from "./MockRegistryClient.js";
export {
  mockConfigSchema,
  DEFAULT_CLIENT_ID,
  DEFAULT_DC_IDENTIFIER_TYPE,
  DEFAULT_IDENTIFIER_SCHEME,
  DEFAULT_IDENTIFIER_TYPE,
  type MockConfig,
} from "./config.js";
export type {
  Enrollment,
  EnrollmentCreate,
  EnrollmentUpdate,
  Group,
  GroupCreate,
  GroupUpdate,
  Identifier,
  IdentityDocument,
  JsonLdMetadata,
  Membership,
  MockRegistryClientConfig,
  OAuth2TokenResponse,
  PaginatedResponse,
  Person,
  PersonCreate,
  PersonUpdate,
  Program,
} from "./types.js";
