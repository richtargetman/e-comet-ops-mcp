import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_TAB_FILTER = {
  urlPattern: "app.e-comet.io",
  type: "page",
};

const helperPath = path.join(__dirname, "cdp_helper.ps1");
const dataDir = path.join(__dirname, "data");
const snapshotsDir = path.join(dataDir, "snapshots");

function textResult(text) {
  return {
    content: [{ type: "text", text }],
  };
}

function sanitizeSegment(value) {
  return String(value ?? "unknown")
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 80);
}

async function ensureDataDirs() {
  await fs.mkdir(snapshotsDir, { recursive: true });
}

function jsonResult(value) {
  return textResult(JSON.stringify(value, null, 2));
}

function toBase64Json(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}

function runHelper(action, params = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "powershell",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        helperPath,
        "-Action",
        action,
        "-JsonBase64",
        toBase64Json(params),
      ],
      {
        cwd: __dirname,
        windowsHide: true,
        shell: false,
      }
    );

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(stderr.trim() || stdout.trim() || `Helper failed with exit code ${code}`));
        return;
      }

      const text = stdout.trim();
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch (error) {
        reject(new Error(`Failed to parse helper JSON: ${error.message}\n${text}`));
      }
    });
  });
}

function unwrapEvaluation(helperResult) {
  const rawResult = Array.isArray(helperResult?.result)
    ? [...helperResult.result].reverse().find((item) => item && item.result && item.result.result) ?? helperResult.result.at(-1)
    : helperResult?.result;
  const remote = rawResult?.result?.result;
  if (remote?.type === "object" && Object.prototype.hasOwnProperty.call(remote, "value")) {
    return remote.value;
  }

  if (remote?.type === "string" && Object.prototype.hasOwnProperty.call(remote, "value")) {
    try {
      return JSON.parse(remote.value);
    } catch {
      return remote.value;
    }
  }

  if (remote?.description) {
    return { description: remote.description };
  }

  return helperResult;
}

function buildPageScanExpression(includeResources = true) {
  return `(() => {
    const textOf = (node) => (node?.innerText || node?.textContent || "").replace(/\\s+/g, " ").trim();
    const headings = Array.from(document.querySelectorAll("h1,h2,h3")).map((node) => textOf(node)).filter(Boolean).slice(0, 50);
    const buttons = Array.from(document.querySelectorAll("button,[role='button']")).map((node) => textOf(node)).filter(Boolean).slice(0, 80);
    const links = Array.from(document.querySelectorAll("a[href]")).map((node) => ({
      text: textOf(node),
      href: node.href
    })).filter((item) => item.href).slice(0, 120);
    const tableHeaders = Array.from(document.querySelectorAll("th,[role='columnheader']")).map((node) => textOf(node)).filter(Boolean).slice(0, 120);
    const resources = ${includeResources ? `performance.getEntriesByType("resource").map((entry) => ({
      name: entry.name,
      initiatorType: entry.initiatorType,
      transferSize: entry.transferSize || 0
    })).slice(-150)` : "[]"};

    return {
      title: document.title,
      url: location.href,
      headings,
      buttons,
      links,
      tableHeaders,
      resources
    };
  })()`;
}

