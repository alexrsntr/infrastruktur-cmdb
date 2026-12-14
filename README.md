# Infrastruktur CMDB

**Open-source IT Configuration Management Database for sites, buildings and network/compute infrastructure.**

A web-based CMDB for documenting **plants, buildings, floors and network/compute infrastructure**
(switches, routers, firewalls, access points, Wi-Fi controllers, servers, storage, VMs, UPS, PDUs, OT devices,
printers, cameras …), with **maps & floor plans**, **racks**, **ports, cables, VLANs and IP subnets**,
**applications with impact analysis**, **lifecycle tracking**, **auto-discovery** (SNMP and Active Directory),
**notes**, **activities**, a complete **change history**, **role-based permissions** (local accounts or
**Microsoft Entra ID SSO**), a **REST API with webhooks** and **exports of everything** (Excel, CSV, JSON).

Runs anywhere with **Docker**, on **Azure** with one click, or as a hardened enterprise setup on Azure with
**Terraform** (managed identities, no passwords at all).

**🇩🇪 Deutsche Anleitung: [docs/SETUP.de.md](docs/SETUP.de.md)**

---

## Installation

Pick **one** of the four ways. You do not need any IT knowledge for ways 1–3.

| | Way | Good for | Sign-in | Effort |
|---|---|---|---|---|
| 1 | [**Windows, one double-click**](#way-1-windows--try-it-with-one-double-click) | trying it out on your own PC | e-mail + password | ≈ 2 minutes |
| 2 | [**Docker**](#way-2-docker-on-your-own-computer-or-server) | small companies, your own server | e-mail + password | ≈ 10 minutes |
| 3 | [**Azure in a few clicks**](#way-3-microsoft-azure-in-a-few-clicks) | running it in the cloud without IT knowledge | e-mail + password | ≈ 20 minutes, ≈ 30–45 €/month |
| 4 | [**Azure with Terraform**](#way-4-azure-with-terraform-for-it-teams) | companies with Microsoft 365 / Entra ID | Microsoft account (SSO) | ≈ 1–2 hours, for IT staff |

With ways 1–3 the **first person who opens the CMDB creates the administrator account**, so open it right
after the installation. You can add the sign-in with Microsoft later, directly in the app – see
[Add Microsoft sign-in later](docs/SETUP.md#add-microsoft-sign-in-later).

### Way 1: Windows – try it with one double-click

For trying it out on your own Windows PC: nothing to install, no administrator rights, no Docker.

1. **Download** [`Infrastruktur-CMDB-Windows.zip`](https://github.com/alexrsntr/infrastruktur-cmdb/releases/latest/download/Infrastruktur-CMDB-Windows.zip).
2. **Unpack it:** right-click the file → *Extract All…* → *Extract*.
3. **Double-click `Start CMDB.cmd`** in the unpacked folder. If Windows asks whether to run the file, click
   *Run* (or *More info* → *Run anyway*).
4. After about a minute your browser opens <http://localhost:8080> – create your administrator account. Done!

The CMDB starts with **fictitious demo data** – 6 plants with buildings, floor plans, racks, about 180 devices,
connections, activities and a stretched data center – so you can look around right away. Nothing in it is real.
To start with an empty CMDB instead, see `README.txt` in the unpacked folder.

**Stop:** close the black window. **Data** is kept in the folder `data` next to it (copy it as a backup, delete it
to start from scratch). Only this computer can open the CMDB – for several users use way 2, 3 or 4.

### Way 2: Docker on your own computer or server

1. **Install Docker Desktop** from <https://www.docker.com/products/docker-desktop/> and start it
   (on a Linux server: install [Docker Engine](https://docs.docker.com/engine/install/)).
2. **Create a folder**, for example `cmdb` on your desktop.
3. **Download the file** [`docker-compose.yml`](https://raw.githubusercontent.com/alexrsntr/infrastruktur-cmdb/main/docker-compose.yml)
   (right-click the link → *Save link as…*) and save it in that folder.
4. **Open a terminal in that folder:**
   - *Windows:* open the folder in Explorer, click into the address bar, type `cmd` and press Enter.
   - *Mac:* open the *Terminal* app, type `cd ` (with a space), drag the folder into the window and press Enter.
5. **Start the CMDB** – type this and press Enter:
   ```bash
   docker compose up -d
   ```
   The first start downloads everything and takes a few minutes.
6. **Open <http://localhost:8080>** in your browser and create your administrator account. Done!

| What | How (in the terminal, in the same folder) |
|---|---|
| Stop | `docker compose down` – your data is kept |
| Start again | `docker compose up -d` |
| Update to the newest version | `docker compose pull` and then `docker compose up -d` |
| Backup | `docker compose exec db pg_dump -U cmdb cmdb > cmdb-backup.sql` |

> **Use it from other computers:** colleagues open `http://<name-of-this-computer>:8080`. Change
> `APP_BASE_URL` in `docker-compose.yml` to that address (used for links in e-mails). The connection is not
> encrypted – use this only in your company network, or put an HTTPS reverse proxy in front (then also set
> `TRUST_PROXY: 1` next to `APP_BASE_URL`, so that the CMDB sees the real client addresses).

### Way 3: Microsoft Azure in a few clicks

You need an Azure subscription in which you may create resources (role *Contributor* or *Owner*). There are two
variants – pick one:

| Variant | Reachable from | Button |
|---|---|---|
| **Private network** (recommended for companies) | only your company network: web app and database get private endpoints in a virtual network you choose | [![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Falexrsntr%2Finfrastruktur-cmdb%2Fmain%2Fazure%2Fprivate%2Fazuredeploy.json/createUIDefinitionUri/https%3A%2F%2Fraw.githubusercontent.com%2Falexrsntr%2Finfrastruktur-cmdb%2Fmain%2Fazure%2Fprivate%2FcreateUiDefinition.json) |
| **Public** (simplest) | the internet (sign-in required) – for people without a company network | [![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Falexrsntr%2Finfrastruktur-cmdb%2Fmain%2Fazure%2Fazuredeploy.json/createUIDefinitionUri/https%3A%2F%2Fraw.githubusercontent.com%2Falexrsntr%2Finfrastruktur-cmdb%2Fmain%2Fazure%2FcreateUiDefinition.json) |

1. Click the button of your variant and sign in.
2. **Basics:** choose your **subscription**, a **resource group** (or *Create new*, e.g. `cmdb`) and a **region**.
   Optionally enter your company name and a web address.
3. **Networking** (private variant only):
   - **Virtual network:** pick an existing one or create a new one. Only networks in the selected region are listed.
   - **Private endpoints:** pick a subnet with free addresses – it can be shared with other resources.
   - **App Service integration subnet:** Azure requires a separate, empty subnet through which the web app reaches
     the database. Leave *Create a new subnet* selected and enter a free address range inside the network, e.g.
     `10.0.1.0/28` – the deployment creates it (delegated to `Microsoft.Web/serverFarms`, with a network
     security group). Alternatively choose an existing empty, delegated subnet.
   - **Private DNS zones:** *Create new* for a network with Azure DNS; *Use existing* if your company has central
     zones (e.g. in a hub – enter the resource IDs of `privatelink.azurewebsites.net` and
     `privatelink.postgres.database.azure.com`); *None* if Azure Policy creates the DNS records.
4. Click **Review + create**, then **Create**, and wait until *Your deployment is complete* appears (about 15 minutes).
5. Click **Outputs** on the left – `cmdbUrl` is the address of your CMDB. Open it (private variant: from your
   company network) and create your administrator account. Done!

Passwords and keys are generated automatically. What you get: an App Service (Linux, B1) running the CMDB
container and an Azure Database for PostgreSQL (Burstable B1ms, daily backups for 7 days) – about 30 € per month,
plus about 15 € for the two private endpoints in the private variant. **Update** to the newest version: open the
web app (`cmdb-…`) in the Azure portal and click **Restart**. **Remove everything:** delete the resource group
(a virtual network you selected in another resource group is not touched).

### Way 4: Azure with Terraform (for IT teams)

The enterprise setup: sign-in with **Microsoft Entra ID** (single sign-on, roles from Entra groups), no
passwords anywhere (managed identities), Key Vault, Blob Storage for files, monitoring and optional private
networking. All tools are already installed in the [Azure Cloud Shell](https://shell.azure.com) (choose *Bash*).

```bash
git clone https://github.com/alexrsntr/infrastruktur-cmdb.git && cd infrastruktur-cmdb
cp infra/terraform/terraform.tfvars.example infra/terraform/terraform.tfvars
az ad signed-in-user show --query "{object_id:id, upn:userPrincipalName}"   # your IDs for the next step
nano infra/terraform/terraform.tfvars
```

In `terraform.tfvars` fill in at least: `subscription_id` (`az account show --query id -o tsv`), your object ID
in `terraform_principal_object_ids`, your e-mail in `bootstrap_admins`, and `postgres_entra_admin`
(simplest: yourself – `object_id` = your object ID, `name` = your UPN, `type = "User"`). Save with *Ctrl+O*, *Enter*, *Ctrl+X*.

```bash
terraform -chdir=infra/terraform init
terraform -chdir=infra/terraform apply                                # type "yes"
eval "$(terraform -chdir=infra/terraform output -raw grant_db_access_command)"
curl -fLO https://github.com/alexrsntr/infrastruktur-cmdb/releases/latest/download/infrastruktur-cmdb-app.zip
az webapp deploy --type zip --src-path infrastruktur-cmdb-app.zip \
  -g "$(terraform -chdir=infra/terraform output -raw resource_group_name)" \
  -n "$(terraform -chdir=infra/terraform output -raw web_app_name)"
terraform -chdir=infra/terraform output -raw web_app_url              # open this address
```

Then, in the Azure portal → *Microsoft Entra ID* → *Enterprise applications* → *Infrastruktur CMDB*:
*Permissions* → **Grant admin consent**, and *Users and groups* → **Add user/group** → choose a role for your
colleagues. Remote Terraform state, GitHub
Actions (automatic deployments), groups and go-live checklist: **[docs/SETUP.md](docs/SETUP.md)** and
**[docs/AZURE.md](docs/AZURE.md)**.

---

## Features

| Area | What you get |
|---|---|
| **Navigation** | *Home, Plants, Devices, Applications, Certificates, Racks, Activities*; device views per type, global search (hostname, IP, serial, MAC, tag, plant …); reusable device tags with suggestions and a tag filter in device lists |
| **Maps** | Plant page: **Google Maps** for the plant address (or its coordinates) with a link to open it in Google Maps · built-in world map of all plants (no external map service; optionally your own tile server) · per-floor **floor plans** (PNG/JPEG/WebP upload) with drag-and-drop placement of assets and racks, type filter, legend, print view |
| **Site plans & pictures** | Upload pictures of a plant (site plan, aerial photo, hall or office photos) and place **access points, switches and other devices, buildings and text labels** on them by click & drag. Every image in *Files* can be turned into such a plan; the device page lists the pictures it is shown on |
| **Infrastructure** | 15 device types in six categories – network (switch, router, firewall, access point, Wi-Fi controller), compute & storage (server, storage, VM), power (UPS, PDU), production (OT devices: PLC, industrial PC, HMI), endpoints (printer, camera) and **cabling** (copper / fibre: backbone, riser, horizontal, trunk and patch cabling with category, A/B side, length, measurement), plus *other* – with common master data (IP, MAC, FQDN, serial, model, owner, cost center, warranty …) and type-specific fields. Administrators **hide types** they do not need and **add their own fields per type** (*Settings → Device types*); plant pages only show the types in use |
| **Lifecycle** | Warranty end, **vendor support end**, **end of life**, support contract and *last seen on the network*. **Needs attention** on the home page (warranty ends soon / ended, out of support, end of life, not seen lately) with a matching filter in the device list |
| **Scorecard** | Every plant gets a **scorecard**: each area (WAN, network, switches, Wi-Fi, firewall, servers, racks, cabling, power, server room, documentation – areas can be renamed and added) is rated with **1–5 points** and a comment; total points and average on the plant page and on the plant cards. Only **administrators** create and rate it, everyone with access to the plant sees it; every rating is in the change history |
| **WAN lines** | WAN / internet lines per plant (*Network* tab): line, technology (MPLS, LIA, SD-WAN, LTE …), provider / product, bandwidth, circuit ID, contract end |
| **Certificates** | SSL/TLS, wildcard, CA, VPN, client and code-signing certificates with **expiry date**, **one or more responsible persons** and the plant, application and device they belong to. Counters and filters for expired / expiring certificates, history of changes and sent reminders. **E-mail reminders** to every responsible person (and further addresses) e.g. 60/30/14/7/1 days before expiry and once after, plus a weekly **overview e-mail** to the central recipients (*Settings → Certificate notifications*). After a renewal the new expiry date starts the reminders again |
| **Database storage warning** | The app measures every hour how full the PostgreSQL server is. Administrators see a **banner** from 80 % and get an **e-mail** once at 80 % and once at 90 % (thresholds, storage size and recipients under *Settings → Database storage*, with the largest tables) – before Azure switches the database to read-only at 95 % |
| **Network & IPAM** | **Ports** per device (bulk creation such as `Gi1/0/1-48`) with a **cable** to the port at the other end (one cable label for both ends), access/trunk VLANs; **VLANs** and **IP subnets** per plant with used and free addresses, next free IP, **duplicate IPs** and addresses outside every subnet (*Network* tab of a plant) |
| **Applications & impact** | Business applications / IT services with criticality, owner, **license** (yes/no and valid until, highlighted when it expires within 90 days or has expired, listed under **Needs attention** on the home page, filter in the list) and the devices they run on. **If this device fails**: every device page lists the devices and applications that depend on it (recursively over uplink, runs on, powered by, depends on); every application lists the infrastructure it needs. **Documents & contracts** on every application: contracts, license certificates, SLAs, manuals … (upload, preview, ZIP download) |
| **Auto-discovery** | The CMDB scans the networks itself with **SNMP v2c/v3** (serial number, model, firmware from ENTITY-MIB, ports from IF-MIB, neighbours from LLDP-MIB; vendors such as Extreme Networks, HPE and Aruba recognised) and reads **Active Directory** computer objects (by default only servers). Known devices are matched (serial → MAC → host name → IP) and only empty fields are filled; new ones wait in the **Discovered devices** inbox. Scheduled, credentials encrypted |
| **VM inventory** | One entry per virtual machine, merged by name from **Active Directory**, **Azure Arc / Azure** (Resource Graph, managed identity), **patch management** (ManageEngine, cloud or on-premises) and **backup** (Rubrik Security Cloud) – no query per hypervisor. Shows where each VM is found and where it is missing (not in backup, no patch agent, not in Arc), plant from the name prefix, review of unclear cases, "Check connection" with hints. See [docs/VIRTUAL_MACHINES.md](docs/VIRTUAL_MACHINES.md) |
| **API & webhooks** | REST API for everything with **API tokens** (role and plant scope per token), **webhooks** with HMAC signature and retries (transactional outbox), **ticket links** per device and **monitoring status** reported by Zabbix, PRTG, Checkmk & co. – see [docs/API.md](docs/API.md) |
| **QR labels** | Printable labels (A4 sheet or label printer) for one device or a whole list; the QR code opens the device page |
| **Data quality** | Score per device and overall, gaps per rule (no serial number, location, IP, warranty, responsible person …) and duplicates of serial numbers, MAC and IP addresses – each with a link to the affected devices |
| **Racks** | Racks and wall cabinets per building (height in U, numbering direction). **Front view** with devices at their units, plus patch panels, cable management, UPS, PDUs and shelves. Click a free unit to mount a device, click a device to move/unmount it; collision check (no two things in the same U). Building tab with all racks side by side, rack list with free capacity, rack export incl. unit-by-unit elevation |
| **Server rooms / data centers** | Document the server room of a plant in one step (building + room – its racks are assigned automatically) and group server rooms into data centers. A **stretched** data center spans two buildings (site A / site B, optional witness): the diagram shows both rooms side by side with their racks and devices, the fibre/WAN links between the rooms, the device connections across the sites (e.g. core switch A ↔ core switch B with ports) and clusters whose hosts run in both rooms. Racks are assigned automatically by building and room; export as Excel/CSV/JSON |
| **Relations** | Uplink, runs on, connected to, depends on, redundant with, **powered by** (device → UPS) – including port documentation (e.g. AP `eth0` → switch `Gi1/0/12`, VM → ESX host) |
| **Attachments** | Files on plants, buildings, floors, racks, devices and applications: photos (gallery with preview), data sheets, contracts, configuration backups. Pictures can be marked as **plan** to place devices on them. Type detection from the file content, executables/scripts/web pages blocked, plant scope enforced, files served with safe headers. Download all files of an object or a plant as **ZIP**. Stored in **Azure Blob Storage** (managed identity, versioning + soft delete) or the database for development |
| **Notes** | Free-text notes on plants, buildings, floors and assets; pinning; author-only editing |
| **Activities** | Maintenance, incidents, changes, installations, inspections, replacements with status, assignee and due date; overdue highlighting; global activity board |
| **History & audit** | Field-level change history for every object (who/what/when, old → new). Global audit log (incl. logins & exports) for administrators |
| **Permissions** | 5 roles (Admin, Editor, **Local administrator**, Operator, Viewer), managed in the app, from **Entra ID app roles** or from **Entra groups** mapped to roles, plus optional **plant scoping** per user (e.g. a technician only sees plant MUC) |
| **Export** | Every list exports to **Excel / CSV / JSON** with the current filters. Complete workbook (one sheet per entity & asset type), plant dossier, asset dossier, audit log, users. CSV with `;` (Excel DE) or `,`, formula-injection safe |
| **Import** | Excel/CSV import of **devices** and **plants** (same columns as the export) with **dry run** validation, upsert by ID or type+name (plants: ID or code), per-row error report, templates |
| **Warranty e-mails** | Daily digest e-mail of devices whose warranty/support ends in e.g. 90/30/7 days (and once when expired). Global recipients plus recipients per plant. Each device is reported once per stage; safe with several app instances. SMTP server configured in the app (*Administration → Settings*), password stored encrypted. Preview, "send now", test e-mail and send history |
| **Dashboard** | Greeting with the first name (also for directory names such as “Last, First”), KPIs per device type in use, devices that need attention, expiring certificates, upcoming activities, recent changes |
| **Appearance** | **Light and dark mode** (or follow the operating system) – switch with the sun/moon button in the header |

## Roles & permissions

| Permission | Viewer | Operator | Local admin | Editor | Admin |
|---|:-:|:-:|:-:|:-:|:-:|
| Read everything in scope, export | ✔ | ✔ | ✔ | ✔ | ✔ |
| Notes & activities, change asset status, files | | ✔ | ✔ | ✔ | ✔ |
| Report monitoring status, link tickets | | ✔ | ✔ | ✔ | ✔ |
| **Change existing** devices, plants, buildings, floors, racks, server rooms, applications, certificates, ports, VLANs, subnets, WAN lines; move devices and racks on floor plans and devices in racks | | | ✔ | ✔ | ✔ |
| **Add and delete** devices, relations, buildings, floors, floor plans, racks, applications, certificates, ports, cables, VLANs, subnets, WAN lines; import; review discovered devices | | | | ✔ | ✔ |
| Create plants (only users without plant restriction) | | | | ✔ | ✔ |
| Create and rate **plant scorecards** | | | | | ✔ |
| Delete plants, user management, global audit log, settings & e-mail notifications, device types, API tokens, webhooks, discovery sources | | | | | ✔ |

* **Local administrator** (`CMDB.LocalAdmin`): the IT contact of a plant. Always needs a plant scope – they only see
  their plants (an empty scope means *no* plant, never all) and keep the existing entries there up to date, but cannot
  add or delete anything.

* **Sign-in** (`AUTH_MODE`): `local` = e-mail + password accounts managed by the administrators in the app
  (Docker and the Azure one-click setup) – Microsoft Entra ID can be added later in the app
  (*Administration → Settings → Microsoft Entra ID*, no restart); `entra` = Microsoft Entra ID single sign-on
  configured by environment variables (Terraform).
* With Entra ID the role is determined at every sign-in: **app role** in the token (`CMDB.Admin`, `CMDB.Editor`,
  `CMDB.LocalAdmin`, `CMDB.Operator`, `CMDB.Viewer`, assigned in *Enterprise applications*) > **Entra group mapped to a role**
  (*Users & permissions → Microsoft Entra ID*, memberships read with Microsoft Graph, optional plant scope) >
  role set in the app > `DEFAULT_ROLE`. If several apply, the highest role of that source wins.
* Local accounts: the first visitor creates the administrator; administrators add users with an initial
  password and can reset passwords; everyone can change their own password (user menu). Passwords are
  stored as scrypt hashes, sign-in attempts are rate-limited.
* **Plant scope** is managed in the app (*Administration → Users & permissions*). Empty scope = all plants.
  Scoped users only see, search, export and change objects of their plants.
* Every permission is enforced **server side**; the UI only hides what you cannot do.

## Architecture

```
Browser (React 19 + Ant Design 6 + Leaflet)
   │  HTTPS, session cookie (HttpOnly, SameSite=Lax) + CSRF header
   ▼
Azure App Service (Linux, Node 26) ── Express 5 API + static SPA
   │   • OIDC auth-code + PKCE via MSAL (client secret OR managed identity as federated credential)
   │   • sessions stored in PostgreSQL (scale-out ready)
   │   • Entra token for PostgreSQL acquired via managed identity, refreshed automatically
   ▼
Azure Database for PostgreSQL Flexible Server (Entra-only auth)
```

* `server/` – Express API (TypeScript, bundled with esbuild), SQL migrations (`server/db/migrations.ts`)
* `web/` – React SPA (Vite)
* `shared/model.ts` – domain model shared by API and UI: roles/permissions, asset types & fields, enums, DTOs;
  `shared/network.ts`, `applications.ts`, `integrations.ts`, `discovery.ts`, `quality.ts`, `scorecard.ts`, `certificates.ts` for the newer areas
* `server/discovery/` – SNMP and Active Directory collectors, matching and scheduling
* `server/vms/` – VM inventory: connectors (AD, Azure Arc / Azure, ManageEngine, Rubrik), merging by name, connection check, scheduling
* `server/services/webhooks.ts` – webhook dispatcher (outbox, HMAC signature, retries)
* `tests/` – API tests (Vitest + Supertest against a real PostgreSQL)
* `infra/terraform/`, `scripts/`, `.github/workflows/`, `docs/AZURE.md` – Azure infrastructure (Terraform), Entra setup, CI/CD

## Development

To work on the code (not needed to run the CMDB – see [Installation](#installation)):

Prerequisites: Node.js 26 LTS (22 or newer works), PostgreSQL 14+ (16 recommended).

```bash
# 1. database
createuser -P cmdb            # password: cmdb
createdb -O cmdb cmdb
createdb -O cmdb cmdb_test    # for the tests

# 2. app
cp .env.example .env          # AUTH_MODE=dev → login picker with demo personas
npm install
npm run seed                  # schema + demo data (6 fictitious plants, floor plans, ~160 CIs)
npm run dev                   # API on :3000, UI on http://localhost:5173
```

In **dev mode** the login page offers five personas (Admin, Editor, Local administrator and Operator restricted to
plant MUC, Viewer). Dev mode is refused when `NODE_ENV=production`.

| Command | |
|---|---|
| `npm run dev` | API (tsx watch) + Vite dev server with proxy |
| `npm test` | API test suite (uses `TEST_DATABASE_URL`, default `postgres://cmdb:cmdb@localhost:5432/cmdb_test`) |
| `npm run typecheck` | TypeScript for server and web |
| `npm run build` | `dist/server.mjs` + `dist/public/` |
| `npm start` | production server |
| `npm run migrate` | apply DB migrations (also done automatically on start) |
| `npm run seed [-- --force]` | demo data (`--force` wipes CMDB tables first – never in production) |

## Configuration

All settings are environment variables – see [`.env.example`](.env.example) for the full, commented list.
The most important ones for Azure:

| Variable | Example | |
|---|---|---|
| `NODE_ENV` | `production` | |
| `APP_BASE_URL` | `https://cmdb-prod.azurewebsites.net` | used for the OIDC redirect URI `…/auth/callback` |
| `SESSION_SECRET` | Key Vault reference | ≥ 32 characters |
| `TRUST_PROXY` | `1` | number (or addresses) of the reverse proxies in front of the app; default: `1` on Azure App Service, otherwise none. Set it when you put nginx, Caddy, Traefik … in front – without it all users share one sign-in rate limit, with a wrong value clients can fake their address |
| `AUTH_MODE` | `entra` | `entra` (Microsoft sign-in) or `local` (e-mail + password) |
| `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID` | | app registration (with `AUTH_MODE=local` optional: configured in the app; a variable that is set always wins) |
| `ENTRA_USE_MANAGED_IDENTITY` | `true` | secretless: managed identity as federated credential (else `ENTRA_CLIENT_SECRET`) |
| `ENTRA_REQUIRE_APP_ROLE` | `true` | reject users without a CMDB app role |
| `BOOTSTRAP_ADMINS` | `admin@yourdomain.com` | UPNs that are always admin |
| `LOCAL_LOGIN_EMERGENCY` | `true` | break-glass: administrators can sign in with their password even if password sign-in is turned off |
| `DB_AUTH` | `entra` | PostgreSQL password = Entra token of the managed identity |
| `PGHOST`, `PGDATABASE`, `PGUSER` | `…postgres.database.azure.com`, `cmdb`, `<identity name>` | |
| `PGSSLMODE` | `require` | |
| `AZURE_CLIENT_ID` | | client ID of the user-assigned managed identity |
| `STORAGE_DRIVER` | `azure-blob` | where attachment files are stored (`database` for development) |
| `AZURE_STORAGE_ACCOUNT_URL`, `AZURE_STORAGE_CONTAINER` | `https://<account>.blob.core.windows.net/`, `attachments` | Blob Storage via managed identity (`AZURE_STORAGE_CONNECTION_STRING` for Azurite) |
| `ATTACHMENT_MAX_MB` | `50` | maximum size of one uploaded file |
| `SETTINGS_ENCRYPTION_KEY` | Key Vault reference | encrypts secrets stored in the app settings (SMTP password) |
| `NOTIFICATIONS_SCHEDULER` | `true` | daily warranty e-mails (App Service *Always On* must be enabled) |
| `MAP_TILE_URL` | OSM / Azure Maps / internal | map tiles (allowed automatically in the CSP) |
| `BRAND_NAME`, `APP_NAME`, `BRAND_PRIMARY_COLOR` | `Example Corp`, `IT Infrastructure`, `#2563eb` | your corporate look (defaults: `Infrastruktur`, `IT Infrastructure`, `#2563eb`) |

**New here? Start with the [setup guide](docs/SETUP.md)** ([Deutsch](docs/SETUP.de.md)). Deployment step by step (Terraform, app registration, database grants, GitHub Actions): **[docs/AZURE.md](docs/AZURE.md)**. E-mail notifications: **[docs/NOTIFICATIONS.md](docs/NOTIFICATIONS.md)**. Backlog: **[docs/BACKLOG.md](docs/BACKLOG.md)**.

## Exports & import

* `GET /api/export/<dataset>?format=xlsx|csv|json[&filters]` – datasets: `assets`, `plants`, `buildings`,
  `floors`, `relations`, `notes`, `activities`, `audit` (admin), `users` (admin). Asset filters are the same
  as in the list (`type`, `plantId`, `buildingId`, `status`, `criticality`, `q`, …). CSV uses `;` by default, `&sep=comma` for `,`.
* `GET /api/export/full?format=xlsx|json[&plantId=…]` – complete workbook or plant dossier.
* `GET /api/export/asset/<id>?format=xlsx|json` – asset dossier incl. relations, notes, activities, history.
* `GET /api/export/racks`, `/api/export/rack-contents` (filters `plantId`, `buildingId`, `rackId`) and
  `GET /api/export/rack/<id>?format=xlsx|json` – one rack with a unit-by-unit elevation sheet (for the rack door).
* `GET /api/export/attachments?format=…[&plantId|&entityType&entityId]` – list of files with download links;
  `GET /api/export/files.zip?entityType=…&entityId=…` or `?plantId=…` – the files themselves as ZIP (one folder per object).
  The full export, plant dossier and asset dossier contain an *Attachments* sheet.
* `POST /api/import/assets?dryRun=true|false` (multipart `file`, `.xlsx`/`.csv`) – columns as in the export;
  plants/buildings by code, floors and racks by name, rack unit as `12` or `12-13`; dates `YYYY-MM-DD` or `DD.MM.YYYY`.
  For existing devices only the columns that are in the file are changed (an empty cell clears the value); columns
  that are missing keep their current values.

All exports respect the user's plant scope and are written to the audit log.

## Security notes

* Server-side RBAC + plant scoping on every endpoint; field validation with zod; parameterised SQL only.
* OIDC authorization code flow with PKCE, state & nonce validation, tenant check; session fixation protection.
* CSRF token required for all state-changing API calls; strict CSP (Helmet), HSTS in production.
* Floor plans are validated by magic bytes (PNG/JPEG/WebP only) and served with a sandboxing CSP.
* CSV exports neutralise spreadsheet formulas.
* No secrets in code: PostgreSQL via managed identity; Entra client credential via managed identity (FIC) or Key Vault.

## Extending

* **Own fields for a device type**: no code needed – *Administration → Settings & e-mail → Device types → Own fields*.
* **New asset type**: add it to `ASSET_TYPES` in `shared/model.ts` (label, short label, category, hint, fields, icon in
  `web/src/components/icons.tsx`) and extend the `type` CHECK constraint with a new migration in `server/db/migrations.ts`.
  Forms, tables, exports and import pick it up automatically.
* **New built-in fields for a type**: add them to the type's `fields` – they are stored in the `attributes` JSONB column, no migration needed.
* **Other systems**: use the [REST API](docs/API.md) with an API token, or webhooks to be told about every change.

## Contributing

Issues and pull requests are welcome. Please run `npm run typecheck` and `npm test` before opening a pull
request and describe the change and its motivation. Report security problems privately (see the repository's
*Security* tab) instead of opening a public issue.

## License

[MIT](LICENSE)
