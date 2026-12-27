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
import { ConflictError, MockRegistryClient, NotFoundError, PreconditionFailedError } from "../../MockRegistryClient.js";
import type {
  Enrollment,
  EnrollmentCreate,
  Group,
  GroupCreate,
  Identifier,
  IdentityDocument,
  PaginatedResponse,
  Person,
  PersonCreate,
} from "../../types.js";

type Stored = { uuid: string; updated_at: string };
type Query = { updatedSince?: string; limit?: number; offset?: number };

export const SCHEME = "urn:mock:vocab:id-type";

/**
 * Registry with the rules of `examples/mock-server`: lists ordered by
 * modification time, `updated_since` as an exclusive bound, `If-Match` on PATCH,
 * and child writes that move the parent's modification time.
 *
 * `install()` puts it behind the real client class.
 */
export class FakeRegistry {
  readonly persons = new Map<string, Person>();
  readonly groups = new Map<string, Group>();
  readonly enrollments = new Map<string, Enrollment>();
  /** Mutating calls in order, as `method:uuid`. */
  readonly writes: string[] = [];
  private sequence = 0;
  private time: number;

  constructor(startTime = "2025-01-01T10:00:00.000Z") {
    this.time = Date.parse(startTime);
  }

  setTime(iso: string): void {
    this.time = Date.parse(iso);
  }

  /** Next modification time. Every write gets a later one. */
  tick(): string {
    this.time += 1000;
    return new Date(this.time).toISOString();
  }

  addPerson(fields: Partial<Person> = {}): Person {
    const now = fields.updated_at ?? this.tick();
    const person: Person = {
      uuid: `person-${++this.sequence}`,
      given_name: "Ada",
      family_name: "Lovelace",
      created_at: now,
      updated_at: now,
      identifiers: [],
      identity_documents: [],
      ...fields,
    };
    this.persons.set(person.uuid, person);
    return person;
  }

  addGroup(fields: Partial<Group> = {}): Group {
    const now = fields.updated_at ?? this.tick();
    const group: Group = {
      uuid: `group-${++this.sequence}`,
      name: "Lovelace household",
      group_type: "household",
      created_at: now,
      updated_at: now,
      identifiers: [],
      memberships: [],
      ...fields,
    };
    this.groups.set(group.uuid, group);
    return group;
  }

  addEnrollment(fields: Partial<Enrollment> & Pick<Enrollment, "beneficiary_uuid" | "beneficiary_type">): Enrollment {
    const now = fields.updated_at ?? this.tick();
    const enrollment: Enrollment = {
      uuid: `enrollment-${++this.sequence}`,
      enrollment_status: "active",
      created_at: now,
      updated_at: now,
      identifiers: [],
      ...fields,
    };
    this.enrollments.set(enrollment.uuid, enrollment);
    return enrollment;
  }

  /** Change a record the way another registry user would. */
  edit<T extends Stored>(record: T, changes: Partial<T>): T {
    return Object.assign(record, { updated_at: this.tick() }, changes);
  }

  member(personUuid: string): { person_uuid: string; joined_at: string; ended_at: null } {
    return { person_uuid: personUuid, joined_at: "2025-01-01T00:00:00.000Z", ended_at: null };
  }

  private list<T extends Stored>(records: Map<string, T>, { updatedSince, limit = 100, offset = 0 }: Query) {
    const matching = [...records.values()]
      .filter((record) => !updatedSince || record.updated_at > updatedSince)
      .sort((a, b) => (a.updated_at + a.uuid < b.updated_at + b.uuid ? -1 : 1));
    const page: PaginatedResponse<T> = {
      items: structuredClone(matching.slice(offset, offset + limit)),
      total: matching.length,
      limit,
      offset,
      next_offset: offset + limit < matching.length ? offset + limit : null,
    };
    return page;
  }

  private find<T extends Stored>(records: Map<string, T>, uuid: string): T {
    const record = records.get(uuid);
    if (!record) throw new NotFoundError(`${uuid} not found`);
    return record;
  }

  private patch<T extends Stored>(records: Map<string, T>, uuid: string, changes: object, ifMatch: string): T {
    const record = this.find(records, uuid);
    if (record.updated_at !== ifMatch) throw new PreconditionFailedError("stale");
    this.writes.push(`patch:${uuid}`);
    return structuredClone(this.edit(record, changes as Partial<T>));
  }

