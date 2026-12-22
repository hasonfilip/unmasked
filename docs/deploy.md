# Deploying on a Raspberry Pi with Cloudflare Tunnel

Result: `https://unmasked.kuchařka.eu` (punycode `unmasked.xn--kuchaka-0ob.eu`), served from the Pi,
with no ports opened on the router. Free apart from the domain.

## 1. Move the domain's DNS to Cloudflare (once)

1. Create a free Cloudflare account → **Add a domain** → `kuchařka.eu` (or `xn--kuchaka-0ob.eu`) → **Free** plan.
   Cloudflare shows two nameservers, e.g. `xxx.ns.cloudflare.com`.
2. At Zoner, **turn DNSSEC off first** (domain → *Správa domény*). Changing nameservers while
   DNSSEC is on makes the domain stop resolving until the old signatures expire.
3. Still at Zoner, replace the nameservers with Cloudflare's two. If the *Parkování* variant
   doesn't allow changing them, switch the variant to plain registration (the ⇄ icon by *Varianta*).
4. Wait until Cloudflare shows the domain as **Active** (minutes to a few hours).
   Optional afterwards: enable DNSSEC in Cloudflare (DNS → Settings) and enter the DS record it gives you at Zoner.

## 2. Create the tunnel (once)

Cloudflare dashboard → **Zero Trust** → **Networks → Tunnels** → **Create a tunnel** → *Cloudflared*.

1. Name it, e.g. `pi`.
2. On the install screen, copy the token: the long string after `--token` in any of the commands.
   You don't need to run their install command; Docker does it.
3. **Public hostname**: subdomain `unmasked`, domain `kuchařka.eu`, service type `HTTP`, URL `unmasked:8080`.
   (`unmasked` is the container's name inside the compose network.)

## 3. Run it on the Pi

Needs a 64-bit Raspberry Pi OS (`uname -m` prints `aarch64`).

```sh
# Docker, once
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER   # log out and back in

# The code: git clone, or from your computer: rsync -a --exclude node_modules ~/Repos/unmasked pi@<pi-address>:~
cd ~/unmasked
cp .env.example .env
nano .env                         # paste TUNNEL_TOKEN=...
docker compose up -d --build
```

Check: `curl localhost:8080` on the Pi prints HTML; `docker compose logs tunnel` shows
"Registered tunnel connection"; then open https://unmasked.kuchařka.eu.

Both containers restart by themselves after a reboot.

## Updating

```sh
cd ~/unmasked && git pull            # or rsync again
docker compose up -d --build
```

Rooms live in memory, so an update ends running games. Refresh the character data with
`node scripts/fetch-roles.mjs` on your computer before syncing.

## Keep it private-ish

Character names, abilities and icons belong to The Pandemonium Institute: share the link with
friends, don't advertise or monetise it.
