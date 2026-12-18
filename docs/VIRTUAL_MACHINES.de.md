# VM-Inventar – Architektur und Plan

> Status: **Phasen 1–3 umgesetzt** (auf `main`):
> - Fundament
> - Konnektoren AD, Azure Arc / Azure, ManageEngine (Cloud und On-Prem), Rubrik Security Cloud, Checkmk, Push-API
> - Lücken und Hinweise
>
> Einrichtung und Fehlerbehebung: [VIRTUAL_MACHINES.md](VIRTUAL_MACHINES.md) · Testanleitung: [VIRTUAL_MACHINES-TEST.de.md](VIRTUAL_MACHINES-TEST.de.md)

## Ziel

Virtuelle Maschinen laufen verteilt auf VMware vSphere, Hyper-V, HPE VM Essentials, Azure und Google Cloud.
Keine einzelne Plattform kennt alle VMs. **Die Hypervisoren werden bewusst nicht einzeln abgefragt.** Stattdessen werden
wenige zentrale Tools abgefragt, die zusammen fast alle VMs kennen:

| Quelle | Was sie über eine VM weiß |
| --- | --- |
| **Active Directory** | Computerobjekt, OU, Betriebssystem, letzte Anmeldung (Windows, meist der größte Bestand) |
| **Azure Arc** | nahezu alle Server außerhalb von Azure, mit Verbindungsstatus, OS, Hardware-Hersteller/-Modell (daraus die Plattform), Kernen, RAM, Agent |
| **Azure** | native Azure-VMs mit Größe, Region, Subscription, Tags, Power-State |
| **Patch-Management** (ManageEngine Endpoint Central / Patch Manager Plus) | Agent, letzter Kontakt, fehlende Patches, OS, IP |
| **Backup** (Rubrik Security Cloud) | geschützte VMs je Plattform (vSphere, Hyper-V, Azure, GCP …), SLA, letzter Snapshot |
| **Monitoring** (Checkmk ab 2.0) | überwachte Hosts, Host-Status (UP/DOWN), Service-Probleme, Ordner; je VM CPU und RAM (Ø 7 Tage) und freier Plattenplatz |

Die CMDB fragt diese Quellen regelmäßig ab und **führt die Funde über den Namen zu genau einem VM-Eintrag zusammen**.
**Jede Quelle zählt gleich:** Wo eine VM zuerst auftaucht, wird sie einmal angelegt. Alle anderen Quellen werden ihr
über den Namen zugeordnet.
Pro VM ist sichtbar, **in welchen Tools sie vorkommt und wo sie fehlt**, zum Beispiel „nicht im Backup“,
„kein Patch-Agent“ oder „nur noch im AD, evtl. gelöscht“.

## Grundentscheidungen

1. **Eine VM ist ein Gerät vom Typ `vm`.** Den Gerätetyp gibt es schon, er wird nur ergänzt.
   - Neues Feld **Plattform**: VMware vSphere, Hyper-V, HPE VM Essentials, Azure, Google Cloud, Sonstige.
   - Damit funktionieren alle vorhandenen Funktionen auch für VMs:
     - Werke und Rechte je Werk
     - Beziehungen (`läuft auf` Host, `hängt ab von`) und Anwendungen
     - Journal, Anhänge, Audit, Export und Datenqualität
2. **Das vorhandene Discovery-Modul wird erweitert**, es entsteht kein Parallelsystem.
   - Quellen (`discovery_source`) bekommen neue Arten: `azure` (Azure Arc und Azure-VMs), `manageengine`, `rubrik`.
     Optional kommt später `push` für Sonderfälle dazu.
   - Jeder Fund einer Quelle ist eine **Beobachtung** (`discovery_item`) mit Schlüssel, Rohdaten, erstem und letztem
     Sehen und dem verknüpften Gerät.
   - Läufe, Zeitplan, verschlüsselte Zugangsdaten und Audit werden wiederverwendet.