function buildGridSnapshotExpression(selector, limit) {
  return `(() => {
    const root = document.querySelector(${JSON.stringify(selector)});
    if (!root) {
      return { error: "Grid root not found", selector: ${JSON.stringify(selector)}, url: location.href };
    }

    const fiberKey = Object.keys(root).find((key) => key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$"));
    let fiber = fiberKey ? root[fiberKey] : null;
    while (fiber && !(fiber.stateNode && fiber.stateNode.api)) {
      fiber = fiber.return;
    }

    const stateNode = fiber && fiber.stateNode ? fiber.stateNode : null;
    const api = stateNode && stateNode.api ? stateNode.api : null;
    if (!api) {
      return { error: "AG Grid API not found", selector: ${JSON.stringify(selector)}, fiberKey, url: location.href };
    }

    const columns = (api.getColumns ? api.getColumns() : []).map((column) => {
      const colDef = column.getColDef ? column.getColDef() : column.colDef || {};
      return {
        colId: column.getColId ? column.getColId() : column.colId || null,
        field: colDef.field || null,
        headerName: colDef.headerName || null,
        editable: typeof colDef.editable === "function" ? "dynamic" : !!colDef.editable
      };
    });

    const rows = [];
    const iterator = api.forEachNodeAfterFilterAndSort || api.forEachNode;
    if (iterator) {
      iterator.call(api, (node, index) => {
        if (index < ${limit}) {
          rows.push(node.data);
        }
      });
    }

    return {
      title: document.title,
      url: location.href,
      selector: ${JSON.stringify(selector)},
      rowCount: api.getDisplayedRowCount ? api.getDisplayedRowCount() : rows.length,
      columnCount: columns.length,
      columns,
      sampleRows: rows,
      stateNodeProps: stateNode && stateNode.props ? Object.keys(stateNode.props) : []
    };
  })()`;
}

function buildInstallRecorderExpression() {
  return `(() => {
    if (window.__ecometRecorderInstalled) {
      return { installed: true, count: (window.__ecometRecordedRequests || []).length };
    }

    window.__ecometRecordedRequests = [];
    const pushEntry = (entry) => {
      const store = window.__ecometRecordedRequests;
      store.push({ at: new Date().toISOString(), ...entry });
      if (store.length > 300) {
        store.shift();
      }
    };

    const originalFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const [input, init = {}] = args;
      const url = typeof input === "string" ? input : input?.url;
      const method = init.method || (typeof input !== "string" ? input?.method : null) || "GET";
      const body = typeof init.body === "string" ? init.body : init.body ? "[non-string body]" : null;
      const response = await originalFetch(...args);
      pushEntry({
        channel: "fetch",
        method,
        url,
        body,
        status: response.status
      });
      return response;
    };

    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;
    const originalSetHeader = XMLHttpRequest.prototype.setRequestHeader;

    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
      this.__ecometMeta = { method, url, headers: {} };
      return originalOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
      if (this.__ecometMeta) {
        this.__ecometMeta.headers[name] = value;
      }
      return originalSetHeader.call(this, name, value);
    };

    XMLHttpRequest.prototype.send = function(body) {
      const meta = this.__ecometMeta || {};
      const safeBody = typeof body === "string" ? body : body ? "[non-string body]" : null;
      this.addEventListener("loadend", () => {
        pushEntry({
          channel: "xhr",
          method: meta.method || "GET",
          url: meta.url || null,
          body: safeBody,
          headers: meta.headers || {},
          status: this.status
        });
      }, { once: true });

      return originalSend.call(this, body);
    };

    window.__ecometRecorderInstalled = true;
    return { installed: true, count: 0 };
  })()`;
}

function buildRecordedRequestsExpression(urlSubstring, limit) {
  return `(() => {
    const all = Array.isArray(window.__ecometRecordedRequests) ? window.__ecometRecordedRequests : [];
    const filtered = ${urlSubstring ? `all.filter((entry) => (entry.url || "").includes(${JSON.stringify(urlSubstring)}))` : "all"};
    return {
      count: filtered.length,
      items: filtered.slice(-${limit})
    };
  })()`;
}

function buildClearRecordedRequestsExpression() {
  return `(() => {
    const previous = Array.isArray(window.__ecometRecordedRequests) ? window.__ecometRecordedRequests.length : 0;
    window.__ecometRecordedRequests = [];
    return { cleared: true, previous };
  })()`;
}

