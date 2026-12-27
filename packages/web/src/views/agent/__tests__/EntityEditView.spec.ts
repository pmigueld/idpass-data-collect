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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createPinia, setActivePinia } from "pinia";
import { ref } from "vue";
import { createVuetify } from "vuetify";
import EntityEditView from "../EntityEditView.vue";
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

const submitForm = vi.fn();

vi.mock("@/api/apps", () => ({ getApp: vi.fn() }));
vi.mock("@/api/entities", () => ({ getEntity: vi.fn() }));
vi.mock("@/composables/useFormRenderer", () => ({
  useFormRenderer: () => ({ submitting: ref(false), submitError: ref(null), submitForm }),
}));
vi.mock("vue-router", () => ({
  useRoute: () => ({ params: { tenantId: "demo", guid: "entity-1" } }),
  useRouter: () => ({ push: vi.fn() }),
}));

const FormRenderer = { name: "FormRenderer", props: ["schema"], emits: ["submit"], template: "<div />" };

const makeForm = (version: string, field: string) => ({
  id: "visit",
  name: "visit",
  title: "Visit",
  version,
  formHash: "",
  entityType: "record" as const,
  formio: { components: [{ key: field }] },
});
const v1 = makeForm("1.0.0+aaaa1111", "oldField");
const v2 = makeForm("1.0.1+bbbb2222", "newField");

async function editEntity(options: {
  active: (typeof v1)[];
  history: (typeof v1)[];
  type: string;
  formVersion?: string;
}) {
  vi.mocked(getApp).mockResolvedValue({
    id: "demo",
    name: "Demo",
    entityForms: options.active,
    entityFormHistory: options.history,
  });
  vi.mocked(getEntity).mockResolvedValue({
    guid: "entity-1",
    id: "entity-1",
    entityName: "visit",
    type: options.type,
    formVersion: options.formVersion,
    data: {},
    lastUpdated: "2026-01-01T00:00:00.000Z",
  });
  const wrapper = mount(EntityEditView, {
    global: { plugins: [createVuetify(), i18n], stubs: { FormRenderer } },
  });
  await flushPromises();
  return wrapper;
}

describe("EntityEditView form versions", () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    submitForm.mockResolvedValue({ success: false });
  });

  it("edits with the version the entity was captured with until the user upgrades", async () => {
    const wrapper = await editEntity({ active: [v2], history: [v1], type: "record", formVersion: v1.version });
    const renderer = wrapper.getComponent(FormRenderer);
    expect(renderer.props("schema")).toEqual(v1.formio);

    renderer.vm.$emit("submit", { oldField: "x" });
    expect(submitForm).toHaveBeenLastCalledWith(
      expect.objectContaining({ formVersion: v1.version, formType: "update-record" }),
    );

    await wrapper.get(".v-alert button").trigger("click");
    expect(wrapper.getComponent(FormRenderer).props("schema")).toEqual(v2.formio);

    wrapper.getComponent(FormRenderer).vm.$emit("submit", { newField: "x" });
    expect(submitForm).toHaveBeenLastCalledWith(expect.objectContaining({ formVersion: v2.version }));
  });

  it.each([
    ["group", "update-group"],
    ["individual", "update-individual"],
    ["record", "update-record"],
  ])("keeps an entity of type %s editable after its form was removed", async (type, formType) => {
    const wrapper = await editEntity({ active: [], history: [v1, v2], type });
    const renderer = wrapper.getComponent(FormRenderer);
    expect(renderer.props("schema")).toEqual(v2.formio);

    renderer.vm.$emit("submit", {});
    expect(submitForm).toHaveBeenLastCalledWith(expect.objectContaining({ formVersion: v2.version, formType }));
  });
});
