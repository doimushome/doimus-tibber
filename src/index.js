"use strict";

const { TibberClient, TibberError } = require("./tibber");
const { loadJson, saveJson } = require("./state");

const DEFAULT_POLL_MIN = 60;
const MIN_POLL_MIN = 15;
const DEVICE_PREFIX = "tibber-home-";
const STATE_FILE = "doimus-tibber-state.json";

let log = null;
let savedApi = null;
let pollTimer = null;
let client = null;
let pluginConfig = {};
let state = { version: 1, homes: {} };
let emitted = {};
let registered = new Set();
let createClient = (token) => new TibberClient(token);

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
}

function homeState(homeId) {
  if (!state.homes[homeId]) {
    state.homes[homeId] = {
      initialized: false,
      energyTotal: 0,
      processedHours: {},
    };
  }
  return state.homes[homeId];
}

function persistState() {
  try {
    saveJson(STATE_FILE, state);
  } catch (err) {
    if (log) log("warn", `Could not save Tibber state: ${err.message}`);
  }
}

function currentMonthKey(timeZone) {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timeZone || "UTC",
      year: "numeric",
      month: "2-digit",
    }).format(new Date());
  } catch (_) {
    return new Date().toISOString().slice(0, 7);
  }
}

function buildMonthUsage(nodes, monthKey) {
  const byDay = new Map();
  let total = 0;
  let dataAsOf = null;

  for (const node of nodes || []) {
    if (!node || node.consumption == null || !node.from) continue;
    const day = String(node.from).slice(0, 10);
    if (day.slice(0, 7) !== monthKey) continue;
    byDay.set(day, (byDay.get(day) || 0) + node.consumption);
    total += node.consumption;
    const candidate = node.to || node.from;
    if (!dataAsOf || String(candidate) > String(dataAsOf)) dataAsOf = candidate;
  }

  if (byDay.size === 0) return null;

  const daily = [...byDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, kwh]) => ({ day, kwh: round(kwh, 2) }));

  return { monthToDateKwh: round(total, 2), daily, dataAsOf };
}

function processHourlyConsumption(home, nodes) {
  const hourly = (nodes || [])
    .filter((node) => node && node.from && Number.isFinite(node.consumption))
    .sort((a, b) => a.from.localeCompare(b.from));

  if (hourly.length === 0) return false;

  if (!home.initialized) {
    for (const node of hourly) home.processedHours[node.from] = true;
    home.energyTotal = 0;
    home.initialized = true;
    return true;
  }

  let changed = false;
  for (const node of hourly) {
    if (Object.prototype.hasOwnProperty.call(home.processedHours, node.from)) continue;
    home.processedHours[node.from] = true;
    home.energyTotal = (home.energyTotal || 0) + node.consumption;
    changed = true;
  }

  const cutoff = Date.now() - 10 * 24 * 60 * 60 * 1000;
  for (const key of Object.keys(home.processedHours)) {
    const ts = Date.parse(key);
    if (Number.isFinite(ts) && ts < cutoff) {
      delete home.processedHours[key];
      changed = true;
    }
  }

  return changed;
}

function addHour(iso) {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  return new Date(ts + 60 * 60 * 1000).toISOString();
}

function buildPriceExtra(priceInfo, currency) {
  if (!priceInfo || !priceInfo.current) return {};
  const current = priceInfo.current;
  const today = Array.isArray(priceInfo.today) ? priceInfo.today : [];
  const index = today.findIndex((slot) => slot.startsAt === current.startsAt);
  const next = index >= 0 ? today[index + 1] : today.find((slot) => slot.startsAt > current.startsAt);
  const unit = currency ? `${currency}/kWh` : "";

  const slots = today.map((slot, i) => ({
    start: slot.startsAt,
    end: today[i + 1]?.startsAt || addHour(slot.startsAt),
    price: slot.total,
    name: slot.level || "",
    category: slot.level || "",
    unit,
  }));

  const extra = {
    price_current: current.total,
    price_category: current.level || "",
    price_valid_until: next?.startsAt || addHour(current.startsAt),
    price_slots: JSON.stringify(slots),
    price_updated_at: new Date().toISOString(),
  };
  if (next && Number.isFinite(next.total)) extra.price_next = next.total;
  if (unit) extra.price_unit = unit;
  return extra;
}

