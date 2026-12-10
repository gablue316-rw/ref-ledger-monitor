"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const el = (tag, text, cls) => {
    const node = document.createElement(tag);
    node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  function notice(text, error = false) {
    $("adminNotice").hidden = !text;
    $("adminNotice").textContent = text;
    $("adminNotice").style.color = error ? "#a32020" : "";
  }
  async function request(path, options = {}) {
    const { allowMissing = false, rejectAccepted = false, ...fetchOptions } = options;
    const response = await fetch(adminURL(path), {
      cache: "no-store",
      credentials: "same-origin",
      ...fetchOptions,
      signal: AbortSignal.timeout(20000),
    });
    if (allowMissing && response.status === 404) return { roles: [] };
    if (response.status === 401 || response.redirected) {
      throw Error(
        "Authentication required. Sign in to the monitor administrator service and reload this page.",
      );
    }
    if (rejectAccepted && response.status === 202) throw Error("Request accepted but not confirmed.");
    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      if (response.ok) throw Error("Expected JSON from the administrator API.");
    }
    if (!response.ok) {
      const error = Error(
        data.message || data.error || text.trim() || `HTTP ${response.status}`,
      );
      error.status = response.status;
      throw error;
    }
    return data;
  }
  function post(path, payload, version, rejectAccepted = false) {
    return request(path, {
      method: "POST",
      rejectAccepted,
      headers: {
        "Content-Type": "application/json",
        "X-Ref-Ledger-Admin": "1",
        ...(version ? {"If-Match": version} : {}),
      },
      body: JSON.stringify(payload),
    });
  }
  const names = {
    maintenance: ["Maintenance", "Pause application changes before export or backup."],
    metrics: [
      "Metrics overview",
      "Users, HTTP traffic, and collection activity across accounts.",
    ],
    users: [
      "Users & sessions",
      "Manage user accounts, access, and sign-in sessions.",
    ],
    catalog: [
      "Sports & roles",
      "Manage the shared sports catalog and officiating roles.",
    ],
    logs: [
      "Ref Ledger logs",
      "Search, export, and manage Ref Ledger structured logs.",
    ],
    faq: ["Ask Ref Ledger FAQ", "Manage help articles for the Ref Ledger website and mobile app."],
    announcements: [
      "Announcements",
      "Publish and manage notices for everyone, a user, or one session.",
    ],
  };
  let userStarted = false,
    sportsStarted = false,
    logsStarted = false;
  function navigate() {
    let page = location.hash.slice(1);
    if (!names[page]) page = "metrics";
    document
      .querySelectorAll(".page")
      .forEach((s) => (s.hidden = s.id !== page));
    document.querySelectorAll("[data-page]").forEach((b) => {
      b.classList.toggle("active", b.dataset.page === page);
      if (b.dataset.page === page) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
    $("title").textContent = names[page][0];
    $("subtitle").textContent = names[page][1];
    if (page === "maintenance") loadMaintenance();
    if (page === "announcements") loadAnnouncements();
    if (page === "faq") loadFAQs();
    if (page === "users" && !userStarted) {
      userStarted = true;
      loadUsers();
    }
    if (page === "catalog" && !sportsStarted) {
      sportsStarted = true;
      loadSports();
    }
    if (page === "logs" && !logsStarted) {
      logsStarted = true;
      $("logsTimeZone").value =
        Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      loadLogThreshold();
      loadLogs(true);
      if (pendingCommand) checkLogCommand();
    }
  }
  document
    .querySelectorAll("[data-page]")
    .forEach((b) => (b.onclick = () => (location.hash = b.dataset.page)));
  window.addEventListener("hashchange", navigate);
  const announcementBase = "api/admin/announcements";
  let announcementLoad = 0, announcementBusy = false, announcementReading = 0, announcementEdit = null;
  const announcementPendingKey = "announcementAtlasPendingV1";
  let announcementMode = null, announcementModePromise = null, atlasPending = null;
  let atlasStorageError = "", atlasCommandBusy = false;
  let announcementCursors = [""], announcementPage = 0;
  try {
    const raw = localStorage.getItem(announcementPendingKey);
    if (raw) {
      atlasPending = JSON.parse(raw);
      if (!atlasPending || !atlasPending.command || !atlasPending.command.requestId ||
          !atlasPending.actor || !atlasPending.environment) throw Error("Invalid saved command.");
    }
  } catch {
    atlasStorageError = "Persistent command storage is unavailable or invalid. Resolve it before using announcements.";
  }
  function showAtlasCommand(message, source = atlasPending?.source) {
    $("announcementCommandStatus").textContent = message;
    if (source === "users") $("userMessage").textContent = message;
    $("announcementCommandCheck").hidden = !atlasPending;
    $("announcementCommandRetry").hidden = !atlasPending;
    $("announcementCommandPrivacy").hidden = !atlasPending;
    $("announcementCommandCheck").disabled = atlasCommandBusy;
    $("announcementCommandRetry").disabled = atlasCommandBusy;
  }
  function saveAtlasPending(value) {
    const serialized = value ? JSON.stringify(value) : null;
    if (serialized) localStorage.setItem(announcementPendingKey, serialized);
    else localStorage.removeItem(announcementPendingKey);
    if (localStorage.getItem(announcementPendingKey) !== serialized) throw Error("Persistent storage verification failed.");
    atlasPending = value;
  }
  async function ensureAnnouncementMode(refresh = false) {
    if (refresh) announcementMode = null;
    if (announcementMode) return announcementMode;
    if (!announcementModePromise) announcementModePromise = request(`${announcementBase}/atlas`).then((data) => {
      if (!data || !["atlas", "http"].includes(data.mode) ||
          (data.mode === "atlas" && (!data.actor || !data.environment))) throw Error("Invalid announcement mode response.");
      announcementMode = data;
      return data;
    }).finally(() => { announcementModePromise = null; });
    return announcementModePromise;
  }
  function atlasIdentityMatches() {
    return announcementMode && announcementMode.mode === "atlas" && atlasPending &&
      atlasPending.actor === announcementMode.actor && atlasPending.environment === announcementMode.environment;
  }
  function atlasGuard() {
    if (atlasStorageError) throw Error(atlasStorageError);
    let raw;
    try { raw = localStorage.getItem(announcementPendingKey); }
    catch { throw Error("Persistent command storage is unavailable."); }
    if (raw && (!atlasPending || raw !== JSON.stringify(atlasPending))) {
      throw Error("Another unresolved command exists on this device. Reload and reconcile it first.");
    }
    if (atlasPending) throw Error("An announcement command is unresolved. Check or resubmit the original command first.");
  }
  async function atlasPost(command) {
    return post(`${announcementBase}/atlas/commands`, command);
  }
  async function atlasStatus(command) {
    const status = await request(`${announcementBase}/atlas/commands/${encodeURIComponent(command.requestId)}`);
    if (!status || status.requestId !== command.requestId) throw Error("Invalid command status response.");
    return status;
  }
  async function atlasRead(type, fields = {}) {
    const command = {requestId: crypto.randomUUID(), type, ...fields};
    try { await atlasPost(command); } catch { /* Reconcile using the original ID. */ }
    for (let attempt = 0; attempt < 18; attempt++) {
      let status;
      try { status = await atlasStatus(command); }
      catch (error) {
        if (error.status !== 404) throw error;
        await atlasPost(command);
      }
      if (status && status.state === "completed") {
        if (status.outcome !== "success") throw Error(`Command ${status.outcome || "failed"}: ${status.reason || "unknown reason"}`);
        return status.result;
      }
      if (attempt < 17) await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    throw Error("Command unresolved; try the read again later.");
  }
  async function atlasPages(type, fields, key) {
    let after = "", items = [];
    const cursors = new Set();
    do {
      const result = await atlasRead(type, {...fields, ...(after ? {after} : {})});
      if (!result || !Array.isArray(result[key]) || typeof result.nextCursor !== "string")
        throw Error("Invalid paginated command result.");
      items.push(...result[key]);
      after = result.nextCursor;
      if (after && cursors.has(after)) throw Error("Repeated pagination cursor.");
      if (after) cursors.add(after);
    } while (after);
    return items;
  }
  async function checkAtlasCommand(resubmit = false) {
    if (!atlasPending || atlasCommandBusy) return;
    atlasCommandBusy = true;
    let command = atlasPending.command;
    updateBulkClear();
    showAtlasCommand(`Pending command ${command.requestId}.`);
    try {
      if (!navigator.locks) throw Error("Exclusive command locking is unavailable. Update the WebView.");
      let confirmed = false;
      let completionMessage = "";
      await navigator.locks.request("announcement-atlas-command", async () => {
        if (localStorage.getItem(announcementPendingKey) !== JSON.stringify(atlasPending))
          throw Error("Saved command changed in another tab. Reload and reconcile it.");
        await ensureAnnouncementMode(true);
        if (!atlasIdentityMatches()) throw Error("The current operator or environment differs from the saved command. Restore the original context.");
        while (atlasPending) {
          command = atlasPending.command;
          if (resubmit) await atlasPost(command);
          resubmit = false;
          let status;
          try { status = await atlasStatus(command); }
          catch (error) {
            if (error.status !== 404) throw error;
            await atlasPost(command);
            status = await atlasStatus(command);
          }
          if (status.state !== "completed" || !["success", "rejected", "failed"].includes(status.outcome)) {
            const batch = atlasPending.deleteBatch;
            const progress = batch ? `${deleteBatchSummary(batch)} ${batch.remaining.length + 1} pending.` : "";
            const state = ["pending", "processing"].includes(status.state)
              ? `Pending command ${command.requestId} (${status.state}).`
              : `Unresolved command ${command.requestId}: invalid status.`;
            showAtlasCommand(progress ? `${state} ${progress}` : state);
            break;
          }
          const batch = atlasPending.deleteBatch;
          if (batch) {
            const succeeded = status.outcome === "success";
            const [next, ...remaining] = batch.remaining;
            const updated = {...batch, remaining,
              selected: succeeded ? batch.selected.filter((id) => id !== command.announcementId) : batch.selected,
              deleted: batch.deleted + Number(succeeded),
              failures: succeeded ? batch.failures : [...batch.failures, status.reason || status.outcome]};
            if (next) {
              saveAtlasPending({...atlasPending, command: deleteCommand(next), deleteBatch: updated});
              try { await atlasPost(atlasPending.command); } catch { /* Reconcile the saved ID. */ }
              continue;
            }
            saveAtlasPending(null);
            for (const id of updated.selected) selectedAnnouncementIds.add(id);
            completionMessage = deleteBatchSummary(updated);
            showAtlasCommand(completionMessage);
            confirmed = true;
            break;
          }
          const label = status.outcome === "success" ? "Confirmed" : status.outcome === "rejected" ? "Rejected" : "Failed";
          const source = atlasPending.source;
          saveAtlasPending(null);
          showAtlasCommand(`${label} command ${command.requestId}${status.reason ? `: ${status.reason}` : "."}`, source);
          confirmed = status.outcome === "success";
          if (confirmed && command.type === "bulk-clear") {
            const results = status.result?.results ?? [];
            const cleared = results.filter((row) => row.outcome === "cleared").length;
            const skipped = results.length - cleared;
            completionMessage = `Cleared ${cleared} of ${results.length} selected banners.` +
              (skipped ? ` Skipped ${skipped} banners that were no longer clearable.` : "");
            bulkClearOutcomes = new Map(results.map((row) => [row.id, row.outcome]));
            for (const row of results) selectedAnnouncementIds.delete(row.id);
          }
          break;
        }
      });
      if (confirmed) {
        if (!completionMessage || command.type !== "delete") resetAnnouncement();
        await loadAnnouncements(completionMessage, true);
      }
    } catch (error) {
      const batch = atlasPending?.deleteBatch;
      const progress = batch ? ` ${deleteBatchSummary(batch)} ${batch.remaining.length + 1} pending.` : "";
      showAtlasCommand(`Unresolved command ${command.requestId}: ${error.message}. Check or resubmit the same command.${progress}`);
    } finally {
      atlasCommandBusy = false;
      $("announcementCommandCheck").disabled = false;
      $("announcementCommandRetry").disabled = false;
      updateBulkClear();
    }
  }
  async function submitAtlasMutation(type, fields, source, deleteBatch) {
    if (!navigator.locks) throw Error("Exclusive command locking is unavailable. Nothing was submitted.");
    await navigator.locks.request("announcement-atlas-command", async () => {
      const mode = await ensureAnnouncementMode(true);
      if (mode.mode !== "atlas") throw Error("Announcement mode changed. Reload before submitting.");
      atlasGuard();
      const command = {requestId: crypto.randomUUID(), type, ...fields};
      try {
        saveAtlasPending({
          actor: mode.actor,
          environment: mode.environment,
          command,
          ...(source ? {source} : {}),
          ...(deleteBatch ? {deleteBatch} : {}),
        });
      } catch { throw Error("Persistent command storage is unavailable. Nothing was submitted."); }
      showAtlasCommand(`Pending command ${command.requestId}.`);
      try { await atlasPost(command); } catch { /* The original ID must be reconciled even after a timeout. */ }
    });
    await checkAtlasCommand();
  }
  let announcementCreateUncertain = false;
  try { announcementCreateUncertain = sessionStorage.getItem("announcementCreateUncertain") === "1"; }
  catch { /* The in-memory guard still applies if storage is unavailable. */ }
  function persistAnnouncementUncertainty(value) {
    try {
      if (value) sessionStorage.setItem("announcementCreateUncertain", "1");
      else sessionStorage.removeItem("announcementCreateUncertain");
    } catch { /* The in-memory guard still applies if storage is unavailable. */ }
  }
  let announcementAccounts = [], announcementAccount = null, announcementSessions = [];
  let announcementSearchOffset = 0, announcementSearchMore = false;
  let announcementSearchQuery = "", announcementTargetGeneration = 0;

  function accountValid(account) {
    return account && typeof account.tenantId === "string" && account.tenantId &&
      typeof account.userId === "string" && account.userId &&
      typeof account.username === "string" && account.username;
  }
  function sameAccount(a, b) {
    return accountValid(a) && accountValid(b) &&
      a.tenantId === b.tenantId && a.userId === b.userId && a.username === b.username;
  }
  function announcementOption(value, text) {
    const option = el("option", text);
    option.value = value;
    return option;
  }
  function clearAnnouncementSessions() {
    announcementTargetGeneration++;
    announcementSessions = [];
    $("announcementSession").replaceChildren(announcementOption("", "Select a session"));
    $("announcementSessionStatus").textContent = "";
  }
  function announcementAudienceChanged() {
    const audience = $("announcementAudience").value;
    $("announcementTarget").hidden = audience === "system";
    $("announcementSessionFields").hidden = audience !== "session";
    clearAnnouncementSessions();
  }
  function resetAnnouncement() {
    announcementEdit = null;
    $("announcementForm").reset();
    $("announcementTimezone").value = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    $("announcementFormTitle").textContent = "Create announcement";
    $("announcementSave").textContent = "Publish";
    $("announcementFormStatus").textContent = "";
    $("announcementSearchStatus").textContent = "";
    announcementAccounts = [];
    announcementAccount = null;
    announcementSearchOffset = 0;
    announcementSearchMore = false;
    $("announcementAccount").replaceChildren(announcementOption("", "Select an account"));
    announcementAudienceChanged();
    announcementSearchButtons();
  }
  function announcementSearchButtons() {
    $("announcementPrevious").disabled = announcementMode?.mode === "atlas" ? announcementPage === 0 : announcementSearchOffset === 0;
    $("announcementNext").disabled = !announcementSearchMore;
  }
  async function searchAnnouncementAccounts(offset) {
    const generation = ++announcementTargetGeneration;
    announcementAccount = null;
    announcementSessions = [];
    $("announcementAccount").replaceChildren(announcementOption("", "Select an account"));
    $("announcementSession").replaceChildren(announcementOption("", "Select a session"));
    $("announcementSessionStatus").textContent = "";
    announcementSearchMore = false;
    announcementSearchOffset = offset;
    announcementSearchButtons();
    $("announcementSearchStatus").textContent = "Searching accounts…";
    try {
      const mode = await ensureAnnouncementMode();
      const data = mode.mode === "atlas" ? await atlasRead("accounts", {
        ...(announcementSearchQuery ? {username: announcementSearchQuery} : {}),
        ...(announcementCursors[announcementPage] ? {after: announcementCursors[announcementPage]} : {}),
      }) : await request(`${announcementBase}/users?` + new URLSearchParams({
        username: announcementSearchQuery, offset: String(offset),
      }));
      if (generation !== announcementTargetGeneration) return;
      const users = mode.mode === "atlas" ? data?.accounts : data.users;
      if (!Array.isArray(users)) throw Error("Invalid user directory response.");
      announcementAccounts = users.map((u) => ({
        tenantId: u.tenantId, userId: mode.mode === "atlas" ? u.userId : u.id, username: u.username, name: u.name,
      })).filter(accountValid);
      for (const [index, account] of announcementAccounts.entries()) {
        $("announcementAccount").append(announcementOption(String(index),
          `${account.username} · ${account.name || "Unnamed"} · tenant ${account.tenantId} · user ${account.userId}`));
      }
      if (mode.mode === "atlas" && typeof data.nextCursor !== "string") throw Error("Invalid account cursor.");
      announcementSearchMore = mode.mode === "atlas" ? !!data.nextCursor : data.hasMore === true;
      if (mode.mode === "atlas") announcementCursors[announcementPage + 1] = data.nextCursor;
      $("announcementSearchStatus").textContent = announcementAccounts.length
        ? mode.mode === "atlas" ? `Select an account. Page ${announcementPage + 1}${announcementSearchMore ? " · more available" : ""}.`
          : `Select an account. Results ${offset + 1}–${offset + announcementAccounts.length}${announcementSearchMore ? " · more available" : ""}.`
        : "No usable accounts found. Try another search.";
    } catch (error) {
      if (generation !== announcementTargetGeneration) return;
      $("announcementSearchStatus").textContent = `Account search failed: ${error.message}`;
    } finally {
      if (generation === announcementTargetGeneration) announcementSearchButtons();
    }
  }
  async function verifiedAnnouncementSessions(account) {
    if (!accountValid(account)) throw Error("Select an account first.");
    const mode = await ensureAnnouncementMode();
    if (mode.mode === "atlas") {
      const sessions = await atlasPages("sessions", {tenantId: account.tenantId, userId: account.userId}, "sessions");
      if (!sessions.every((session) => sameAccount(account, session) &&
          typeof session.sessionTargetId === "string" && session.sessionTargetId))
        throw Error("Session identities were incomplete or mismatched.");
      return sessions;
    }
    let data;
    try {
      data = await request(`${announcementBase}/sessions?` + new URLSearchParams({username: account.username}));
    } catch (error) {
      throw Error(`${error.message} Check the selected account and resolve any duplicate usernames upstream before retrying.`);
    }
    if (!sameAccount(account, data) || !Array.isArray(data.sessions) ||
        !data.sessions.every((session) => sameAccount(account, session) &&
          typeof session.sessionTargetId === "string" && session.sessionTargetId)) {
      throw Error("The username resolved to a different or ambiguous account, or session identities were incomplete. Select the correct account or resolve duplicate usernames upstream before retrying.");
    }
    return data.sessions;
  }
  async function loadAnnouncementSessions(preselect = "") {
    const account = announcementAccount;
    clearAnnouncementSessions();
    const generation = announcementTargetGeneration;
    $("announcementSessionStatus").textContent = "Loading active sessions…";
    try {
      const sessions = await verifiedAnnouncementSessions(account);
      if (generation !== announcementTargetGeneration) return;
      announcementSessions = sessions;
      for (const [index, session] of sessions.entries()) {
        $("announcementSession").append(announcementOption(String(index),
          `${session.platform || "Unknown platform"} · target ${session.sessionTargetId} · signed in ${session.createdAt || "unknown"} · expires ${session.expiresAt || "unknown"}`));
      }
      const selected = sessions.findIndex((session) => session.sessionTargetId === preselect);
      if (selected >= 0) $("announcementSession").value = String(selected);
      $("announcementSessionStatus").textContent = sessions.length
        ? "Active sessions loaded. Select a session target."
        : "No active sessions found for this account.";
    } catch (error) {
      if (generation !== announcementTargetGeneration) return;
      $("announcementSessionStatus").textContent = `Session status unknown: ${error.message}`;
    }
  }
  const announcementPageSize = 25;
  const selectedAnnouncementIds = new Set();
  let announcementType = "all", announcementTablePage = 0, announcementRows = [];
  let bulkClearOutcomes = new Map();
  function announcementStatus(item) {
    return item.status || (item.cleared ? "cleared"
      : Date.parse(item.endsAt) <= Date.now() ? "expired"
      : Date.parse(item.startsAt) > Date.now() ? "scheduled" : "active");
  }
  function clearableAnnouncement(item) {
    return ["active", "scheduled"].includes(announcementStatus(item));
  }
  function deleteCommand(announcementId) {
    return {requestId: crypto.randomUUID(), type: "delete", announcementId};
  }
  function deleteBatchSummary(batch) {
    const failures = batch.failures.length;
    const protectedMessage = batch.protected ? ` ${batch.protected} were Active or Scheduled.` : "";
    const failureMessage = failures ? ` ${failures} failed (${[...new Set(batch.failures)].join(", ")}).` : "";
    return `Deleted ${batch.deleted} announcements. ${batch.protected + failures} were not deleted.${protectedMessage}${failureMessage}`;
  }
  function selectedClearableIds() {
    return announcementRows.filter((item) => selectedAnnouncementIds.has(item.id) && clearableAnnouncement(item))
      .map((item) => item.id);
  }
  function updateBulkClear() {
    const blocked = announcementMode?.mode !== "atlas" || announcementBusy || !!atlasPending || atlasCommandBusy;
    $("announcementBulkClear").disabled = blocked || selectedClearableIds().length === 0;
    $("announcementDeleteAll").disabled = blocked || selectedAnnouncementIds.size === 0;
    $("announcementSelectAll").disabled = blocked || announcementRows.length === selectedAnnouncementIds.size;
    $("announcementClearSelected").disabled = blocked || selectedAnnouncementIds.size === 0;
  }
  function renderAnnouncementTable() {
    const first = announcementTablePage * announcementPageSize;
    const items = announcementRows.slice(first, first + announcementPageSize);
    $("announcementList").replaceChildren();
    for (const item of items) renderAnnouncement(item);
    $("announcementPagePrevious").disabled = first === 0;
    $("announcementPageNext").disabled = first + items.length >= announcementRows.length;
    $("announcementPageStatus").textContent = items.length
      ? `${first + 1}–${first + items.length} of ${announcementRows.length}` : "0 banners";
    updateBulkClear();
  }
  async function loadAnnouncements(message = "", afterWrite = false) {
    if ((announcementBusy || announcementReading) && !afterWrite) return;
    announcementReading++;
    const generation = ++announcementLoad;
    if (announcementCreateUncertain) $("announcementAcknowledge").disabled = true;
    $("announcementListStatus").textContent = message || "Loading announcements…";
    try {
      const mode = await ensureAnnouncementMode();
      if (atlasPending && !atlasCommandBusy) checkAtlasCommand();
      const data = mode.mode === "atlas"
        ? {announcements: await atlasPages("search", {status: announcementType}, "announcements")}
        : await request(announcementBase);
      if (generation !== announcementLoad) return;
      if (!Array.isArray(data.announcements)) throw Error("Invalid announcement list response.");
      announcementRows = mode.mode === "atlas" || announcementType === "all" ? data.announcements
        : data.announcements.filter((item) => announcementStatus(item) === announcementType);
      const visibleIds = new Set(announcementRows.map((item) => item.id));
      for (const id of selectedAnnouncementIds) if (!visibleIds.has(id)) selectedAnnouncementIds.delete(id);
      announcementTablePage = Math.min(announcementTablePage,
        Math.max(0, Math.ceil(announcementRows.length / announcementPageSize) - 1));
      renderAnnouncementTable();
      $("announcementListStatus").textContent = (message ||
        (announcementRows.length ? `${announcementRows.length} announcement(s) loaded.` : "No matching announcements.")) +
        (announcementCreateUncertain ? " Review the refreshed list and acknowledge it before publishing again." : "");
      if (announcementCreateUncertain) $("announcementAcknowledge").disabled = false;
    } catch (error) {
      if (generation !== announcementLoad) return;
      announcementRows = [];
      announcementTablePage = 0;
      selectedAnnouncementIds.clear();
      renderAnnouncementTable();
      $("announcementListStatus").textContent = `${message ? message + " " : ""}Unable to refresh announcements: ${error.message}`;
    } finally { announcementReading--; }
  }
  function announcementIcon(symbol, label, handler, style = "") {
    const button = el("button", symbol, `btn ${style}`.trim());
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.onclick = handler;
    return button;
  }
  function renderAnnouncement(item) {
    const row = el("tr", "");
    const selection = el("td", "");
    const checkbox = el("input", "");
    checkbox.type = "checkbox";
    checkbox.setAttribute("aria-label", `Select banner: ${item.message || item.id}`);
    const status = announcementStatus(item);
    const clearable = clearableAnnouncement(item);
    checkbox.disabled = announcementMode?.mode !== "atlas";
    checkbox.checked = selectedAnnouncementIds.has(item.id);
    checkbox.onchange = () => {
      if (checkbox.checked) selectedAnnouncementIds.add(item.id);
      else selectedAnnouncementIds.delete(item.id);
      updateBulkClear();
    };
    selection.append(checkbox);
    const target = item.audience === "system" ? "Everyone"
      : `${item.username || "Unknown user"} · ${item.tenantId || "Unknown account"}${item.audience === "session" ? ` · ${item.sessionTargetId || "Unknown session"}` : ""}`;
    const targetCell = el("td", target);
    if (item.audience === "session") {
      const sessionStatus = el("p", "Session status: not checked.");
      const check = announcementIcon("Check session status", "Check session status", async () => {
        check.disabled = true;
        try {
          const sessions = await verifiedAnnouncementSessions(item);
          sessionStatus.textContent = sessions.some((session) => session.sessionTargetId === item.sessionTargetId)
            ? "Session status: active at last check." : "Session status: ended or expired.";
        } catch (error) { sessionStatus.textContent = `Session status unknown: ${error.message}`; }
        finally { check.disabled = false; }
      });
      targetCell.append(sessionStatus, check);
    }
    const state = el("td", status.charAt(0).toUpperCase() + status.slice(1));
    if (bulkClearOutcomes.has(item.id)) state.append(el("div", bulkClearOutcomes.get(item.id) === "cleared"
      ? "Bulk clear: cleared" : "Bulk clear: no longer clearable", "small"));
    const actions = el("td", "");
    const buttons = el("div", "", "toolbar");
    if (clearable) {
      buttons.append(announcementIcon("✎", "Edit", async () => {
        try {
          const mode = await ensureAnnouncementMode();
          const detail = mode.mode === "atlas" ? await atlasRead("detail", {announcementId: item.id}) : item;
          if (!detail || detail.id !== item.id) throw Error("Invalid announcement detail response.");
          editAnnouncement(detail);
        } catch (error) { $("announcementFormStatus").textContent = `Unable to load detail: ${error.message}`; }
      }), announcementIcon("×", "Clear Banner", () => clearAnnouncement(item), "announcement-clear"));
    } else if (announcementMode?.mode === "atlas") {
      const remove = announcementIcon("🗑", "Delete permanently", async () => {
        if (announcementBusy || !confirm("Permanently delete this announcement? This cannot be undone.")) return;
        announcementBusy = true;
        remove.disabled = true;
        try { await submitAtlasMutation("delete", {announcementId: item.id}); }
        catch (error) { $("announcementListStatus").textContent = error.message; }
        finally { announcementBusy = false; remove.disabled = false; updateBulkClear(); }
      }, "announcement-delete");
      buttons.append(remove);
    }
    actions.append(buttons);
    row.append(selection, actions, el("td", item.message || "", "announcement-message"), state, targetCell,
      el("td", `${item.startsAt || "Immediate"} → ${item.endsAt || "No expiration"}${item.timezone ? ` · ${item.timezone}` : ""}`));
    $("announcementList").append(row);
  }
  $("announcementSearchType").onclick = () => {
    announcementType = $("announcementType").value;
    announcementTablePage = 0;
    selectedAnnouncementIds.clear();
    bulkClearOutcomes.clear();
    return loadAnnouncements("", true);
  };
  $("announcementPagePrevious").onclick = () => {
    if (announcementTablePage > 0) announcementTablePage--;
    renderAnnouncementTable();
  };
  $("announcementPageNext").onclick = () => {
    if ((announcementTablePage + 1) * announcementPageSize < announcementRows.length) announcementTablePage++;
    renderAnnouncementTable();
  };
  $("announcementSelectAll").onclick = () => {
    for (const item of announcementRows) selectedAnnouncementIds.add(item.id);
    renderAnnouncementTable();
  };
  $("announcementClearSelected").onclick = () => {
    selectedAnnouncementIds.clear();
    renderAnnouncementTable();
  };
  $("announcementDeleteAll").onclick = async () => {
    if (announcementBusy || atlasPending || selectedAnnouncementIds.size === 0) return;
    const eligible = announcementRows.filter((item) => selectedAnnouncementIds.has(item.id) &&
      ["cleared", "expired"].includes(announcementStatus(item))).map((item) => item.id);
    const batch = {
      remaining: eligible.slice(1),
      selected: [...selectedAnnouncementIds],
      deleted: 0,
      protected: selectedAnnouncementIds.size - eligible.length,
      failures: [],
    };
    if (!eligible.length) {
      $("announcementListStatus").textContent = deleteBatchSummary(batch);
      return;
    }
    const skipMessage = batch.protected ? ` ${batch.protected} Active or Scheduled announcements will be skipped.` : "";
    if (!confirm(`Permanently delete ${eligible.length} selected Cleared or Expired announcements?${skipMessage}`)) return;
    announcementBusy = true;
    updateBulkClear();
    try { await submitAtlasMutation("delete", {announcementId: eligible[0]}, undefined, batch); }
    catch (error) { $("announcementListStatus").textContent = error.message; }
    finally { announcementBusy = false; updateBulkClear(); }
  };
  $("announcementBulkClear").onclick = async () => {
    const clearableIds = selectedClearableIds();
    if (announcementBusy || atlasPending || clearableIds.length === 0) return;
    if (clearableIds.length > 100) {
      $("announcementListStatus").textContent = "Select at most 100 banners per request.";
      return;
    }
    if (!confirm(`Clear ${clearableIds.length} selected banners?`)) return;
    announcementBusy = true;
    updateBulkClear();
    try { await submitAtlasMutation("bulk-clear", {announcementIds: clearableIds}); }
    catch (error) { $("announcementListStatus").textContent = error.message; }
    finally { announcementBusy = false; updateBulkClear(); }
  };
  function editAnnouncement(item) {
    if (announcementBusy) return;
    resetAnnouncement();
    announcementEdit = item;
    $("announcementFormTitle").textContent = "Edit announcement";
    $("announcementSave").textContent = "Save changes";
    $("announcementMessage").value = item.message || "";
    $("announcementAudience").value = item.audience;
    $("announcementStart").value = item.startsAt || "";
    $("announcementEnd").value = item.endsAt || "";
    $("announcementTimezone").value = item.timezone || "UTC";
    announcementAudienceChanged();
    if (item.audience !== "system" && accountValid(item)) {
      announcementAccount = {tenantId: item.tenantId, userId: item.userId, username: item.username};
      announcementAccounts = [announcementAccount];
      $("announcementAccount").append(announcementOption("0", `${item.username} · tenant ${item.tenantId} · user ${item.userId}`));
      $("announcementAccount").value = "0";
      if (item.audience === "session") loadAnnouncementSessions(item.sessionTargetId);
    }
    $("announcementFormStatus").textContent = "Editing version " + item.version + ". Times are shown exactly as returned by the server.";
    $("announcementMessage").focus();
  }
  function validateAnnouncementSchedule(payload) {
    if (payload.timezone) {
      try { new Intl.DateTimeFormat("en", {timeZone: payload.timezone}); }
      catch { throw Error("Enter a valid IANA timezone."); }
    }
    const parsed = {};
    for (const key of ["startsAt", "endsAt"]) {
      const value = payload[key];
      if (!value) continue;
      const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value);
      if (!match) throw Error(`Invalid ${key === "startsAt" ? "start" : "end"} date or time.`);
      const [, year, month, day, hour, minute, second, offset] = match;
      const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
      if (Number(year) < 100 || date.getUTCFullYear() !== Number(year) ||
          date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day) ||
          Number(hour || 0) > 23 || Number(minute || 0) > 59 || Number(second || 0) > 59 ||
          (offset && (!second || Number.isNaN(Date.parse(value))))) {
        throw Error(`Invalid ${key === "startsAt" ? "start" : "end"} date or time.`);
      }
      parsed[key] = {value, offset, dateOnly: !hour};
    }
    const start = parsed.startsAt, end = parsed.endsAt;
    if (start && end) {
      if (start.offset && end.offset && Date.parse(end.value) <= Date.parse(start.value))
        throw Error("End must be after start.");
      if (!start.offset && !end.offset && !end.dateOnly && end.value <= start.value)
        throw Error("End must be after start.");
      if (!start.offset && !end.offset && end.dateOnly && end.value < start.value.slice(0, 10))
        throw Error("End must be after start.");
    }
  }
  function announcementPayload() {
    const message = $("announcementMessage").value;
    if (!message.trim() || Array.from(message).length > 4000) throw Error("Enter a message of 1–4000 characters.");
    const audience = $("announcementAudience").value;
    const payload = {message, audience};
    if (audience !== "system") {
      if (!accountValid(announcementAccount)) throw Error("Search for and select an account.");
      Object.assign(payload, {tenantId: announcementAccount.tenantId, userId: announcementAccount.userId, username: announcementAccount.username});
      if (audience === "session") {
        const index = $("announcementSession").value;
        const session = index === "" ? null : announcementSessions[Number(index)];
        if (!session || !sameAccount(announcementAccount, session)) throw Error("Load and select a verified active session.");
        payload.sessionTargetId = session.sessionTargetId;
      }
    }
    for (const [id, key] of [["announcementStart", "startsAt"], ["announcementEnd", "endsAt"]]) {
      const value = $(id).value.trim();
      if (value) payload[key] = value;
    }
    const timezone = $("announcementTimezone").value.trim();
    if ((payload.startsAt || payload.endsAt) && !timezone) throw Error("Enter an IANA timezone when specifying dates.");
    if (timezone) payload.timezone = timezone;
    validateAnnouncementSchedule(payload);
    if (announcementEdit) {
      if (!Number.isInteger(announcementEdit.version)) throw Error("Version unavailable. Refresh and edit again.");
      payload.version = announcementEdit.version;
    }
    return payload;
  }
  async function clearAnnouncement(item) {
    if (announcementBusy || !confirm("Clear this announcement immediately?")) return;
    announcementBusy = true;
    ++announcementLoad;
    if (announcementCreateUncertain) $("announcementAcknowledge").disabled = true;
    try {
      const mode = await ensureAnnouncementMode(true);
      atlasGuard();
      if (mode.mode === "atlas") {
        await submitAtlasMutation("clear", {announcementId: item.id});
        return;
      }
      await post(`${announcementBase}/${encodeURIComponent(item.id)}/clear`, {}, undefined, true);
      if (announcementEdit && announcementEdit.id === item.id) resetAnnouncement();
      await loadAnnouncements("Announcement cleared.", true);
    } catch (error) {
      if (announcementEdit && announcementEdit.id === item.id) {
        $("announcementFormStatus").textContent = "Clear failed. Refresh and select Edit again before saving.";
        announcementEdit = {...announcementEdit, version: null};
      }
      await loadAnnouncements(`Clear failed: ${error.message}.`, true);
    } finally { announcementBusy = false; }
  }
  $("announcementForm").onsubmit = async (event) => {
    event.preventDefault();
    if (announcementBusy) return;
    try {
      await ensureAnnouncementMode(true);
      atlasGuard();
    } catch (error) {
      $("announcementFormStatus").textContent = error.message;
      return;
    }
    if (announcementBusy) return;
    if (!announcementEdit && announcementCreateUncertain) {
      $("announcementFormStatus").textContent = "Review a successfully refreshed list and acknowledge it before publishing again.";
      return;
    }
    let payload;
    try { payload = announcementPayload(); }
    catch (error) { $("announcementFormStatus").textContent = error.message; return; }
    announcementBusy = true;
    ++announcementLoad;
    if (announcementCreateUncertain) $("announcementAcknowledge").disabled = true;
    $("announcementSave").disabled = true;
    const creating = !announcementEdit;
    if (announcementMode.mode === "atlas") {
      try {
        await submitAtlasMutation(creating ? "publish" : "edit",
          {...(!creating ? {announcementId: announcementEdit.id} : {}), request: payload});
      } catch (error) { $("announcementFormStatus").textContent = error.message; }
      finally {
        announcementBusy = false;
        $("announcementSave").disabled = false;
      }
      return;
    }
    if (creating) persistAnnouncementUncertainty(true);
    try {
      await request(announcementEdit ? `${announcementBase}/${encodeURIComponent(announcementEdit.id)}` : announcementBase, {
        method: announcementEdit ? "PUT" : "POST",
        rejectAccepted: true,
        headers: {"Content-Type": "application/json", "X-Ref-Ledger-Admin": "1"},
        body: JSON.stringify(payload),
      });
      if (creating) persistAnnouncementUncertainty(false);
      resetAnnouncement();
      await loadAnnouncements("Announcement saved.", true);
    } catch (error) {
      if (announcementEdit) announcementEdit = {...announcementEdit, version: null};
      else {
        announcementCreateUncertain = true;
        $("announcementAcknowledge").hidden = false;
        $("announcementAcknowledge").disabled = true;
      }
      $("announcementFormStatus").textContent = `Save failed: ${error.message}. ${announcementEdit ? "Refresh and select Edit again before retrying." : "Check the list before retrying; the result may be uncertain."}`;
      await loadAnnouncements("", true);
    } finally {
      announcementBusy = false;
      $("announcementSave").disabled = false;
    }
  };
  $("announcementCancel").onclick = resetAnnouncement;
  $("announcementAcknowledge").onclick = () => {
    if (announcementBusy || !announcementCreateUncertain || $("announcementAcknowledge").disabled) return;
    announcementCreateUncertain = false;
    persistAnnouncementUncertainty(false);
    $("announcementAcknowledge").hidden = true;
    $("announcementAcknowledge").disabled = true;
    $("announcementFormStatus").textContent = "List reviewed. You may publish again.";
  };
  $("announcementRefresh").onclick = () => loadAnnouncements();
  $("announcementAudience").onchange = announcementAudienceChanged;
  $("announcementSearchButton").onclick = () => {
    announcementSearchQuery = $("announcementSearch").value.trim();
    announcementCursors = [""];
    announcementPage = 0;
    if (!announcementSearchQuery) {
      $("announcementSearchStatus").textContent = "Enter a username to search.";
      return;
    }
    return searchAnnouncementAccounts(0);
  };
  $("announcementPrevious").onclick = () => {
    if (announcementMode?.mode === "atlas") announcementPage = Math.max(0, announcementPage - 1);
    return searchAnnouncementAccounts(Math.max(0, announcementSearchOffset - 50));
  };
  $("announcementNext").onclick = () => {
    if (announcementMode?.mode === "atlas" && announcementSearchMore) announcementPage++;
    return searchAnnouncementAccounts(announcementSearchOffset + 50);
  };
  $("announcementAccount").onchange = () => {
    const value = $("announcementAccount").value;
    announcementAccount = value === "" ? null : announcementAccounts[Number(value)];
    clearAnnouncementSessions();
  };
  $("announcementSessionsButton").onclick = () => loadAnnouncementSessions();
  $("announcementCommandCheck").onclick = () => checkAtlasCommand();
  $("announcementCommandRetry").onclick = () => checkAtlasCommand(true);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && location.hash === "#announcements") loadAnnouncements();
  });
  window.addEventListener("monitor-app-resume", () => {
    if (location.hash === "#announcements") loadAnnouncements();
  });
  setInterval(() => {
    if (!document.hidden && location.hash === "#announcements") loadAnnouncements();
  }, 30000);
  setInterval(() => {
    if (!document.hidden && atlasPending &&
        (location.hash === "#announcements" || (location.hash === "#users" && atlasPending.source === "users"))) checkAtlasCommand();
  }, 5000);
  if (atlasStorageError) showAtlasCommand(atlasStorageError);
  else if (atlasPending) showAtlasCommand(`Unresolved command ${atlasPending.command.requestId}. Check or resubmit the same command.`);
  $("announcementAcknowledge").hidden = !announcementCreateUncertain;
  $("announcementAcknowledge").disabled = true;
  resetAnnouncement();
  let logsOffset = 0, logsHasMore = false, logsCutoff = "", logsBusy = false;
  let thresholdBusy = false, thresholdEnvironment = "", thresholdLoad = 0;
  let commandMode = false, clearScope = null, commandBusy = false;
  let pendingCommand = null;
  try { pendingCommand = JSON.parse(sessionStorage.getItem("logsPendingCommand") || "null"); }
  catch { sessionStorage.removeItem("logsPendingCommand"); }
  let commandUncertain = !!pendingCommand;
  const logLevels = {1: "ERROR", 2: "WARNING", 3: "INFO", 4: "DEBUG"};
  const logFilterFields = [
    ["dateFrom", "logsDateFrom"], ["dateThrough", "logsDateThrough"],
    ["timeAt", "logsTimeAt"], ["timeFrom", "logsTimeFrom"],
    ["timeThrough", "logsTimeThrough"], ["timeZone", "logsTimeZone"],
    ["level", "logsLevel"], ["collection", "logsCollection"],
    ["tenantId", "logsTenant"], ["sessionId", "logsSession"],
    ["transactionId", "logsTransaction"], ["userId", "logsUser"],
  ];
  function logFilters() {
    const filters = {};
    for (const [key, id] of logFilterFields) {
      const value = $(id).value.trim();
      if (value) filters[key] = key === "level" ? Number(value) : value;
    }
    if (filters.timeAt && (filters.timeFrom || filters.timeThrough))
      throw Error("Choose a single time or a time range, not both.");
    return filters;
  }
  async function loadLogThreshold() {
    const load = ++thresholdLoad;
    $("logsThreshold").disabled = true;
    $("logsThresholdSave").disabled = true;
    thresholdEnvironment = "";
    $("logsThresholdMessage").textContent = "Loading capture threshold…";
    $("logsThreshold").value = "";
    try {
      const data = await request("api/admin/logs/threshold");
      if (load !== thresholdLoad) return false;
      if (![1, 2, 3, 4].includes(data.threshold))
        throw Error("Ref Ledger returned an invalid capture threshold.");
      if (!data.environment) throw Error("Ref Ledger returned an invalid environment.");
      thresholdEnvironment = data.environment;
      commandMode = data.commandMode === true;
      $("logsThreshold").value = String(data.threshold);
      $("logsEnvironment").textContent = data.environment || "Unknown";
      $("logsClearEnvironment").textContent = data.environment || "Unknown";
      $("logsThresholdMessage").textContent =
        `Effective threshold: ${logLevels[data.threshold]}.`;
      $("logsThresholdMessage").style.color = "";
      $("logsThreshold").disabled = !data.updateEnabled || !!pendingCommand;
      $("logsThresholdSave").disabled = !data.updateEnabled || !!pendingCommand;
      return true;
    } catch (error) {
      if (load !== thresholdLoad) return false;
      $("logsThresholdMessage").textContent =
        `Unable to load the capture threshold: ${error.message}`;
      $("logsThresholdMessage").style.color = "#a32020";
      return false;
    }
  }
  async function loadLogs(reset) {
    if (logsBusy) return;
    logsBusy = true;
    $("logsMessage").textContent = "Loading Ref Ledger logs…";
    try {
      if (reset) {
        logsOffset = 0;
        logsCutoff = "";
      }
      const params = new URLSearchParams(logFilters());
      params.set("offset", String(logsOffset));
      params.set("limit", "50");
      if (logsCutoff) params.set("cutoff", logsCutoff);
      const data = await request(`api/admin/logs/records?${params}`);
      logsCutoff = data.cutoff;
      logsHasMore = data.hasMore === true;
      $("logsEnvironment").textContent = data.environment || "Unknown";
      $("logsClearEnvironment").textContent = data.environment || "Unknown";
      $("logsClearOpen").disabled = !data.clearEnabled || !!pendingCommand;
      $("logsClearAvailability").textContent = data.clearEnabled
        ? ""
        : (data.clearUnavailableReason || "Log clearing is unavailable.");
      renderLogs(Array.isArray(data.items) ? data.items : []);
      $("logsPage").textContent = data.items.length
        ? `Showing ${logsOffset + 1}–${logsOffset + data.items.length}${logsHasMore ? " · more available" : ""} · cutoff ${logsCutoff}`
        : "0 matching records";
      $("logsMessage").textContent = data.items.length
        ? `${data.items.length} record(s) · displayed in ${data.timeZone || "UTC"}`
        : "No logs match these filters.";
      $("logsMessage").style.color = "";
    } catch (error) {
      $("logsRows").replaceChildren();
      $("logsClearOpen").disabled = true;
      $("logsClearAvailability").textContent = `Log clearing is unavailable: ${error.message}`;
      $("logsMessage").textContent = `Unable to load logs: ${error.message}`;
      $("logsMessage").style.color = "#a32020";
      logsHasMore = false;
    } finally {
      logsBusy = false;
      $("logsPrev").disabled = logsOffset === 0;
      $("logsNext").disabled = !logsHasMore;
    }
  }
  function renderLogs(items) {
    const rows = $("logsRows");
    rows.replaceChildren();
    if (!items.length) {
      const tr = el("tr", ""), td = el("td", "No logs match these filters.");
      td.colSpan = 7;
      tr.append(td);
      rows.append(tr);
      return;
    }
    for (const [index, item] of items.entries()) {
      const tr = el("tr", "", "log-summary");
      const date = new Date(item.timestamp);
      const time = Number.isNaN(date.getTime())
        ? "Invalid timestamp"
        : date.toLocaleString(undefined, {timeZone: $("logsTimeZone").value || "UTC"});
      const level = logLevels[item.level] || "UNKNOWN";
      for (const value of [
        `${time} [${level}]`, item.event || "—", item.message || "—",
        `${item.operation || "—"} / ${item.outcome || "—"}`,
        `${item.tenantId || "—"} / ${item.userId || "—"}`,
      ]) {
        const cell = el("td", value);
        cell.title = value;
        tr.append(cell);
      }
      const transaction = el("td", "");
      if (item.transactionId) {
        const drill = el("button", item.transactionId, "log-transaction");
        drill.type = "button";
        drill.title = `Show logs for transaction ${item.transactionId}`;
        drill.onclick = () => drillIntoTransaction(item.transactionId);
        transaction.append(drill);
      } else {
        transaction.textContent = "—";
      }
      const detailsCell = el("td", "");
      const toggle = el("button", "Details", "btn log-details-toggle");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-controls", `log-details-${index}`);
      const detailsRow = el("tr", "", "log-details");
      detailsRow.id = `log-details-${index}`;
      detailsRow.hidden = true;
      const details = el("td", "");
      details.colSpan = 7;
      const attributes = item.attributes || {};
      const http = {};
      for (const key of ["method", "route", "statusCode", "bytesIn", "bytesOut"])
        if (attributes[key] !== undefined && attributes[key] !== null) http[key] = attributes[key];
      for (const [label, value] of [
        ["HTTP metadata", http],
        ["Saved fields", attributes.savedValues],
        ["Changed fields (old / new)", attributes.changedValues],
      ]) {
        details.append(el("strong", label));
        details.append(el("pre", value && Object.keys(value).length ? JSON.stringify(value, null, 2) : ""));
      }
      details.append(el("strong", "Recorded entry"));
      details.append(el("pre", JSON.stringify(item, null, 2)));
      detailsRow.append(details);
      toggle.onclick = () => {
        detailsRow.hidden = !detailsRow.hidden;
        toggle.setAttribute("aria-expanded", String(!detailsRow.hidden));
      };
      detailsCell.append(toggle);
      tr.append(transaction, detailsCell);
      rows.append(tr, detailsRow);
    }
  }
  function drillIntoTransaction(transactionId) {
    for (const [, id] of logFilterFields) $(id).value = "";
    $("logsTimeZone").value =
      Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    $("logsTransaction").value = transactionId;
    loadLogs(true);
  }
  $("logsFilters").onsubmit = (event) => {
    event.preventDefault();
    loadLogs(true);
  };
  $("logsClearFilters").onclick = () => {
    for (const [, id] of logFilterFields) $(id).value = "";
    $("logsTimeZone").value =
      Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    loadLogs(true);
  };
  $("logsRefresh").onclick = () => {
    if (!thresholdBusy) loadLogThreshold();
    loadLogs(true);
  };
  $("logsPrev").onclick = () => {
    logsOffset = Math.max(0, logsOffset - 50);
    loadLogs(false);
  };
  $("logsNext").onclick = () => {
    if (logsHasMore) {
      logsOffset += 50;
      loadLogs(false);
    }
  };
  $("logsThresholdForm").onsubmit = async (event) => {
    event.preventDefault();
    if (thresholdBusy || $("logsThresholdSave").disabled) return;
    thresholdBusy = true;
    ++thresholdLoad;
    const threshold = Number($("logsThreshold").value);
    const environment = thresholdEnvironment;
    if (commandMode) {
      thresholdBusy = false;
      await submitLogCommand({type: "set_capture_threshold", threshold, environment});
      return;
    }
    $("logsThreshold").disabled = true;
    $("logsThresholdSave").disabled = true;
    $("logsThresholdMessage").textContent = "Saving capture threshold…";
    let failed = false;
    try {
      await request("api/admin/logs/threshold", {
        method: "PUT",
        headers: {"Content-Type": "application/json", "X-Ref-Ledger-Admin": "1"},
        body: JSON.stringify({threshold, environment}),
      });
    } catch {
      failed = true;
    }
    const refreshed = await loadLogThreshold();
    if (failed || !refreshed || Number($("logsThreshold").value) !== threshold) {
      const current = refreshed ? $("logsThresholdMessage").textContent : "Unable to refresh the effective threshold.";
      $("logsThresholdMessage").textContent =
        `${current} The update could not be confirmed and may have succeeded. Refresh the effective threshold before retrying.`;
      $("logsThresholdMessage").style.color = "#a32020";
    }
    thresholdBusy = false;
  };
  let pendingExportFile = null, exportBusy = false;
  async function exportLogs(all, filters, cutoff = "") {
    if (exportBusy) return;
    const android = window.Capacitor?.getPlatform() === "android";
    pendingExportFile = null;
    $("logsShareExport").hidden = true;
    if (android && (!navigator.share || !navigator.canShare)) {
      $("logsMessage").textContent = "Export is unavailable in this Android WebView. Use the Monitor website in a browser to export.";
      $("logsMessage").style.color = "#a32020";
      return;
    }
    exportBusy = true;
    $("logsExportFiltered").disabled = true;
    $("logsExportAll").disabled = true;
    $("logsMessage").textContent = "Preparing JSON Lines export…";
    $("logsMessage").style.color = "";
    try {
      const response = await fetch(adminURL("api/admin/logs/export"), {
        method: "POST",
        cache: "no-store",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Ref-Ledger-Admin": "1",
        },
        body: JSON.stringify({all, filters, cutoff}),
        signal: AbortSignal.timeout(300000),
      });
      if (!response.ok) {
        const text = await response.text();
        let detail = text;
        try { const data = JSON.parse(text); detail = data.message || data.error || text; } catch {}
        throw Error(detail || `HTTP ${response.status}`);
      }
      const blob = await response.blob();
      const expected = Number(response.headers.get("X-Log-Export-Count"));
      const archive = await blob.text();
      const exported = archive.length ? archive.trimEnd().split(/\r?\n/).length : 0;
      if (!Number.isFinite(expected) || exported !== expected)
        throw Error(`Incomplete export: received ${exported} of ${Number.isFinite(expected) ? expected : "unknown"} records.`);
      if (android) {
        const file = new File([blob], "ref-ledger-logs.jsonl", {type: "application/x-ndjson"});
        if (!navigator.canShare({files: [file]}))
          throw Error("This Android WebView cannot share the export. Use the Monitor website in a browser.");
        pendingExportFile = file;
        $("logsShareExport").hidden = false;
      } else {
        const url = URL.createObjectURL(blob), link = document.createElement("a");
        link.href = url;
        link.download = "ref-ledger-logs.jsonl";
        link.click();
        URL.revokeObjectURL(url);
      }
      $("logsMessage").textContent =
        `${android ? "Export prepared; tap Share prepared export" : "Export complete"}: ${exported} record(s), scope ${response.headers.get("X-Log-Export-Scope") || "environment"}, cutoff ${response.headers.get("X-Log-Export-Cutoff") || "server-defined"}. Final audit status is unavailable here; check Monitor audit records.`;
    } catch (error) {
      $("logsMessage").textContent = `Log export failed: ${error.message}`;
      $("logsMessage").style.color = "#a32020";
    } finally {
      exportBusy = false;
      $("logsExportFiltered").disabled = false;
      $("logsExportAll").disabled = false;
    }
  }
  $("logsShareExport").onclick = async () => {
    if (!pendingExportFile || exportBusy) return;
    exportBusy = true;
    $("logsShareExport").disabled = true;
    try {
      await navigator.share({files: [pendingExportFile], title: "Ref Ledger logs"});
      pendingExportFile = null;
      $("logsShareExport").hidden = true;
      $("logsMessage").textContent = "Export shared. Check Monitor audit records for final audit status.";
    } catch (error) {
      $("logsMessage").textContent = `Sharing failed or was cancelled: ${error.message}`;
      $("logsMessage").style.color = "#a32020";
    } finally {
      exportBusy = false;
      $("logsShareExport").disabled = false;
    }
  };
  window.addEventListener("pagehide", () => { pendingExportFile = null; $("logsShareExport").hidden = true; });
  $("logsExportFiltered").onclick = () => {
    try { exportLogs(false, logFilters()); }
    catch (error) { $("logsMessage").textContent = error.message; }
  };
  $("logsExportAll").onclick = () => exportLogs(true, {});
  function showPendingCommand(message) {
    $("logsCommandMessage").textContent = message;
    $("logsCommandCheck").hidden = !pendingCommand;
    $("logsCommandRetry").hidden = !pendingCommand;
    $("logsCommandCheck").disabled = commandBusy;
    $("logsCommandRetry").disabled = commandBusy;
    if (pendingCommand) {
      $("logsThreshold").disabled = true;
      $("logsThresholdSave").disabled = true;
      $("logsClearOpen").disabled = true;
      $("logsClearConfirm").disabled = true;
    }
  }
  async function submitLogCommand(payload) {
    if (pendingCommand || commandBusy) return;
    pendingCommand = {...payload, requestId: crypto.randomUUID()};
    sessionStorage.setItem("logsPendingCommand", JSON.stringify(pendingCommand));
    await retryLogCommand();
  }
  async function retryLogCommand() {
    if (!pendingCommand || commandBusy) return;
    commandBusy = true;
    showPendingCommand(`Submitting request ${pendingCommand.requestId}…`);
    try {
      await post("api/admin/logs/commands", pendingCommand);
    } catch (error) {
      commandBusy = false;
      if (error.status === 400 && !commandUncertain) {
        pendingCommand = null;
        sessionStorage.removeItem("logsPendingCommand");
        showPendingCommand(`Command not submitted: ${error.message}`);
        await loadLogThreshold();
        $("logsClearConfirm").disabled = false;
        return;
      }
      commandUncertain = true;
      showPendingCommand(`Submission unconfirmed: ${error.message} Check the original request or retry it with the same ID.`);
      return;
    }
    commandBusy = false;
    await checkLogCommand();
  }
  async function checkLogCommand() {
    if (!pendingCommand || commandBusy) return;
    commandBusy = true;
    const id = pendingCommand.requestId;
    showPendingCommand(`Pending request ${id}…`);
    try {
      for (let attempt = 0; attempt < 6; attempt++) {
        const status = await request(`api/admin/logs/commands/${encodeURIComponent(id)}`);
        if (status.state === "completed") {
          pendingCommand = null;
          commandUncertain = false;
          sessionStorage.removeItem("logsPendingCommand");
          commandBusy = false;
          const result = status.outcome === "success"
            ? status.type === "clear_logs" ? `Clear completed: ${status.deletedCount} record(s) deleted.` : "Threshold update completed."
            : `Command rejected: ${status.reason || "unknown reason"}.`;
          showPendingCommand(`${result} Request ${id}.`);
          $("logsClearPanel").hidden = true;
          await loadLogThreshold();
          loadLogs(true);
          return;
        }
        if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, 5000));
      }
      commandBusy = false;
      showPendingCommand(`Request ${id} is still pending. Check the original request before submitting another.`);
    } catch (error) {
      commandBusy = false;
      showPendingCommand(`Unable to confirm request ${id}: ${error.message} Check or retry the original request.`);
    }
  }
  $("logsCommandCheck").onclick = checkLogCommand;
  $("logsCommandRetry").onclick = retryLogCommand;
  $("logsClearOpen").onclick = async () => {
    if (pendingCommand || commandBusy) return;
    try {
      clearScope = await request("api/admin/logs/clear-scope");
      $("logsClearEnvironment").textContent = clearScope.environment;
      $("logsClearScope").textContent = clearScope.allTenants ? "all tenants and server logs" : (clearScope.tenants || []).join(", ");
      $("logsClearCutoff").textContent = clearScope.cutoff;
      $("logsClearTenant").value = "";
      $("logsClearAllOption").hidden = !clearScope.allTenants;
      $("logsClearAll").checked = false;
      $("logsClearByTenant").checked = true;
      $("logsClearConfirmation").value = "";
      $("logsClearConfirmation").placeholder = `CLEAR ${clearScope.environment}`;
      $("logsClearConfirmationEnvironment").textContent = clearScope.environment;
      updateClearSelection();
      $("logsClearPanel").hidden = false;
      $("logsClearConfirm").disabled = false;
    } catch (error) {
      $("logsMessage").textContent = `Unable to prepare clearing: ${error.message}`;
    }
  };
  function updateClearSelection() {
    const all = $("logsClearAll").checked;
    const tenantId = $("logsClearTenant").value;
    $("logsClearTenant").disabled = all;
    $("logsClearSelectedScope").textContent = all
      ? "All logs, including server logs without a tenant ID"
      : tenantId ? `Tenant ID: ${tenantId}` : "By Tenant ID (enter an exact tenant ID)";
    $("logsClearConfirmation").value = "";
  }
  $("logsClearAll").onchange = updateClearSelection;
  $("logsClearByTenant").onchange = updateClearSelection;
  $("logsClearTenant").oninput = updateClearSelection;
  $("logsClearCancel").onclick = () => { $("logsClearPanel").hidden = true; };
  $("logsClearExport").onclick = () => {
    const all = $("logsClearAll").checked;
    const tenantId = $("logsClearTenant").value;
    if (!clearScope || (all && !clearScope.allTenants) || (!all && !tenantId)) {
      $("logsMessage").textContent = "Enter a tenant ID before exporting the clear scope.";
      return;
    }
    exportLogs(all, all ? {} : {tenantId, timeZone: $("logsTimeZone").value || "UTC"}, clearScope.cutoff);
  };
  $("logsClearConfirm").onclick = async () => {
    const all = $("logsClearAll").checked;
    const tenantId = all ? "" : $("logsClearTenant").value;
    const confirmation = $("logsClearConfirmation").value;
    if (!clearScope || (all && !clearScope.allTenants) || (!all && !tenantId) || confirmation !== `CLEAR ${clearScope.environment}`) {
      $("logsMessage").textContent = "Select an authorized scope and enter the exact environment confirmation.";
      return;
    }
    await submitLogCommand({type: "clear_logs", environment: clearScope.environment, scope: all ? "environment" : "tenant", tenantId, confirmation, cutoff: clearScope.cutoff});
  };
  async function monitorRelease() {
    const data = await request("api/about");
    if (typeof data.version !== "string" || !data.version.trim())
      throw Error("Invalid version response");
    return "Version: " + data.version.trim();
  }

  async function showMobileVersion() {
    $("shellAbout").hidden = true;
    const version = $("monitorVersion");
    version.hidden = false;
    version.textContent = "Loading version…";
    try {
      version.textContent = await monitorRelease();
    } catch {
      version.textContent = "Version unavailable";
    }
  }

  // The About dialog lives outside the Metrics subtree so it is available on
  // every administration page. Resolve it with the shell's document-level $.
  async function openAbout() {
    const dialog = $("rl-about-dialog"), status = $("rl-about-status");
    if (!dialog || !status) {
      notice("The About dialog is unavailable. Reload this page and try again.", true);
      return;
    }
    if (dialog.open) return;
    const buttons = [$("shellAbout"), $("rl-about-open")].filter(Boolean);
    status.textContent = "Loading version…";
    try {
      dialog.showModal();
      buttons.forEach(button => button.disabled = true);
      status.textContent = await monitorRelease();
    } catch (error) {
      status.textContent = "Unable to load the version (" + error.message + "). Close and reopen to retry.";
    } finally {
      buttons.forEach(button => button.disabled = false);
    }
  }
  if (window.Capacitor?.getPlatform?.() === "android") {
    void showMobileVersion();
  } else {
    $("shellAbout").onclick = openAbout;
  }
  $("rl-about-open").onclick = openAbout;
  let users = [],
    offset = 0,
    hasMore = false,
    usersBusy = false,
    search = { username: "", name: "" },
    actionBusy = false,
    action = null,
    focusReturn = null;
  function userButtons() {
    for (const id of ["prevUsers", "nextUsers", "reloadUsers", "clearUsers"])
      $(id).disabled =
        usersBusy ||
        actionBusy ||
        (id === "prevUsers" && offset === 0) ||
        (id === "nextUsers" && !hasMore);
    $("userSearch")
      .querySelectorAll("button")
      .forEach((b) => (b.disabled = usersBusy || actionBusy));
    $("userRows")
      .querySelectorAll("button")
      .forEach(
        (b) =>
          (b.disabled = usersBusy || actionBusy || b.dataset.locked === "true"),
      );
  }
  function actionButton(label, kind, user, sessionId, locked = false) {
    const b = el("button", label, "btn");
    b.type = "button";
    b.dataset.locked = String(locked);
    b.disabled = locked || usersBusy || actionBusy;
    b.onclick = () => {
      focusReturn = b;
      openAction({ kind, user, sessionId });
    };
    return b;
  }
  let messageTarget, messageBusy = false;
  function messageButton(user, session, unavailable) {
    const button = el("button", "Message", "btn");
    button.type = "button";
    button.dataset.locked = String(unavailable);
    button.disabled = unavailable || usersBusy || actionBusy;
    if (unavailable) button.title = session
      ? "This session is expired or unavailable for messaging. Refresh after the user signs in."
      : "This user has no active sessions.";
    button.onclick = () => {
      messageTarget = {
        audience: session ? "session" : "user",
        username: user.username,
        tenantId: user.tenantId,
        userId: user.id,
        ...(session ? {sessionTargetId: session.sessionTargetId} : {}),
      };
      $("userMessageForm").reset();
      $("userMessageError").textContent = "";
      $("userMessageRecipient").textContent = session
        ? `${user.username} · ${user.tenantId} · ${session.client || "Session"} · ${session.sessionTargetId}`
        : `${user.username} · ${user.tenantId} · All active sessions`;
      $("userMessageDialog").showModal();
      $("userMessageText").focus();
    };
    return button;
  }

  $("userMessageCancel").onclick = () => $("userMessageDialog").close();
  $("userMessageDialog").addEventListener("cancel", (event) => {
    if (messageBusy) event.preventDefault();
  });
  $("userMessageForm").onsubmit = async (event) => {
    event.preventDefault();
    if (messageBusy || announcementBusy || !messageTarget) return;
    const message = $("userMessageText").value.trim();
    if (!message || !accountValid(messageTarget)) {
      $("userMessageError").textContent = "Enter a message for a valid account.";
      return;
    }
    messageBusy = announcementBusy = true;
    $("userMessageSend").disabled = $("userMessageCancel").disabled = true;
    $("userMessageError").textContent = "";
    const payload = {...messageTarget, message};
    try {
      const mode = await ensureAnnouncementMode(true);
      atlasGuard();
      if (mode.mode === "atlas") {
        await submitAtlasMutation("publish", {request: payload}, "users");
        if (atlasPending) $("userMessage").textContent += " Check its status on Announcements.";
      } else {
        if (announcementCreateUncertain) throw Error("Review the refreshed list on Announcements before sending again.");
        persistAnnouncementUncertainty(true);
        try {
          await post(announcementBase, payload, undefined, true);
          persistAnnouncementUncertainty(false);
        } catch (error) {
          announcementCreateUncertain = true;
          await loadAnnouncements("", true);
          throw Error(`${error.message} Review the list on Announcements before retrying.`);
        }
        $("userMessage").textContent = "Message sent.";
      }
      $("userMessageDialog").close();
      $("userMessageForm").reset();
      messageTarget = null;
    } catch (error) {
      $("userMessageError").textContent = error.message;
    } finally {
      messageBusy = announcementBusy = false;
      $("userMessageSend").disabled = $("userMessageCancel").disabled = false;
    }
  };

  function userActivityDate(value) {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
  }

  function renderUsers() {
    $("userRows").replaceChildren();
    for (const user of users) {
      const tr = document.createElement("tr"),
        actions = el("td", ""),
        group = el("div", "", "rowActions"),
        sessions = Array.isArray(user.sessions) ? user.sessions : [];
      group.append(
        actionButton("Delete", "delete", user, null, user.isCurrentUser),
        actionButton("End all sessions", "all", user, null, !sessions.length),
        actionButton("Role", "role", user),
        actionButton("Password", "password", user),
        messageButton(user, null, !sessions.some((session) => new Date(session.expiresAt) > new Date())),
      );
      actions.append(group);
      tr.append(actions);
      for (const [value, cls] of [
        [user.username, ""],
        [user.name, ""],
        [user.role, ""],
        [user.tenantId, "mono"],
        [userActivityDate(user.lastSignInAt), ""],
        [userActivityDate(user.lastActiveAt), ""],
      ])
        tr.append(el("td", value || "—", cls));
      if (user.isCurrentUser)
        tr.children[1].append(el("div", "Your signed-in account", "small"));
      const td = el("td", "");
      if (!sessions.length) td.textContent = "No sessions";
      for (const session of sessions) {
        const div = el("div", "", "session"),
          date = new Date(session.expiresAt);
        div.append(
          el("div", session.client || "Unknown", "small"),
          el("code", session.sessionId || "Missing session ID"),
          el(
            "div",
            Number.isNaN(date.getTime())
              ? "Expiration unavailable"
              : `${date <= new Date() ? "Expired" : "Expires"}: ${date.toLocaleString()}`,
            "small",
          ),
          actionButton(
            "End session",
            "one",
            user,
            session.sessionId,
            !session.sessionId,
          ),
          messageButton(user, session, !session.sessionTargetId || !(date > new Date())),
        );
        td.append(div);
      }
      tr.append(td);
      $("userRows").append(tr);
    }
    if (!users.length) {
      const tr = el("tr", ""),
        td = el("td", "No users to display.");
      td.colSpan = 8;
      tr.append(td);
      $("userRows").append(tr);
    }
    $("userPage").textContent = users.length
      ? `Showing ${offset + 1}–${offset + users.length}${hasMore ? " · more available" : ""}`
      : "0 matching users";
    userButtons();
  }
  async function loadUsers(keepMessage = false) {
    if (usersBusy) return;
    usersBusy = true;
    userButtons();
    if (!keepMessage) $("userMessage").textContent = "Loading users…";
    try {
      let data;
      while (true) {
        data = await request(
          "api/admin/users?" +
            new URLSearchParams({ ...search, offset: String(offset) }),
        );
        if (!Array.isArray(data.users))
          throw Error("Invalid user directory response.");
        if (data.users.length || !offset) break;
        offset = Math.max(0, offset - 50);
      }
      users = data.users;
      hasMore = data.hasMore === true;
      if (!keepMessage)
        $("userMessage").textContent = users.length
          ? "User accounts loaded."
          : "No matching users.";
    } catch (error) {
      users = [];
      hasMore = false;
      $("userMessage").textContent = error.message;
    } finally {
      usersBusy = false;
      renderUsers();
    }
  }
  $("userSearch").onsubmit = (e) => {
    e.preventDefault();
    if (usersBusy || actionBusy) return;
    search = {
      username: $("emailFilter").value.trim(),
      name: $("nameFilter").value.trim(),
    };
    offset = 0;
    loadUsers();
  };
  $("clearUsers").onclick = () => {
    if (usersBusy || actionBusy) return;
    $("userSearch").reset();
    search = { username: "", name: "" };
    offset = 0;
    loadUsers();
  };
  $("prevUsers").onclick = () => {
    if (usersBusy || actionBusy) return;
    offset = Math.max(0, offset - 50);
    loadUsers();
  };
  $("nextUsers").onclick = () => {
    if (usersBusy || actionBusy) return;
    offset += 50;
    loadUsers();
  };
  $("reloadUsers").onclick = () => loadUsers();
  function field(label, type, id) {
    const l = el("label", label),
      input = document.createElement(type === "select" ? "select" : "input");
    input.id = id;
    if (type !== "select") input.type = type;
    input.required = true;
    l.append(input);
    $("dialogFields").append(l);
    return input;
  }
  function updateConfirm() {
    const a = action;
    $("dialogConfirm").disabled =
      actionBusy ||
      !a ||
      (a.kind === "delete" && $("deleteEmail")?.value !== a.user.username) ||
      (a.kind === "role" &&
        (!$("newRole")?.value || $("newRole").value === a.user.role));
  }
  async function openAction(a) {
    if (usersBusy || actionBusy) return;
    action = a;
    $("actionForm").reset();
    $("dialogFields").replaceChildren();
    $("dialogError").textContent = "";
    const titles = {
      delete: "Permanently delete account",
      all: "End all sessions",
      one: "End session",
      role: "Change role",
      password: "Change password",
    };
    $("dialogTitle").textContent = titles[a.kind];
    $("dialogFields").append(
      el("p", `${a.user.username} · ${a.user.name || "—"}`),
      el("p", "tenantId: " + a.user.tenantId, "mono"),
    );
    if (a.kind === "delete") {
      $("dialogFields").append(
        el(
          "p",
          "This permanently deletes this Auth0 identity, the Ref Ledger user, every record belonging to this account, and all its sessions. Shared global sports and role definitions remain. This cannot be undone.",
        ),
      );
      field(
        "Type the exact email address to confirm",
        "text",
        "deleteEmail",
      ).oninput = updateConfirm;
    } else if (a.kind === "role") {
      const select = field("Role", "select", "newRole");
      select.disabled = true;
      select.onchange = updateConfirm;
    } else if (a.kind === "password") {
      const p = field("New password", "password", "newPassword"),
        c = field("Confirm password", "password", "confirmPassword");
      p.autocomplete = c.autocomplete = "new-password";
      $("dialogFields").append(
        el("p", "Password requirements are checked by the server."),
      );
    } else {
      $("dialogFields").append(
        el(
          "p",
          `${a.kind === "all" ? "All sessions" : "Only this session"} will be cancelled. Account data is preserved.${a.user.isCurrentUser ? " This may sign you out." : ""}`,
        ),
      );
      if (a.sessionId) $("dialogFields").append(el("code", a.sessionId));
    }
    $("dialogConfirm").textContent =
      a.kind === "delete"
        ? "Delete account"
        : a.kind === "role"
          ? "Save role"
          : a.kind === "password"
            ? "Save password"
            : "End session" + (a.kind === "all" ? "s" : "");
    $("adminDialog").showModal();
    updateConfirm();
    if (a.kind === "role") {
      try {
        const data = await request("api/admin/roles");
        if (action !== a || !$("adminDialog").open) return;
        if (
          !Array.isArray(data.roles) ||
          !data.roles.length ||
          data.roles.some((r) => typeof r !== "string" || !r.trim())
        )
          throw Error("No valid roles returned by the server.");
        const select = $("newRole");
        select.append(new Option("Select a role", ""));
        [...new Set(data.roles)].forEach((r) =>
          select.append(new Option(r, r)),
        );
        select.value = a.user.role;
        select.disabled = false;
        updateConfirm();
      } catch (error) {
        if (action === a) $("dialogError").textContent = error.message;
      }
    }
  }
  $("dialogCancel").onclick = () => {
    if (!actionBusy) $("adminDialog").close();
  };
  $("adminDialog").addEventListener("cancel", (e) => {
    if (actionBusy) e.preventDefault();
  });
  $("adminDialog").addEventListener("close", () => {
    $("actionForm").reset();
    $("dialogFields").replaceChildren();
    action = null;
    if (focusReturn?.isConnected) focusReturn.focus();
  });
  $("actionForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!action || actionBusy || $("dialogConfirm").disabled) return;
    const a = action;
    if (
      a.kind === "password" &&
      $("newPassword").value !== $("confirmPassword").value
    ) {
      $("dialogError").textContent = "Passwords do not match.";
      return;
    }
    let path, payload;
    if (a.kind === "password") {
      path = "password";
      payload = { userId: a.user.id, newPassword: $("newPassword").value };
    } else if (a.kind === "role") {
      path = "role";
      payload = { userId: a.user.id, role: $("newRole").value };
    } else if (a.kind === "delete") {
      path = "delete";
      payload = {
        userId: a.user.id,
        confirmationUsername: $("deleteEmail").value,
      };
    } else {
      path = "sessions/cancel";
      payload = {
        userId: a.user.id,
        allSessions: a.kind === "all",
        sessionId: a.sessionId || "",
      };
    }
    actionBusy = true;
    userButtons();
    $("dialogCancel").disabled = true;
    updateConfirm();
    $("dialogError").textContent = "";
    try {
      const result = await post("api/admin/users/" + path, payload, a.user.version);
      actionBusy = false;
      $("adminDialog").close();
      $("userMessage").textContent = result.message || "Action completed.";
      if (
        result.currentSessionCancelled ||
        (a.kind === "role" && a.user.isCurrentUser)
      ) {
        notice(
          "Your administrator session changed. Sign in again to continue.",
        );
        return;
      }
      await loadUsers(true);
    } catch (error) {
      $("dialogError").textContent = error.message;
      if (a.kind === "password") {
        $("newPassword").value = "";
        $("confirmPassword").value = "";
      }
    } finally {
      actionBusy = false;
      $("dialogCancel").disabled = false;
      updateConfirm();
      userButtons();
    }
  };
  let sports = [],
    sportBusy = false,
    roleBusy = false,
    roleSport = "",
    drafts = new Map(),
    roleVersions = new Map(),
    roleRequest = 0;
  function catalogLocks() {
    const locked = sportBusy || roleBusy;
    $("addSportForm")
      .querySelectorAll("button,input")
      .forEach((e) => (e.disabled = locked));
    $("sportRows")
      .querySelectorAll("button")
      .forEach((b) => (b.disabled = locked));
    $("roleSport").disabled = locked;
    $("roleFields").disabled = locked || !roleSport;
  }
  async function loadSports() {
    try {
      const data = await request("api/sports");
      const list = Array.isArray(data) ? data : data.sports || data.Sports;
      if (!Array.isArray(list)) throw Error("Invalid sports catalog response.");
      sports = list.map((s) => ({
        id: s.id ?? s.ID ?? "",
        version: s.version ?? "",
        name: s.name ?? s.Name ?? "",
        active: s.active ?? s.Active ?? false,
      }));
      renderSports();
    } catch (error) {
      notice(error.message, true);
    }
  }
  function renderSports() {
    $("sportRows").replaceChildren();
    $("roleSport").replaceChildren(new Option("Select a sport", ""));
    sports.forEach((s) => {
      const row = el("div", "", "listrow"),
        buttons = el("div", "", "rowActions");
      row.append(el("strong", s.name));
      const toggle = el(
        "button",
        s.active ? "Active · deactivate" : "Inactive · activate",
        "btn",
      );
      toggle.type = "button";
      toggle.setAttribute(
        "aria-label",
        `${s.name}: ${s.active ? "deactivate" : "activate"}`,
      );
      toggle.onclick = () => changeSport(s, "toggle");
      const del = el("button", "Delete", "btn");
      del.type = "button";
      del.onclick = () => changeSport(s, "delete");
      buttons.append(toggle, del);
      row.append(buttons);
      $("sportRows").append(row);
      $("roleSport").append(
        new Option(s.name + (s.active ? "" : " (inactive)"), s.name),
      );
    });
    if (!sports.length) $("sportRows").append(el("p", "No sports configured."));
    if (!sports.some((s) => s.name === roleSport)) {
      roleSport = "";
      ++roleRequest;
    }
    $("roleSport").value = roleSport;
    renderRoles();
    catalogLocks();
  }
  $("addSportForm").onsubmit = async (e) => {
    e.preventDefault();
    if (sportBusy || roleBusy) return;
    const name = $("sportName").value.trim();
    if (!name) return;
    sportBusy = true;
    catalogLocks();
    try {
      await post("api/sports", { id: name, name, active: false });
      $("addSportForm").reset();
      await loadSports();
      notice("Sport added as inactive. Configure roles before activation.");
    } catch (error) {
      notice(error.message, true);
    } finally {
      sportBusy = false;
      catalogLocks();
    }
  };
  async function changeSport(s, kind) {
    if (sportBusy || roleBusy) return;
    sportBusy = true;
    catalogLocks();
    try {
      if (kind === "toggle") {
        await post("api/sport-" + (s.active ? "inactive" : "active"), {
          id: s.id, name: s.name,
        }, s.version);
        notice(s.name + " is now " + (s.active ? "inactive." : "active."));
      } else {
        // Capture role settings before confirmation; never use a later refreshed
        // token to delete settings the administrator did not confirm.
        const roleState = await rolesRequest("api/settings/official-roles?" + new URLSearchParams({sport: s.name}));
        if (!roleState.version) throw Error("Reload role settings before deleting this sport.");
        if (!window.confirm(`Permanently delete ${s.name} and its official role settings? This cannot be undone.`)) return;
        await request("api/sports?" + new URLSearchParams({id: s.id}), {
          method: "DELETE",
          headers: {"If-Match": s.version || "", "X-Ref-Ledger-Roles-Version": roleState.version},
        });
        drafts.delete(s.name);
        roleVersions.delete(s.name);
        if (roleSport === s.name) { roleSport = ""; ++roleRequest; }
        notice("Sport and role settings deleted.");
      }
      await loadSports();
    } catch (error) { notice(error.message, true); }
    finally { sportBusy = false; catalogLocks(); }
  }
  async function rolesRequest(path, options = {}) {
    return request(path, {
      ...options,
      allowMissing: !options.method || options.method === "GET",
    });
  }
  function renderRoles() {
    $("roleRows").replaceChildren();
    const roles = drafts.get(roleSport) || [];
    if (!roles.length)
      $("roleRows").append(
        el(
          "p",
          roleSport
            ? "No roles defined. Click Add role."
            : "Select a sport to configure its roles.",
          "small",
        ),
      );
    roles.forEach((role, i) => {
      const row = el("div", "", "roleEdit"),
        input = document.createElement("input");
      input.type = "text";
      input.required = true;
      input.value = role.title;
      input.setAttribute("aria-label", `Role ${i + 1} title`);
      input.oninput = () => (role.title = input.value);
      const label = el("label", "Active"),
        active = document.createElement("input");
      active.type = "checkbox";
      active.checked = role.active ?? true;
      active.onchange = () => {
        role.active = active.checked;
        $("roleMessage").textContent = "Click Save roles to save changes.";
      };
      label.prepend(active);
      row.append(input, label);
      for (const [text, disabled, fn] of [
        [
          "↑",
          i === 0,
          () => {
            [roles[i - 1], roles[i]] = [roles[i], roles[i - 1]];
          },
        ],
        [
          "↓",
          i === roles.length - 1,
          () => {
            [roles[i + 1], roles[i]] = [roles[i], roles[i + 1]];
          },
        ],
        ["Remove", false, () => roles.splice(i, 1)],
      ]) {
        const b = el("button", text, "btn");
        b.type = "button";
        b.disabled = disabled;
        b.setAttribute(
          "aria-label",
          `${text === "↑" ? "Move up" : text === "↓" ? "Move down" : "Remove"} role ${i + 1}`,
        );
        b.onclick = () => {
          fn();
          renderRoles();
        };
        row.append(b);
      }
      $("roleRows").append(row);
    });
    catalogLocks();
  }
  $("roleSport").onchange = async () => {
    roleSport = $("roleSport").value;
    const sport = roleSport,
      seq = ++roleRequest;
    $("roleMessage").textContent = "";
    if (!sport || drafts.has(sport)) {
      renderRoles();
      return;
    }
    roleBusy = true;
    renderRoles();
    try {
      const data = await rolesRequest(
        "api/settings/official-roles?" + new URLSearchParams({ sport }),
      );
      if (seq !== roleRequest) return;
      if (!Array.isArray(data.roles) || typeof data.version !== "string" || !data.version)
        throw Error("Invalid official roles response.");
      roleVersions.set(sport, data.version);
      drafts.set(
        sport,
        data.roles
          .map((r) => ({ ...r, title: String(r.title ?? "") }))
          .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0)),
      );
    } catch (error) {
      if (seq === roleRequest) {
        roleSport = "";
        $("roleSport").value = "";
        $("roleMessage").textContent = error.message;
      }
    } finally {
      if (seq === roleRequest) {
        roleBusy = false;
        renderRoles();
      }
    }
  };
  $("reloadRoles").onclick = async () => {
    if (!roleSport || roleBusy || sportBusy) return;
    if (!window.confirm("Discard this sport's unsaved role changes and load its latest settings?")) return;
    drafts.delete(roleSport);
    roleVersions.delete(roleSport);
    await $("roleSport").onchange();
  };
  $("addRole").onclick = () => {
    if (!roleSport || roleBusy || sportBusy) return;
    const roles = drafts.get(roleSport);
    if (!roles) return;
    roles.push({ roleId: crypto.randomUUID(), title: "", active: true });
    renderRoles();
    $("roleRows").querySelector(".roleEdit:last-child input")?.focus();
  };
  $("clearRoles").onclick = () => {
    if (roleBusy || sportBusy) return;
    drafts.delete(roleSport);
    roleVersions.delete(roleSport);
    roleSport = "";
    ++roleRequest;
    $("roleSport").value = "";
    $("roleMessage").textContent = "";
    renderRoles();
  };
  $("roleForm").onsubmit = async (e) => {
    e.preventDefault();
    if (!roleSport || roleBusy || sportBusy) return;
    const sport = roleSport,
      roles = (drafts.get(sport) || []).map((r, i) => ({
        ...r,
        title: r.title.trim(),
        displayOrder: i + 1,
      }));
    if (
      roles.some((r) => !r.title) ||
      new Set(roles.map((r) => r.title.toLowerCase())).size !== roles.length
    ) {
      $("roleMessage").textContent = "Enter unique, nonempty role titles.";
      return;
    }
    if (
      !roles.length &&
      !window.confirm(`Save ${sport} with no official roles?`)
    )
      return;
    roleBusy = true;
    catalogLocks();
    try {
      const result = await rolesRequest("api/settings/official-roles", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "If-Match": roleVersions.get(sport) || "" },
        body: JSON.stringify({ sport, roles }),
      });
      if (!result.version || !Array.isArray(result.roles)) throw Error("Settings were saved but their new version could not be verified. Reload roles before saving again.");
      roleVersions.set(sport, result.version);
      drafts.set(sport, result.roles);
      $("roleMessage").textContent = "Official roles saved for " + sport + ".";
    } catch (error) {
      $("roleMessage").textContent = error.message;
    } finally {
      roleBusy = false;
      renderRoles();
    }
  };
  const faqURL = "api/admin/faq";
  const faqRecordURL = (item) => `${faqURL}/${encodeURIComponent(item.id)}`;
  let faqListGeneration = 0;
  let faqEditing = null;

  function faqFields(form) {
    const question = form.elements.question.value.trim();
    const answer = form.elements.answer.value.trim();
    if (!question || !answer) throw Error("Enter a question and answer.");
    const keywords = form.elements.keywords.value.split(",").map((item) => item.trim()).filter(Boolean);
    return { question, answer, keywords };
  }

  function faqIcon(icon, label, handler, className = "") {
    const button = el("button", icon, `btn ${className}`);
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.onclick = () => handler(button);
    return button;
  }

  function renderFAQs(items) {
    const rows = items.map((item) => {
      const row = el("tr", "");
      const actions = el("td", "", "faq-actions");
      actions.append(
        faqIcon("✎", `Edit FAQ: ${item.question}`, () => editFAQ(item)),
        faqIcon("🗑", `Delete FAQ: ${item.question}`, (button) => deleteFAQ(item, button), "faq-delete"),
      );
      row.append(el("td", item.question), el("td", item.answer, "faq-answer"),
        el("td", (item.keywords || []).join(", ")), el("td", item.published ? "Published" : "Draft"), actions);
      return row;
    });
    $("faqRows").replaceChildren(...rows);
  }

  async function loadFAQs(message = "") {
    const generation = ++faqListGeneration;
    const status = $("faqListStatus");
    status.textContent = message || "Loading FAQs…";
    try {
      const items = await request(faqURL);
      if (generation !== faqListGeneration) return;
      if (!Array.isArray(items)) throw Error("Invalid FAQ list response.");
      renderFAQs(items);
      status.textContent = message || (items.length ? `${items.length} FAQ entries.` : "No FAQs yet.");
    } catch (error) {
      if (generation !== faqListGeneration) return;
      $("faqRows").replaceChildren();
      status.textContent = `${message ? message + " " : ""}Unable to load FAQs: ${error.message}`;
    }
  }

  function editFAQ(item) {
    faqEditing = item;
    const form = $("faqEditForm");
    form.elements.question.value = item.question;
    form.elements.answer.value = item.answer;
    form.elements.keywords.value = (item.keywords || []).join(", ");
    $("faqEditStatus").textContent = "";
    $("faqEditDialog").showModal();
  }

  async function changeFAQ(item, method, payload) {
    const response = await request(faqRecordURL(item), {
      method,
      rejectAccepted: true,
      headers: { "X-Ref-Ledger-Admin": "1", "Content-Type": "application/json", "If-Match": item.version },
      ...(payload ? { body: JSON.stringify(payload) } : {}),
    });
    if (response.id !== item.id) throw Error("The change could not be confirmed.");
    return response;
  }

  async function deleteFAQ(item, button) {
    if (!window.confirm(`Permanently delete this FAQ?

${item.question}`)) return;
    button.disabled = true;
    try {
      await changeFAQ(item, "DELETE");
      await loadFAQs("FAQ deleted.");
    } catch (error) {
      $("faqListStatus").textContent = error.message;
    } finally {
      button.disabled = false;
    }
  }

  $("faqRefresh").onclick = () => loadFAQs();
  $("faqEditCancel").onclick = () => $("faqEditDialog").close();
  $("faqEditDialog").addEventListener("cancel", (event) => {
    if ($("faqEditSave").disabled) event.preventDefault();
  });
  $("faqEditForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = $("faqEditSave");
    if (button.disabled || !faqEditing) return;
    button.disabled = true;
    $("faqEditCancel").disabled = true;
    try {
      await changeFAQ(faqEditing, "PUT", faqFields(event.currentTarget));
      $("faqEditDialog").close();
      await loadFAQs("FAQ updated.");
    } catch (error) {
      $("faqEditStatus").textContent = error.message;
    } finally {
      $("faqEditCancel").disabled = false;
      button.disabled = false;
    }
  });

  $("faqForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const button = $("faqPublish");
    const status = $("faqStatus");
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = "Publishing FAQ…";
    try {
      const data = await post(faqURL, faqFields(form), undefined, true);
      if (!data.id) throw Error("Publication could not be confirmed.");
      form.reset();
      status.textContent = data.message || "FAQ published.";
      await loadFAQs();
    } catch (error) {
      status.textContent = `Unable to publish FAQ: ${error.message}`;
    } finally {
      button.disabled = false;
    }
  });
  let maintenanceBusy = false, maintenanceVersion = "";
  function maintenanceUnknown(message) {
    maintenanceVersion = "";
    $("maintenanceStatus").textContent = message;
    $("maintenanceOn").disabled = true;
    $("maintenanceOff").disabled = true;
    $("maintenanceChecked").textContent = "Status unverified. Refresh before starting a backup.";
  }
  function showMaintenance(data) {
    if (typeof data.version !== "string" || !data.version) throw Error("Maintenance version is unavailable. Refresh before changing mode.");
    maintenanceVersion = data.version;
    $("maintenanceStatus").textContent = !data.enabled
      ? "Maintenance OFF — application changes are enabled."
      : data.drained
        ? "Maintenance ACTIVE — existing application writes have finished. You can start your application-data export or backup."
        : `Maintenance STARTING — waiting for ${data.activeWrites} application write(s). Do not start your backup yet.`;
    $("maintenanceDatabase").textContent = "Database: " + data.database;
    $("maintenanceChecked").textContent = "Verified: " + new Date().toLocaleTimeString();
    $("maintenanceOn").disabled = data.enabled;
    $("maintenanceOff").disabled = !data.enabled;
  }
  async function loadMaintenance() {
    if (maintenanceBusy) return;
    maintenanceBusy = true;
    maintenanceUnknown("Verifying maintenance status…");
    try { showMaintenance(await request("api/admin/maintenance")); }
    catch (error) { maintenanceUnknown(error.message); }
    finally { maintenanceBusy = false; }
  }
  async function setMaintenance(enabled) {
    if (maintenanceBusy || !maintenanceVersion) return;
    const version = maintenanceVersion;
    maintenanceBusy = true;
    maintenanceUnknown("Changing maintenance mode…");
    try { showMaintenance(await post("api/admin/maintenance", { enabled }, version)); }
    catch (error) { maintenanceUnknown(error.message); }
    finally { maintenanceBusy = false; }
  }
  $("maintenanceOn").onclick = () => setMaintenance(true);
  $("maintenanceOff").onclick = () => setMaintenance(false);
  $("maintenanceRefresh").onclick = loadMaintenance;
  // Maintenance is checked on page entry and explicit button actions only.
  // Keep the verification timestamp stable until the administrator checks again.
  navigate();
})();
