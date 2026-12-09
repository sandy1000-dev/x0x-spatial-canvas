# Operation Northstar — Dummy OSINT Investigation Pack

Everything in this folder is **100% fictional** test data designed to let you exercise every feature of **x0x Spatial Canvas**.

## Files Included

| File | Suggested Card Type | What to Test |
|---|---|---|
| `01-corporate-registry-northstar.txt` | 👤 Entity (`Northstar Maritime Holdings Ltd`) | Corporate ownership, aliases, jurisdiction custom field |
| `02-wire-transfers-ledger.csv` | 📄 Evidence (`Wire Ledger Q4`) | Draw **Financial Link** edges between shell entities |
| `03-ais-transponder-log.json` | 🕒 Event (`AIS Dark Window — M/V Kestrel`) | Set custom `eventDate` (`2026-11-18T02:15:00Z`) and view in **Timeline** view |
| `04-port-manifest-8841.pdf` | 📄 Evidence (`Port Manifest #8841`) | Attach PDF, test **Send P2P** & **🤖 #pin-request** to Archivist |
| `05-witness-interview-RESTRICTED.md` | 👤 Entity / 📄 Evidence (`Source "Harbor-7"`) | Put this card on a **🔒 Restricted / Private Overlay** group layer! |
| `06-dockside-photo-WITH-EXIF-GPS.jpg` | 📄 Evidence (`Berth 14 Night Photo`) | **Triggers client-side EXIF/GPS warning!** Test **🛡 Strip EXIF & Attach Clean Image** |
| `07-satellite-rendezvous-pass.png` | 🕒 Event (`SAR Pass 04:42Z`) | Triggers PNG `tEXt` metadata warning (`Analyst-Source-09`) |
| `08-manifest-scan-clean.png` | 💡 Hypothesis (`STS Cargo Transfer`) | Clean image with zero metadata — great for testing **Field Audit** or clean OSINT upload |

## Suggested 5-Minute Walkthrough

1. Make sure the **🔍 Investigative & OSINT Board** template is selected in the top bar.
2. Create 5–6 cards on the canvas (e.g., *Northstar Maritime Ltd*, *Boreal Logistics FZE*, *M/V Kestrel*, *AIS Dark Window*, *Port Manifest #8841*, *Hypothesis: STS Transfer*).
3. **Drag and drop** files from `demo-investigation/` directly onto the corresponding cards:
   - Drop `06-dockside-photo-WITH-EXIF-GPS.jpg` to see the **EXIF & Metadata Warning** modal detect `Exif` + `Apple` / `iPhone` + `GPS`, then click **🛡 Strip EXIF & Attach Clean Image**.
4. Use **↗ Connect Edge** to link cards with *Owns*, *Financial Link*, *Witnessed*, *Verified By*, and *Alias*.
5. Open **🔐 Groups & Layers** → create a second group named `Restricted Intel` with role **Restricted / Private Overlay**, then move the witness interview card onto that layer and toggle layer visibility on/off!
6. Switch to **Kanban** and **Timeline** views to see the exact same CRDT graph as a status board and chronological timeline.
7. Click **📦 Snapshot / Autonomi** → **Download Frozen Read-Only HTML** (or click **🤖 #pin-request** if running with `--with-archivist`) and open the exported archive HTML offline!
