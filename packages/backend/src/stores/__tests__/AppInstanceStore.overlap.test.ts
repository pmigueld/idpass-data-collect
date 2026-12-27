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

import { Pool } from "pg";
import { AppConfigStoreImpl } from "../AppConfigStore";
import { AppInstanceStoreImpl } from "../AppInstanceStore";
import { initializeDatabase } from "../../db/initialize";
import { AppConfig, AppInstance } from "../../types";
import { describeIfPostgres, ensureDatabaseExists, getConnectionString } from "../../__tests__/helpers/testDb";

const connectionString = getConnectionString("app_instance_overlap");
/** Marks the connections of the store under test, so the database can count them. */
const APPLICATION_NAME = "instance-store";

const makeConfig = (id: string, version = "1.0.0"): AppConfig => ({ id, name: id, version, entityForms: [] });

describeIfPostgres("AppInstanceStore with overlapping changes", () => {
  let configs: AppConfigStoreImpl;
  let store: AppInstanceStoreImpl;
  let admin: Pool;
  let end: jest.SpyInstance;

  /** Connections closed by the client can take a moment to leave the server's list. */
  const expectOpenConnections = async (expected: number) => {
    let open = -1;
    for (let attempt = 0; attempt < 50 && open !== expected; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 20));
      const { rows } = await admin.query("SELECT count(*)::int AS open FROM pg_stat_activity WHERE application_name = $1", [
        APPLICATION_NAME,
      ]);
      open = rows[0].open;
    }
    expect(open).toBe(expected);
  };

  const expectEachPoolClosedOnce = () => {
    const closed = end.mock.contexts;
    expect(new Set(closed).size).toBe(closed.length);
  };

  const running = async (id: string) => (await store.getAppInstance(id))!;

  /** Holds back the next read of this program's config until the returned function is called. */
  const holdNextRead = (id: string) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let started = () => {};
    const reading = new Promise<void>((resolve) => (started = resolve));
    const getConfig = configs.getConfig.bind(configs);
    let pending = true;
    jest.spyOn(configs, "getConfig").mockImplementation(async (configId) => {
      if (configId === id && pending) {
        pending = false;
        started();
        await held;
      }
      return getConfig(configId);
    });
    return { reading, release };
  };

  beforeAll(async () => {
    await ensureDatabaseExists(connectionString);
    await initializeDatabase(connectionString);
    configs = new AppConfigStoreImpl(connectionString);
    await configs.initialize();
    admin = new Pool({ connectionString });
  });

  beforeEach(async () => {
    await configs.clearStore();
    await configs.saveConfig(makeConfig("a"));
    await configs.saveConfig(makeConfig("b"));
    const url = new URL(connectionString);
    url.searchParams.set("application_name", APPLICATION_NAME);
    store = new AppInstanceStoreImpl(configs, url.toString());
    end = jest.spyOn(Pool.prototype, "end");
    await store.initialize();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await store.closeConnection();
  });

  afterAll(async () => {
    await admin?.end();
    await configs?.closeConnection();
  });

  it("runs overlapping updates in turn and ends on the last saved config", async () => {
    await configs.saveConfig(makeConfig("a", "1.0.1"));
    const first = store.updateAppInstance("a");
    await configs.saveConfig(makeConfig("a", "1.0.2"));
    await Promise.all([first, store.updateAppInstance("a"), store.updateAppInstance("a")]);

    const instance = await running("a");
    expect(instance.config.version).toBe("1.0.2");
    await expect(instance.edm.getAllEntities()).resolves.toEqual([]);
    await expect(instance.conflictStore.getConflictCount("a")).resolves.toBe(0);
    expectEachPoolClosedOnce();
  });

  it("does not make other programs wait", async () => {
    const { reading, release } = holdNextRead("a");
    const slow = store.updateAppInstance("a");
    await reading;
    const before = await running("b");

    await store.updateAppInstance("b");

    expect(await running("b")).not.toBe(before);
    release();
    await slow;
  });

  it("serves from the running instance until its replacement is ready", async () => {
    const { reading, release } = holdNextRead("a");
    const update = store.updateAppInstance("a");
    await reading;

    await expect((await running("a")).edm.getAllEntities()).resolves.toEqual([]);
    release();
    await update;
  });

  it.each(["reading the config", "opening the stores"])("keeps the running instance when %s fails", async (step) => {
    const before = await running("a");
    if (step === "reading the config") {
      jest.spyOn(configs, "getConfig").mockRejectedValueOnce(new Error("no database"));
    } else {
      const connect = Pool.prototype.connect as (this: Pool, ...args: unknown[]) => unknown;
      let pending = true;
      jest.spyOn(Pool.prototype, "connect").mockImplementation(function (this: Pool, ...args: unknown[]) {
        if (pending && args.length === 0 && this.options.connectionString?.includes(APPLICATION_NAME)) {
          pending = false;
          return Promise.reject(new Error("no database"));
        }
        return connect.apply(this, args);
      } as never);
    }

    await expect(store.updateAppInstance("a")).rejects.toThrow("no database");

    expect(await running("a")).toBe(before);
    await expect(before.edm.getAllEntities()).resolves.toEqual([]);

    await store.updateAppInstance("a");
    expect(await running("a")).not.toBe(before);
    await store.closeConnection();
    await expectOpenConnections(0);
    expectEachPoolClosedOnce();
  });

  it("reports a failed close to its own caller and still accepts the next update", async () => {
    const before = await running("a");
    jest.spyOn(before.edm, "closeConnection").mockRejectedValueOnce(new Error("cannot close"));

    const [failed, next] = await Promise.allSettled([store.updateAppInstance("a"), store.updateAppInstance("a")]);

    expect(failed).toMatchObject({ status: "rejected", reason: new Error("cannot close") });
    expect(next.status).toBe("fulfilled");
    await expect((await running("a")).edm.getAllEntities()).resolves.toEqual([]);
    await before.edm.closeConnection();
  });

  it("closes the instance that a new upload replaces", async () => {
    await Promise.all([store.createAppInstance("a"), store.updateAppInstance("a"), store.createAppInstance("a")]);
    await store.loadEntityData("a");

    await store.closeConnection();
    await expectOpenConnections(0);
    expectEachPoolClosedOnce();
  });

  it("closes a purged program once, also when an update overlaps", async () => {
    await Promise.all([store.updateAppInstance("a"), store.clearAppInstance("a"), store.updateAppInstance("a")]);

    expect(await store.getAppInstance("a")).toBeNull();
    await store.closeConnection();
    await expectOpenConnections(0);
    expectEachPoolClosedOnce();
  });

  it("finishes a running update on shutdown, refuses later ones and leaves nothing open", async () => {
    const { reading, release } = holdNextRead("a");
    const update = store.updateAppInstance("a");
    await reading;

    const shutdown = store.closeConnection();
    const late = store.updateAppInstance("a");
    release();

    await expect(late).rejects.toThrow("closed");
    await update;
    await shutdown;
    await expectOpenConnections(0);
    expectEachPoolClosedOnce();
  });

  describe("while the replaced instance runs an external sync", () => {
    let replaced: AppInstance;
    let endSync: () => void;

    beforeEach(async () => {
      replaced = await running("a");
      let syncing = true;
      const sync = new Promise<void>((resolve) => {
        endSync = () => {
          syncing = false;
          resolve();
        };
      });
      jest.spyOn(replaced.edm, "isExternalSyncing").mockImplementation(() => syncing);
      jest.spyOn(replaced.edm, "waitForExternalSync").mockReturnValue(sync);
      await store.updateAppInstance("a");
    });

    it("serves from the new instance and closes the old one when the sync ends", async () => {
      expect(await running("a")).not.toBe(replaced);
      await store.updateAppInstance("a");
      await expect(replaced.edm.getAllEntities()).resolves.toEqual([]);
      const closed = jest.spyOn(replaced.edm, "closeConnection");
      expect(closed).not.toHaveBeenCalled();

      endSync();
      await new Promise((resolve) => setImmediate(resolve));

      expect(closed).toHaveBeenCalledTimes(1);
      await expect(replaced.edm.getAllEntities()).rejects.toThrow();
    });

    it("shuts down without waiting for the sync and leaves nothing open", async () => {
      await store.closeConnection();
      await expectOpenConnections(0);
      endSync();
      await new Promise((resolve) => setImmediate(resolve));
      expectEachPoolClosedOnce();
    });

    it("closes the old instance when the program is purged", async () => {
      await store.clearAppInstance("a");
      await expect(replaced.edm.getAllEntities()).rejects.toThrow();
      endSync();
      await new Promise((resolve) => setImmediate(resolve));
      expectEachPoolClosedOnce();
    });
  });
});
