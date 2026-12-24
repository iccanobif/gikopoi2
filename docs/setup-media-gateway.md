# Setting up a media gateway server

The media gateway (`src/gateway/` in this repository) relays WebRTC streams: browsers publish
and watch streams on it directly, using tokens issued by the backend. See
"Design: media gateway" in `refactoring-plan.md` for how it works.

## Configuration

The gateway is configured with environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `MEDIA_GATEWAY_SECRET` | (required) | Signs the publish/watch tokens. Same value as `mediaGatewaySecret` in the backend's `local-settings.json`. |
| `MEDIA_GATEWAY_ADMIN_SECRET` | (required) | Authenticates the admin API (backend → gateway) and the webhook (gateway → backend). Same value as `mediaGatewayAdminSecret`. |
| `MEDIA_GATEWAY_PUBLIC_IP` | discovered with STUN | Address advertised to browsers as the one to send media to (see "Public IP" below). An IPv4 address or a domain name, comma separated if more than one. A domain is resolved once at startup and must point directly to the server, not to a proxy or CDN. In local Docker development, set it to the LAN IP of the machine. |
| `MEDIA_GATEWAY_STUN_SERVER` | `stun.l.google.com:19302` | STUN server asked for the public IP when `MEDIA_GATEWAY_PUBLIC_IP` is not set. `none` disables the discovery: the gateway then advertises its local addresses. |
| `MEDIA_GATEWAY_UDP_PORT` | `10000` | The single UDP port all media goes through. |
| `MEDIA_GATEWAY_TCP_PORT` | `0` (disabled) | Optional ICE-TCP port, for networks that block UDP. |
| `MEDIA_GATEWAY_HTTP_ADDR` | `:8080` | Address of the HTTP API (public and admin endpoints). |
| `MEDIA_GATEWAY_WEBHOOK_URL` | none | Backend webhook, e.g. `https://gikopoipoi.net/api/media-gateway/events`. |
| `MEDIA_GATEWAY_ALLOWED_ORIGINS` | `*` | Comma separated list of origins allowed by CORS, e.g. `https://gikopoipoi.net,https://www.gikopoipoi.net`. |

### Public IP

Browsers send their media to the address the gateway puts in its SDP answer (its only ICE
candidate). The gateway runs ICE-lite, so it never discovers its own address: by default
it would advertise the addresses of its network interfaces, which in Docker or behind NAT
are private addresses that browsers can't reach. The public IP replaces them. It's used
only for media: the HTTP API is reached through the URL in the backend's settings.

At startup the gateway picks the address like this:
1. If `MEDIA_GATEWAY_PUBLIC_IP` is set, it uses those addresses, resolving domain names.
   If a name doesn't resolve, the gateway refuses to start.
2. Otherwise it asks `MEDIA_GATEWAY_STUN_SERVER` which IP its packets come from.
3. If that fails or is disabled, it advertises its local addresses, which works only if
   the server's network interface has the public IP (for example with `--network host`
   on a typical VPS).

Addresses are determined only at startup: if the server's IP changes, restart the gateway.

The backend lists the gateways in `local-settings.json`:

```json
"mediaGateways": [
    { "id": "media1", "url": "https://media1.example.com/poipoi-media-gateway" }
],
"mediaGatewaySecret": "<SECRET>",
"mediaGatewayAdminSecret": "<ADMIN SECRET>"
```

- `url` is the gateway's base URL, used by both browsers (to publish and watch) and the
  backend (for `/admin/*` and `/health`). It must be HTTPS in production (the site is HTTPS,
  and browsers block mixed content). The backend appends the endpoint path itself, so don't
  put `/admin` or any other path suffix on it. The admin API is therefore reachable on the
  same public URL, protected by `mediaGatewayAdminSecret`.

New streams are assigned to the least used gateway. A gateway that fails two health checks
in a row (or restarts) gets its streams cleared and doesn't receive new ones until it's back.

## Local development

