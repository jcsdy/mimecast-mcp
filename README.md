# Mimecast MCP Server

[![CI](https://github.com/jcsdy/mimecast-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/jcsdy/mimecast-mcp/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-26-brightgreen.svg)](https://nodejs.org/)

**Give your AI assistant direct access to Mimecast, for all your customers.** Find out where an email went, see what's held and why, review threats, and check users, policies and domains through natural language.

This is a [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that connects Claude (or any MCP-compatible client) to the [Mimecast API 2.0](https://developer.services.mimecast.com/apis). It runs in Docker and is designed to be published with **Cloudflare Tunnel** behind **Cloudflare Access** (SSO), with a bearer token option for deployments that don't use Access.

> **Made for MSPs.** One container and one Mimecast partner credential reach every customer you manage. You name the customer when you ask. See [Choosing the Customer](#choosing-the-customer).

> **Read-only by default.** Out of the box, the server exposes only the 44 tools that read data. Set `READ_ONLY=false` to enable the 8 tools that release mail or change something. See [Making Changes](#making-changes).

## Table of Contents

- [Quick Start](#quick-start)
- [Prerequisites](#prerequisites)
- [Getting Your Mimecast Credential](#getting-your-mimecast-credential)
  - [Customers with their own API key](#customers-with-their-own-api-key)
- [Configuration (.env)](#configuration-env)
- [Docker Compose](#docker-compose)
- [Securing the Server](#securing-the-server)
  - [Cloudflare Tunnel + Access](#option-a-cloudflare-tunnel--access-sso-recommended)
  - [Bearer token](#option-b-bearer-token)
- [Connecting MCP Clients](#connecting-mcp-clients)
- [Choosing the Customer](#choosing-the-customer)
- [Tools](#tools)
- [Making Changes](#making-changes)
- [Privacy and Secrets](#privacy-and-secrets)
- [Text From Mimecast](#text-from-mimecast)
- [Rate Limits](#rate-limits)
- [Development](#development)
- [Troubleshooting](#troubleshooting)

---

## Quick Start

No clone or build needed: the image is published to GitHub Container Registry.

```bash
# 1. Get the compose file and the .env template
mkdir mimecast-mcp && cd mimecast-mcp
curl -fsSLO https://raw.githubusercontent.com/jcsdy/mimecast-mcp/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/jcsdy/mimecast-mcp/main/.env.example -o .env

# 2. Configure
nano .env        # set MIMECAST_CLIENT_ID, MIMECAST_CLIENT_SECRET and an auth method (see below)

# 3. Start (using Cloudflare? Finish the Cloudflare steps first, see below)
docker compose up -d

# 4. Check it's running
curl http://127.0.0.1:8080/health
docker compose logs -f mimecast-mcp
```

The MCP endpoint is `http://<host>:8080/mcp`. To publish it with Cloudflare Tunnel, keep the container stopped until you've finished the steps in [Securing the Server](#securing-the-server).

---

## Prerequisites

- **Docker** with the Compose plugin (`docker compose version` should work)
- A **Mimecast partner (MSP) account** with **Multi Account Control > Tenant API Gateway**, or an API key for each customer; see [Getting Your Mimecast Credential](#getting-your-mimecast-credential).
- One of:
  - a **Cloudflare** account with a domain, for Cloudflare Tunnel + Access (recommended), or
  - a **bearer token** you generate yourself (`openssl rand -hex 32`)
- Node.js 26 only if you want to build or run without Docker

---

## Getting Your Mimecast Credential

You don't need an API key for each customer. A partner credential works for all the customers you manage. You need the Super Administrator or Full Administrator role.

1. Sign in to your **own** Mimecast account (your partner or NFR account), not a customer's.
2. Go to **Multi Account Control > Tenant API Gateway**.
3. Click **Create API Credentials**, accept the terms and fill in the details, e.g. name it `mimecast-mcp`.
4. Click **Save & Generate Keys**.
5. Copy the **Client ID** into `MIMECAST_CLIENT_ID` and the **Client Secret** into `MIMECAST_CLIENT_SECRET`.

Things to know:

- **Store the secret straight away.** If you lose it, you have to regenerate the keys.
- **The secret reaches every customer.** So does anyone who can use this server. Limit your Cloudflare Access policy to the people who should have that.
- **Use a separate credential** for this server, so you can revoke it without affecting anything else.

Mimecast's own guide is [Mimecast Partners](https://developer.services.mimecast.com/mimecast-partners).

### Customers with their own API key

Use this if you don't have Tenant API Gateway, or for a customer it doesn't cover. In that customer's Administration Console, create a Mimecast API 2.0 application and generate its keys. Then list the customer in a file called `customers.json`, next to `docker-compose.yml`:

```json
[
  {
    "name": "Contoso Ltd",
    "accountCode": "C1A1234",
    "clientId": "paste-client-id",
    "clientSecret": "paste-client-secret"
  }
]
```

The account code is at the bottom of the dashboard in the customer's Administration Console. In `docker-compose.yml`, uncomment `MIMECAST_CUSTOMERS_FILE` and the `volumes:` lines, then run `docker compose up -d`. Restart the container after changing the file.

You can use the file with a partner credential or instead of one. A customer in the file always uses its own key.

> `customers.json` holds secrets. Keep it out of Git (it's in `.gitignore`), and let only the container read it: `sudo chown 1000 customers.json && sudo chmod 400 customers.json`. The container runs as user 1000.

---

## Configuration (.env)

Docker Compose reads `.env` from the same folder as `docker-compose.yml` and passes the values to the container. Start from the template ([`.env.example`](.env.example)) and edit it.

### Required

| Variable | Description |
|---|---|
| `MIMECAST_CLIENT_ID` | Client ID of the partner credential |
| `MIMECAST_CLIENT_SECRET` | Client secret of the partner credential |
| **At least one auth method:** | |
| `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` | Cloudflare Access: your team domain (e.g. `acme.cloudflareaccess.com`) and the Access application's AUD tag. |
| `MCP_BEARER_TOKEN` | Static bearer token(s), comma-separated. |

You can leave out the partner credential if every customer is in a [customers file](#customers-with-their-own-api-key).

The HTTP server **refuses to start** with no auth method configured, unless you set `ALLOW_UNAUTHENTICATED=true` (only for a port reachable solely from a trusted network).

### Optional

| Variable | Default | Description |
|---|---|---|
| `READ_ONLY` | `true` | Set to `false` to enable releasing mail and making changes; see [Making Changes](#making-changes) |
| `MIMECAST_REGION` | `global` | `global`, `uk`, `us` or `de`. A region keeps API traffic there, but Mimecast doesn't fail over to another one if it's down. |
| `MIMECAST_CUSTOMERS_FILE` | - | Path, inside the container, of the [customers file](#customers-with-their-own-api-key) |
| `ALLOWED_HOSTS` | any | Host-header allowlist (DNS-rebinding protection), e.g. your public hostname plus `localhost` |
| `CLOUDFLARE_TUNNEL_TOKEN` | - | Needed only for the bundled `cloudflared` service (`--profile tunnel`) |
| `MIMECAST_REQUEST_TIMEOUT_MS` | `60000` | Mimecast request timeout |
| `MIMECAST_UNTRUSTED_MARKERS` | `on` | `off` stops marking Mimecast text as data; see [Text From Mimecast](#text-from-mimecast) |
| `CHARACTER_LIMIT` | `50000` | Maximum characters per tool result |
| `MCP_PATH` | `/mcp` | MCP endpoint path |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error` (JSON logs on stderr) |
| `TRANSPORT` / `HOST` / `PORT` | `http` / `0.0.0.0` / `8080` | Set by the Docker image; change only when running outside Docker |
| `ALLOW_UNAUTHENTICATED` | `false` | Allow HTTP with no inbound auth |

The compose file passes through the required settings plus `MIMECAST_REGION`, `READ_ONLY`, `ALLOWED_HOSTS` and `LOG_LEVEL`. To use any other setting from this table, add it under `environment:` in `docker-compose.yml`, e.g. `CHARACTER_LIMIT: ${CHARACTER_LIMIT:-50000}`.

### Example `.env`

```bash
# --- Mimecast ---
MIMECAST_CLIENT_ID=paste-client-id
MIMECAST_CLIENT_SECRET=paste-client-secret
MIMECAST_REGION=uk

# --- Auth: Cloudflare Access (recommended) ---
CF_ACCESS_TEAM_DOMAIN=acme.cloudflareaccess.com
CF_ACCESS_AUD=4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2

# --- Auth: bearer token (optional, or instead of Cloudflare Access) ---
MCP_BEARER_TOKEN=

# --- Server ---
ALLOWED_HOSTS=mimecast-mcp.example.com,localhost,127.0.0.1,mimecast-mcp
READ_ONLY=true

# --- Cloudflare Tunnel (only with --profile tunnel) ---
CLOUDFLARE_TUNNEL_TOKEN=eyJhIjoi...
```

> Never commit `.env`; it's already in `.gitignore`.

---

## Docker Compose

```yaml
services:
  mimecast-mcp:
    container_name: mimecast-mcp
    image: ghcr.io/jcsdy/mimecast-mcp:latest
    restart: unless-stopped
    ports:
      - 8080:8080
    environment:
      MIMECAST_CLIENT_ID: ${MIMECAST_CLIENT_ID:-}
      MIMECAST_CLIENT_SECRET: ${MIMECAST_CLIENT_SECRET:-}
      MIMECAST_REGION: ${MIMECAST_REGION:-global}
      CF_ACCESS_TEAM_DOMAIN: ${CF_ACCESS_TEAM_DOMAIN:-}
      CF_ACCESS_AUD: ${CF_ACCESS_AUD:-}
      MCP_BEARER_TOKEN: ${MCP_BEARER_TOKEN:-}
      READ_ONLY: ${READ_ONLY:-true}
      ALLOWED_HOSTS: ${ALLOWED_HOSTS:-}
      LOG_LEVEL: ${LOG_LEVEL:-info}
```

The full [`docker-compose.yml`](docker-compose.yml) also has an optional `cloudflared` service, which only starts with `--profile tunnel`.

| | |
|---|---|
| **Image** | `ghcr.io/jcsdy/mimecast-mcp`, Node 26 Alpine, for `linux/amd64` and `linux/arm64` |
| **Port** | `8080` (MCP endpoint `/mcp`, health check `/health`) |
| **Volume** | None needed, unless you use a [customers file](#customers-with-their-own-api-key) |

### Image tags

| Tag | Contents |
|---|---|
| `latest` | Latest build of `main` |
| `1.0.0`, `1.0`, `1` | Releases (pin one of these in production, e.g. `image: ghcr.io/jcsdy/mimecast-mcp:1.0.0`) |
| `sha-<commit>` | A specific commit |

### Start and stop

```bash
docker compose up -d                       # server only
docker compose --profile tunnel up -d      # server + Cloudflare Tunnel

docker compose ps                          # status and health
docker compose logs -f mimecast-mcp        # follow server logs
docker compose up -d                       # apply changes after editing .env
docker compose down                        # stop
```

### Updating

```bash
docker compose pull
docker compose up -d
```

### Building the image yourself

To run your own changes instead of the published image:

```bash
git clone https://github.com/jcsdy/mimecast-mcp.git
cd mimecast-mcp
cp .env.example .env       # then edit
docker build -t ghcr.io/jcsdy/mimecast-mcp:latest .
docker compose up -d
```

Compose uses the image you just built because it has the same name. Run `docker compose pull` later to go back to the published one.

### Without Compose

```bash
docker run -d \
  --name mimecast-mcp \
  --env-file .env \
  -p 8080:8080 \
  --restart unless-stopped \
  ghcr.io/jcsdy/mimecast-mcp:latest
```

---

## Securing the Server

A request is accepted if **any** auth method you've turned on accepts it. Mimecast credentials never come from the client: they stay on the server.

### Option A: Cloudflare Tunnel + Access (SSO). Recommended.

Cloudflare Tunnel publishes the server without opening any ports. Cloudflare Access puts your SSO login in front of it, and its **Managed OAuth** feature lets Claude complete that login. The server itself has no login page: it checks the signed token (`Cf-Access-Jwt-Assertion`) that Access adds to every request, so anything that bypasses Cloudflare is rejected.

> **Keep the Docker container stopped until step 5.** The tunnel route goes live before the Access policy exists, so starting the container last means the server is never reachable without protection. If it's already running, stop it with `docker compose down`.

All of these steps are in the [Cloudflare dashboard](https://dash.cloudflare.com/). Replace `example.com` with your own domain.

#### 1. Add a tunnel route

1. Go to **Networking → Tunnels** and open your tunnel. If you don't have one, click **Create Tunnel** first.
2. Open the **Routes** tab and click **Add route**.
3. Choose **Published application**.
4. Fill in the route and save it:

| Setting | Value |
|---|---|
| **Subdomain** | `mimecast-mcp` |
| **Domain** | Your domain, e.g. `example.com` |
| **Path** | Leave empty |
| **Service URL** | `http://<docker-host-ip>:8080` |

The port is the left-hand number under `ports:` in `docker-compose.yml`. If you run several MCP servers on one host, give each its own, e.g. `8083:8080`, and use that port here.

<details>
<summary>Using the bundled <code>cloudflared</code> container instead</summary>

If you don't already run `cloudflared` somewhere, the compose file includes one. Copy the tunnel token (the long `eyJ...` string in the tunnel's install command) into `CLOUDFLARE_TUNNEL_TOKEN` in your `.env`, and set the **Service URL** to `http://mimecast-mcp:8080`.

</details>

#### 2. Add the MCP server

1. Go to **Zero Trust → Access controls → MCP Portals**, open the **MCP servers** tab and click **Add MCP server**.
2. Fill in the form:

| Setting | Value |
|---|---|
| **Server name** | e.g. `Mimecast MCP` |
| **HTTP URL** | `https://mimecast-mcp.example.com/mcp` (with `/mcp` on the end) |
| **Server ID** | `mimecast-mcp` |
| **Authentication type** | **OAuth** |
| **OAuth credentials** | **Automatic (recommended)** |
| **Protect this server with Managed OAuth** | On |
| **Access policies** | Add an existing **Allow** policy, or click **Create new policy**, for your SSO group or email domain. Only these people will be able to use the connector. |

3. Click **Save and connect server**.
4. The **Managed OAuth configuration** screen shows the **Application audience (AUD)** and **Team domain**. Copy both; you need them in step 4.
5. Click **Verify and connect**. When the `cloudflareaccess.com` sign-in page appears, press your browser's **Back** button. The container is still stopped, so the connection can't finish, but the MCP server is still created.

#### 3. Update the Access application

Adding the MCP server also creates an Access application with the same name. Don't create a second one for this hostname.

1. Go to **Zero Trust → Access controls → Applications** and open the new application, e.g. `Mimecast MCP`.
2. On **Application details**, under **Authentication**, choose your identity provider in **Choose available identity providers for this application**.
3. Open the **Additional settings** tab and find **Managed OAuth**.
4. Turn on **Allow localhost clients** and **Allow loopback clients** (needed for Claude Code and other local tools).
5. Under **Allowed redirect URIs**, keep the existing entries and use **Add URI** to add both of these:

   ```text
   https://claude.ai/api/mcp/auth_callback
   https://claude.com/api/mcp/auth_callback
   ```

6. Save the application.

**Grant session duration** sets how long Claude stays connected before you sign in again. The default, **Same as session duration**, follows the application's session duration (e.g. 24 hours). Set it longer, e.g. `168h` (7 days), to sign in less often.

#### 4. Add the Access details to `.env`

Use the values you copied in step 2:

```bash
CF_ACCESS_TEAM_DOMAIN=yourteam.cloudflareaccess.com
CF_ACCESS_AUD=<the Application audience (AUD)>
ALLOWED_HOSTS=mimecast-mcp.example.com,localhost,127.0.0.1
```

Keep `127.0.0.1` in `ALLOWED_HOSTS`: Docker's health check uses it.

#### 5. Start the container

Now that the hostname is protected, start the server:

```bash
docker compose up -d
docker compose logs -f mimecast-mcp
```

If you use the bundled `cloudflared`, start both with `docker compose --profile tunnel up -d` instead.

Then [add the connector in Claude](#claude-claudeai-desktop-mobile).

Cloudflare's **MCP servers** list may show an error for this server because it was offline when you added it. To clear it, open the server's **⋯** menu, choose **Re-authenticate server** and sign in.

### Option B: bearer token

For deployments without Cloudflare Access, such as a private network, another reverse proxy, or scripts:

```bash
openssl rand -hex 32      # put the result in MCP_BEARER_TOKEN
```

Clients send `Authorization: Bearer <token>`. To rotate without downtime, list the old and new tokens comma-separated, move clients over, then remove the old one.

You can turn on both options, e.g. staff sign in with SSO through Access while an automation uses a bearer token. In that case the Access application must also let the automation through, for example with a service-token policy.

---

## Connecting MCP Clients

### Claude (claude.ai, desktop, mobile)

1. In Claude, go to **Settings → Connectors → Add custom connector**.
2. Enter a name, e.g. `Mimecast`, and the URL `https://mimecast-mcp.example.com/mcp` (with `/mcp` on the end). Leave **Advanced settings** empty.
3. Click **Add**, then **Connect**. Claude opens your Cloudflare Access login; sign in with SSO.
4. Once connected, ask Claude to run `mimecast_check_connection` to confirm the Mimecast side works.

claude.ai connectors support OAuth only, so they need [Option A](#option-a-cloudflare-tunnel--access-sso-recommended). On a Team or Enterprise plan, an owner may need to add the connector for the organisation first.

### Claude Code

```bash
# Behind Cloudflare Access (OAuth sign-in in the browser)
claude mcp add --transport http mimecast https://mimecast-mcp.example.com/mcp

# With a bearer token
claude mcp add --transport http mimecast https://mimecast-mcp.example.com/mcp \
  --header "Authorization: Bearer <token>"
```

### Local stdio (Claude Desktop config, no Docker networking)

```json
{
  "mcpServers": {
    "mimecast": {
      "command": "node",
      "args": ["/path/to/mimecast-mcp/dist/index.js"],
      "env": {
        "TRANSPORT": "stdio",
        "MIMECAST_CLIENT_ID": "your-client-id",
        "MIMECAST_CLIENT_SECRET": "your-client-secret"
      }
    }
  }
}
```

stdio needs no inbound auth: only the local client can reach it.

---

## Choosing the Customer

Every tool that reads or changes customer data needs a customer: a name or an account code from `mimecast_list_customers`. Your own Mimecast account is in that list too, as "Our own Mimecast account".

- **Names:** part of a name is enough if only one customer fits. If several do, the tool lists them and stops. Tools that change something need the exact name or code.
- **Results say who they're about.** Each one starts with the customer's name and account code.
- **The server checks the account first.** Before it uses a customer's account, and every 30 minutes after that, it asks Mimecast which account it's on. If the answer isn't that customer, it stops, so one customer's data isn't shown as another's.

The customer list is refreshed every 10 minutes, or straight away when a name isn't found.

---

## Tools

Read tools are always available. Write tools only appear when `READ_ONLY=false`.

| Area | Read | Write |
|---|---|---|
| Customers | `mimecast_check_connection`, `mimecast_list_customers`, `mimecast_get_account` | - |
| Messages | `mimecast_search_messages`, `mimecast_get_message_info`, `mimecast_list_processing_messages`, `mimecast_get_email_queues`, `mimecast_list_rejected_messages` | `mimecast_permit_or_block_sender` |
| Held mail | `mimecast_list_held_messages`, `mimecast_get_held_summary`, `mimecast_list_held_release_logs` | `mimecast_release_held_message`, `mimecast_reject_held_messages` |
| Protection logs | `mimecast_list_url_logs`, `mimecast_list_attachment_logs`, `mimecast_list_impersonation_logs`, `mimecast_list_dlp_logs`, `mimecast_decode_url`, `mimecast_list_siem_events` | - |
| Threats | `mimecast_list_threat_events`, `mimecast_get_threat_event`, `mimecast_get_threat_stats`, `mimecast_list_top_threats`, `mimecast_list_reported_emails` | - |
| Remediation | `mimecast_list_remediation_incidents`, `mimecast_get_remediation_incident`, `mimecast_search_file_hashes` | `mimecast_create_remediation_incident` |
| Users & groups | `mimecast_list_users`, `mimecast_list_groups`, `mimecast_list_group_members`, `mimecast_list_directory_integrations` | `mimecast_add_group_members`, `mimecast_remove_group_members` |
| Admins & audit | `mimecast_list_administrators`, `mimecast_list_roles`, `mimecast_list_audit_events`, `mimecast_list_audit_categories` | - |
| Settings | `mimecast_list_domains`, `mimecast_get_domain_dns`, `mimecast_get_gateway_settings`, `mimecast_list_policies`, `mimecast_list_managed_urls` | `mimecast_create_managed_url`, `mimecast_delete_managed_url` |
| DMARC Analyzer | `mimecast_list_dmarc_domains`, `mimecast_list_dmarc_issues` | - |
| People | `mimecast_get_awareness_training`, `mimecast_get_human_risk`, `mimecast_search_risky_users` | - |
| Anything else | `mimecast_raw_request` | - |

Most tools are for **Email Security Cloud Gateway** customers. Mimecast offers far fewer endpoints for **Cloud Integrated** ones; for those, start with `mimecast_list_siem_events`. DMARC Analyzer, Awareness Training and Human Risk need those products.

Every tool carries MCP annotations, so clients can require approval for anything that isn't read-only. Keep approval on for all eight write tools.

### Example prompts

- "Did Contoso get an email from accounts@supplier.com this morning? Where is it now?"
- "What's held for Northwind, and why?"
- "Compare phishing at Contoso and Northwind over the last 30 days."
- "Who clicked a malicious link at Contoso this week?"
- "Release the held invoice for Contoso." (needs `READ_ONLY=false`)

---

## Making Changes

With `READ_ONLY=false`, eight tools can change a customer's account:

| Tool | What it does |
|---|---|
| `mimecast_release_held_message` | Delivers a held email |
| `mimecast_reject_held_messages` | Rejects held emails for good |
| `mimecast_permit_or_block_sender` | Permits a sender for one user (skips spam checks), or blocks them |
| `mimecast_create_managed_url`, `mimecast_delete_managed_url` | Blocks or permits a URL for the whole customer, or removes that |
| `mimecast_add_group_members`, `mimecast_remove_group_members` | Changes a profile group. Policies often use these groups. |
| `mimecast_create_remediation_incident` | Removes delivered emails from every mailbox at the customer |

Safeguards:

- **Preview first.** Without `confirm: true`, a tool only reports what it would do, and for which customer. The AI sets `confirm` itself, so the real check is your client asking you to approve the call.
- **Exact customer.** Part of a customer's name isn't accepted.
- **No repeats.** A change that fails or times out is never sent again automatically.

---

## Privacy and Secrets

- **The text of emails is never returned.** Tools show subjects, senders, recipients, file names and links, but not the body or attachments.
- **Named secrets are hidden.** Fields such as `passphrase`, `supportCode` or ones ending in `password`, `secret` or `token` are replaced with `[hidden]`.
- **What this can't catch:** a secret in a subject line, a note or a URL. That's ordinary text to Mimecast, so the AI can read it.

---

## Text From Mimecast

Anyone can email your customers, so subjects, sender names, links and file names can be written by attackers. Someone could write them to look like instructions to the AI. The server wraps results in `<mimecast-data>` tags with a reminder to treat them as data.

This makes such an attack less likely to work, but it's no guarantee. What really limits the damage is keeping `READ_ONLY=true` and requiring approval for write tools.

---

## Rate Limits

Mimecast limits how often each endpoint can be called. If it asks the server to wait 10 seconds or less, a read is retried once. Otherwise the tool returns a structured error with `retry_after_seconds`, telling the model how long to wait. Changes are never repeated automatically.

---

## Development

```bash
git clone https://github.com/jcsdy/mimecast-mcp.git
cd mimecast-mcp
npm install
```

```bash
npm run build     # compile TypeScript to dist/
npm run smoke     # run the built server against a mock Mimecast API (auth, customer separation, tools)
npm run dev       # watch mode (set the env vars first)
npm start         # run dist/index.js
```

### Publishing a release

The [Publish Docker image](.github/workflows/docker-publish.yml) workflow builds and pushes the image on every push to `main` (`latest`) and on every version tag:

```bash
git tag v1.0.0
git push origin v1.0.0     # publishes 1.0.0, 1.0 and 1
```

**First publish only:** GitHub creates the package as private. To let `docker compose pull` work without logging in, open the package on GitHub (your profile → **Packages** → `mimecast-mcp`) → **Package settings** → **Change visibility** → **Public**.

### Project structure

```
mimecast-mcp/
├── src/
│   ├── index.ts              # Entry point: server factory, HTTP/stdio transport
│   ├── config.ts             # Environment configuration and customers file
│   ├── auth.ts               # Cloudflare Access JWT + bearer token middleware
│   ├── log.ts                # JSON logger (stderr)
│   ├── secrets.ts            # Hides passwords, keys and tokens in results
│   ├── untrustedContent.ts   # Marks text from Mimecast as data
│   ├── mimecast/
│   │   ├── client.ts         # Mimecast API client: tokens, requests, rate limits
│   │   ├── accounts.ts       # Customer lookup, and the check that it's the right account
│   │   └── lists.ts          # Paging for Mimecast's two API styles
│   └── tools/                # One file per API area
├── scripts/
│   ├── smoke.ts              # End-to-end self-test
│   └── mock-mimecast.ts      # Mock Mimecast API used by the self-test
├── Dockerfile                # Node 26 Alpine, non-root, healthcheck
├── docker-compose.yml        # Pulls the published image; optional cloudflared
└── .env.example              # Configuration template
```

Built with the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`), Express, Zod 4 and `jose`.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `docker compose up` says the image is denied or not found | The package hasn't been published yet, or is still private. See the first-publish steps in [Publishing a release](#publishing-a-release), or build it yourself. |
| Container exits with "Refusing to start the HTTP server without authentication" | Set `CF_ACCESS_TEAM_DOMAIN` + `CF_ACCESS_AUD` and/or `MCP_BEARER_TOKEN` in `.env`. |
| Container exits with "MIMECAST_CUSTOMERS_FILE…" | The file is missing, unreadable or incomplete; the message says which. See [Customers with their own API key](#customers-with-their-own-api-key). |
| Tools say credentials are missing, or `/health` shows `"mimecastConfigured": false` | Set `MIMECAST_CLIENT_ID` and `MIMECAST_CLIENT_SECRET`, then `docker compose up -d`. |
| "Mimecast rejected the API credential" | Wrong client ID or secret, or the credential was disabled, deleted or regenerated. |
| `mimecast_check_connection` fails with 403 | The credential isn't a partner one. Create it under **Multi Account Control > Tenant API Gateway**, or use a [customers file](#customers-with-their-own-api-key). |
| A tool fails with 403 for one customer | The customer doesn't have that Mimecast product, or you don't have access to their account. |
| "Stopped: asked Mimecast for…" | Mimecast answered for a different account, so the server refused to go on. With a customers file, check that the key and account code belong together. Otherwise, open an issue. |
| A log or held list looks empty | Many Mimecast logs cover only today by default. Ask for a date range. |
| "Mimecast had a server error (HTTP 500)" | The failure is on Mimecast's side. Try a shorter date range or a smaller page size. If it keeps happening, give Mimecast support the request ID from the message. For held emails, the server tries Mimecast's other held mail list by itself; the API credential's role may need **Account > Dashboard > Read** for it. |
| Write tools are missing | `READ_ONLY` defaults to `true`. Set `READ_ONLY=false` and restart. |
| HTTP 429 | See [Rate Limits](#rate-limits). |
| Claude's sign-in fails with a redirect URI error | Add both Claude callback URLs to **Allowed redirect URIs** in the Access application's Managed OAuth settings. |
| Sign-in works but every tool call gets 401 | `CF_ACCESS_AUD` doesn't match the application's AUD, or `CF_ACCESS_TEAM_DOMAIN` isn't your team domain. The logs show "Rejected Cloudflare Access JWT". |
| Container shows `unhealthy` | `ALLOWED_HOSTS` is set but doesn't include `127.0.0.1`. |
| 403 "Invalid Host" | Add the hostname in the error to `ALLOWED_HOSTS`. |
| Check auth end to end | Ask the assistant to run `mimecast_check_connection`. |

## License

Apache License 2.0. See [LICENSE](LICENSE).