function emitState(api, deviceId, nextState) {
  const snapshot = JSON.stringify(nextState);
  if (emitted[deviceId] === snapshot) return;
  emitted[deviceId] = snapshot;
  api.updateDeviceState(deviceId, nextState);
}

async function pollHome(home) {
  const deviceId = DEVICE_PREFIX + home.id;
  if (!registered.has(deviceId)) {
    savedApi.registerDevice({
      id: deviceId,
      name: `Tibber ${home.name}`,
      type: "meter",
      capabilities: ["energy"],
      state: {},
      metadata: { icon: "electric", energy_role: "consumption" },
    });
    registered.add(deviceId);
  }

  const daily = await client.getConsumption(home.id, "DAILY", 35);
  const [hourlyResult, priceResult] = await Promise.allSettled([
    client.getConsumption(home.id, "HOURLY", 168),
    client.getPriceInfo(home.id),
  ]);

  const hourly = hourlyResult.status === "fulfilled" ? hourlyResult.value : [];
  if (hourlyResult.status === "rejected") {
    log("debug", `Hourly consumption unavailable: ${hourlyResult.reason?.message || hourlyResult.reason}`);
  }
  const priceInfo = priceResult.status === "fulfilled" ? priceResult.value : null;
  if (priceResult.status === "rejected") {
    log("debug", `Price info unavailable: ${priceResult.reason?.message || priceResult.reason}`);
  }

  const hs = homeState(home.id);
  const stateChanged = processHourlyConsumption(hs, hourly);
  const month = buildMonthUsage(daily, currentMonthKey(home.timeZone));
  const currency =
    daily.find((node) => node.currency)?.currency ||
    hourly.find((node) => node.currency)?.currency ||
    null;

  const nextState = { energy: round(hs.energyTotal || 0, 3) };

  if (month) {
    nextState.month_to_date_kwh = month.monthToDateKwh;
    nextState.month_daily_kwh = JSON.stringify(month.daily);
    if (month.dataAsOf) nextState.data_as_of = month.dataAsOf;
  }

  Object.assign(nextState, buildPriceExtra(priceInfo, currency));
  emitState(savedApi, deviceId, nextState);

  if (stateChanged) persistState();
}

async function pollOnce() {
  try {
    const homes = await client.getHomes();
    for (const home of homes) {
      await pollHome(home);
    }
  } catch (err) {
    const permanent = err instanceof TibberError && err.permanent;
    if (permanent) {
      log("error", `Permanent Tibber API error: ${err.message} — stopping polling`);
      stopPolling();
    } else {
      log("warn", `Tibber poll failed: ${err.message || err}`);
    }
  }
}

function startPolling() {
  if (pollTimer) return;
  const minutes = Math.max(
    Number(pluginConfig.pollInterval) || DEFAULT_POLL_MIN,
    MIN_POLL_MIN,
  );
  log("info", `Polling Tibber every ${minutes} minute(s)`);
  pollTimer = setInterval(pollOnce, minutes * 60 * 1000);
  pollTimer.unref();
  pollOnce();
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

module.exports = {
  async start(config, api) {
    savedApi = api;
    pluginConfig = config || {};
    log = (level, message) => api.log(level, `[Tibber] ${message}`);
    state = loadJson(STATE_FILE, { version: 1, homes: {} });
    if (!state.homes) state.homes = {};
    emitted = {};
    registered = new Set();

    api.onAction(async (action) => {
      if (action !== "testConfig") return undefined;
      const cfg = api.getConfig() || {};
      if (!cfg.token) {
        return { ok: false, message: "Paste your Tibber API token first." };
      }
      try {
        const homes = await createClient(cfg.token).getHomes();
        return {
          ok: true,
          message: `Signed in — ${homes.length} home${homes.length === 1 ? "" : "s"}`,
        };
      } catch (err) {
        return { ok: false, message: err.message || String(err) };
      }
    });

    if (!pluginConfig.token) {
      log("error", "Tibber API token is required.");
      return;
    }

    client = createClient(pluginConfig.token);
    startPolling();
  },

  stop() {
    stopPolling();
  },

  setConfig(config) {
    pluginConfig = config || {};
    stopPolling();
    if (!pluginConfig.token) {
      log?.("error", "Tibber API token is required.");
      return;
    }
    client = createClient(pluginConfig.token);
    startPolling();
  },
};

module.exports.__setClientFactory = function setClientFactory(factory) {
  createClient = factory;
};
module.exports.__pollOnce = pollOnce;