3. **Die CMDB bleibt führend.**
   - Quellen füllen nur **leere** Felder; gepflegte Werte werden nie überschrieben.
   - Abweichungen zwischen den Quellen werden angezeigt, aber nicht automatisch übernommen.
   - Eine VM wird nie automatisch gelöscht oder ausgemustert.

## Namenskonvention und Werk

VM-Namen folgen einem festen Schema ohne Trennzeichen:

```
MUC VM SQL02   →   MUCVMSQL02
│   │  └─ Funktion / laufende Nummer
│   └──── Kennung „VM“
└──────── Standortkürzel (= Werkskürzel in der CMDB)
```

Daraus folgen zwei Regeln, beide in den Einstellungen anpassbar:

- **Werk aus den ersten drei Zeichen.**
  - Das Kürzel wird mit den Werkskürzeln der CMDB verglichen; Cloud-Regionen können ebenfalls als Standort gepflegt sein.
  - Ein unbekanntes Kürzel landet in „Zu prüfen“ und wird nicht geraten.
- **VM-Erkennung über das Namensmuster.**
  - Standardmuster: `^[A-Z0-9]{3}VM`.
  - Passt der Name, ist der Fund sicher eine VM, auch wenn er nur aus dem AD kommt.
  - Namen ohne `VM`, z. B. physische Hyper-V-Hosts, werden nicht als VM angelegt, sondern mit vorhandenen Servern
    verknüpft oder zur Prüfung vorgelegt.

## Zusammenführung („eine eindeutige VM“)

1. **Name normalisieren**
   - Großbuchstaben, Domain abschneiden (`mucvmsql02.corp.example.com` → `MUCVMSQL02`).
   - Zusätze wie ` (old)` entfernen; bei Azure den Rechnernamen aus dem OS-Profil bevorzugen.
2. **Abgleich in fester Reihenfolge**
   1. Fester Link: Einmal manuell zugeordnet, bleibt die Zuordnung.
   2. Eindeutige Plattform-ID: Azure-Resource-ID, vSphere-UUID, GCP-ID.
   3. Eindeutiger normalisierter Name unter den VMs.
   4. Sonst: **Zu prüfen**.
3. **Konflikte werden nie automatisch zusammengeführt**, sondern vorgelegt:
   - gleicher Name in zwei AD-Domänen
   - Name eines physischen Servers
   - abweichender Backup-Name
   - unbekanntes Standortkürzel
4. **Automatisch anlegen, egal aus welcher Quelle**, wenn der Fund sicher eine VM ist:
   - der Name entspricht dem VM-Muster (gilt für AD, Arc, Patch-Management und Backup gleichermaßen)
   - oder die Quelle meldet virtuelle Hardware: Arc-Hersteller/-Modell wie „VMware“, „Virtual Machine“, „QEMU/KVM“,
     ein Rubrik-VM-Objekt oder eine Azure-VM
   - Je Quelle abschaltbar.
5. **Verschwinden**
   - Meldet eine Quelle eine VM nicht mehr, wird das mit Datum vermerkt.
   - Nach einer einstellbaren Frist erscheint der Hinweis „evtl. gelöscht“.
6. **Automatisch ignorieren** (vor allem anderen)
   - Generierte Maschinen wie Azure-Databricks-Clusterknoten, Kubernetes-Knoten (AKS) oder Namen aus 32 Hex-Zeichen
     werden nie angelegt und landen nie in „Zu prüfen“, sondern unter „Ignoriert“ mit der passenden Regel.
   - Standardregeln: Azure-Tag `Vendor=Databricks`, Ressourcengruppe `^databricks-rg-` oder `^MC_`, Name `^[0-9A-F]{32}$`.
   - Eigene Regeln unter *VMs → Sources & review → Rules → Ignore automatically*: Name oder Ressourcengruppe als
     regulärer Ausdruck, Azure-Tag als `Key` oder `Key=Value`.
   - Speichern wendet die Regeln sofort auf alle vorhandenen Funde an; nach einem Update mit neuen Standardregeln
     passiert das beim nächsten Durchlauf des Zeitplans (spätestens nach wenigen Minuten).
   - Schon verknüpfte und von Hand ignorierte Funde bleiben, wie sie sind. *Create VM anyway* oder *Link to…* hebt die
     Regel für eine einzelne Maschine auf.

