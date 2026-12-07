export function createChat(ui, onSend) {
  function setComposerEnabled(enabled, waitingText) {
    ui["chat-message"].disabled = !enabled;
    ui["chat-form"].querySelector("button").disabled = !enabled;
    ui["chat-message"].placeholder = enabled ? "Type a message" : waitingText;
  }

  const chatToggle = ui["toggle-chat"];
  let unread = 0;
  function updateUnread(count) {
    unread = count;
    const badge = ui["chat-unread"];
    badge.hidden = !count;
    badge.textContent = count ? (count > 99 ? "99+" : String(count)) : "";
    chatToggle.setAttribute("aria-label", count ? "Chat, " + count + " unread messages" : "Chat");
  }
  function setChatOpen(open) {
    ui.chat.hidden = !open;
    chatToggle.setAttribute("aria-expanded", String(open));
    if (open) updateUnread(0);
    if (open) {
      syncChatResize();
      const log = ui["chat-log"];
      log.scrollTop = log.scrollHeight;
    }
  }

  chatToggle.onclick = () => {
    setChatOpen(ui.chat.hidden);
    if (!ui.chat.hidden) ui["close-chat"].focus();
  };
  ui["close-chat"].onclick = () => {
    setChatOpen(false);
    chatToggle.focus();
  };
  ui.chat.addEventListener("keydown", event => {
    if (event.key === "Escape") ui["close-chat"].click();
  });
  const chatResize = ui["chat-resize"];
  const chatWorkspace = ui.chat.closest(".workspace");
  const mobileChat = matchMedia("(max-width: 850px)");
  let chatDrag;

  function chatResizeLimits() {
    if (mobileChat.matches) {
      const max = Math.round((window.visualViewport?.height ?? innerHeight) * .94);
      return [Math.min(220, max), max];
    }
    return [260, Math.min(720, Math.round(chatWorkspace.clientWidth * .62))];
  }

  function chatSize() {
    return mobileChat.matches ? ui.chat.offsetHeight : ui.chat.closest("aside").offsetWidth;
  }

  function syncChatResize() {
    if (ui.chat.hidden) return;
    const [min, max] = chatResizeLimits();
    chatResize.setAttribute("aria-orientation", mobileChat.matches ? "horizontal" : "vertical");
    chatResize.setAttribute("aria-valuemin", min);
    chatResize.setAttribute("aria-valuemax", max);
    chatResize.setAttribute("aria-valuenow", chatSize());
    chatResize.setAttribute("aria-valuetext", chatSize() + " pixels");
  }

  function resizeChat(size) {
    const [min, max] = chatResizeLimits();
    chatWorkspace.style.setProperty(mobileChat.matches ? "--chat-height" : "--chat-width",
      Math.round(Math.max(min, Math.min(size, max))) + "px");
    syncChatResize();
  }

  chatResize.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0) return;
    chatDrag = {
      id: event.pointerId,
      mobile: mobileChat.matches,
      origin: mobileChat.matches ? event.clientY : event.clientX,
      size: chatSize(),
    };
    chatResize.focus({ preventScroll: true });
    chatResize.setPointerCapture(event.pointerId);
  };
  chatResize.onpointermove = event => {
    if (chatDrag?.id !== event.pointerId || chatDrag.mobile !== mobileChat.matches) return;
    resizeChat(chatDrag.size + chatDrag.origin - (chatDrag.mobile ? event.clientY : event.clientX));
  };
  chatResize.onlostpointercapture = () => { chatDrag = undefined; };
  chatResize.onkeydown = event => {
    const [min, max] = chatResizeLimits();
    const grow = mobileChat.matches ? "ArrowUp" : "ArrowLeft";
    const shrink = mobileChat.matches ? "ArrowDown" : "ArrowRight";
    let size;
    if (event.key === grow) size = chatSize() + 24;
    else if (event.key === shrink) size = chatSize() - 24;
    else if (event.key === "Home") size = min;
    else if (event.key === "End") size = max;
    else return;
    event.preventDefault();
    resizeChat(size);
  };
  window.addEventListener("resize", syncChatResize);
  mobileChat.addEventListener("change", syncChatResize);

  const viewport = window.visualViewport;
  function updateChatViewport() {
    if (!viewport) return;
    ui.chat.style.setProperty("--chat-visible-height", viewport.height + "px");
    ui.chat.style.setProperty("--chat-keyboard-offset",
      Math.max(0, document.documentElement.clientHeight - viewport.height - viewport.offsetTop) + "px");
    syncChatResize();
  }
  viewport?.addEventListener("resize", updateChatViewport);
  viewport?.addEventListener("scroll", updateChatViewport);
  updateChatViewport();

  const chatTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

  function addChatMessage(name, message, own = false) {
    const log = ui["chat-log"];
    const row = document.createElement("div");
    row.className = own ? "chat-row chat-row-own" : "chat-row";
    const metadata = document.createElement("div");
    metadata.className = "chat-meta";
    const author = document.createElement("strong");
    author.textContent = own ? "You" : name;
    const now = new Date();
    const time = document.createElement("time");
    time.dateTime = now.toISOString();
    time.textContent = chatTime.format(now);
    metadata.append(author, time);
    const bubble = document.createElement("p");
    bubble.className = "chat-bubble";
    bubble.textContent = message;
    row.append(metadata, bubble);
    log.append(row);
    if (log.childElementCount > 200) log.firstElementChild.remove();
    log.scrollTop = log.scrollHeight;
  }

  ui["chat-form"].onsubmit = event => {
    event.preventDefault();
    const input = ui["chat-message"];
    const message = input.value.trim();
    if (!message || input.disabled || !onSend(message)) return;
    addChatMessage("", message, true);
    input.value = "";
  };

  return {
    setComposerEnabled,
    receive(name, message) {
      addChatMessage(name, message);
      if (ui.chat.hidden) updateUnread(unread + 1);
    },
    reset() {
      setChatOpen(false);
      updateUnread(0);
      ui["chat-log"].replaceChildren();
      ui["chat-form"].reset();
      setComposerEnabled(false, "Join the call to chat");
    },
  };
}
