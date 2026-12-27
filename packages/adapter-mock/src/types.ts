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

/**
 * Type definitions for the Mock Registry Server REST API.
 *
 * Response shapes are PublicSchema-aligned JSON (with optional JSON-LD metadata).
 */

/**
 * Optional JSON-LD metadata emitted when requesting `application/ld+json`.
 */
export interface JsonLdMetadata {
  "@context"?: string | Record<string, unknown>;
  "@type"?: string;
  "@id"?: string;
}

/**
 * OAuth2 token response from `POST /oauth/token`.
 */
export interface OAuth2TokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  scope?: string;
}

/**
 * Identifier (PublicSchema `Identifier`).
 * Unique per `(identifier_scheme_id, identifier_type, identifier_value)`.
 */
export interface Identifier extends JsonLdMetadata {
  identifier_type: string;
  identifier_value: string;
  identifier_scheme_id: string;
  identifier_scheme_name?: string | null;
}

/**
 * Identity document (PublicSchema `IdentityDocument`) attached to a person.
 */
export interface IdentityDocument extends JsonLdMetadata {
  document_type: string;
  issuing_authority?: string | null;
  issuing_jurisdiction?: string | null;
  issue_date?: string | null;
  expiry_date?: string | null;
  identifier?: Identifier;
}

/**
 * Membership record relating a Person to a Group.
 */
export interface Membership extends JsonLdMetadata {
  group_uuid?: string;
  person_uuid?: string;
  role?: string | null;
  joined_at?: string;
  ended_at?: string | null;
  start_date?: string;
  end_date?: string | null;
}

/**
 * Person resource from the mock registry.
 */
export interface Person extends JsonLdMetadata {
  uuid: string;
  name?: string | null;
  given_name?: string | null;
  family_name?: string | null;
  preferred_name?: string | null;
  given_name_at_birth?: string | null;
  family_name_at_birth?: string | null;
  date_of_birth?: string | null;
  gender?: string | null;
  nationality?: string | null;
  marital_status?: string | null;
  contact_phone?: string | null;
  contact_email?: string | null;
  address?: Record<string, unknown> | string | null;
  created_at: string;
  updated_at: string;
  identifiers?: Identifier[];
  identity_documents?: IdentityDocument[];
  memberships?: Membership[];
}

/**
 * Group / Household resource from the mock registry.
 */
export interface Group extends JsonLdMetadata {
  uuid: string;
  name: string;
  group_type?: string;
  formation_date?: string | null;
  address?: Record<string, unknown> | string | null;
  member_count?: number;
  created_at: string;
  updated_at: string;
  identifiers?: Identifier[];
  memberships?: Membership[];
}

/**
 * Program resource from the mock registry.
 */
export interface Program extends JsonLdMetadata {
  uuid: string;
  name: string;
  program_uri?: string | null;
  description?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Enrollment resource from the mock registry.
 */
export interface Enrollment extends JsonLdMetadata {
  uuid: string;
  beneficiary_uuid: string;
  beneficiary_type: "person" | "group";
  program_uuid?: string | null;
  program_uri?: string | null;
  enrollment_status: string;
  enrollment_date?: string | null;
  exit_date?: string | null;
  exit_reason?: string | null;
  created_at: string;
  updated_at: string;
  identifiers?: Identifier[];
}

/**
 * Paginated list response envelope.
 */
export interface PaginatedResponse<T> extends JsonLdMetadata {
  items: T[];
  total: number;
  limit: number;
  offset: number;
  next_offset: number | null;
}

/**
 * Payload shape for `POST /v1/persons` create requests.
 */
export interface PersonCreate {
  given_name?: string | null;
  family_name?: string | null;
  preferred_name?: string | null;
  given_name_at_birth?: string | null;
  family_name_at_birth?: string | null;
  date_of_birth?: string | null;
  gender?: string | null;
  nationality?: string | null;
  marital_status?: string | null;
  contact_phone?: string | null;
  contact_email?: string | null;
  address?: Record<string, unknown> | string | null;
  identifiers?: Identifier[];
}

/**
 * Payload shape for `PATCH /v1/persons/{uuid}` update requests.
 */
export type PersonUpdate = Partial<Omit<PersonCreate, "identifiers">>;

/**
 * Payload shape for `POST /v1/groups` create requests.
 */
export interface GroupCreate {
  name: string;
  group_type?: string;
  formation_date?: string | null;
  address?: Record<string, unknown> | string | null;
  identifiers?: Identifier[];
}

/**
 * Payload shape for `PATCH /v1/groups/{uuid}` update requests.
 */
export type GroupUpdate = Partial<Omit<GroupCreate, "identifiers">>;

/**
 * Payload shape for `POST /v1/enrollments` create requests.
 */
export interface EnrollmentCreate {
  beneficiary_uuid: string;
  beneficiary_type: "person" | "group";
  program_uuid?: string | null;
  program_uri?: string | null;
  enrollment_status?: string;
  enrollment_date?: string | null;
  exit_date?: string | null;
  exit_reason?: string | null;
  identifiers?: Identifier[];
}

/**
 * Payload shape for `PATCH /v1/enrollments/{uuid}` update requests.
 */
export interface EnrollmentUpdate {
  program_uuid?: string | null;
  program_uri?: string | null;
  enrollment_status?: string;
  enrollment_date?: string | null;
  exit_date?: string | null;
  exit_reason?: string | null;
}

/**
 * Configuration for the MockRegistryClient.
 */
export interface MockRegistryClientConfig {
  /** Base URL of the mock registry server (no trailing slash). */
  baseUrl: string;
  /** OAuth2 client ID. */
  clientId: string;
  /** OAuth2 client secret. */
  clientSecret: string;
  /** HTTP request timeout in milliseconds (default: 30000). */
  timeout?: number;
  /** Request `Accept: application/ld+json` for JSON-LD responses. */
  useJsonLd?: boolean;
}
