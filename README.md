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

The mixer must reach this server when it looks for the cloud. Power-cycle the mixer after
setting any of this up.

The KCL95 appears to ignore the DNS server the router hands out and ask `8.8.8.8` directly,
so it gets the cloud's real address: **static DNS entries on the router are not enough by
themselves.** Its traffic has to be redirected on the router instead.

**NAT (works, tested on a MikroTik).** Send everything the mixer sends to port 443 to this
server, whatever address it was meant for:

    /ip firewall nat add chain=dstnat src-address=[MIXER_IP_ADDRESS] protocol=tcp dst-port=443 action=dst-nat to-addresses=[KENWOOD_LOCAL_IP_ADDRESS] to-ports=8443
    /ip firewall nat add chain=srcnat src-address=[MIXER_IP_ADDRESS] dst-address=[KENWOOD_LOCAL_IP_ADDRESS] protocol=tcp dst-port=8443 action=masquerade

The first rule does the redirect. The second makes the server's answers go back through the
router; it is needed when the mixer and this server are on the same network. Give the mixer
a fixed address (a static DHCP lease) so the rules keep matching. No DNS change is needed,
and `DEVICE_PORT` can stay at 8443.

The cloud also names a WebSocket host for the mixer to connect to. This server replaces it
with `WS_HOST` (default `events-shards2.getdrop.io`) before answering, and that connection
is to port 443 as well, so the same rule catches it whichever host is named. The relay
itself still connects to the host the cloud chose.

### Other ways

None of these has been tested with the mixer.

- **The same NAT on a Linux router** (OpenWrt, or any box doing the routing):

      iptables -t nat -A PREROUTING -s [MIXER_IP_ADDRESS] -p tcp --dport 443 -j DNAT --to-destination [KENWOOD_LOCAL_IP_ADDRESS]:8443
      iptables -t nat -A POSTROUTING -s [MIXER_IP_ADDRESS] -d [KENWOOD_LOCAL_IP_ADDRESS] -p tcp --dport 8443 -j MASQUERADE

- **Redirect the mixer's DNS, then use static entries.** Catch its queries to `8.8.8.8` and
  answer them from the router, where the two names point at this server:

      /ip firewall nat add chain=dstnat src-address=[MIXER_IP_ADDRESS] protocol=udp dst-port=53 action=redirect to-ports=53
      /ip firewall nat add chain=dstnat src-address=[MIXER_IP_ADDRESS] protocol=tcp dst-port=53 action=redirect to-ports=53
      /ip dns static add name=api.getdrop.io address=[KENWOOD_LOCAL_IP_ADDRESS]
      /ip dns static add name=events-shards2.getdrop.io address=[KENWOOD_LOCAL_IP_ADDRESS]

  The router must accept DNS requests from the LAN (`/ip dns set allow-remote-requests=yes`).
  The mixer then connects to this server's port 443 directly, so set `DEVICE_PORT=443`
  (binding it needs root or `setcap cap_net_bind_service=+ep $(which node)` on Linux) or use
  the Docker port mapping `443:8443`. More parts than the NAT rules for the same result;
  useful mainly if you would rather not redirect port 443.

- **Make this server's host the mixer's gateway.** Put the mixer on its own VLAN or Wi-Fi
  network, or give it a DHCP lease that names this server's host as the gateway. Enable
  forwarding on that host and redirect there:

      iptables -t nat -A PREROUTING -s [MIXER_IP_ADDRESS] -p tcp --dport 443 -j REDIRECT --to-ports 8443

  This needs nothing from the router beyond the DHCP lease, so it suits routers that cannot
  do per-device NAT. With Docker, run the container with `network_mode: host` for this.

- **A static route for the cloud's addresses** to this server's host, combined with the
  redirect above. Not recommended: the cloud's addresses change.

Whichever you choose, the mixer's own lookups stay harmless: it may resolve the real
address, but the connection ends up here.

### Finding the real cloud

In passthrough mode this server has to reach the real cloud itself. The NAT rules only
match the mixer's address, so its own connections are not redirected. If you use the DNS
method, though, a lookup of `api.getdrop.io` through the router would lead back here, so
cloud names are resolved separately:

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
of JSON: a confirmation, or the error with a Retry button that sends the same request
again. What the confirmation does next is set by two variables:

| Setting | Effect |
|---|---|
| `SET_PAGE_ACTION=close` (default) | The tab closes itself. For links that open a new tab (`target="_blank"`) |
| `SET_PAGE_ACTION=back` | The browser goes back to the page the link was on. For links that open in the same tab |
| `SET_PAGE_INSTANT=true` | Either of them happens at once instead of after two seconds |

Browsers only let a page close a tab that a link or script opened, and a new tab has no
page to go back to; in both cases the page stays open and says so.

That makes `/set` usable as a link. In recipe apps such as [Mealie](https://mealie.io/) you
can put links in a recipe's steps that set the programme for you:

    Now use the stirring tool and
    <a href="http://[KENWOOD_LOCAL_IP]:8080/set?stir=2&time=1h20m&temp=60" target="_blank">stir on speed 2 for 1 hour and 20 minutes, at 60 deg C</a>

With `SET_PAGE_ACTION=back`, leave out `target="_blank"` so the link opens in the same tab.

The API has to be reachable from the device you read the recipe on, so it must listen on
the LAN (`API_HOST=0.0.0.0`, or in Docker drop `127.0.0.1:` from the port mapping). If
`API_TOKEN` is set, add `&token=<token>` to the link.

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
