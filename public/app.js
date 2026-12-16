(() => {
  const STORAGE_KEY = "beabots-conversations-v1";
  const ACTIVE_KEY = "beabots-active-conversation-v1";
  const LEGACY_KEY = "gemini-chat-history-v1";
  const CLIENT_KEY = "beabots-client-id-v1";
  const DELETED_KEY = "beabots-deleted-conversations-v1";

  const $messages = document.getElementById("messages");
  const $empty = document.getElementById("empty");
  const $form = document.getElementById("form");
  const $input = document.getElementById("input");
  const $send = document.getElementById("send");
  const $stop = document.getElementById("stop");
  const $themeToggle = document.getElementById("theme-toggle");
  const $newChat = document.getElementById("new-chat");
  const $conversationList = document.getElementById("conversation-list");
  const $conversationCount = document.getElementById("conversation-count");
  const $conversationSearch = document.getElementById("conversation-search");
  const $persistenceStatus = document.getElementById("persistence-status");
  const $sidebarToggle = document.getElementById("sidebar-toggle");
  const $appBody = document.getElementById("app-body");
  const $chatArea = document.querySelector(".chat-area");
  const $renameModal = document.getElementById("rename-modal");
  const $renameForm = document.getElementById("rename-form");
  const $renameInput = document.getElementById("rename-input");
  const $renameError = document.getElementById("rename-error");
  const $renameCancel = document.getElementById("rename-cancel");
  const $renameClose = document.getElementById("rename-close");
  const clientId = loadOrCreateClientId();

  function syncThemeToggle() {
    const nextTheme = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    $themeToggle.setAttribute("aria-label", `Switch to ${nextTheme} theme`);
    $themeToggle.title = `Switch to ${nextTheme} theme`;
  }
  syncThemeToggle();

  let conversations = loadConversations();
  let activeConversationId = loadActiveConversationId();
  if (!conversations.some((conversation) => conversation.id === activeConversationId)) {
    activeConversationId = conversations[0]?.id || null;
  }
  if (!conversations.length) {
    conversations = [makeConversation()];
    activeConversationId = conversations[0].id;
  }
  // Empty chats have no transcript to preserve; keep at most one for reuse.
  const emptyConversations = conversations
    .filter((conversation) => conversation.messages.length === 0)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (emptyConversations.length > 1) {
    const keepEmpty = emptyConversations.find((conversation) => conversation.id === activeConversationId) || emptyConversations[0];
    conversations = conversations.filter((conversation) => conversation.messages.length > 0 || conversation.id === keepEmpty.id);
  }
  /** @type {{role: "user"|"model", text: string}[]} */
  let history = activeConversation().messages;
  let controller = null;
  let busy = false;
  let databaseSyncing = true;
  let databaseAvailable = false;
  let databaseName = "database";
  let remoteQueue = Promise.resolve();
  let knownRemoteIds = new Set();
  let renderTimer = null;
  let renamingConversationId = null;
  let renameReturnFocus = null;

  // ---------- Safe, tiny markdown renderer (escapes HTML first) ----------
  function escapeHtml(s) {
    return s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function inline(s) {
    s = escapeHtml(s);
    const codes = [];
    s = s.replace(/`([^`\n]+)`/g, (_, c) => {
      codes.push(c);
      return `\u0000${codes.length - 1}\u0000`;
    });
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    s = s.replace(
      /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
    );
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
    return s;
  }

  function renderMarkdown(src) {
    const parts = src.split(/```/);
    let html = "";

    parts.forEach((part, i) => {
      if (i % 2 === 1) {
        // fenced code block: drop optional language line
        const code = part.replace(/^[^\n]*\n/, "");
        html += `<pre><code>${escapeHtml(code.replace(/\n$/, ""))}</code></pre>`;
        return;
      }

      const lines = part.split("\n");
      let list = null; // "ul" | "ol"
      let para = [];

      const flushPara = () => {
        if (para.length) {
          html += `<p>${para.map(inline).join("<br>")}</p>`;
          para = [];
        }
      };
      const closeList = () => {
        if (list) { html += `</${list}>`; list = null; }
      };

      for (const line of lines) {
        let m;
        if ((m = line.match(/^(#{1,3})\s+(.*)$/))) {
          flushPara(); closeList();
          const n = m[1].length;
          html += `<h${n}>${inline(m[2])}</h${n}>`;
        } else if ((m = line.match(/^\s*[-*]\s+(.*)$/))) {
          flushPara();
          if (list !== "ul") { closeList(); html += "<ul>"; list = "ul"; }
          html += `<li>${inline(m[1])}</li>`;
        } else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
          flushPara();
          if (list !== "ol") { closeList(); html += "<ol>"; list = "ol"; }
          html += `<li>${inline(m[1])}</li>`;
        } else if (line.trim() === "") {
          flushPara(); closeList();
        } else {
          closeList();
          para.push(line);
        }
      }
      flushPara(); closeList();
    });

    return html;
  }

  // ---------- Storage ----------
  function load() {
    try {
      const raw = JSON.parse(localStorage.getItem(LEGACY_KEY) || "[]");
      return Array.isArray(raw)
        ? raw.filter((m) => m && typeof m.text === "string" && (m.role === "user" || m.role === "model"))
        : [];
    } catch {
      return [];
    }
  }

  function validMessages(value) {
    return Array.isArray(value)
      ? value.filter((m) => m && typeof m.text === "string" && (m.role === "user" || m.role === "model"))
      : [];
  }

  function makeConversation(messages = [], title = "New chat") {
    const now = Date.now();
    return {
      id: globalThis.crypto?.randomUUID?.() || `chat-${now}-${Math.random().toString(36).slice(2, 8)}`,
      title,
      messages,
      createdAt: now,
      updatedAt: now,
      customTitle: false,
    };
  }

  function loadConversations() {
    try {
      const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (Array.isArray(stored)) {
        const valid = stored.filter((item) => item && typeof item.id === "string").map((item) => ({
          id: item.id,
          title: typeof item.title === "string" && item.title.trim() ? item.title : "New chat",
          messages: validMessages(item.messages),
          createdAt: Number(item.createdAt) || Date.now(),
          updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
          customTitle: Boolean(item.customTitle),
        }));
        if (valid.length) return valid;
      }
    } catch {}

    // Upgrade the older single-chat store without discarding its transcript.
    const legacyMessages = load();
    if (legacyMessages.length) {
      const firstPrompt = legacyMessages.find((message) => message.role === "user")?.text || "Previous conversation";
      const title = firstPrompt.length > 42 ? `${firstPrompt.slice(0, 39).trimEnd()}...` : firstPrompt;
      return [makeConversation(legacyMessages, title)];
    }
    return [];
  }

  function loadActiveConversationId() {
    try { return localStorage.getItem(ACTIVE_KEY); } catch { return null; }
  }

  function activeConversation() {
    return conversations.find((conversation) => conversation.id === activeConversationId);
  }

  function loadOrCreateClientId() {
    try {
      const existing = localStorage.getItem(CLIENT_KEY);
      if (existing) return existing;
      const id = globalThis.crypto?.randomUUID?.() || ("client-" + Date.now() + "-" + Math.random().toString(36).slice(2, 12));
      localStorage.setItem(CLIENT_KEY, id);
      return id;
    } catch {
      return "client-" + Date.now() + "-" + Math.random().toString(36).slice(2, 12);
    }
  }

  function readDeletedIds() {
    try {
      const ids = JSON.parse(localStorage.getItem(DELETED_KEY) || "[]");
      return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
    } catch {
      return [];
    }
  }

  function writeDeletedIds(ids) {
    try { localStorage.setItem(DELETED_KEY, JSON.stringify([...new Set(ids)])); } catch {}
  }

  function removeDeletedId(id) {
    writeDeletedIds(readDeletedIds().filter((deletedId) => deletedId !== id));
  }

  function setPersistenceStatus(message, state = "") {
    if (!$persistenceStatus) return;
    $persistenceStatus.textContent = message;
    $persistenceStatus.dataset.state = state;
  }

  function remoteUrl(id = "") {
    const base = "/api/conversations";
    return id ? base + "/" + encodeURIComponent(id) : base;
  }

  function enqueueRemote(task) {
    remoteQueue = remoteQueue
      .then(task)
      .catch((error) => {
        console.error("Conversation database sync failed:", error?.message || error);
        databaseAvailable = false;
        setPersistenceStatus("Database sync paused; local copy kept", "offline");
      });
  }

  function persistConversation(conversation) {
    if (!databaseAvailable || !conversation?.messages.length) return;
    const snapshot = JSON.parse(JSON.stringify(conversation));
    knownRemoteIds.add(snapshot.id);
    enqueueRemote(async () => {
      const response = await fetch(remoteUrl(snapshot.id), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId, conversation: snapshot }),
      });
      if (!response.ok) throw new Error("Save failed (" + response.status + ")");
    });
  }

  function persistDelete(id) {
    if (!knownRemoteIds.has(id)) return;
    const deletedIds = readDeletedIds();
    if (!deletedIds.includes(id)) writeDeletedIds([...deletedIds, id]);
    if (!databaseAvailable) return;
    enqueueRemote(async () => {
      const response = await fetch(remoteUrl(id) + "?clientId=" + encodeURIComponent(clientId), { method: "DELETE" });
      if (!response.ok) throw new Error("Delete failed (" + response.status + ")");
      knownRemoteIds.delete(id);
      removeDeletedId(id);
    });
  }

  function writeLocalState() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(conversations));
      localStorage.setItem(ACTIVE_KEY, activeConversationId || "");
      localStorage.setItem(LEGACY_KEY, JSON.stringify(history));
    } catch {}
  }

  function save(touch = true) {
    const active = activeConversation();
    if (active) {
      active.messages = history;
      if (touch) active.updatedAt = Date.now();
    }
    writeLocalState();
    renderConversationList();
    if (active) {
      if (active.messages.length) persistConversation(active);
      else persistDelete(active.id);
    }
  }

  async function fetchRemoteConversations() {
    const response = await fetch(remoteUrl() + "?clientId=" + encodeURIComponent(clientId));
    if (!response.ok) throw new Error("Load failed (" + response.status + ")");
    return response.json();
  }

  async function putRemoteConversation(conversation) {
    const response = await fetch(remoteUrl(conversation.id), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId, conversation }),
    });
    if (!response.ok) throw new Error("Save failed (" + response.status + ")");
  }

  async function syncDatabase() {
    setPersistenceStatus("Connecting to conversation database...", "loading");
    try {
      let responseData = await fetchRemoteConversations();
      let remote = Array.isArray(responseData.conversations) ? responseData.conversations : [];
      databaseName = responseData.storage || "Database";

      const tombstones = readDeletedIds();
      for (const id of tombstones) {
        const response = await fetch(remoteUrl(id) + "?clientId=" + encodeURIComponent(clientId), { method: "DELETE" });
        if (!response.ok) throw new Error("Could not sync a deleted conversation.");
        removeDeletedId(id);
      }

      const remoteById = new Map(remote.map((conversation) => [conversation.id, conversation]));
      for (const local of conversations) {
        if (!local.messages.length || tombstones.includes(local.id)) continue;
        const saved = remoteById.get(local.id);
        if (!saved || local.updatedAt > saved.updatedAt) {
          await putRemoteConversation(local);
        }
      }

      responseData = await fetchRemoteConversations();
      remote = Array.isArray(responseData.conversations) ? responseData.conversations : [];
      databaseName = responseData.storage || databaseName;
      knownRemoteIds = new Set(remote.map((conversation) => conversation.id));

      const localDraft = conversations.find(
        (conversation) => conversation.id === activeConversationId && conversation.messages.length === 0
      );
      conversations = remote;
      if (localDraft && !knownRemoteIds.has(localDraft.id)) conversations.push(localDraft);

      if (!conversations.some((conversation) => conversation.id === activeConversationId)) {
        activeConversationId = localDraft?.id || remote[0]?.id || null;
      }
      if (!activeConversationId) {
        const fresh = makeConversation();
        conversations.push(fresh);
        activeConversationId = fresh.id;
      }
      history = activeConversation().messages;
      databaseAvailable = true;
      databaseSyncing = false;
      setPersistenceStatus("History saved in " + databaseName, "online");
      writeLocalState();
    } catch (error) {
      console.error("Conversation database unavailable:", error?.message || error);
      databaseAvailable = false;
      databaseSyncing = false;
      setPersistenceStatus("Database unavailable; using this device", "offline");
    }

    $input.disabled = busy;
    $newChat.disabled = busy;
    $send.disabled = false;
    renderConversationList();
    renderAll();
  }

  function conversationTitle(text) {
    const clean = text.replace(/\s+/g, " ").trim();
    return clean.length > 42 ? `${clean.slice(0, 39).trimEnd()}...` : clean;
  }

  function formatConversationDate(timestamp) {
    const date = new Date(timestamp);
    const today = new Date();
    if (date.toDateString() === today.toDateString()) {
      return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    }
    return date.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  function closeSidebar() {
    $appBody.classList.remove("sidebar-open");
    $sidebarToggle.setAttribute("aria-expanded", "false");
    $sidebarToggle.setAttribute("aria-label", "Show conversations");
  }

  function renderConversationList() {
    if (!$conversationList) return;
    $conversationList.replaceChildren();
    // Keep each conversation in its existing sidebar position as it is used.
    const sorted = [...conversations];
    const query = $conversationSearch.value.trim().toLocaleLowerCase();
    const matching = query
      ? sorted.filter((conversation) =>
          conversation.title.toLocaleLowerCase().includes(query) ||
          conversation.messages.some((message) => message.text.toLocaleLowerCase().includes(query))
        )
      : sorted;
    $conversationCount.textContent = String(matching.length);

    if (query && matching.length === 0) {
      const empty = document.createElement("div");
      empty.className = "conversation-no-results";
      empty.textContent = "No matching conversations";
      empty.setAttribute("role", "status");
      $conversationList.append(empty);
      return;
    }

    for (const conversation of matching) {
      const row = document.createElement("div");
      row.className = `conversation-row${conversation.id === activeConversationId ? " active" : ""}`;
      row.setAttribute("role", "listitem");
      row.dataset.conversationId = conversation.id;

      const select = document.createElement("button");
      select.type = "button";
      select.className = "conversation-main";
      select.disabled = busy || databaseSyncing;
      select.setAttribute("aria-current", conversation.id === activeConversationId ? "page" : "false");

      const title = document.createElement("span");
      title.className = "conversation-title";
      title.textContent = conversation.title;
      const date = document.createElement("span");
      date.className = "conversation-date";
      date.textContent = formatConversationDate(conversation.updatedAt);
      select.append(title, date);
      select.addEventListener("click", () => switchConversation(conversation.id));

      const rename = document.createElement("button");
      rename.type = "button";
      rename.className = "conversation-action";
      rename.disabled = busy || databaseSyncing;
      rename.title = "Rename conversation";
      rename.setAttribute("aria-label", `Rename ${conversation.title}`);
      rename.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 5 4 4M4 20l4-.8L19 8a2.8 2.8 0 0 0-4-4L4 15z"/></svg>';
      rename.addEventListener("click", () => renameConversation(conversation.id, rename));

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "conversation-action delete";
      remove.disabled = busy || databaseSyncing;
      remove.title = "Delete conversation";
      remove.setAttribute("aria-label", `Delete ${conversation.title}`);
      remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 6h18m-2 0-.9 14H5.9L5 6m4 0V4h6v2m-5 4v6m4-6v6"/></svg>';
      remove.addEventListener("click", () => deleteConversation(conversation.id));

      row.append(select, rename, remove);
      $conversationList.append(row);
    }
  }

  function createNewConversation() {
    if (busy || databaseSyncing) return;
    const active = activeConversation();
    if (active?.messages.length === 0) {
      closeSidebar();
      $input.focus();
      return;
    }
    const unusedConversation = conversations
      .filter((conversation) => conversation.messages.length === 0)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (unusedConversation) {
      switchConversation(unusedConversation.id);
      $input.focus();
      return;
    }
    const conversation = makeConversation();
    conversations.unshift(conversation);
    activeConversationId = conversation.id;
    history = conversation.messages;
    save();
    renderAll();
    closeSidebar();
    $input.focus();
  }

  function switchConversation(id) {
    if (busy || databaseSyncing || id === activeConversationId) {
      closeSidebar();
      return;
    }
    const next = conversations.find((conversation) => conversation.id === id);
    if (!next) return;
    const current = activeConversation();
    if (current && current.messages.length === 0) {
      conversations = conversations.filter((conversation) => conversation.id !== current.id);
    }
    activeConversationId = next.id;
    history = next.messages;
    save();
    renderAll();
    closeSidebar();
  }

  function renameConversation(id, trigger) {
    if (busy || databaseSyncing) return;
    const conversation = conversations.find((item) => item.id === id);
    if (!conversation) return;
    renamingConversationId = id;
    renameReturnFocus = trigger;
    $renameInput.value = conversation.title;
    $renameError.textContent = "";
    $renameError.classList.add("hidden");
    $renameModal.classList.remove("hidden");
    $renameModal.setAttribute("aria-hidden", "false");
    $renameInput.focus();
    $renameInput.select();
  }

  function closeRenameModal(restoreFocus = true) {
    $renameModal.classList.add("hidden");
    $renameModal.setAttribute("aria-hidden", "true");
    renamingConversationId = null;
    if (restoreFocus && renameReturnFocus?.isConnected) renameReturnFocus.focus();
    renameReturnFocus = null;
  }

  function saveRename(event) {
    event.preventDefault();
    const title = $renameInput.value.trim();
    if (!title) {
      $renameError.textContent = "Enter a conversation name to save.";
      $renameError.classList.remove("hidden");
      $renameInput.focus();
      return;
    }
    const conversation = conversations.find((item) => item.id === renamingConversationId);
    if (!conversation) {
      closeRenameModal();
      return;
    }
    conversation.title = title.slice(0, 80);
    conversation.customTitle = true;
    const conversationId = conversation.id;
    closeRenameModal(false);
    save(false);
    persistConversation(conversation);
    const row = [...$conversationList.children].find((item) => item.dataset.conversationId === conversationId);
    row?.querySelector(".conversation-action:not(.delete)")?.focus();
  }

  function deleteConversation(id) {
    if (busy || databaseSyncing) return;
    const conversation = conversations.find((item) => item.id === id);
    if (!conversation || !window.confirm(`Delete "${conversation.title}"? This cannot be undone.`)) return;
    conversations = conversations.filter((item) => item.id !== id);
    if (conversation.messages.length) persistDelete(id);
    if (activeConversationId === id) {
      const next = [...conversations].sort((a, b) => b.updatedAt - a.updatedAt)[0];
      if (next) activeConversationId = next.id;
      else {
        const fresh = makeConversation();
        conversations = [fresh];
        activeConversationId = fresh.id;
      }
      history = activeConversation().messages;
    }
    save(false);
    renderAll();
  }

  // ---------- UI helpers ----------
  function scrollToBottom() {
    window.scrollTo(0, document.documentElement.scrollHeight);
  }

  function addCopyButtons(bubble) {
    bubble.querySelectorAll("pre").forEach((pre) => {
      if (pre.querySelector(".copy-btn")) return;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "copy-btn";
      btn.textContent = "Copy";
      btn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(pre.querySelector("code").innerText);
          btn.textContent = "Copied!";
        } catch {
          btn.textContent = "Failed";
        }
        setTimeout(() => (btn.textContent = "Copy"), 1500);
      });
      pre.appendChild(btn);
    });
  }

  function createMessage(role, text, { error = false } = {}) {
    const wrap = document.createElement("div");
    wrap.className = `msg ${role}${error ? " error" : ""}`;
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    setBubbleContent(bubble, role, text);
    wrap.appendChild(bubble);
    $messages.appendChild(wrap);
    return bubble;
  }

  function setBubbleContent(bubble, role, text) {
    if (role === "user") {
      bubble.textContent = text;
    } else {
      bubble.innerHTML = renderMarkdown(text);
      addCopyButtons(bubble);
    }
  }

  // Avoid rebuilding the full Markdown bubble for every tiny network chunk.
  function renderReply(bubble, reply) {
    setBubbleContent(bubble, "model", reply);
    scrollToBottom();
  }

  function scheduleReplyRender(bubble, getReply) {
    if (renderTimer !== null) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      renderReply(bubble, getReply());
    }, 60);
  }

  function flushReplyRender(bubble, reply) {
    if (renderTimer !== null) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    renderReply(bubble, reply);
  }

  function renderAll() {
    $messages.querySelectorAll(".msg").forEach((n) => n.remove());
    $empty.classList.toggle("hidden", history.length > 0);
    $chatArea.classList.toggle("empty-state", history.length === 0);
    history.forEach((m) => createMessage(m.role, m.text));
    scrollToBottom();
  }

  function setBusy(state) {
    busy = state;
    $send.classList.toggle("hidden", state);
    $stop.classList.toggle("hidden", !state);
    $input.disabled = state || databaseSyncing;
    $newChat.disabled = state || databaseSyncing;
    $send.disabled = databaseSyncing;
    renderConversationList();
    if (!state) $input.focus();
  }

  function autoGrow() {
    $input.style.height = "auto";
    $input.style.height = Math.min($input.scrollHeight, 180) + "px";
  }

  // ---------- Sending ----------
  async function send(text) {
    text = text.trim();
    if (!text || busy || databaseSyncing) return;

    const active = activeConversation();
    if (active && !active.customTitle && active.title === "New chat") {
      active.title = conversationTitle(text);
    }
    history.push({ role: "user", text });
    save();
    $chatArea.classList.remove("empty-state");
    $empty.classList.add("hidden");
    createMessage("user", text);

    $input.value = "";
    autoGrow();
    setBusy(true);

    const bubble = createMessage("model", "");
    bubble.innerHTML = '<span class="typing"><span></span><span></span><span></span></span>';
    scrollToBottom();

    controller = new AbortController();
    let reply = "";
    // Keep the full transcript in local storage, but send only the latest ten
    // exchanges so requests stay small as a chat grows.
    const requestHistory = history.slice(-20);

    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: requestHistory }),
        signal: controller.signal,
      });

      if (!res.ok) {
        let msg = "Request failed.";
        try { msg = (await res.json()).error || msg; } catch {}
        throw new Error(msg);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        reply += decoder.decode(value, { stream: true });
        scheduleReplyRender(bubble, () => reply);
      }
      reply += decoder.decode();

      flushReplyRender(bubble, reply);
      if (!reply.trim()) throw new Error("Gemini returned an empty response.");
      history.push({ role: "model", text: reply });
      save();
    } catch (err) {
      if (err.name === "AbortError") {
        // Keep whatever streamed before the user pressed stop.
        if (reply.trim()) {
          flushReplyRender(bubble, reply);
          history.push({ role: "model", text: reply });
          save();
        } else {
          bubble.closest(".msg").remove();
          history.pop(); // remove the unanswered user message
          save();
          $input.value = text;
          autoGrow();
        }
      } else {
        bubble.closest(".msg").remove();
        createMessage("model", err.message || "Something went wrong.", { error: true });
        history.pop(); // keep history alternating user/model
        save();
        $input.value = text;
        autoGrow();
      }
    } finally {
      if (renderTimer !== null) {
        clearTimeout(renderTimer);
        renderTimer = null;
      }
      controller = null;
      setBusy(false);
      scrollToBottom();
    }
  }

  // ---------- Events ----------
  $form.addEventListener("submit", (e) => {
    e.preventDefault();
    send($input.value);
  });

  $input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $form.requestSubmit();
    }
  });
  $input.addEventListener("input", autoGrow);

  $stop.addEventListener("click", () => controller && controller.abort());

  $newChat.addEventListener("click", createNewConversation);
  $conversationSearch.addEventListener("input", renderConversationList);

  $renameForm.addEventListener("submit", saveRename);
  $renameInput.addEventListener("input", () => {
    $renameError.textContent = "";
    $renameError.classList.add("hidden");
  });
  $renameCancel.addEventListener("click", () => closeRenameModal());
  $renameClose.addEventListener("click", () => closeRenameModal());
  $renameModal.addEventListener("click", (event) => {
    if (event.target === $renameModal) closeRenameModal();
  });

  $sidebarToggle.addEventListener("click", () => {
    const open = $appBody.classList.toggle("sidebar-open");
    $sidebarToggle.setAttribute("aria-expanded", String(open));
    $sidebarToggle.setAttribute("aria-label", open ? "Hide conversations" : "Show conversations");
  });
  $appBody.addEventListener("click", (event) => {
    if ($appBody.classList.contains("sidebar-open") && !event.target.closest(".sidebar")) closeSidebar();
  });
  document.addEventListener("keydown", (event) => {
    if (!$renameModal.classList.contains("hidden")) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeRenameModal();
        return;
      }
      if (event.key === "Tab") {
        const focusable = [...$renameModal.querySelectorAll("button:not(:disabled), input:not(:disabled)")];
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
      return;
    }
    if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey &&
        !["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName)) {
      event.preventDefault();
      $conversationSearch.focus();
      return;
    }
    if (event.key === "Escape" && $appBody.classList.contains("sidebar-open")) closeSidebar();
  });

  $themeToggle.addEventListener("click", () => {
    const nextTheme = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    document.documentElement.dataset.theme = nextTheme;
    try { localStorage.setItem("beabots-theme-v1", nextTheme); } catch {}
    syncThemeToggle();
  });

  document.querySelectorAll(".chip").forEach((chip) =>
    chip.addEventListener("click", () => send(chip.textContent))
  );

  save(false);
  renderAll();
  $input.disabled = true;
  $newChat.disabled = true;
  $send.disabled = true;
  syncDatabase();
})();
