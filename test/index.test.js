"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.DOIMUS_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-tibber-test-"));

const plugin = require("../src/index");
const { TibberError } = require("../src/tibber");

function makeApi() {
  return {
    devices: [],
    updates: [],
    logs: [],
    log(level, message) {
      this.logs.push({ level, message });
    },
    getConfig() {
      return {};
    },
    onAction() {},
    registerDevice(device) {
      this.devices.push(device);
    },
    updateDeviceState(id, state) {
      this.updates.push({ id, state });
    },
  };
}

function monthKey() {
  return new Date().toISOString().slice(0, 7);
}

function makeClient(overrides = {}) {
  const month = monthKey();
  return {
    setLogger() {},
    async getHomes() {
      return overrides.homes || [{ id: "home-1", name: "Home", timeZone: "UTC" }];
    },
    async getConsumption(_homeId, resolution) {
      if (resolution === "DAILY") {
        return overrides.daily || [
          { from: `${month}-10T00:00:00Z`, to: `${month}-11T00:00:00Z`, consumption: 10, currency: "EUR" },
          { from: `${month}-11T00:00:00Z`, to: `${month}-12T00:00:00Z`, consumption: 12, currency: "EUR" },
        ];
      }
      return overrides.hourly || [
        { from: `${month}-11T00:00:00Z`, to: `${month}-11T01:00:00Z`, consumption: 1 },
        { from: `${month}-11T01:00:00Z`, to: `${month}-11T02:00:00Z`, consumption: 2 },
      ];
    },
    async getPriceInfo() {
      const m = monthKey();
      return overrides.price === undefined
        ? {
            current: { total: 1.23, startsAt: `${m}-11T00:00:00Z`, level: "CHEAP" },
            today: [
              { total: 1.23, startsAt: `${m}-11T00:00:00Z`, level: "CHEAP" },
              { total: 1.45, startsAt: `${m}-11T01:00:00Z`, level: "NORMAL" },
            ],
          }
        : overrides.price;
    },
  };
}

test("start registers a home meter and publishes month and price data", async () => {
  const api = makeApi();
  plugin.__setClientFactory(() => makeClient());

  await plugin.start({ token: "token", pollInterval: 60 }, api);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.strictEqual(api.devices.length, 1);
  assert.strictEqual(api.devices[0].id, "tibber-home-home-1");
  assert.strictEqual(api.devices[0].type, "meter");
  assert.ok(api.devices[0].capabilities.includes("energy"));

  const update = api.updates.find((item) => item.id === "tibber-home-home-1");
  assert.ok(update);
  assert.strictEqual(update.state.energy, 0);
  assert.strictEqual(update.state.month_to_date_kwh, 22);
  assert.deepStrictEqual(JSON.parse(update.state.month_daily_kwh), [
    { day: `${monthKey()}-10`, kwh: 10 },
    { day: `${monthKey()}-11`, kwh: 12 },
  ]);
  assert.strictEqual(update.state.price_current, 1.23);
  assert.strictEqual(update.state.price_next, 1.45);
  assert.strictEqual(JSON.parse(update.state.price_slots).length, 2);

  plugin.stop();
});

test("new hourly intervals increment the monotonic register once", async () => {
  const api = makeApi();
  const month = monthKey();
  const client = makeClient({
    homes: [{ id: "home-delta", name: "Delta", timeZone: "UTC" }],
  });
  plugin.__setClientFactory(() => client);

  await plugin.start({ token: "token" }, api);
  await new Promise((resolve) => setTimeout(resolve, 50));

  client.getConsumption = async (_homeId, resolution) => {
    if (resolution === "DAILY") return [];
    return [
      { from: `${month}-11T00:00:00Z`, consumption: 1 },
      { from: `${month}-11T01:00:00Z`, consumption: 2 },
      { from: `${month}-11T02:00:00Z`, consumption: 3 },
    ];
  };

  await plugin.__pollOnce();
  const energyUpdates = api.updates
    .filter((item) => item.id === "tibber-home-home-delta" && item.state.energy !== undefined)
    .map((item) => item.state.energy);

  assert.deepStrictEqual(energyUpdates, [0, 3]);
  plugin.stop();
});

test("missing token does not register or poll", async () => {
  const api = makeApi();
  plugin.__setClientFactory(() => makeClient());

  await plugin.start({}, api);

  assert.strictEqual(api.devices.length, 0);
  assert.ok(api.logs.some((entry) => entry.level === "error" && entry.message.includes("token")));
  plugin.stop();
});

test("permanent auth error stops polling", async () => {
  const api = makeApi();
  plugin.__setClientFactory(() => ({
    setLogger() {},
    async getHomes() {
      throw new TibberError("bad token", { permanent: true });
    },
  }));

  await plugin.start({ token: "bad" }, api);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.strictEqual(api.updates.length, 0);
  assert.ok(api.logs.some((entry) => entry.level === "error" && entry.message.includes("stopping polling")));
  plugin.stop();
});
