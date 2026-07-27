#!/usr/bin/env python3
from pathlib import Path
from html.parser import HTMLParser
import re, json, sys, tomllib

root=Path(__file__).resolve().parents[1]
html_path=root/"web"/"index.html"
js_path=root/"web"/"app.js"
rust_path=root/"src-tauri"/"src"/"lib.rs"
conf_path=root/"src-tauri"/"tauri.conf.json"
cargo_path=root/"src-tauri"/"Cargo.toml"

class IdParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids=[]
    def handle_starttag(self,tag,attrs):
        values=dict(attrs)
        if values.get("id"): self.ids.append(values["id"])

errors=[]
html=html_path.read_text(encoding="utf-8")
js=js_path.read_text(encoding="utf-8")
rust=rust_path.read_text(encoding="utf-8")
parser=IdParser()
parser.feed(html)
ids=parser.ids
id_set=set(ids)

duplicates=sorted({value for value in ids if ids.count(value)>1})
if duplicates: errors.append("Duplicate HTML ids: "+", ".join(duplicates))

required=[
 "incomingTable","outgoingTable","servicemenTableBody","recordForm","servicemanForm",
 "downloadUnifiedTemplateBtn","importUnifiedMassBtn","restoreBackupNativeBtn",
 "appBusyOverlay","globalErrorBanner","runDiagnosticsBtn"
]
for item in required:
    if item not in id_set: errors.append(f"Missing required id: {item}")

selectors=set(re.findall(r"\$\('#([A-Za-z0-9_-]+)'\)",js))
missing_selectors=sorted(selectors-id_set)
if missing_selectors:
    errors.append("JavaScript selectors without HTML elements: "+", ".join(missing_selectors))

for resource in re.findall(r'include_bytes!\("([^"]+)"\)',rust):
    resolved=(rust_path.parent/resource).resolve()
    if not resolved.exists(): errors.append(f"Missing Rust resource: {resource}")

for worker in re.findall(r'new Worker\([\'"]([^\'"]+)',js):
    if not (root/"web"/worker).exists(): errors.append(f"Missing worker: {worker}")

conf=json.loads(conf_path.read_text(encoding="utf-8"))
if conf.get("build",{}).get("frontendDist")!="../web":
    errors.append("Unexpected frontendDist")
for icon in conf.get("bundle",{}).get("icon",[]):
    if not (root/"src-tauri"/icon).exists():
        errors.append(f"Missing bundle icon: {icon}")

with cargo_path.open("rb") as stream:
    cargo=tomllib.load(stream)
if "tauri-plugin-dialog" not in cargo.get("dependencies",{}):
    errors.append("tauri-plugin-dialog dependency is missing")

npmrc=(root/".npmrc").read_text(encoding="utf-8",errors="ignore")
if "registry.npmjs.org" not in npmrc:
    errors.append("Official npm registry is not configured")

if "edinyi_shablon_massovoi_zagruzki.xlsx" not in rust:
    errors.append("Unified template is not embedded in Rust")
if not (root/"web"/"edinyi_shablon_massovoi_zagruzki.xlsx").exists():
    errors.append("Unified Excel template file is missing")
if "async function importUnifiedMassWorkbook" not in js:
    errors.append("Unified import function is missing")
if "parseBackupOffThread" not in js or "batchPutStore" not in js:
    errors.append("Optimized JSON restore functions are missing")

if errors:
    print("\n".join("ERROR: "+e for e in errors))
    sys.exit(1)

print(
    f"Static validation passed: {len(ids)} HTML ids, "
    f"{len(selectors)} JavaScript selectors, resources present."
)
