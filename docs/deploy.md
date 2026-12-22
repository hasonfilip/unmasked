# Deploying

Unmasked is a single Node process (static page + WebSocket on `/ws`) with rooms in memory,
so it needs one long-running container and nothing else. Run a single instance: rooms are
not shared between processes.

## Plain Docker

```sh
docker build -t unmasked .
docker run -d --restart unless-stopped -p 8080:8080 unmasked
```

Put it behind any reverse proxy that passes WebSocket upgrades (Caddy, nginx, Traefik).

## Docker Compose + Cloudflare Tunnel

`compose.yaml` runs the game next to a `cloudflared` container, so it can be served from a
home machine on your own domain without opening ports.

1. Add your domain to Cloudflare.
2. Zero Trust → Networks → Tunnels → create a *Cloudflared* tunnel and copy its token
   (the string after `--token` in the install command).
3. Add a public hostname for the tunnel: your (sub)domain → service `HTTP`, URL `unmasked:8080`.
4. On the host:

   ```sh
   cp .env.example .env    # set TUNNEL_TOKEN
   docker compose up -d --build
   ```

The game is also reachable on the host itself at `localhost:8080`.

To serve it under a sub-path such as `example.com/guess-who`, set `BASE_PATH=/guess-who` in
`.env` and give the tunnel's public hostname the path `guess-who`. Plain `docker run` takes
`-e BASE_PATH=/guess-who`.

Update with `git pull && docker compose up -d --build`. Running games are lost on restart.