In both setups below, set `MEDIA_GATEWAY_PUBLIC_IP` in `.env` to the LAN IP of the machine
(not 127.0.0.1: browsers don't send media to loopback), and use the `mediaGateways` of
`local-settings.json.example`: the browser reaches the gateway at `http://localhost:8090`.

**Everything in Docker** (`docker compose up`): the backend runs in a container, where
`localhost:8090` would point at the backend container itself. So `docker-compose.yml` sets
`MEDIA_GATEWAY_INTERNAL_URLS=local=http://media-gateway-1:8080,...` for the backend, which then
reaches the gateway by its compose service name. The variable maps gateway ids to the URL
the backend uses for them (comma separated `id=url` pairs); gateways without an entry use
their `url`. Browsers always get `url`. Production doesn't need it.

**Backend and frontend on the host** (`yarn dev-backend` and `yarn dev-frontend`), and only
the gateway in Docker with `docker compose -f docker-compose.gateway.yml up`: the host backend
reaches the gateway at `http://localhost:8090` like the browser does. Also set
`MEDIA_GATEWAY_WEBHOOK_URL=http://host.docker.internal:8085/api/media-gateway/events` in
`.env`, so that the gateway can reach the backend on the host.

**Two gateways**, to test load balancing and failover: compose always starts a second
gateway too (`media-gateway-2`, HTTP on port 8091, media on UDP port 10001), but the backend
uses it only if it's in `local-settings.json`:

```json
"mediaGateways": [
    { "id": "local", "url": "http://localhost:8090" },
    { "id": "local2", "url": "http://localhost:8091" }
],
```

The id must be `local2`, because that's the id `MEDIA_GATEWAY_INTERNAL_URLS` maps to
`media-gateway-2` in `docker-compose.yml`. To simulate a gateway going down, stop its
container (`docker compose stop media-gateway-2`): the backend clears its streams after two
failed health checks, and assigns new streams to the other gateway.

The Go tests run in Docker too, no need to install Go:

```sh
docker run --rm -v "$PWD/src/gateway:/src" -w /src golang:1.27.5 go test -race ./...
```

## Production server

1. Open the firewall for the media port (UDP 10000, plus the ICE-TCP port if enabled) and
   for HTTPS. The admin API should only be reachable by the backend.
2. Build and run the image (or the binary, `go build ./cmd/media-gateway`):

   ```sh
   docker build -t gikopoi-media-gateway src/gateway/
   docker run -d --restart unless-stopped --name media-gateway \
       -p 127.0.0.1:8090:8080 -p 10000:10000/udp \
       -e MEDIA_GATEWAY_PUBLIC_IP=<SERVER IP ADDRESS OR DOMAIN NAME> \
       -e MEDIA_GATEWAY_SECRET=<SECRET> \
       -e MEDIA_GATEWAY_ADMIN_SECRET=<ADMIN SECRET> \
       -e MEDIA_GATEWAY_WEBHOOK_URL=https://<SITE DOMAIN>/api/media-gateway/events \
       -e MEDIA_GATEWAY_ALLOWED_ORIGINS=https://<SITE DOMAIN> \
       gikopoi-media-gateway
   ```

   Using `--network host` instead of `-p` avoids Docker's userland UDP proxying overhead.

   Without Docker: `npm run build-gateway` builds a Linux binary in `build/media-gateway`.
   Run it with the environment variables above set by whatever starts it (e.g. systemd's
   `EnvironmentFile`).
3. Terminate TLS with a reverse proxy in front of the HTTP port. The media port bypasses it.
   For example with nginx and certbot:

   The gateway serves its API from the root (`/publish/...`, `/watch/...`, `/sessions/...`,
   `/health`, `/admin/...`), so it can be mounted under any path prefix. For example under
   `/poipoi-media-gateway/` (the trailing slash in `proxy_pass` strips the prefix):

   ```
   server {
       listen 443 ssl;
       server_name <GATEWAY DOMAIN NAME>;

       location /poipoi-media-gateway/ {
           proxy_pass http://127.0.0.1:8085/;
       }
       # Not needed if the backend reaches the gateway on a private address
       location /poipoi-media-gateway/admin/ {
           allow <BACKEND IP ADDRESS>;
           deny all;
           proxy_pass http://127.0.0.1:8085/admin/;
       }

       ssl_certificate ...;
       ssl_certificate_key ...;
   }
   ```

   `url` in `local-settings.json` is then
   `https://<GATEWAY DOMAIN NAME>/poipoi-media-gateway`.

   ```sh
   apt install nginx
   snap install --classic certbot
   certbot --nginx
   ```

The gateway keeps all its state in memory: restarting it ends all of its streams (the
backend notices and clears the stream slots, and the streamers have to start again).
