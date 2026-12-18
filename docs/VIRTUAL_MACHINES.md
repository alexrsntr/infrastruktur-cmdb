# VM inventory

One entry per virtual machine – merged by name from the tools that already know your VMs:

| Source | What it adds |
| --- | --- |
| **Active Directory** (LDAPS, one source per domain) | computer object, OU, operating system, last logon |
| **Azure Arc & Azure VMs** (Azure Resource Graph) | Arc-enabled servers (status, hardware → platform, cores, RAM, IP) and native Azure VMs (size, power state, IP) |
| **Patch management** (ManageEngine Endpoint Central / Patch Manager Plus, cloud or on-premises) | agent, last contact, missing patches |
| **Backup** (Rubrik Security Cloud) | protected VMs per platform, SLA domain, newest snapshot |
| **Monitoring** (Checkmk 2.0 or newer, REST API) | monitored hosts, host state (UP / DOWN), service problems, folder; per VM CPU and RAM (Ø 7 days) and free disk space |
| **Push API** | anything else – your own script reports VMs with an API token |

The hypervisors (VMware, Hyper-V, HPE VM Essentials) are **not** queried one by one: the platform is derived
from the Arc hardware information (e.g. `VMware, Inc.` → VMware vSphere) and from the backup object type.

Menu **VMs** shows the list with one chip per source (green found · orange outdated / offline · red missing ·
dashed not expected), the gaps and filters. A VM's device page shows what every source reports and where they
disagree – one card per source. If a source knows the VM more than once (e.g. Rubrik has a Hyper-V replica or a host
that is registered twice), the card lists every object with its location instead of showing the source twice.
A source that is set up but has not delivered any data yet (never ran, sign-in failed, empty list) gets a dashed
"no data yet" card with the result of its last run (the error text for administrators only).
**VMs → Sources & review** is where administrators connect the sources and where editors decide
the cases that are not clear.

## How findings are merged

1. **Name**: domain and letter case are ignored (`mucvmsql02.corp.example.com` = `MUCVMSQL02`).
   Names with an addition (`MUCVMERP01 (old)`, `MUCVMERP01_restore`) are never merged automatically.
2. Order: a link made by hand stays → the same Azure resource id → exactly one VM with this name →
   (not a VM) exactly one other device with this name → create a new VM → otherwise **To review**.
3. **New VMs are created** when the name matches the **VM name pattern** (default `^[A-Z0-9]{3}VM`:
   three-letter location code, then `VM`, e.g. `DETVMIT2`) or the source knows it is virtual (Arc hardware,
   backup VM object, Azure VM). Every source counts – Active Directory as well. Switch it off per source if needed.
4. **Plant** = the first three letters of the name compared with the plant codes. Unknown codes go to review.
5. The CMDB keeps its values: sources only fill **empty** fields (FQDN, OS, IP, platform, vCPU, RAM) and
   move "last seen" forward. Differences are shown, never written.
6. A VM a source no longer reports is marked "no longer reported since …" – nothing is ever deleted or retired.
   A run that could only read part of the data (or nothing at all) never marks VMs as missing.
7. Never merged automatically (→ review): the same name in two AD domains, several VMs with the name, a name that
   belongs to a physical device, an unknown location code, names with an addition.
8. **Ignore automatically**: generated machines – Azure Databricks cluster nodes, Kubernetes (AKS) nodes, names of
   32 hex characters – are ignored before all of the above: never created, never in *To review*, listed under
   *Ignored* with the rule that matched. Default rules: Azure tag `Vendor=Databricks`, resource group
   `^databricks-rg-` or `^MC_`, name `^[0-9A-F]{32}$`. Add your own (name or resource group as regular expression,
   Azure tag as `Key` or `Key=Value`). Saving applies them to everything already found; a removed rule gives its
   findings back for matching. A VM that is already linked or was ignored by hand stays as it is; *Create VM anyway*
   or *Link to…* on an ignored finding overrides the rule for that one machine.

