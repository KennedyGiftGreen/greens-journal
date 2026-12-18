/* Greens Journal — Backup, Restore & Install
   Adds a "Backup" page to the sidebar:
   - Full backup (.zip): every table + every chart screenshot
   - Data-only backup (.json) and an all-time trades CSV
   - Restore (merge): adds anything missing from a backup, never deletes or overwrites
   - Weekly backup reminder
   - "Install app" (Android/desktop prompt, iPhone instructions)
*/
(() => {
  const VIEW = "backup";
  const LAST_KEY = "greens-journal-last-backup";
  const REMIND_KEY = "greens-journal-backup-reminded";
  const REMIND_DAYS = 7;
  const BACKUP_VERSION = 1;

  // Restore order matters: parents before children.
  const TABLES = [
    { name: "trades", label: "Trades" },
    { name: "capital_transactions", label: "Capital entries" },
    { name: "account_balance_snapshots", label: "Balance snapshots" },
    { name: "goals", label: "Goals" },
    { name: "daily_analyses", label: "Daily analyses" },
    { name: "trade_charts", label: "Trade screenshots", bucket: "trade-charts" },
    { name: "analysis_charts", label: "Analysis screenshots", bucket: "analysis-charts" },
    { name: "weekly_reviews", label: "Weekly reviews", optional: true },
    { name: "trade_checklists", label: "Checklist ticks", optional: true },
    { name: "trading_plans", label: "Trading plan", optional: true },
    { name: "net_worth_accounts", label: "Net worth accounts", optional: true },
    { name: "net_worth_values", label: "Net worth values", optional: true },
  ];

  const client = () => window.greensJournalSupabase;
  let currentView = "";
  let counts = null;
  let busy = "";
  let progressText = "";
  let deferredInstall = null;

  const icon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.2 4.6 6v5.6c0 4.4 3.1 8 7.4 9.2 4.3-1.2 7.4-4.8 7.4-9.2V6L12 3.2Z"/><path d="M12 8.2v6.6M9.2 12.3 12 15l2.8-2.7"/></svg>';
  const escapeHtml = (value) => String(value ?? "").replace(/[&<>'"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[c]);
  const stamp = () => new Date().toISOString().slice(0, 10);

  function lastBackup() {
    try { const v = localStorage.getItem(LAST_KEY); return v ? new Date(v) : null; } catch { return null; }
  }
  function markBackedUp() {
    try { localStorage.setItem(LAST_KEY, new Date().toISOString()); } catch { /* ignore */ }
  }
  function daysSince(date) {
    return date ? Math.floor((Date.now() - date.getTime()) / 86400000) : null;
  }
  function relative(date) {
    const d = daysSince(date);
    if (d === null) return "Never";
    if (d === 0) return "Today";
    if (d === 1) return "Yesterday";
    return `${d} days ago`;
  }

  /* ---------- Data access ---------- */
  async function currentUserId() {
    const { data } = await client().auth.getSession();
    return data?.session?.user?.id || "";
  }

  async function fetchAll(table) {
    const pageSize = 1000;
    let rows = [];
    for (let from = 0; ; from += pageSize) {
      const { data, error } = await client().from(table).select("*").range(from, from + pageSize - 1);
      if (error) throw new Error(`${table}: ${error.message}`);
      rows = rows.concat(data || []);
      if (!data || data.length < pageSize) break;
    }
    return rows;
  }

  async function loadCounts() {
    if (!client()) return;
    counts = null;
    render();
    const result = {};
    await Promise.all(TABLES.map(async (t) => {
      const { count, error } = await client().from(t.name).select("*", { count: "exact", head: true });
      result[t.name] = error ? "—" : count ?? 0;
    }));
    counts = result;
    render();
  }

  async function collectData() {
    const data = {};
    for (const t of TABLES) {
      setProgress(`Reading ${t.label.toLowerCase()}…`);
      try { data[t.name] = await fetchAll(t.name); }
      catch (error) { if (t.optional) data[t.name] = []; else throw error; }
    }
    return data;
  }

  /* ---------- ZIP (no external libraries) ---------- */
  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function makeZip(files) {
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    for (const file of files) {
      const name = enc.encode(file.name);
      const data = file.data;
      const crc = crc32(data);
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true); // UTF-8 names
      local.setUint16(8, 0, true); // stored
      local.setUint32(14, crc, true);
      local.setUint32(18, data.length, true);
      local.setUint32(22, data.length, true);
      local.setUint16(26, name.length, true);
      parts.push(local, name, data);
      const cen = new DataView(new ArrayBuffer(46));
      cen.setUint32(0, 0x02014b50, true);
      cen.setUint16(4, 20, true);
      cen.setUint16(6, 20, true);
      cen.setUint16(8, 0x0800, true);
      cen.setUint32(16, crc, true);
      cen.setUint32(20, data.length, true);
      cen.setUint32(24, data.length, true);
      cen.setUint16(28, name.length, true);
      cen.setUint32(42, offset, true);
      central.push(cen, name);
      offset += 30 + name.length + data.length;
    }
    const centralSize = central.reduce((s, p) => s + p.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end], { type: "application/zip" });
  }
  async function readZip(buffer) {
    const view = new DataView(buffer);
    let eocd = -1;
    for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("This file isn't a valid backup zip.");
    const total = view.getUint16(eocd + 10, true);
    let ptr = view.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    const files = {};
    for (let i = 0; i < total; i++) {
      const method = view.getUint16(ptr + 10, true);
      const compSize = view.getUint32(ptr + 20, true);
      const nameLen = view.getUint16(ptr + 28, true);
      const extraLen = view.getUint16(ptr + 30, true);
      const commentLen = view.getUint16(ptr + 32, true);
      const localOffset = view.getUint32(ptr + 42, true);
      const name = dec.decode(new Uint8Array(buffer, ptr + 46, nameLen));
      const lNameLen = view.getUint16(localOffset + 26, true);
      const lExtraLen = view.getUint16(localOffset + 28, true);
      const start = localOffset + 30 + lNameLen + lExtraLen;
      let bytes = new Uint8Array(buffer.slice(start, start + compSize));
      if (method === 8) {
        if (typeof DecompressionStream === "undefined") throw new Error("Your browser can't open compressed zips. Use the original backup file.");
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      } else if (method !== 0) {
        throw new Error("Unsupported zip compression.");
      }
      if (!name.endsWith("/")) files[name] = bytes;
      ptr += 46 + nameLen + extraLen + commentLen;
    }
    return files;
  }

  /* ---------- Downloads ---------- */
  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function accountSettings() {
    try {
      const { data } = await client().auth.getSession();
      const m = data?.session?.user?.user_metadata || {};
      return { gj_limits: m.gj_limits || null, gj_focus: m.gj_focus || {}, gj_risk: m.gj_risk || null, gj_checklist: m.gj_checklist || null };
    } catch { return {}; }
  }
  function buildPayload(data, userId, settings = {}) {
    return {
      app: "Greens Journal",
      backup_version: BACKUP_VERSION,
      created_at: new Date().toISOString(),
      user_id: userId,
      settings,
      tables: data,
    };
  }

  async function fullBackup() {
    await run("full", async () => {
      const userId = await currentUserId();
      if (!userId) throw new Error("Please sign in first.");
      const data = await collectData();
      const enc = new TextEncoder();
      const files = [{ name: "greens-journal-data.json", data: enc.encode(JSON.stringify(buildPayload(data, userId, await accountSettings()), null, 2)) }];
      const missing = [];
      for (const t of TABLES.filter((x) => x.bucket)) {
        const rows = data[t.name] || [];
        let i = 0;
        for (const row of rows) {
          i++;
          setProgress(`Downloading ${t.label.toLowerCase()} ${i} of ${rows.length}…`);
          if (!row.storage_path) continue;
          const { data: blob, error } = await client().storage.from(t.bucket).download(row.storage_path);
          if (error || !blob) { missing.push(row.storage_path); continue; }
          files.push({ name: `${t.bucket}/${row.storage_path}`, data: new Uint8Array(await blob.arrayBuffer()) });
        }
      }
      files.push({ name: "trades-all-time.csv", data: enc.encode(tradesCsv(data.trades || [])) });
      files.push({ name: "README.txt", data: enc.encode(readme(data, missing)) });
      setProgress("Packing your backup…");
      download(makeZip(files), `greens-journal-backup-${stamp()}.zip`);
      markBackedUp();
      toast("Full backup downloaded", missing.length ? `${missing.length} screenshot(s) couldn't be read.` : "Keep it somewhere safe, like Google Drive or iCloud.", !!missing.length);
    });
  }

  async function dataBackup() {
    await run("json", async () => {
      const userId = await currentUserId();
      if (!userId) throw new Error("Please sign in first.");
      const data = await collectData();
      download(new Blob([JSON.stringify(buildPayload(data, userId, await accountSettings()), null, 2)], { type: "application/json" }), `greens-journal-data-${stamp()}.json`);
      markBackedUp();
      toast("Data backup downloaded", "Screenshots aren't included in this file.");
    });
  }

  async function csvExport() {
    await run("csv", async () => {
      setProgress("Reading trades…");
      const trades = await fetchAll("trades");
      if (!trades.length) throw new Error("No trades to export yet.");
      download(new Blob([tradesCsv(trades)], { type: "text/csv" }), `greens-journal-trades-${stamp()}.csv`);
      toast("All-time trades CSV downloaded", `${trades.length} trade${trades.length === 1 ? "" : "s"} exported.`);
    });
  }

  function tradesCsv(trades) {
    if (!trades.length) return "";
    const skip = new Set(["user_id"]);
    const cols = [...new Set(trades.flatMap((t) => Object.keys(t)))].filter((c) => !skip.has(c));
    const first = ["trade_date", "symbol", "direction"].filter((c) => cols.includes(c));
    const ordered = [...first, ...cols.filter((c) => !first.includes(c))];
    const cell = (v) => {
      if (v === null || v === undefined) return "";
      const s = typeof v === "object" ? JSON.stringify(v) : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const sorted = [...trades].sort((a, b) => String(a.trade_date || "").localeCompare(String(b.trade_date || "")));
    return [ordered.join(","), ...sorted.map((t) => ordered.map((c) => cell(t[c])).join(","))].join("\r\n");
  }

  function readme(data, missing) {
    const lines = [
      "GREENS JOURNAL BACKUP",
      `Created: ${new Date().toLocaleString()}`,
      "",
      "What's inside:",
      ...TABLES.map((t) => `  ${t.label}: ${(data[t.name] || []).length}`),
      "",
      "greens-journal-data.json  - every record (used by Restore)",
      "trades-all-time.csv       - all trades, opens in Excel / Google Sheets",
      "trade-charts/, analysis-charts/ - your screenshots",
      "",
      "To restore: open Greens Journal > Backup > Restore from backup, and choose this .zip file.",
      "Restore only ADDS missing records. It never deletes or overwrites anything.",
    ];
    if (missing.length) lines.push("", "Screenshots that could not be downloaded:", ...missing.map((m) => `  ${m}`));
    return lines.join("\r\n");
  }

  /* ---------- Restore (merge, never overwrite) ---------- */
  function pickFile() {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,.json,application/zip,application/json";
    input.addEventListener("change", () => { if (input.files?.[0]) restore(input.files[0]); });
    input.click();
  }

  async function restore(file) {
    let payload;
    let zipFiles = null;
    try {
      const buffer = await file.arrayBuffer();
      if (/\.zip$/i.test(file.name) || new Uint8Array(buffer, 0, 2).join() === "80,75") {
        zipFiles = await readZip(buffer);
        const jsonBytes = zipFiles["greens-journal-data.json"];
        if (!jsonBytes) throw new Error("This zip doesn't contain greens-journal-data.json.");
        payload = JSON.parse(new TextDecoder().decode(jsonBytes));
      } else {
        payload = JSON.parse(new TextDecoder().decode(buffer));
      }
      if (payload?.app !== "Greens Journal" || !payload.tables) throw new Error("This isn't a Greens Journal backup file.");
    } catch (error) {
      toast(error.message || "Couldn't read that file.", "Choose a Greens Journal backup (.zip or .json).", true);
      return;
    }
    const total = TABLES.reduce((s, t) => s + (payload.tables[t.name] || []).length, 0);
    const created = new Date(payload.created_at).toLocaleString();
    if (!window.confirm(`Restore backup from ${created}?\n\nIt contains ${total} records. Anything already in your journal is kept as-is; only missing records are added. Nothing is deleted.`)) return;

    await run("restore", async () => {
      const userId = await currentUserId();
      if (!userId) throw new Error("Please sign in first.");
      const oldUser = payload.user_id || "";
      const fixPath = (p) => (oldUser && p && p.startsWith(`${oldUser}/`) ? `${userId}/${p.slice(oldUser.length + 1)}` : p);
      const problems = [];
      let added = 0;

      for (const t of TABLES) {
        let rows = payload.tables[t.name] || [];
        if (!rows.length) continue;
        rows = rows.map((r) => {
          const row = { ...r };
          if ("user_id" in row) row.user_id = userId;
          if (t.name === "trading_plans") row.id = userId; // one plan per account: an existing plan is kept
          if (t.bucket && row.storage_path) row.storage_path = fixPath(row.storage_path);
          return row;
        });

        if (t.bucket && zipFiles) {
          let i = 0;
          for (const r of payload.tables[t.name]) {
            i++;
            setProgress(`Restoring ${t.label.toLowerCase()} ${i} of ${rows.length}…`);
            const bytes = zipFiles[`${t.bucket}/${r.storage_path}`];
            if (!bytes) continue;
            const ext = (r.storage_path.split(".").pop() || "").toLowerCase();
            const type = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" }[ext] || "application/octet-stream";
            const { error } = await client().storage.from(t.bucket).upload(fixPath(r.storage_path), new Blob([bytes], { type }), { contentType: type, upsert: false });
            if (error && !/exists|duplicate/i.test(error.message)) problems.push(`${t.label}: ${error.message}`);
          }
        }

        setProgress(`Restoring ${t.label.toLowerCase()}…`);
        let existingRows;
        try { existingRows = await fetchAll(t.name); }
        catch (error) { problems.push(`${t.label}: ${t.optional ? "turn this feature on first, then restore again" : error.message}`); continue; }
        const existing = new Set(existingRows.map((r) => String(r.id)));
        const toAdd = rows.filter((r) => r.id === undefined || !existing.has(String(r.id)));
        for (let i = 0; i < toAdd.length; i += 200) {
          const chunk = toAdd.slice(i, i + 200);
          const { error } = await client().from(t.name).upsert(chunk, { onConflict: "id", ignoreDuplicates: true });
          if (error) problems.push(`${t.label}: ${error.message}`);
          else added += chunk.length;
        }
      }
      if (payload.settings && (payload.settings.gj_limits || payload.settings.gj_focus)) {
        try {
          const cur = await accountSettings();
          const merged = { gj_focus: { ...(payload.settings.gj_focus || {}), ...(cur.gj_focus || {}) } };
          if (!cur.gj_limits && payload.settings.gj_limits) merged.gj_limits = payload.settings.gj_limits;
          if (!cur.gj_risk && payload.settings.gj_risk) merged.gj_risk = payload.settings.gj_risk;
          if (!cur.gj_checklist && payload.settings.gj_checklist) merged.gj_checklist = payload.settings.gj_checklist;
          const { error } = await client().auth.updateUser({ data: merged });
          if (error) problems.push(`Settings: ${error.message}`);
        } catch (e) { problems.push(`Settings: ${e.message}`); }
      }
      await loadCounts();
      if (problems.length) {
        toast(`Restored ${added} record(s) with some problems`, problems.slice(0, 2).join(" · "), true);
        console.warn("Greens Journal restore problems:", problems);
      } else {
        toast(added ? `Restored ${added} missing record(s)` : "Nothing to restore", added ? "Reload the page to see everything." : "Your journal already has everything in this backup.");
      }
    });
  }

  /* ---------- Install ---------- */
  const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
  const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    deferredInstall = event;
    render();
  });
  window.addEventListener("appinstalled", () => {
    deferredInstall = null;
    toast("Greens Journal installed", "Open it from your home screen or apps list.");
    render();
  });

  async function install() {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    await deferredInstall.userChoice.catch(() => null);
    deferredInstall = null;
    render();
  }

  function installCard() {
    let body;
    if (isStandalone()) {
      body = '<p class="backup-note">You\'re using the installed app. 🎉</p>';
    } else if (deferredInstall) {
      body = '<p class="backup-note">Add Greens Journal to your home screen or desktop so it opens in its own window, like a normal app.</p><button class="backup-primary" data-action="install" type="button">Install app</button>';
    } else if (isIOS()) {
      body = '<p class="backup-note">On iPhone/iPad (in Safari): tap <strong>Share</strong> <span aria-hidden="true">⬆︎</span> then <strong>Add to Home Screen</strong>.</p>';
    } else {
      body = '<p class="backup-note">In Chrome or Edge, click the install icon <span aria-hidden="true">⊕</span> at the right side of the address bar, or open the browser menu and choose <strong>Install Greens Journal</strong> / <strong>Add to Home screen</strong>.</p>';
    }
    return `<article class="goal-card backup-card"><span class="goal-type">App</span><h3>Install Greens Journal</h3>${body}</article>`;
  }

  /* ---------- UI ---------- */
  async function run(kind, fn) {
    if (busy) return;
    busy = kind;
    render();
    try { await fn(); } catch (error) { toast(error?.message || "Something went wrong.", "Please try again.", true); }
    finally { busy = ""; progressText = ""; render(); }
  }
  function setProgress(text) {
    progressText = text;
    const el = document.querySelector(".backup-progress");
    if (el) el.textContent = text;
  }

  function toast(title, detail, isError = false) {
    document.querySelector(".goals-toast.backup-toast")?.remove();
    const el = document.createElement("div");
    el.className = `goals-toast backup-toast${isError ? " error" : ""}`;
    el.innerHTML = `<span>${isError ? "!" : "✓"}</span><div><strong>${escapeHtml(title)}</strong><small>${escapeHtml(detail || "")}</small></div>`;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 5000);
  }

  function button(action, label, primary = false) {
    const working = busy === action;
    return `<button class="${primary ? "backup-primary" : "goal-edit"}" data-action="${action}" type="button" ${busy ? "disabled" : ""}>${working ? "Working…" : label}</button>`;
  }

  function render() {
    const workspace = document.querySelector(".workspace");
    if (!workspace || currentView !== VIEW) return;
    workspace.classList.add("backup-active");
    let page = workspace.querySelector(".backup-page");
    if (!page) {
      page = document.createElement("section");
      page.className = "backup-page";
      workspace.appendChild(page);
    }
    const last = lastBackup();
    const overdue = daysSince(last) === null || daysSince(last) >= REMIND_DAYS;
    const total = counts ? Object.values(counts).reduce((s, v) => s + (Number(v) || 0), 0) : null;
    page.innerHTML = `
      <header class="goals-topbar"><div><p>TRADING JOURNAL</p><h1>Backup &amp; app</h1></div></header>
      <div class="goals-content">
        <section class="goals-intro">
          <div><p>YOUR DATA IS SAFE IN THE CLOUD</p><h2>Keep your own copy too.</h2><span>Everything you log saves to your private Greens Journal database automatically. A backup file is your insurance in case anything ever happens to it.</span></div>
          <div class="backup-badge ${overdue ? "overdue" : ""}"><strong>${escapeHtml(relative(last))}</strong><small>last backup</small></div>
        </section>
        <section class="goals-summary" aria-label="What's saved">
          <article><span>Records saved</span><strong>${total === null ? "…" : total}</strong><small>${counts ? `${counts.trades} trades · ${counts.daily_analyses} analyses` : "Counting…"}</small></article>
          <article><span>Screenshots</span><strong>${counts ? (Number(counts.trade_charts) || 0) + (Number(counts.analysis_charts) || 0) : "…"}</strong><small>Included in the full backup</small></article>
          <article><span>Backup reminder</span><strong>${overdue ? "Due" : "Up to date"}</strong><small>You'll get a nudge every ${REMIND_DAYS} days</small></article>
        </section>
        ${busy ? `<div class="backup-progress" role="status">${escapeHtml(progressText || "Working…")}</div>` : ""}
        <section class="goals-list-header"><div><p>BACKUP &amp; RESTORE</p><h2>Your options</h2></div><button class="goal-refresh" data-action="refresh" type="button">↻ Refresh</button></section>
        <section class="backup-grid">
          <article class="goal-card backup-card">
            <span class="goal-type">Recommended</span><h3>Full backup</h3>
            <p class="backup-note">One .zip with every trade, capital entry, balance, goal, daily analysis <strong>and all your chart screenshots</strong>, plus an all-time trades spreadsheet.</p>
            ${button("full", "⇩ Download full backup", true)}
          </article>
          <article class="goal-card backup-card">
            <span class="goal-type">Quick</span><h3>Data only</h3>
            <p class="backup-note">A small .json file with all your records (no screenshots), or every trade you've ever logged as a CSV for Excel or Google Sheets.</p>
            <div class="backup-actions">${button("json", "⇩ Data (.json)")}${button("csv", "⇩ All trades (.csv)")}</div>
          </article>
          <article class="goal-card backup-card">
            <span class="goal-type">Restore</span><h3>Restore from backup</h3>
            <p class="backup-note">Choose a backup .zip or .json. Missing records and screenshots are added back. <strong>Nothing is deleted or overwritten.</strong></p>
            ${button("restore", "⇧ Choose backup file")}
          </article>
          ${installCard()}
        </section>
      </div>`;
    page.querySelectorAll("[data-action]").forEach((el) => el.addEventListener("click", () => {
      const action = el.dataset.action;
      if (action === "full") fullBackup();
      else if (action === "json") dataBackup();
      else if (action === "csv") csvExport();
      else if (action === "restore") pickFile();
      else if (action === "install") install();
      else if (action === "refresh") loadCounts();
    }));
  }

  function deactivate() {
    currentView = "";
    const workspace = document.querySelector(".workspace");
    workspace?.classList.remove("backup-active");
    workspace?.querySelector(".backup-page")?.remove();
    document.querySelectorAll(".backup-nav-button").forEach((b) => b.classList.remove("active"));
  }

  function show() {
    currentView = VIEW;
    document.querySelectorAll(".sidebar nav button").forEach((b) => b.classList.toggle("active", b.classList.contains("backup-nav-button")));
    render();
    loadCounts();
  }

  function installNavigation() {
    const nav = document.querySelector('.sidebar nav[aria-label="Dashboard navigation"]');
    if (!nav) return;
    nav.querySelectorAll("button:not(.backup-nav-button)").forEach((b) => {
      if (b.dataset.backupExitBound) return;
      b.dataset.backupExitBound = "true";
      b.addEventListener("click", deactivate, { capture: true });
    });
    if (!nav.querySelector(".backup-nav-button")) {
      const b = document.createElement("button");
      b.className = "backup-nav-button";
      b.type = "button";
      b.title = "Backup";
      b.innerHTML = `<span data-premium-icon="true">${icon}</span> Backup`;
      b.addEventListener("click", show);
      nav.insertBefore(b, nav.querySelector(".mobile-signout") || null);
    }
    if (currentView === VIEW) nav.querySelector(".backup-nav-button")?.classList.add("active");
  }

  async function maybeRemind() {
    if (!client() || !document.querySelector(".sidebar")) return;
    try {
      if (sessionStorage.getItem(REMIND_KEY)) return;
      const d = daysSince(lastBackup());
      if (d !== null && d < REMIND_DAYS) return;
      if (!(await currentUserId())) return;
      sessionStorage.setItem(REMIND_KEY, "1");
    } catch { return; }
    const el = document.createElement("div");
    el.className = "goals-toast backup-toast backup-reminder";
    el.innerHTML = `<span>!</span><div><strong>${lastBackup() ? "Time for a backup" : "Make your first backup"}</strong><small>Download a copy of your journal in one click.</small></div><button type="button" class="backup-reminder-go">Back up</button><button type="button" class="backup-reminder-close" aria-label="Dismiss">×</button>`;
    document.body.appendChild(el);
    el.querySelector(".backup-reminder-go").addEventListener("click", () => { el.remove(); show(); });
    el.querySelector(".backup-reminder-close").addEventListener("click", () => el.remove());
    setTimeout(() => el.remove(), 15000);
  }

  let queued = false;
  let reminded = false;
  function sync() {
    installNavigation();
    if (currentView === VIEW && !document.querySelector(".backup-page")) render();
    if (!reminded && document.querySelector(".sidebar")) {
      reminded = true;
      setTimeout(maybeRemind, 4000);
    }
  }
  new MutationObserver(() => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  }).observe(document.documentElement, { childList: true, subtree: true });
  sync();

  /* ---------- Service worker (makes the site installable) ---------- */
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("/greens-journal/sw.js", { scope: "/greens-journal/" }).catch((e) => console.warn("Service worker:", e));
    });
  }
})();
