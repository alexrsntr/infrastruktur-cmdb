# VM-Inventar testen

Zwei Wege, die sich ergänzen: erst lokal mit Demo-Daten durchklicken, dann in Azure mit den echten Quellen.
Einrichtung und Fehlerbehebung je Quelle: [VIRTUAL_MACHINES.md](VIRTUAL_MACHINES.md).

## A) Lokal mit dem Windows-Testpaket

1. GitHub → **Actions** → Workflow **Windows package** → letzter Lauf auf `main`
   → unten das Artefakt **windows-package** herunterladen (GitHub-Anmeldung nötig).
   Ab dem nächsten Release ist das VM-Inventar auch im normalen Download enthalten.
2. ZIP entpacken, **`Start CMDB.cmd`** doppelklicken, Administrator anlegen.
   Die Demo-Daten enthalten fünf Demo-Quellen (AD, Arc, Azure, Patch, Backup) und rund 45 VMs mit Lücken
   und Prüffällen.
3. Durchklicken:
   - **VMs**: Kacheln anklicken (z. B. „Not in backup“), Filter nach Werk, Plattform und Lücke.
   - Eine VM öffnen (z. B. `MUCVMMES01`): Karten je Quelle, Feldvergleich, *Raw data* über das ⋮-Menü einer Karte.
   - **VMs → Sources & review**:
     - „To review“: *Merge*, *Create VM* (Werk wählen), *Link to…*, *Ignore*; unter „Ignored“ geht *Match again*.
     - *Rules*: Namensmuster, Werkskürzel-Länge und Plattform-Regeln.
   - Startseite: Karte „VM inventory“.
4. Echte Quellen gehen auch lokal, wenn der PC im Firmennetz ist:
   - **Active Directory**: `ldaps://<DC>:636`, Lese-Konto
   - **ManageEngine**: Cloud oder eigener Server
   - **Rubrik Security Cloud**: Service-Account
   - **Azure Arc**: lokal gibt es keine Managed Identity, deshalb *App registration with secret* mit der Rolle
     *Reader* auf den Subscriptions
   - Jede Quelle zuerst mit **Check connection** prüfen, dann **Run now**.

## B) In Azure

Das VM-Inventar ist auf `main`, also im Image **`ghcr.io/alexrsntr/infrastruktur-cmdb:latest`**.

1. **Vorher**: Uhrzeit notieren. Der PostgreSQL Flexible Server kann per Point-in-Time-Restore auf diesen
   Zeitpunkt zurück, falls nötig.
2. Web-App **neu starten**, dann zieht sie das neue `:latest`.
   - Beim Start legt Migration `027_vm_inventory` drei neue Tabellen an
     (und `026_plant_reference_sync` die Werks-Trigger).
   - An bestehenden Daten ändert sich nichts außer der einmaligen Werks-Reparatur aus 026.
3. **Managed Identity** einschalten und Leserechte vergeben:
   - Web-App → *Identity* → *System assigned* → **On**
   - Danach die Rolle **Reader** auf der Management Group (oder den Subscriptions) mit den Arc-Servern zuweisen
   - Befehle: [VIRTUAL_MACHINES.md](VIRTUAL_MACHINES.md#azure-arc--azure-vms)
4. In der CMDB: **VMs → Sources & review → Add source**, je Quelle **Check connection**.
   Die Schritte DNS → TCP → TLS → Anmeldung → Testabfrage → Datenfelder zeigen genau, was fehlt
   (Firewall, DNS, Zertifikat, Rechte), jeweils mit Hinweis.
5. **Run now** je Quelle, danach **VMs** ansehen.
   - Unter *Runs* stehen Warnungen, z. B. Felder, die eure ManageEngine- oder Rubrik-Version anders nennt.
   - *Raw data* zeigt die Originaldaten.
6. **Zurück**: Web-App → **Deployment Center** (oder *Configuration*) → Image-Tag `latest` → `sha-0e8af71`
   (der Stand vor Node 26 und VM-Inventar) → speichern → Neu starten.
   - Die alte Version ignoriert die neuen Tabellen.
   - Bereits angelegte VMs bleiben als normale Geräte (Typ *Virtual Machine*) erhalten.

### Typische Stolpersteine in Azure

- **Arc findet nichts**: Der Identity fehlt die Reader-Rolle auf den Subscriptions mit den Arc-Ressourcen.
- **AD / ManageEngine on-prem nicht erreichbar**:
  - Die VNet-Integration braucht eine Route ins Firmennetz (VPN / ExpressRoute).
  - Die NSG bzw. Firewall muss das Integrations-Subnetz zu den Zielen freigeben (636 bzw. 8383).
  - Die VNet-DNS-Server müssen die On-Prem-Namen auflösen.
- **Zertifikat nicht vertrauenswürdig** (interne CA):
  - In **Check connection** auf **Trust this certificate** klicken. Die CMDB übernimmt die CA, die der Server mitschickt.
  - Danach ist die Verbindung verschlüsselt und geprüft, ohne Export.
  - Alternativ für AD: *Do not check the certificate* (verschlüsselt, ungeprüft) oder `ldap://…:389` (unverschlüsselt).
    Beide Wege zeigen eine Warnung.
  Das gilt auch, wenn eine Firewall TLS aufbricht.
- **Rubrik / Zoho-Cloud nicht erreichbar**: ausgehendes HTTPS ins Internet freigeben (Firewall-FQDN-Regeln).
- **Zoho fehlt auf der VM-Seite**: Ist die Quelle eingerichtet, aber ohne Daten, zeigt die VM-Seite eine gestrichelte
  Karte *Patch management: no data yet* mit dem Fehler des letzten Laufs (z. B. *invalid_code* = Refresh-Token oder
  Rechenzentrum `.eu`/`.com` falsch). Ohne Karte ist keine aktive Quelle der Art *Patch management (ManageEngine / Zoho)* angelegt.
- **Backup-Karte „This source knows the VM twice“**: Rubrik hat zwei Objekte mit diesem Namen. Die Zeile *Location*
  zeigt, wo sie liegen (z. B. Hyper-V-Replikat auf einem anderen Host, Host über SCVMM und direkt registriert).

## Was noch nicht gegen die echten Systeme getestet ist

Getestet ist alles gegen nachgebaute Schnittstellen:
- AD, Azure Resource Graph, ManageEngine (Cloud und On-Prem), Rubrik GraphQL
- HTTPS-Server mit eigener CA
- Fehlerfälle

Die genauen Feldnamen eurer **ManageEngine**-Version und eures **Rubrik**-Schemas sowie die Arc-Hardwarefelder
(`detectedProperties`) zeigen sich erst beim ersten echten Lauf. Fehlt etwas, steht es als Warnung unter
*Runs*. Die VMs werden trotzdem über den Namen zusammengeführt.
