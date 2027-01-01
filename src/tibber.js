"use strict";

const API_URL = "https://api.tibber.com/v1-beta/gql";
const REQUEST_TIMEOUT_MS = 15000;
const RESOLUTIONS = new Set(["HOURLY", "DAILY", "WEEKLY", "MONTHLY", "ANNUAL"]);

class TibberError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "TibberError";
    this.code = options.code || null;
    this.permanent = options.permanent === true;
  }
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

async function graphqlRequest(query, variables, token, fetchImpl) {
  if (!token) {
    throw new TibberError("Missing Tibber API token", { permanent: true });
  }

  const doFetch = fetchImpl || globalThis.fetch;
  let response;
  try {
    response = await doFetch(API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "doimus-tibber/0.1.0",
      },
      body: JSON.stringify({ query, variables: variables || {} }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    if (err && err.name === "TimeoutError") {
      throw new TibberError("Tibber API request timed out");
    }
    throw new TibberError("Tibber network error: " + (err.cause?.message || err.message));
  }

  if (response.status === 401 || response.status === 403) {
    throw new TibberError(`Tibber API authentication failed (HTTP ${response.status})`, {
      permanent: true,
      code: String(response.status),
    });
  }
  if (!response.ok) {
    throw new TibberError(`Tibber API HTTP ${response.status}`, {
      code: String(response.status),
    });
  }

  let body;
  try {
    body = await response.json();
  } catch (_) {
    throw new TibberError("Tibber API returned invalid JSON");
  }

  if (Array.isArray(body.errors) && body.errors.length > 0) {
    const first = body.errors[0] || {};
    const code = first.extensions?.code || null;
    const permanent = code === "UNAUTHENTICATED" || code === "FORBIDDEN";
    throw new TibberError(first.message || "Tibber GraphQL error", { code, permanent });
  }

  return body.data;
}

class TibberClient {
  constructor(token, options = {}) {
    this.token = token || null;
    this.fetchImpl = options.fetchImpl || null;
  }

  async _query(query, variables) {
    return graphqlRequest(query, variables, this.token, this.fetchImpl);
  }

  async getHomes() {
    const data = await this._query(`
      query TibberHomes {
        viewer {
          homes {
            id
            appNickname
            timeZone
          }
        }
      }
    `);

    const homes = data?.viewer?.homes || [];
    if (homes.length === 0) {
      throw new TibberError("No Tibber homes found for this token", { permanent: true });
    }

    return homes.map((home) => ({
      id: home.id,
      name: home.appNickname || "Tibber home",
      timeZone: home.timeZone || null,
    }));
  }

  async getConsumption(homeId, resolution, last) {
    if (!RESOLUTIONS.has(resolution)) {
      throw new TibberError(`Unsupported Tibber resolution: ${resolution}`, { permanent: true });
    }
    const count = Math.max(1, Math.min(Number(last) || 1, 720));
    const query = `
      query TibberConsumption($homeId: ID!, $last: Int!) {
        viewer {
          home(id: $homeId) {
            consumption(resolution: ${resolution}, last: $last) {
              nodes {
                from
                to
                consumption
                currency
              }
            }
          }
        }
      }
    `;

    const data = await this._query(query, { homeId, last: count });
    const nodes = data?.viewer?.home?.consumption?.nodes || [];
    return nodes
      .filter((node) => node && node.from)
      .map((node) => ({
        from: node.from,
        to: node.to || null,
        consumption: numberOrNull(node.consumption),
        currency: node.currency || null,
      }));
  }

  async getPriceInfo(homeId) {
    const query = `
      query TibberPriceInfo($homeId: ID!) {
        viewer {
          home(id: $homeId) {
            currentSubscription {
              priceInfo {
                current {
                  total
                  startsAt
                  level
                }
                today {
                  total
                  startsAt
                  level
                }
              }
            }
          }
        }
      }
    `;

    const data = await this._query(query, { homeId });
    const priceInfo = data?.viewer?.home?.currentSubscription?.priceInfo;
    if (!priceInfo) return null;
    return {
      current: priceInfo.current || null,
      today: Array.isArray(priceInfo.today) ? priceInfo.today : [],
    };
  }
}

module.exports = { TibberClient, TibberError, API_URL };
