"use strict";

const test = require("node:test");
const assert = require("node:assert");
const { TibberClient, TibberError, API_URL } = require("../src/tibber");

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: () => null,
      getSetCookie: () => [],
    },
    json: async () => body,
  };
}

function fakeFetch(handler) {
  return async (url, options) => handler(String(url), options);
}

test("getHomes sends the token and maps homes", async () => {
  const calls = [];
  const client = new TibberClient("token-123", {
    fetchImpl: fakeFetch(async (url, options) => {
      calls.push({ url, options });
      return jsonResponse({
        data: {
          viewer: {
            homes: [{ id: "home-1", appNickname: "Home", timeZone: "Europe/Rome" }],
          },
        },
      });
    }),
  });

  const homes = await client.getHomes();
  assert.deepStrictEqual(homes, [{ id: "home-1", name: "Home", timeZone: "Europe/Rome" }]);
  assert.strictEqual(calls[0].url, API_URL);
  assert.strictEqual(calls[0].options.headers.Authorization, "Bearer token-123");
});

test("getConsumption uses a whitelisted resolution and parses nodes", async () => {
  let body;
  const client = new TibberClient("token", {
    fetchImpl: fakeFetch(async (_url, options) => {
      body = JSON.parse(options.body);
      return jsonResponse({
        data: {
          viewer: {
            home: {
              consumption: {
                nodes: [
                  {
                    from: "2026-12-30T00:00:00+01:00",
                    to: "2026-12-31T00:00:00+01:00",
                    consumption: "42.5",
                    cost: "30.1",
                    currency: "EUR",
                  },
                ],
              },
            },
          },
        },
      });
    }),
  });

  const nodes = await client.getConsumption("home-1", "DAILY", 7);
  assert.match(body.query, /consumption\(resolution: DAILY/);
  assert.deepStrictEqual(body.variables, { homeId: "home-1", last: 7 });
  assert.strictEqual(nodes[0].consumption, 42.5);
  assert.strictEqual(nodes[0].currency, "EUR");
});

test("unsupported resolution is a permanent client error", async () => {
  const client = new TibberClient("token", { fetchImpl: fakeFetch(async () => jsonResponse({})) });
  await assert.rejects(
    () => client.getConsumption("h", "SECONDS", 1),
    (err) => err instanceof TibberError && err.permanent,
  );
});

test("HTTP 401 is permanent", async () => {
  const client = new TibberClient("bad", {
    fetchImpl: fakeFetch(async () => jsonResponse({ error: "unauthorized" }, 401)),
  });
  await assert.rejects(
    () => client.getHomes(),
    (err) => err instanceof TibberError && err.permanent,
  );
});

test("GraphQL authentication errors are permanent", async () => {
  const client = new TibberClient("bad", {
    fetchImpl: fakeFetch(async () =>
      jsonResponse({ errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }] }),
    ),
  });
  await assert.rejects(
    () => client.getHomes(),
    (err) => err instanceof TibberError && err.permanent,
  );
});
