# kenwood-local

A local stand-in for `api.getdrop.io`, the cloud a Kenwood Cooking Chef XL (KCL95) talks to.
It sits between the mixer and the cloud, or replaces the cloud entirely, and gives you an
HTTP API and a small web page to watch and control the mixer.

Verified against firmware 1.15.122. It relies on the mixer not checking the server's
TLS certificate.

## Run

Needs Node 26 or newer and `openssl` (used once, to create a certificate).

    pnpm install
    pnpm run build
    cp .env.example .env     # optional
    pnpm start

Then open http://127.0.0.1:8080.

The page shows, top right, the tag or branch and the commit it was built from (also in
`GET /api/status` as `version`). The build reads them from git, so a Docker build needs the
`.git` directory in its context; without it the version is simply left out.

## Pointing the mixer here

The mixer must reach this server when it looks for the cloud. Either method works;
power-cycle the mixer afterwards.

**DNS (simplest).** Two static entries on the network's DNS server, one for the API and one
for the WebSocket host the cloud sends the mixer to. On a MikroTik:

    /ip dns static add name=api.getdrop.io address=192.168.88.X
    /ip dns static add name=events-shards2.getdrop.io address=192.168.88.X

This needs the server reachable on port 443: set `DEVICE_PORT=443` (binding it needs root
or `setcap cap_net_bind_service=+ep $(which node)` on Linux), or use the Docker port
mapping `443:8443`. It also needs the mixer to use the DNS server your router hands out,
which is the normal case.

**NAT.** No DNS change and any port; redirect the mixer's outgoing 443 on the router:

    /ip firewall nat add chain=dstnat src-address=192.168.88.157 protocol=tcp dst-port=443 action=dst-nat to-addresses=192.168.88.X to-ports=8443
    /ip firewall nat add chain=srcnat src-address=192.168.88.157 dst-address=192.168.88.X protocol=tcp dst-port=8443 action=masquerade

The cloud chooses a WebSocket host for the mixer. This server always replaces it with
`WS_HOST` (default `events-shards2.getdrop.io`) before answering the mixer, so these two
entries are enough whichever shard the cloud picks. The relay itself still connects to the
host the cloud chose.

### Finding the real cloud

With the DNS entry in place, this server's own lookups of `api.getdrop.io` would lead back
to itself. So for passthrough it resolves cloud names separately:

| Setting | Effect |
|---|---|
| `UPSTREAM_DNS=1.1.1.1,8.8.8.8` (default) | Ask these DNS servers directly |
| `UPSTREAM_DNS=system` | Use the machine's resolver (fine with the NAT method) |

If a lookup ever returns one of this server's own addresses, the request fails with a
message saying so instead of looping.

## Modes

| `PASSTHROUGH` | Behaviour |
|---|---|
| `true` (default) | Relays everything between mixer and cloud, so the Kenwood World app keeps working. Local commands are injected alongside. If the cloud cannot be reached when the mixer says hello, the server answers by itself until the mixer next reconnects. |
| `false` | Never contacts the cloud. The app will show the mixer as offline. |

`BLOCK_FIRMWARE=true` (default) answers every `GET /devices/firmware` with `{"action":"none"}`
itself, in both modes; the request never reaches the cloud. An update could make the mixer
start checking certificates, which would end all of this. Two further guards cover routes an
update might take that have not been observed: a hello answer other than `connect` is not
passed on, and neither is a cloud message whose command name contains firmware, update,
upgrade or ota. Both are logged when they trigger.

All settings are in `.env.example`.

## API

Plain HTTP on `API_HOST:API_PORT`. If `API_TOKEN` is set, send `Authorization: Bearer <token>`
(or `?token=<token>`).

| Request | Does |
|---|---|
| `GET /api/status` | Connection state and the mixer's last known status |
| `POST /api/programme` | Body is the settings, e.g. `{"time":600,"speed":6}` or `{"time":2400,"temperature":30,"speed":0}` |
| `POST /api/cancel` | Cancels the programme |
| `GET /set?time=600&mix=1&temp=30` | Same as `/api/programme`, with the settings in the URL |
| `GET /cancel` | Same as `/api/cancel` |
| `POST /api/command` | Sends any JSON message that has a `command` field, as it is, with no limits applied |
| `GET /api/log` | The last 500 log lines |
| `GET /api/events` | Server-sent events: `log` for each line, `state` on every change |