function buildPreviewUpdatesExpression({
  selector,
  matchField,
  updates,
  targetPositionColId,
  maxBidColId,
  targetPositionField,
  maxBidField,
}) {
  return `(() => {
    const root = document.querySelector(${JSON.stringify(selector)});
    if (!root) {
      return { error: "Grid root not found", selector: ${JSON.stringify(selector)} };
    }

    const fiberKey = Object.keys(root).find((key) => key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$"));
    let fiber = fiberKey ? root[fiberKey] : null;
    while (fiber && !(fiber.stateNode && fiber.stateNode.api)) {
      fiber = fiber.return;
    }

    const stateNode = fiber && fiber.stateNode ? fiber.stateNode : null;
    const api = stateNode && stateNode.api ? stateNode.api : null;
    if (!api) {
      return { error: "AG Grid API not found", selector: ${JSON.stringify(selector)} };
    }

    const allRows = [];
    const iterator = api.forEachNodeAfterFilterAndSort || api.forEachNode;
    if (iterator) {
      iterator.call(api, (node) => {
        allRows.push(node.data);
      });
    }

    const updates = ${JSON.stringify(updates)};
    const result = updates.map((update) => {
      const row = allRows.find((candidate) => String(candidate?.[${JSON.stringify(matchField)}]) === String(update.matchValue));
      if (!row) {
        return {
          matchValue: update.matchValue,
          found: false
        };
      }

      return {
        matchValue: update.matchValue,
        found: true,
        current: {
          targetPosition: row?.[${JSON.stringify(targetPositionField)}],
          maxBid: row?.[${JSON.stringify(maxBidField)}]
        },
        next: {
          targetPosition: Object.prototype.hasOwnProperty.call(update, "targetPosition") ? update.targetPosition : row?.[${JSON.stringify(targetPositionField)}],
          maxBid: Object.prototype.hasOwnProperty.call(update, "maxBid") ? update.maxBid : row?.[${JSON.stringify(maxBidField)}]
        },
        rowKeys: Object.keys(row || {})
      };
    });

    return {
      url: location.href,
      matchField: ${JSON.stringify(matchField)},
      items: result
    };
  })()`;
}

function buildApplyUpdatesExpression({
  selector,
  matchField,
  updates,
  targetPositionColId,
  maxBidColId,
  targetPositionField,
  maxBidField,
  dryRun,
}) {
  return `(() => {
    const root = document.querySelector(${JSON.stringify(selector)});
    if (!root) {
      return { error: "Grid root not found", selector: ${JSON.stringify(selector)} };
    }

    const fiberKey = Object.keys(root).find((key) => key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$"));
    let fiber = fiberKey ? root[fiberKey] : null;
    while (fiber && !(fiber.stateNode && fiber.stateNode.api)) {
      fiber = fiber.return;
    }

    const stateNode = fiber && fiber.stateNode ? fiber.stateNode : null;
    const api = stateNode && stateNode.api ? stateNode.api : null;
    if (!api) {
      return { error: "AG Grid API not found", selector: ${JSON.stringify(selector)} };
    }

    const iterator = api.forEachNodeAfterFilterAndSort || api.forEachNode;
    const nodes = [];
    if (iterator) {
      iterator.call(api, (node) => nodes.push(node));
    }

    const updates = ${JSON.stringify(updates)};
    const applyCell = (node, colId, newValue, preferredField) => {
      const column = api.getColumn ? api.getColumn(colId) : null;
      if (!column) {
        return { applied: false, reason: "Column not found", colId };
      }

      const colDef = column.getColDef ? column.getColDef() : column.colDef || {};
      const field = colDef.field || preferredField || colId;
      const oldValue = node.data ? node.data[field] : undefined;
      const params = {
        api,
        columnApi: stateNode && stateNode.columnApi ? stateNode.columnApi : null,
        node,
        data: node.data,
        oldValue,
        newValue,
        colDef,
        column,
        context: stateNode && stateNode.props ? stateNode.props.context : undefined,
        rowIndex: node.rowIndex
      };

      if (${dryRun ? "true" : "false"}) {
        return { applied: true, dryRun: true, field, oldValue, newValue };
      }

      let ok = false;
      if (typeof colDef.valueSetter === "function") {
        ok = !!colDef.valueSetter(params);
      } else if (field) {
        node.data[field] = newValue;
        ok = true;
      }

      if (ok && api.refreshCells) {
        api.refreshCells({ rowNodes: [node], columns: [column], force: true });
      }

      return { applied: ok, field, oldValue, newValue };
    };

    const results = updates.map((update) => {
      const node = nodes.find((candidate) => String(candidate?.data?.[${JSON.stringify(matchField)}]) === String(update.matchValue));
      if (!node) {
        return { matchValue: update.matchValue, applied: false, reason: "Row not found" };
      }

      const changes = [];
      if (Object.prototype.hasOwnProperty.call(update, "targetPosition")) {
        changes.push({
          field: "targetPosition",
          result: applyCell(node, ${JSON.stringify(targetPositionColId)}, update.targetPosition, ${JSON.stringify(targetPositionField)})
        });
      }

      if (Object.prototype.hasOwnProperty.call(update, "maxBid")) {
        changes.push({
          field: "maxBid",
          result: applyCell(node, ${JSON.stringify(maxBidColId)}, update.maxBid, ${JSON.stringify(maxBidField)})
        });
      }

      return {
        matchValue: update.matchValue,
        applied: changes.every((item) => item.result.applied),
        changes
      };
    });

    return {
      url: location.href,
      dryRun: ${dryRun ? "true" : "false"},
      items: results
    };
  })()`;
}

