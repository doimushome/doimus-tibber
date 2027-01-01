# doimus-tibber

Doimus plugin for **Tibber**. It reads your homes, hourly/daily electricity consumption, cost and dynamic price data from Tibber's official GraphQL API and registers one `meter` device per home.

This is an independent community plugin and is not affiliated with Tibber.

## Setup

1. Create a personal API token in the Tibber developer portal.
2. Install `doimus-tibber` in Doimus.
3. Paste the token into the plugin configuration and save.

The setup test calls the Tibber API and reports the number of homes available to the token. Every home on the account is registered.

## Data

Each home device publishes:

- a monotonic local `energy` register for Doimus energy deltas;
- `month_to_date_kwh` and `month_daily_kwh` from Tibber daily readings;
- `data_as_of` for the latest supplier reading;
- current/next price, today's price slots and price metadata.

Tibber's interval data is not a lifetime meter register. The plugin therefore keeps a local monotonic counter and remembers processed hourly intervals in `doimus-tibber-state.json` under the Doimus data directory. Supplier daily readings remain the authoritative monthly history.

Real-time Tibber Pulse/WebSocket data is intentionally out of scope; this plugin polls the historical GraphQL API.

## Config

| Field | Default | Description |
|---|---:|---|
| `token` | — | Tibber personal access token |
| `pollInterval` | `60` | Poll interval in minutes, minimum 15 |

## License

MIT — see [LICENSE.md](./LICENSE.md).
