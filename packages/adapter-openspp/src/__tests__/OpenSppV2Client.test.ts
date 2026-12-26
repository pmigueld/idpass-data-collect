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

import type { AxiosInstance } from "axios";
import MockAdapter from "axios-mock-adapter";
import { OpenSppV2Client, BadRequestError } from "../v2/OpenSppV2Client";

const TOKEN_RESPONSE = {
  access_token: "test-access-token",
  token_type: "Bearer",
  expires_in: 3600,
};

function buildClient(): { client: OpenSppV2Client; mock: MockAdapter } {
  const client = new OpenSppV2Client({
    baseUrl: "http://openspp.example.com",
    clientId: "client-id",
    clientSecret: "client-secret",
    includeStudioExtensions: false,
  });
  const httpClient = (client as unknown as { httpClient: AxiosInstance }).httpClient;
  const mock = new MockAdapter(httpClient);
  mock.onPost("/api/v2/spp/oauth/token").reply(200, TOKEN_RESPONSE);
  return { client, mock };
}

describe("OpenSppV2Client — error handling", () => {
  it("throws BadRequestError with status 400 and extracted detail on HTTP 400", async () => {
    const { client, mock } = buildClient();
    const detail = "Partner 42 has no valid external identifiers";
    mock.onGet("/api/v2/spp/Individual").reply(400, { detail });

    try {
      await client.searchIndividuals({ _count: "100", _offset: "0" });
      fail("Expected BadRequestError to be thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestError);
      const badReq = err as BadRequestError;
      expect(badReq.status).toBe(400);
      expect(badReq.detail).toBe(detail);
      expect(badReq.message).toContain(detail);
    }
  });
});