async function evaluateInEcomet(expression, extraParams = {}) {
  const helperResult = await runHelper("evaluate", {
    ...DEFAULT_TAB_FILTER,
    ...extraParams,
    expression,
  });

  return {
    tab: helperResult.tab,
    value: unwrapEvaluation(helperResult),
  };
}

function makeRouteInventoryList(campaignId) {
  const routes = [
    { key: "ad_dashboard", url: "https://app.e-comet.io/ad?tab=dashboard", kind: "top_level" },
    { key: "ad_articles", url: "https://app.e-comet.io/ad?tab=articles", kind: "top_level" },
    { key: "ad_campaigns", url: "https://app.e-comet.io/ad?tab=campaigns", kind: "top_level" },
    { key: "ad_stats", url: "https://app.e-comet.io/ad?tab=stats", kind: "top_level" },
    { key: "ad_funnel_stats", url: "https://app.e-comet.io/ad?tab=funnel_stats", kind: "top_level" },
    { key: "phrases_selection", url: "https://app.e-comet.io/phrases?tab=selection", kind: "top_level" },
    { key: "phrases_positions", url: "https://app.e-comet.io/phrases?tab=positions", kind: "top_level" },
    { key: "ab_tests", url: "https://app.e-comet.io/ab-tests", kind: "top_level" },
    { key: "briefcase", url: "https://app.e-comet.io/briefcase", kind: "top_level" },
    { key: "orders_list", url: "https://app.e-comet.io/orders-list", kind: "top_level" },
  ];

  if (campaignId) {
    routes.unshift(
      { key: "campaign_main", url: `https://app.e-comet.io/ad/${campaignId}?tab=main`, kind: "campaign" },
      { key: "campaign_analytics", url: `https://app.e-comet.io/ad/${campaignId}?tab=analytics`, kind: "campaign" }
    );
  }

  return routes;
}

async function scanRoute(url, waitMs = 1800) {
  const navigation = await runHelper("navigate", {
    ...DEFAULT_TAB_FILTER,
    url,
    waitMs,
  });
  const page = await evaluateInEcomet(buildPageScanExpression(true));
  const grid = await evaluateInEcomet(buildGridSnapshotExpression(".ag-root-wrapper", 50));

  return {
    navigation,
    page,
    grid,
  };
}