Rules (name pattern, plant code letters, "outdated after" days, backup age, platform rules, ignore rules) are under
**VMs → Sources & review → Rules**.

**Exceptions** per VM (device fields): *Backup enabled = No*, *Excluded from patch management*,
*Not in Azure Arc on purpose*, *Not monitored on purpose* – the VM then no longer shows that gap.

## Setting up the sources

Every source has **Check connection**: DNS → TCP → TLS certificate → sign-in → test query → data fields, each
with a hint what to do when it fails. Nothing is stored by the check.

### Active Directory

* A normal domain user is enough (read access to computer objects), e.g. `svc-cmdb-read`.
* Search base `DC=corp,DC=example,DC=com`, one source per domain. Tick *Only computers with a server operating
  system* – otherwise every client of the domain ends up under "Not VMs".
* The web app must reach the domain controller and resolve its name
  (in Azure: VNet DNS servers that resolve the on-premises zone, firewall / NSG rule from the integration subnet).
* Three ways to connect – the first one is recommended:

  | URL / setting | Encrypted | Certificate checked | Notes |
  | --- | --- | --- | --- |
  | `ldaps://dc:636` + **Trust this certificate** | yes | yes | *Check connection* shows the chain the domain controller sends (e.g. "server ← Sub CA 1"); one click trusts its issuing CA (or the server certificate). No export, no root CA needed; the host name is still checked. Alternatively paste your CA certificate(s) as PEM. |
  | `ldaps://dc:636` + *Do not check the certificate* | yes | no | anyone in between could pretend to be the domain controller and read the password |
  | `ldap://dc:389` | **no** | – | the password is sent in clear text; many domain controllers refuse it (LDAP signing policy, error 8 *strongerAuthRequired*) |

### Azure Arc & Azure VMs

Recommended: the **managed identity** of the web app – no password.

```bash
# system-assigned identity of the web app
az webapp identity assign -g <resource-group> -n <web-app>
# read access to everything below a management group (or repeat per subscription with --scope /subscriptions/<id>)
az role assignment create --assignee <principalId> --role Reader \
  --scope /providers/Microsoft.Management/managementGroups/<management-group-id>
```

* Outbound HTTPS to `management.azure.com` (the managed identity token comes from the App Service itself).
* Local tests (outside Azure): an app registration with client secret and the same Reader role;
  outbound to `login.microsoftonline.com` as well.
* Empty subscription list = every subscription the identity can read.

### Patch management (ManageEngine)

**Cloud (Zoho):**

1. Zoho API console of your data centre (e.g. `https://api-console.zoho.eu`) → *Self Client* → client ID and secret.
2. *Generate code* with the read scopes – Endpoint Central: `DesktopCentralCloud.Common.READ,DesktopCentralCloud.PatchMgmt.READ`,
   Patch Manager Plus: `PatchManagerPlusCloud.Common.READ,PatchManagerPlusCloud.PatchMgmt.READ`.
3. Exchange the code once for a refresh token:
   `curl -X POST "https://accounts.zoho.eu/oauth/v2/token?grant_type=authorization_code&client_id=…&client_secret=…&code=…"`
4. Source: server URL = the address of your console (e.g. `https://endpointcentral.manageengine.eu`),
   accounts URL of the same data centre (`https://accounts.zoho.eu`), client ID, secret, refresh token.

**On-premises:** *Admin → Integrations → API Explorer → Authentication* → API token of a technician with read rights;
URL `https://<server>:8383` (HTTPS only); outbound 8383/TCP from the web app; CA certificate if the server uses an internal CA.

Field names differ between products and builds: everything that cannot be read becomes a **warning of the run**
(VMs → Sources & review → Runs), the VMs are merged anyway. *Raw data* on the device page (administrators) shows the exact record.

### Backup (Rubrik Security Cloud)

1. RSC → *Settings → Users → Service accounts* → new service account with a **read-only** role
   (view inventory / protected objects).
