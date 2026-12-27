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

import { beforeEach, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { createVuetify } from "vuetify";
import EntityDetailView from "../EntityDetailView.vue";
import { getApp } from "@/api/apps";
import { getEntity } from "@/api/entities";
import { i18n } from "@/i18n";

// Vuetify needs it and jsdom has none.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

vi.mock("@/api/apps", () => ({ getApp: vi.fn() }));
vi.mock("@/api/entities", () => ({
  getEntity: vi.fn(),
  getEntityEvents: vi.fn(async () => []),
  getEntityMembers: vi.fn(async () => []),
}));
vi.mock("vue-router", () => ({
  useRoute: () => ({ params: { tenantId: "demo", guid: "entity-1" } }),
  useRouter: () => ({ push: vi.fn() }),
}));

const V1 = "1.0.0+aaaa1111";
const V2 = "1.0.1+bbbb2222";

const badgeFor = async (saved: string, active: string) => {
  vi.mocked(getApp).mockResolvedValue({
    id: "demo",
    name: "Demo",
    entityForms: [
      { id: "visit", name: "visit", title: "Visit", version: active, entityType: "record", formio: { components: [] } },
    ],
  } as Awaited<ReturnType<typeof getApp>>);
  vi.mocked(getEntity).mockResolvedValue({
    guid: "entity-1",
    id: "entity-1",
    entityName: "visit",
    type: "record",
    formVersion: saved,
    data: {},
    lastUpdated: "2026-01-01T00:00:00.000Z",
  });
  const wrapper = mount(EntityDetailView, { global: { plugins: [createVuetify(), i18n] } });
  await flushPromises();
  return wrapper.find('[data-testid="different-form-version-badge"]');
};

beforeEach(() => setActivePinia(createPinia()));

it.each([
  ["older", V1, V2],
  ["newer", V2, V1],
])("says that the form version differs when the entity's is %s", async (_label, saved, active) => {
  expect((await badgeFor(saved, active)).text()).toBe(`Different form version: v${saved}`);
});

it("shows no badge for the active form version", async () => {
  expect((await badgeFor(V2, V2)).exists()).toBe(false);
});