function summarizeSnapshotRows(rows, matchField, fields) {
  return (rows ?? [])
    .map((row) => {
      const key = row?.[matchField];
      if (key === undefined || key === null || key === "") {
        return null;
      }

      const summary = { [matchField]: key };
      for (const field of fields) {
        summary[field] = row?.[field];
      }
      return summary;
    })
    .filter(Boolean);
}

async function writeSnapshot(snapshot) {
  await ensureDataDirs();
  const fileName = `${snapshot.createdAt.replace(/[:.]/g, "-")}_${sanitizeSegment(snapshot.name)}.json`;
  const filePath = path.join(snapshotsDir, fileName);
  await fs.writeFile(filePath, JSON.stringify(snapshot, null, 2), "utf8");
  return filePath;
}

async function readSnapshot(filePath) {
  const raw = await fs.readFile(filePath, "utf8");
  return JSON.parse(raw);
}

async function listSnapshotFiles() {
  await ensureDataDirs();
  const entries = await fs.readdir(snapshotsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => path.join(snapshotsDir, entry.name))
    .sort()
    .reverse();
}

function diffSnapshotRows(beforeRows, afterRows, matchField, trackedFields) {
  const beforeMap = new Map(beforeRows.map((row) => [String(row?.[matchField]), row]));
  const afterMap = new Map(afterRows.map((row) => [String(row?.[matchField]), row]));
  const keys = new Set([...beforeMap.keys(), ...afterMap.keys()]);

  const added = [];
  const removed = [];
  const changed = [];

  for (const key of keys) {
    const before = beforeMap.get(key);
    const after = afterMap.get(key);

    if (!before && after) {
      added.push(after);
      continue;
    }

    if (before && !after) {
      removed.push(before);
      continue;
    }

    const changes = {};
    for (const field of trackedFields) {
      if (JSON.stringify(before?.[field]) !== JSON.stringify(after?.[field])) {
        changes[field] = {
          before: before?.[field] ?? null,
          after: after?.[field] ?? null,
        };
      }
    }

    if (Object.keys(changes).length > 0) {
      changed.push({
        [matchField]: before?.[matchField] ?? after?.[matchField],
        changes,
      });
    }
  }

  return { added, removed, changed };
}

const server = new McpServer({
  name: "e-comet-local",
  version: "0.1.0",
});

server.registerTool(
  "ecomet_session_info",
  {
    title: "e-Comet Session Info",
    description: "Inspect local CDP status and all current browser tabs exposed on port 9222.",
    inputSchema: {},
  },
  async () => jsonResult(await runHelper("session_info"))
);

server.registerTool(
  "ecomet_list_tabs",
  {
    title: "List Browser Tabs",
    description: "List browser tabs currently exposed through CDP on port 9222.",
    inputSchema: {},
  },
  async () => jsonResult(await runHelper("list_tabs"))
);

server.registerTool(
  "ecomet_navigate",
  {
    title: "Navigate e-Comet Tab",
    description: "Navigate the active e-Comet browser tab to a given URL and return basic page info after load.",
    inputSchema: {
      url: z.string().url(),
      urlPattern: z.string().optional(),
      titlePattern: z.string().optional(),
      waitMs: z.number().int().min(0).max(10000).optional(),
    },
  },
  async ({ url, urlPattern = DEFAULT_TAB_FILTER.urlPattern, titlePattern, waitMs = 1500 }) =>
    jsonResult(
      await runHelper("navigate", {
        url,
        urlPattern,
        titlePattern,
        type: "page",
        waitMs,
      })
    )
);

server.registerTool(
  "ecomet_scan_current_page",
  {
    title: "Scan Current e-Comet Page",
    description: "Extract headings, buttons, links, table headers, and recent resource calls from the active e-Comet page.",
    inputSchema: {
      includeResources: z.boolean().optional(),
      urlPattern: z.string().optional(),
      titlePattern: z.string().optional(),
    },
  },
  async ({ includeResources = true, urlPattern = DEFAULT_TAB_FILTER.urlPattern, titlePattern }) => {
    const result = await evaluateInEcomet(buildPageScanExpression(includeResources), {
      urlPattern,
      titlePattern,
    });
    return jsonResult(result);
  }
);