2. Source: URL `https://<organisation>.my.rubrik.com`, client ID and client secret of the service account.
3. Outbound HTTPS to the RSC address.

Object types that the schema of your RSC version does not know are skipped with a warning; if SLA / snapshot fields
are not available, only names are read. For vSphere, Hyper-V and Nutanix the location (vCenter / SCVMM / cluster / host
and Rubrik cluster) is read as well – it tells two objects with the same name apart. If the schema does not know these
fields, they are left out without a warning.

### Monitoring (Checkmk)

1. Checkmk → *Setup → Users → Add user*: e.g. `cmdb`, tick **Automation secret for machine accounts** and let
   Checkmk generate the secret. Role: one that may see all hosts (Administrator, or a role with
   *See all host and services*) – a user with contact groups only sees their hosts.
2. Source: **site URL** = the address you open Checkmk with, up to the site name, e.g.
   `https://monitoring.example.com/mysite` (with distributed monitoring: the central site – it answers for the
   remote sites as well), automation user and secret. A pasted API address (`…/check_mk/api/1.0`) works too.
3. Outbound HTTPS (443) from the web app to the Checkmk server; CA certificate if it uses an internal CA
   (*Trust this certificate* in *Check connection*).

One request per run reads the hosts with their state (`GET …/check_mk/api/1.0/domain-types/host/collections/all`,
read only). Hosts are merged by name like every other source: VMs are linked or created, other devices with the
same name are linked, everything else lands under *Not VMs*. The chip **Mon** is green for UP, orange for
DOWN / UNREACHABLE / not checked yet (gap *Monitoring: host down*), red when a VM is missing in Checkmk
(gap *Not monitored*). A host that is down for longer than *outdated after* days counts as stale. The label
`cmk/vsphere_object:vm` marks a host as a VMware VM; `cmk/os_name` gives the operating system. Older versions
that do not know every column are read with name, address and state only (warning of the run).

**CPU, RAM and disk space** (option *Also read CPU, RAM and disk space of the VMs*, on by default): for every host
that is a VM – known to the CMDB, VM name pattern or VMware label, never printers or switches – the CMDB reads
its services (`GET …/objects/host/<host>/collections/services`) and asks the metrics API for the averages of the
last 7 days (`POST …/domain-types/metric/actions/get/invoke`, Checkmk 2.2 or newer, at the site that monitors the
host – taken from the setup). The VM page then shows in the Checkmk card:

| Fact | From |
| --- | --- |
| CPU Ø 7 days · now | service *CPU utilization*, metric `util` |
| RAM Ø 7 days · now · total | service *Memory*, metric `mem_used_percent` (or `mem_used` as a share of the total) |
| Disk *C:/*, */var* … – free of size (used %) | services *Filesystem …*, current value |

Empty RAM fields of the VM are filled with the total RAM. Per VM these are about three requests (6 at a time),
so a run spends **at most 8 minutes** on them: values younger than 20 hours are kept, the others are read again,
the oldest first – the rest follows in the next run (or click *Run now* again). Until then a VM keeps its last
values. What cannot be read (old version without metrics API, a service missing) becomes a warning of the run –
the rest is stored anyway.

**While a source runs** its card shows what it is doing (e.g. *Checkmk: CPU / RAM / disk 340 / 1100 VMs*) and a
**Cancel** button – nothing of a cancelled run is stored. A run writes a heartbeat every few seconds; a run without
heartbeat for 5 minutes (e.g. the web app was restarted) is shown as interrupted and no longer blocks *Run now*.

### Push API

Create a source of kind *Push API* and an API token with role *Editor* **without plant restriction**, then send the complete list:

```bash
curl -X PUT -H "Authorization: Bearer cmdb_…" -H "Content-Type: application/json" \
  https://cmdb.example.com/api/vm-sources/<source id>/observations \
  -d '{"items":[{"name":"MUCVMSQL02","os":"Windows Server 2022","platform":"Hyper-V","vcpu":4,"ram_gb":16}],"complete":true}'
```