For `/set`: `time` is seconds, or hours, minutes and seconds such as `10m30s`, `60s`, `1h`
or `2h04m3s`; or give `minutes` instead; `temp` and `temperature` are the same thing and
optional. The tool's movement is one of `stir=1` to `stir=4`, `mix=1` to `mix=6`, `mix=min`,
`mix=max`, or the raw `speed=N` (see the table under Protocol); giving more than one is
refused, and giving none means `speed=0`, no movement. On every route except `/api/command`, and over MQTT, `speed` must be
a whole number from 0 to 12 and the temperature a whole number, 0 or from 20 to 180; anything else is refused
with a 400 and not sent to the mixer. Example: `curl 'localhost:8080/set?minutes=40&temp=30'`.

Opened in a browser (a request that accepts `text/html`), `/set` answers with a page instead
of JSON: a confirmation that closes itself after two seconds, or the error. Browsers only
let a page close a tab that a link or script opened, so a tab you typed the address into
stays open and says so.

Commands wait up to 5 s for the mixer's acknowledgement and return it:

    curl -X POST localhost:8080/api/programme -d '{"time":600,"speed":6}'
    {"reply":{"acknowledged":"setProgramme","result":true}}

Errors come back as `{"error": "..."}` with status 400 (bad body), 401 (token),
503 (mixer not connected) or 504 (no acknowledgement).

## MQTT

Set `MQTT_URL` (for example `mqtt://192.168.88.10:1883`) to turn the bridge on.
Topics sit under `MQTT_PREFIX`, `kenwood` by default.

| Topic | Direction | Payload |
|---|---|---|
| `kenwood/connected` | out, retained | `true` / `false` (also `false` if this server dies) |
| `kenwood/status` | out, retained | The mixer's merged status as JSON |
| `kenwood/message` | out | Every raw message from the mixer |
| `kenwood/reply` | out | Outcome of each command received over MQTT |
| `kenwood/programme/set` | in | Settings, e.g. `{"time":600,"speed":6}` |
| `kenwood/cancel` | in | Anything |
| `kenwood/command` | in | Any JSON message with a `command` field |

`MQTT_HA_DISCOVERY=true` announces bowl temperature, time left and speed to Home Assistant
as one device. Sending a programme from Home Assistant is an `mqtt.publish` to
`kenwood/programme/set`.

## Docker

    docker compose up -d --build

The certificate is kept in the `data` volume. Settings go in `docker-compose.yml`.
The compose file publishes the UI on the host's localhost only; change the port mapping
and set `API_TOKEN` to reach it from elsewhere.

GitHub Actions publishes an image for amd64 and arm64 to
`ghcr.io/andrzej-woof/kenwood-local`: `:main` on every push to `main`, and `:1.2.3`, `:1.2`
and `:latest` for a `v1.2.3` tag. To use it instead of building, replace `build: .` in
`docker-compose.yml` with `image: ghcr.io/andrzej-woof/kenwood-local:main`.

## Protocol

1. Mixer: `GET /devices/hello?native_id=<MAC>&version=<fw>&appliance_id=209&sig=<hash>`
   Reply: `{"action":"connect","data":{"url":"wss://<host>/ws/device/<token>"}}`
2. Mixer: `GET /devices/firmware?...`  Reply: `{"action":"none"}`
3. Mixer opens the WebSocket. JSON text messages:

| From | Message |
|---|---|
| cloud | `{"command":"setProgramme","settings":{"time":600,"speed":6}}` |
| cloud | `{"command":"setProgramme","settings":{"time":2400,"temperature":30.0,"speed":0}}` |
| cloud | `{"command":"cancelProgramme"}` |
| mixer | `{"acknowledged":"setProgramme","result":true}` |
| mixer | `{"type":"status","data":{...}}` (full once, then only changed fields) |

`time` is seconds. `temperature` is °C and optional; the mixer reports it back as
`temperatureSetting`. `speed` is not the number shown on the mixer:

| `speed` | Mixer does |
|---|---|
| 0 | Nothing (heat without stirring) |
| 1, 2, 3 | Stir 2, 3, 4 |
| 4 | Stir 1 |
| 5 | Mix minimum |
| 6 to 11 | Mix 1 to 6 |
| 12 | Mix maximum |

Any other commands are not mapped yet: run in passthrough mode, use the app, and read them
off the log.

## Layout

    src/config.ts   settings from the environment / .env
    src/hub.ts      shared state: log, status, sending a command and awaiting its ack
    src/device.ts   what the mixer talks to (HTTPS + WebSocket), relay to the cloud
    src/upstream.ts how to reach the real cloud (own DNS lookup)
    src/api.ts      control API and web UI
    src/mqtt.ts     optional MQTT bridge
    public/         the web page

## License

GNU General Public License v3.0, see [LICENSE](LICENSE). Copyright (C) 2026 andrzej-woof.
