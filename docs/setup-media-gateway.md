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
| `MEDIA_GATEWAY_PUBLIC_IP` | none | IP address advertised to browsers in the ICE candidate (the server's public IP; in local Docker development, the LAN IP of the machine). Comma separated if more than one. Needed whenever the gateway runs behind NAT or in Docker. |
| `MEDIA_GATEWAY_UDP_PORT` | `10000` | The single UDP port all media goes through. |
| `MEDIA_GATEWAY_TCP_PORT` | `0` (disabled) | Optional ICE-TCP port, for networks that block UDP. |
| `MEDIA_GATEWAY_HTTP_ADDR` | `:8080` | Address of the HTTP API (public and admin endpoints). |
| `MEDIA_GATEWAY_WEBHOOK_URL` | none | Backend webhook, e.g. `https://gikopoipoi.net/api/media-gateway/events`. |
| `MEDIA_GATEWAY_ALLOWED_ORIGINS` | `*` | Comma separated list of origins allowed by CORS, e.g. `https://gikopoipoi.net,https://www.gikopoipoi.net`. |

The variables can also be put in a `.env` file (read with
[godotenv](https://github.com/joho/godotenv)). The gateway reads `.env` in the working
directory, otherwise `.env` next to the executable. Variables already set in the environment
take precedence over the file. `src/gateway/.env.example` is a template to start from.

The backend lists the gateways in `local-settings.json`:

```json
"mediaGateways": [
    { "id": "media1", "publicUrl": "https://media1.example.com", "adminUrl": "http://10.0.0.5:8080" }
],
"mediaGatewaySecret": "<SECRET>",
"mediaGatewayAdminSecret": "<ADMIN SECRET>"
```

- `publicUrl` is what browsers use. It must be HTTPS in production (the site is HTTPS, and
  browsers block mixed content).
- `adminUrl` is what the backend uses for `/admin/*` and `/health`. Ideally a private
  address, so that the admin API is not exposed to the internet.

New streams are assigned to the least used gateway. A gateway that fails two health checks
in a row (or restarts) gets its streams cleared and doesn't receive new ones until it's back.

## Local development

`docker compose up` (which includes `docker-compose.gateway.yml`) builds and runs the gateway
next to the backend and the frontend. Set `MEDIA_GATEWAY_PUBLIC_IP` in `.env` to the LAN IP
of the machine (not 127.0.0.1: browsers don't send media to loopback). Use the
`mediaGateways` entry from `local-settings.json.example`: the browser reaches the gateway at
`http://localhost:8090`, the backend at `http://media-gateway:8080`.

When running the backend and the frontend directly on the host, run only the gateway with
`docker compose -f docker-compose.gateway.yml up`, set
`MEDIA_GATEWAY_WEBHOOK_URL=http://host.docker.internal:8085/api/media-gateway/events` in `.env`,
and use `"adminUrl": "http://localhost:8090"` in `local-settings.json`.

The Go tests run in Docker too, no need to install Go:

```sh
docker run --rm -v "$PWD/gateway:/src" -w /src golang:1.27.5 go test -race ./...
```

## Production server

1. Open the firewall for the media port (UDP 10000, plus the ICE-TCP port if enabled) and
   for HTTPS. The admin API should only be reachable by the backend.
2. Build and run the image (or the binary, `go build ./cmd/media-gateway`):

   ```sh
   docker build -t gikopoi-media-gateway src/gateway/
   docker run -d --restart unless-stopped --name media-gateway \
       -p 127.0.0.1:8080:8080 -p 10000:10000/udp \
       -e MEDIA_GATEWAY_PUBLIC_IP=<SERVER IP ADDRESS> \
       -e MEDIA_GATEWAY_SECRET=<SECRET> \
       -e MEDIA_GATEWAY_ADMIN_SECRET=<ADMIN SECRET> \
       -e MEDIA_GATEWAY_WEBHOOK_URL=https://<SITE DOMAIN>/api/media-gateway/events \
       -e MEDIA_GATEWAY_ALLOWED_ORIGINS=https://<SITE DOMAIN> \
       gikopoi-media-gateway
   ```

   Using `--network host` instead of `-p` avoids Docker's userland UDP proxying overhead.

   Without Docker: `npm run build-gateway` builds a Linux binary in `build/media-gateway`.
   Copy it to the server, put a `.env` file next to it (`chmod 600`, it holds the secrets),
   and run it, for example with pm2:

   ```sh
   pm2 start /opt/media-gateway/media-gateway --interpreter none --kill-timeout 6000
   pm2 save
   ```

   After changing `.env`, `pm2 restart media-gateway` is enough: the file is read at startup.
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
           proxy_pass http://127.0.0.1:8080/;
       }
       # Not needed if the backend reaches the gateway on a private address
       location /poipoi-media-gateway/admin/ {
           allow <BACKEND IP ADDRESS>;
           deny all;
           proxy_pass http://127.0.0.1:8080/admin/;
       }

       ssl_certificate ...;
       ssl_certificate_key ...;
   }
   ```

   `publicUrl` (and `adminUrl`, when the backend goes through nginx) is then
   `https://<GATEWAY DOMAIN NAME>/poipoi-media-gateway`.

   ```sh
   apt install nginx
   snap install --classic certbot
   certbot --nginx
   ```

The gateway keeps all its state in memory: restarting it ends all of its streams (the
backend notices and clears the stream slots, and the streamers have to start again).