## Lücken („wo fehlt die VM?“)

| Erwartet in | für |
| --- | --- |
| Backup | alle VMs, außer „Backup erforderlich = Nein“ |
| Patch-Management | alle VMs, außer „vom Patchen ausgenommen“ |
| Active Directory | Windows-VMs |
| Azure Arc | alle VMs außerhalb von Azure, außer „von Arc ausgenommen“ |
| Azure | native Azure-VMs |
| Monitoring (Checkmk) | alle VMs, außer „bewusst nicht überwacht“ (nur wenn eine Checkmk-Quelle eingerichtet ist) |

Anzeige: als farbige Chips in der Liste (gefunden · veraltet · fehlt · nicht erwartet), als Kacheln oben auf der Seite
und später als Einträge in „Needs attention“ auf der Startseite.

## Konnektoren

Alle Konnektoren arbeiten **nur lesend**, mit eigenem Dienstkonto, Zeitlimits und Seitenweise-Abruf.
Die Netzwerkzugriffe sind für Tests austauschbar, damit die Tests ohne Netz laufen.

| Quelle | Schnittstelle | Anmeldung |
| --- | --- | --- |
| Active Directory | LDAPS (vorhandener Konnektor, je Domäne eine Quelle) | Dienstkonto mit Leserechten |
| Azure Arc + Azure | Azure Resource Graph (`management.azure.com`): `microsoft.hybridcompute/machines` und `microsoft.compute/virtualmachines` in **einer** Abfrage über alle Subscriptions | **Managed Identity** der Web-App mit Rolle *Reader*: kein Passwort |
| ManageEngine (Cloud) | REST `/api/1.4/som/computers`, `/api/1.4/patch/allsystems` | Zoho OAuth (Refresh-Token, regionale Domain), nur `READ`-Scopes |
| ManageEngine (On-Prem) | dieselbe REST-API am eigenen Server | API-Token eines Benutzers mit Leserechten |
| Rubrik Security Cloud | GraphQL `https://<org>.my.rubrik.com/api/graphql` | Service-Account (Client-ID/Secret) mit Nur-Lese-Rolle |
| Checkmk (ab 2.0, alle Editionen) | REST `https://<server>/<site>/check_mk/api/1.0/domain-types/host/collections/all` (Host-Status per Livestatus-Spalten); je VM die Services (CPU, Memory, Filesystem) und `POST …/domain-types/metric/actions/get/invoke` für die 7-Tage-Durchschnitte (ab 2.2, abschaltbar) | Automation-User mit Secret, Rolle, die alle Hosts sieht |
| optional: Push-API | Eigene Skripte melden VMs, die in keinem zentralen Tool stehen | API-Token der CMDB |

**Plattform ohne Hypervisor-Abfrage:** Die Plattform wird aus dem Hardware-Hersteller und -Modell in Azure Arc abgeleitet
(z. B. „VMware, Inc.“ → VMware vSphere, „Microsoft Corporation / Virtual Machine“ → Hyper-V, KVM/QEMU → HPE VM Essentials,
Google → Google Cloud), ergänzt um den Objekttyp in Rubrik (vSphere-VM, Hyper-V-VM, Azure-VM, GCP-Instanz). Die genauen
Feldnamen (`properties.detectedProperties`) werden vorab im Resource Graph Explorer geprüft.

## Läufe

- Während eine Quelle läuft, zeigt ihre Karte den Fortschritt (z. B. „Checkmk: CPU / RAM / disk 340 / 1100 VMs“)
  und einen Button **Cancel**. Von einem abgebrochenen Lauf wird nichts gespeichert.
- Ein Lauf schreibt alle paar Sekunden ein Lebenszeichen. Fehlt es 5 Minuten lang (z. B. nach einem Neustart der
  Web-App), gilt der Lauf als abgebrochen und blockiert „Run now“ nicht mehr.