server.registerTool(
  "ecomet_route_inventory",
  {
    title: "e-Comet Route Inventory",
    description: "Navigate key e-Comet sections, scan each route, and return a structured inventory of modules, links, headings, and grid availability.",
    inputSchema: {
      campaignId: z.union([z.string(), z.number()]).optional(),
      includeGridSample: z.boolean().optional(),
      waitMs: z.number().int().min(0).max(10000).optional(),
    },
  },
  async ({ campaignId, includeGridSample = true, waitMs = 1800 }) => {
    const routes = makeRouteInventoryList(campaignId ? String(campaignId) : undefined);
    const items = [];

    for (const route of routes) {
      const scanned = await scanRoute(route.url, waitMs);
      items.push({
        key: route.key,
        kind: route.kind,
        url: route.url,
        finalUrl: scanned.navigation?.result?.page?.url ?? scanned.page?.value?.url ?? null,
        title: scanned.page?.value?.title ?? null,
        headings: scanned.page?.value?.headings ?? [],
        buttons: (scanned.page?.value?.buttons ?? []).slice(0, 25),
        links: (scanned.page?.value?.links ?? []).slice(0, 25),
        tableHeaders: (scanned.page?.value?.tableHeaders ?? []).slice(0, 25),
        grid: includeGridSample
          ? {
              rowCount: scanned.grid?.value?.rowCount ?? null,
              columnCount: scanned.grid?.value?.columnCount ?? null,
              columns: (scanned.grid?.value?.columns ?? []).slice(0, 20),
              sampleRows: (scanned.grid?.value?.sampleRows ?? []).slice(0, 5),
              error: scanned.grid?.value?.error ?? null,
            }
          : undefined,
      });
    }

    return jsonResult({
      scannedAt: new Date().toISOString(),
      campaignId: campaignId ? String(campaignId) : null,
      items,
    });
  }
);

server.registerTool(
  "ecomet_get_ag_grid_snapshot",
  {
    title: "Get AG Grid Snapshot",
    description: "Extract AG Grid columns and sample row data from the active e-Comet page.",
    inputSchema: {
      selector: z.string().optional(),
      limit: z.number().int().min(1).max(500).optional(),
      urlPattern: z.string().optional(),
      titlePattern: z.string().optional(),
    },
  },
  async ({
    selector = ".ag-root-wrapper",
    limit = 200,
    urlPattern = DEFAULT_TAB_FILTER.urlPattern,
    titlePattern,
  }) => {
    const result = await evaluateInEcomet(buildGridSnapshotExpression(selector, limit), {
      urlPattern,
      titlePattern,
    });
    return jsonResult(result);
  }
);

server.registerTool(
  "ecomet_save_grid_snapshot",
  {
    title: "Save Grid Snapshot",
    description: "Save a timestamped snapshot of the current e-Comet page, AG Grid rows, and tracked cluster fields to disk for history and issuance monitoring.",
    inputSchema: {
      name: z.string(),
      selector: z.string().optional(),
      limit: z.number().int().min(1).max(2000).optional(),
      matchField: z.string().optional(),
      trackedFields: z.array(z.string()).optional(),
      urlPattern: z.string().optional(),
      titlePattern: z.string().optional(),
    },
  },
  async ({
    name,
    selector = ".ag-root-wrapper",
    limit = 500,
    matchField = "phrase",
    trackedFields = ["targetPosition", "maxBid", "current_price", "current_position_promo", "current_position_organic"],
    urlPattern = DEFAULT_TAB_FILTER.urlPattern,
    titlePattern,
  }) => {
    const page = await evaluateInEcomet(buildPageScanExpression(true), { urlPattern, titlePattern });
    const grid = await evaluateInEcomet(buildGridSnapshotExpression(selector, limit), { urlPattern, titlePattern });

    const snapshot = {
      name,
      createdAt: new Date().toISOString(),
      source: {
        title: page?.value?.title ?? null,
        url: page?.value?.url ?? null,
        selector,
        matchField,
        trackedFields,
      },
      page: page.value,
      grid: {
        rowCount: grid?.value?.rowCount ?? null,
        columnCount: grid?.value?.columnCount ?? null,
        columns: grid?.value?.columns ?? [],
        rows: grid?.value?.sampleRows ?? [],
        trackedRows: summarizeSnapshotRows(grid?.value?.sampleRows ?? [], matchField, trackedFields),
      },
    };

    const filePath = await writeSnapshot(snapshot);
    return jsonResult({
      saved: true,
      path: filePath,
      createdAt: snapshot.createdAt,
      title: snapshot.source.title,
      url: snapshot.source.url,
      rowCount: snapshot.grid.rowCount,
      trackedRows: snapshot.grid.trackedRows.slice(0, 10),
    });
  }
);