`complete: true` marks VMs missing from the list as "no longer reported" (an empty list never does). Fields: `key`, `name`, `fqdn`, `os`,
`ip`, `platform`, `virtual`, `vcpu`, `ram_gb`, `power` (`on`/`off`), `health` (`ok`/`warn`/`bad`), `health_note`,
`last_activity`, `url`, `facts` (`[["Label","Value"], …]`).

## Network (Azure with private endpoints)

| Destination | Port | For |
| --- | --- | --- |
| `management.azure.com` | 443 | Azure Arc & Azure VMs |
| `login.microsoftonline.com` | 443 | only with app registration (local test) |
| domain controllers | 636 | Active Directory |
| ManageEngine server (on-premises) | 8383 | patch management |
| `*.manageengine.eu` / `accounts.zoho.eu` (your data centre) | 443 | patch management cloud |
| `<organisation>.my.rubrik.com` | 443 | backup |
| Checkmk server | 443 | monitoring |

Behind an HTTP proxy (e.g. local test in the company network): start Node.js with `NODE_USE_ENV_PROXY=1` and
`HTTPS_PROXY=…`.

## Troubleshooting

| Message / step | Cause | Fix |
| --- | --- | --- |
| DNS: *cannot be resolved* | name unknown in this network | check the name; Azure: VNet DNS must resolve on-premises names |
| TCP: *refuses the connection* | wrong port, service down | port 636 / 8383 / 443, service running? |
| TCP: *no answer* | firewall / NSG / missing VPN route | allow the integration subnet → destination |
| TLS: *not trusted* | internal CA or TLS inspection | *Trust this certificate* in the check, or paste the CA certificate(s) (PEM) |
| TLS: *ERR_TLS_CERT_ALTNAME_INVALID* | the name in the URL is not in the certificate | use the name from the certificate (trusting does not help) |
| AD: *strongerAuthRequired* (LDAP 8) | the domain controller requires signing | use `ldaps://` |
| AD sign-in: *Bind DN or password* | wrong account (LDAP 49 / 52e) | full DN or `user@domain`, password |
| Azure: *No managed identity* | identity off, or running outside Azure | turn on the identity; locally use an app registration |
| Azure: *no permission* (403) | Reader missing | role assignment (see above) |
| Azure Arc: *no Arc-enabled servers visible* | Reader missing on the Arc subscriptions | role assignment on the right scope |
| Zoho: *invalid_code* | refresh token invalid / wrong data centre | create a new refresh token, `.eu` vs `.com` |
| ManageEngine 401 / 403 | token or scopes | READ scopes / API permission of the user |
| ManageEngine 404 | wrong URL | console address, API 1.4 |
| Rubrik sign-in failed | secret rotated / account deleted | new secret |
| Checkmk 401 | automation user or secret wrong | Setup → Users → the user → automation secret |
| Checkmk 404 | URL without the site, or Checkmk older than 2.0 | `https://server/<site>` |
| Checkmk: *no hosts visible* | the user only sees the hosts of its contact groups | a role that sees all hosts |
| Backup card shows *This source knows the VM twice* | two Rubrik objects with the same name (Hyper-V replica, host registered via SCVMM and directly, …) | compare *Location*; remove the duplicate registration in Rubrik or exclude the replica from the SLA |
| Device page: *Patch management: no data yet* | the source never delivered (e.g. Zoho *invalid_code*) | see the error on the card and under Runs, *Check connection* |
| Warning *field … missing* | product / build uses other field names | check *Raw data*, the VMs are merged anyway |

Runs, warnings and errors: **VMs → Sources & review → Runs**. Every run and every decision is in the audit log.

## Data and rollback

Tables `vm_source`, `vm_run`, `vm_observation` (migration `027_vm_inventory`). Older versions ignore them, so
going back to an earlier image is safe; VMs that were created stay normal devices. Before going back to a version
without Checkmk (older than migration `031_vm_checkmk`), delete the Checkmk source – older versions do not know
its findings.