  private ownerOf(identifier: Identifier): Stored | undefined {
    const matches = (id: Identifier) =>
      id.identifier_type === identifier.identifier_type && id.identifier_value === identifier.identifier_value;
    return [...this.persons.values(), ...this.groups.values(), ...this.enrollments.values()].find((record) =>
      record.identifiers?.some(matches),
    );
  }

  private refuseTaken(identifiers: Identifier[] = []): void {
    if (identifiers.some((id) => this.ownerOf(id))) throw new ConflictError("identifier is taken", 409);
  }

  install(): this {
    const client = MockRegistryClient.prototype;
    jest.spyOn(client, "listPersons").mockImplementation(async (query = {}) => this.list(this.persons, query));
    jest.spyOn(client, "listGroups").mockImplementation(async (query = {}) => this.list(this.groups, query));
    jest.spyOn(client, "listEnrollments").mockImplementation(async (query = {}) => this.list(this.enrollments, query));
    jest.spyOn(client, "getPerson").mockImplementation(async (uuid) => structuredClone(this.find(this.persons, uuid)));
    jest.spyOn(client, "getGroup").mockImplementation(async (uuid) => structuredClone(this.find(this.groups, uuid)));
    jest
      .spyOn(client, "getEnrollment")
      .mockImplementation(async (uuid) => structuredClone(this.find(this.enrollments, uuid)));

    jest.spyOn(client, "createPerson").mockImplementation(async (data: PersonCreate) => {
      this.refuseTaken(data.identifiers);
      const person = this.addPerson(data);
      this.writes.push(`create:${person.uuid}`);
      return structuredClone(person);
    });
    jest.spyOn(client, "createGroup").mockImplementation(async (data: GroupCreate) => {
      this.refuseTaken(data.identifiers);
      const group = this.addGroup(data);
      this.writes.push(`create:${group.uuid}`);
      return structuredClone(group);
    });
    jest.spyOn(client, "createEnrollment").mockImplementation(async (data: EnrollmentCreate) => {
      this.refuseTaken(data.identifiers);
      const enrollment = this.addEnrollment(data);
      this.writes.push(`create:${enrollment.uuid}`);
      return structuredClone(enrollment);
    });

    jest
      .spyOn(client, "updatePerson")
      .mockImplementation(async (uuid, data, ifMatch) => this.patch(this.persons, uuid, data, ifMatch));
    jest
      .spyOn(client, "updateGroup")
      .mockImplementation(async (uuid, data, ifMatch) => this.patch(this.groups, uuid, data, ifMatch));
    jest
      .spyOn(client, "updateEnrollment")
      .mockImplementation(async (uuid, data, ifMatch) => this.patch(this.enrollments, uuid, data, ifMatch));

    jest.spyOn(client, "addIdentifier").mockImplementation(async (uuid, identifier) => {
      const person = this.find(this.persons, uuid);
      this.refuseTaken([identifier]);
      this.writes.push(`identifier:${uuid}`);
      this.edit(person, { identifiers: [...(person.identifiers ?? []), identifier] });
      return identifier;
    });
    jest.spyOn(client, "addIdentityDocument").mockImplementation(async (uuid, document: IdentityDocument) => {
      const person = this.find(this.persons, uuid);
      const owner = document.identifier && this.ownerOf(document.identifier);
      if (owner && owner !== person) throw new ConflictError("identifier is taken", 409);
      this.writes.push(`document:${uuid}`);
      this.edit(person, {
        identifiers: [...(person.identifiers ?? []), ...(document.identifier && !owner ? [document.identifier] : [])],
        identity_documents: [...(person.identity_documents ?? []), structuredClone(document)],
      });
      return document;
    });
    jest.spyOn(client, "addMember").mockImplementation(async (uuid, personUuid, role) => {
      const group = this.find(this.groups, uuid);
      this.find(this.persons, personUuid);
      if (group.memberships?.some((m) => m.person_uuid === personUuid)) throw new ConflictError("is a member", 409);
      this.writes.push(`member:${uuid}:${personUuid}`);
      return structuredClone(
        this.edit(group, { memberships: [...(group.memberships ?? []), { ...this.member(personUuid), role }] }),
      );
    });
    jest.spyOn(client, "removeMember").mockImplementation(async (uuid, personUuid) => {
      const group = this.find(this.groups, uuid);
      this.writes.push(`remove:${uuid}:${personUuid}`);
      this.edit(group, { memberships: (group.memberships ?? []).filter((m) => m.person_uuid !== personUuid) });
    });
    return this;
  }
}