server.registerTool(
  "ecomet_list_saved_snapshots",
  {
    title: "List Saved Snapshots",
    description: "List saved e-Comet grid snapshots from local disk.",
    inputSchema: {
      limit: z.number().int().min(1).max(200).optional(),
    },
  },
  async ({ limit = 50 }) => {
    const files = await listSnapshotFiles();
    const items = [];

    for (const file of files.slice(0, limit)) {
      const raw = await readSnapshot(file);
      items.push({
        path: file,
        name: raw.name,
        createdAt: raw.createdAt,
        title: raw.source?.title ?? null,
        url: raw.source?.url ?? null,
        rowCount: raw.grid?.rowCount ?? null,
      });
    }

    return jsonResult({ count: items.length, items });
  }
);

server.registerTool(
  "ecomet_compare_snapshots",
  {
    title: "Compare Snapshots",
    description: "Compare two saved e-Comet snapshots and report added, removed, and changed tracked cluster fields.",
    inputSchema: {
      beforePath: z.string(),
      afterPath: z.string(),
      matchField: z.string().optional(),
      trackedFields: z.array(z.string()).optional(),
    },
  },
  async ({
    beforePath,
    afterPath,
    matchField = "phrase",
    trackedFields = ["targetPosition", "maxBid", "current_price", "current_position_promo", "current_position_organic"],
  }) => {
    const before = await readSnapshot(beforePath);
    const after = await readSnapshot(afterPath);
    const diff = diffSnapshotRows(before.grid?.rows ?? [], after.grid?.rows ?? [], matchField, trackedFields);

    return jsonResult({
      before: {
        path: beforePath,
        name: before.name,
        createdAt: before.createdAt,
        url: before.source?.url ?? null,
      },
      after: {
        path: afterPath,
        name: after.name,
        createdAt: after.createdAt,
        url: after.source?.url ?? null,
      },
      summary: {
        added: diff.added.length,
        removed: diff.removed.length,
        changed: diff.changed.length,
      },
      diff,
    });
  }
);

server.registerTool(
  "ecomet_install_request_recorder",
  {
    title: "Install Request Recorder",
    description: "Install a fetch and XHR recorder inside the active e-Comet page so later writes can be verified by observed network calls.",
    inputSchema: {
      urlPattern: z.string().optional(),
      titlePattern: z.string().optional(),
    },
  },
  async ({ urlPattern = DEFAULT_TAB_FILTER.urlPattern, titlePattern }) => {
    const result = await evaluateInEcomet(buildInstallRecorderExpression(), {
      urlPattern,
      titlePattern,
    });
    return jsonResult(result);
  }
);