- Checkmk: CPU, RAM und Plattenplatz werden pro Lauf höchstens 8 Minuten abgefragt. Werte jünger als 20 Stunden
  bleiben, die ältesten werden zuerst erneuert; der Rest folgt im nächsten Lauf. Bis dahin behält die VM ihre
  letzten Werte.

## Netzwerk und Sicherheit

- Die Web-App erreicht On-Prem-Systeme über das Firmennetz (VNet-Integration, VPN/ExpressRoute).
  - Benötigt werden Firewall-Freigaben zu den Domain Controllern (636), zum ManageEngine-Server und später zu vCenter.
- Ausgehend ins Internet:
  - immer `management.azure.com` (Arc und Azure-VMs)
  - je nach Variante die ManageEngine-Cloud
  - die Rubrik-Security-Cloud-Adresse
  - der Checkmk-Server (443, meist im Firmennetz, also über die VNet-Integration)
- Zugangsdaten werden AES-256-GCM-verschlüsselt gespeichert und nie zurückgegeben oder geloggt.
- Nur Admins dürfen Quellen anlegen. Automatische Anlagen stehen im Audit-Log mit der Quelle als Auslöser.
- Die TLS-Prüfung ist immer aktiv. Für interne CAs wird ein CA-Zertifikat hinterlegt, statt die Prüfung abzuschalten.

## Oberfläche

1. **VMs** (neuer Menüpunkt)
   - Liste mit Kacheln: Gesamt, nicht in Arc, nicht im Backup, kein Patch-Agent, nur noch veraltete Einträge, zu prüfen.
   - Filter: Werk, Plattform, Lücke.
   - Chips „Gefunden in“ je Quelle.
2. **VM-Detail**
   - Die normale Geräteseite, ergänzt um je eine Karte pro Quelle mit den wichtigsten Fakten und einem Link ins Tool.
   - Kennt eine Quelle die VM mehrfach (z. B. Rubrik: Hyper-V-Replikat oder doppelt registrierter Host), stehen alle
     Objekte mit ihrem Ort in **einer** Karte – die Quelle erscheint nicht doppelt.
   - Eine eingerichtete Quelle ohne Daten (noch nie gelaufen, Anmeldung fehlgeschlagen, leere Liste) erscheint als
     gestrichelte Karte „no data yet“ mit dem Ergebnis des letzten Laufs (Fehlertext nur für Administratoren).
   - Dazu ein Feldvergleich, in dem Abweichungen markiert sind.
3. **Quellen & Prüfung**
   - Status je Quelle: letzter Lauf, Anzahl, Warnungen wie ablaufende Secrets.
   - Liste „Zu prüfen“ mit Vorschlag und Ein-Klick-Aktionen: Zusammenführen, Getrennt lassen, Ignorieren,
     Werk wählen.

## Phasen

1. **Fundament**
   - Datenmodell und Zusammenführung, Namensregeln
   - VM-Liste, Detailkarten, Quellen-Seite und Prüf-Liste
   - Getestet mit Testdaten, ohne externe Systeme
2. **Konnektoren**: Active Directory (erweitert), Azure Arc + Azure, ManageEngine (Cloud und On-Prem), Rubrik Security Cloud.
3. **Lücken und Hinweise**: Regeln, Ausnahmen, „Needs attention“, optional eine Mail-Zusammenfassung.
4. **Optional**: Push-API für Sonderfälle. Direkte Abfragen von vCenter, Hyper-V oder HPE VM Essentials sind nicht
   geplant, weil Arc, AD, Patch-Management und Backup die VMs zentral liefern.

## Offene Punkte

- Welches ManageEngine-Produkt in welcher Variante im Einsatz ist: Endpoint Central oder Patch Manager Plus,
  Cloud oder On-Prem. Beide Varianten werden unterstützt.
- Ob das Namensmuster `XXX` + `VM` ausnahmslos gilt oder ob es Altnamen gibt.
- Ob es weitere AD-Domänen gibt und ob die Azure-VMs in einem oder mehreren Tenants liegen.
- Wer Lese-Konten für Rubrik, ManageEngine und die Azure-Rolle *Reader* einrichtet.
