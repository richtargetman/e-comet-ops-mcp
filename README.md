# e-comet-mcp-server

Local MCP server for `app.e-comet.io` using an already authenticated Yandex Browser session exposed through CDP on port `9222`.

## What It Does

- discovers and selects the active `e-Comet` browser tab;
- navigates across routes inside the service;
- scans visible page structure and frontend resource calls;
- inventories key e-Comet routes across advertising, phrases, analytics, and support modules;
- reads AG Grid tables from campaign and phrase pages;
- saves timestamped grid snapshots to local history and compares them over time;
- installs a request recorder for `fetch` and `XMLHttpRequest`;
- previews and applies bulk cluster updates through the page's AG Grid value setters.

## Requirements

- Windows PowerShell
- Yandex Browser started with `--remote-debugging-port=9222`
- existing authorized `app.e-comet.io` session
- Node.js

## Install

```powershell
npm install
```

## Run

```powershell
npm start
```

## Main Tools

- `ecomet_session_info`
- `ecomet_list_tabs`
- `ecomet_navigate`
- `ecomet_scan_current_page`
- `ecomet_route_inventory`
- `ecomet_get_ag_grid_snapshot`
- `ecomet_save_grid_snapshot`
- `ecomet_list_saved_snapshots`
- `ecomet_compare_snapshots`
- `ecomet_install_request_recorder`
- `ecomet_get_recorded_requests`
- `ecomet_clear_recorded_requests`
- `ecomet_preview_cluster_updates`
- `ecomet_apply_cluster_updates`