server.registerTool(
  "ecomet_get_recorded_requests",
  {
    title: "Get Recorded Requests",
    description: "Return recent recorded fetch and XHR calls from the active e-Comet page.",
    inputSchema: {
      urlSubstring: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
      urlPattern: z.string().optional(),
      titlePattern: z.string().optional(),
    },
  },
  async ({
    urlSubstring,
    limit = 20,
    urlPattern = DEFAULT_TAB_FILTER.urlPattern,
    titlePattern,
  }) => {
    const result = await evaluateInEcomet(buildRecordedRequestsExpression(urlSubstring, limit), {
      urlPattern,
      titlePattern,
    });
    return jsonResult(result);
  }
);

server.registerTool(
  "ecomet_clear_recorded_requests",
  {
    title: "Clear Recorded Requests",
    description: "Clear previously captured network requests from the active e-Comet page recorder.",
    inputSchema: {
      urlPattern: z.string().optional(),
      titlePattern: z.string().optional(),
    },
  },
  async ({ urlPattern = DEFAULT_TAB_FILTER.urlPattern, titlePattern }) => {
    const result = await evaluateInEcomet(buildClearRecordedRequestsExpression(), {
      urlPattern,
      titlePattern,
    });
    return jsonResult(result);
  }
);

const updateSchema = z.object({
  matchValue: z.union([z.string(), z.number()]),
  targetPosition: z.number().optional(),
  maxBid: z.number().optional(),
});

server.registerTool(
  "ecomet_preview_cluster_updates",
  {
    title: "Preview Cluster Updates",
    description: "Preview how bulk cluster updates would map onto AG Grid rows before applying them.",
    inputSchema: {
      updates: z.array(updateSchema).min(1),
      matchField: z.string().optional(),
      selector: z.string().optional(),
      targetPositionColId: z.string().optional(),
      maxBidColId: z.string().optional(),
      targetPositionField: z.string().optional(),
      maxBidField: z.string().optional(),
      urlPattern: z.string().optional(),
      titlePattern: z.string().optional(),
    },
  },
  async ({
    updates,
    matchField = "phrase",
    selector = ".ag-root-wrapper",
    targetPositionColId = "target_position",
    maxBidColId = "maxBid",
    targetPositionField = "targetPosition",
    maxBidField = "maxBid",
    urlPattern = DEFAULT_TAB_FILTER.urlPattern,
    titlePattern,
  }) => {
    const result = await evaluateInEcomet(
      buildPreviewUpdatesExpression({
        selector,
        matchField,
        updates,
        targetPositionColId,
        maxBidColId,
        targetPositionField,
        maxBidField,
      }),
      {
        urlPattern,
        titlePattern,
      }
    );

    return jsonResult(result);
  }
);

server.registerTool(
  "ecomet_apply_cluster_updates",
  {
    title: "Apply Cluster Updates",
    description: "Apply bulk target position and bid changes through AG Grid value setters in the active e-Comet page.",
    inputSchema: {
      updates: z.array(updateSchema).min(1),
      matchField: z.string().optional(),
      selector: z.string().optional(),
      targetPositionColId: z.string().optional(),
      maxBidColId: z.string().optional(),
      targetPositionField: z.string().optional(),
      maxBidField: z.string().optional(),
      dryRun: z.boolean().optional(),
      urlPattern: z.string().optional(),
      titlePattern: z.string().optional(),
    },
  },
  async ({
    updates,
    matchField = "phrase",
    selector = ".ag-root-wrapper",
    targetPositionColId = "target_position",
    maxBidColId = "maxBid",
    targetPositionField = "targetPosition",
    maxBidField = "maxBid",
    dryRun = false,
    urlPattern = DEFAULT_TAB_FILTER.urlPattern,
    titlePattern,
  }) => {
    const result = await evaluateInEcomet(
      buildApplyUpdatesExpression({
        selector,
        matchField,
        updates,
        targetPositionColId,
        maxBidColId,
        targetPositionField,
        maxBidField,
        dryRun,
      }),
      {
        urlPattern,
        titlePattern,
        timeoutMs: 30000,
      }
    );

    return jsonResult(result);
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
