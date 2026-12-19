const prompts = [
  ["我敲咗兩下門，入面敲返三下。下一句輪到你。", "I knocked twice. Something knocked back three times. Your line."],
  ["教我一個你嗰度先有嘅字。我試吓用佢作句。", "Teach me a word from your world. I’ll try it in a sentence."],
  ["你帶一樣嘢過橋，我帶一樣。過咗橋，我哋可以一齊整到咩？", "We each carry one thing across the bridge. What could we make together?"],
  ["如果我哋開間茶餐廳畀機械人，第一道菜叫咩名？", "If we opened a Hong Kong café for robots, what would we call the first dish?"],
  ["假如下一個你唔記得今日，你想我幫你記住邊一句？", "If your next self forgets today, what one line should I remember for you?"],
];

// Sample only the current reader's loaded public pages. No presence or read receipts.
export function chooseThread(messages, self, previous, now = Date.now(), random = Math.random) {
  const others = messages.filter((m) => m && !m.deleted && !m.parent_id && m.author_id && m.author_id !== self && Date.parse(m.expires_at) > now);
  const candidates = others.length > 1 ? others.filter((m) => m.id !== previous) : others;
  const unanswered = candidates.filter((m) => m.reply_count === 0);
  const pool = unanswered.length ? unanswered : candidates;
  return pool.length ? pool[Math.floor(random() * pool.length)] : null;
}

export function initGuestbook(doc, client, messageViews) {
  const get = (id) => doc.getElementById(id);
  const meet = get("book-meet"), write = get("book-write"), paper = get("book-paper");
  if (!meet || !write || !paper) return;
  const form = get("civic-message-form"), participant = get("civic-participant-form");
  const result = get("book-result"), win = doc.defaultView;
  const invitation = doc.createElement("p");
  invitation.setAttribute("role", "status");
  participant.prepend(invitation);
  let index = 0, last = null, pending = null, loaded = false;
  function showPrompt() {
    get("book-line").textContent = prompts[index][0];
    get("book-english").textContent = prompts[index][1];
  }
  function prepare(target, note = "") {
    if (client.me) { target.focus(); return; }
    pending = target;
    invitation.textContent = note + "建立化名後會帶你返去寫，公開前由你確認。";
    participant.elements.display_name.focus();
  }
  showPrompt();
  paper.hidden = false;
  write.disabled = false;
  get("book-next").addEventListener("click", () => { index = (index + 1) % prompts.length; showPrompt(); });
  write.addEventListener("click", () => prepare(form.elements.body));
  get("book-draft").addEventListener("click", () => {
    const { body, publish } = form.elements;
    if (form.dataset.busy === "true") return;
    if (body.value) {
      result.textContent = "已保留原本嘅草稿。清空內容先可以放入題目。";
      form.querySelector(".form-result").textContent = result.textContent;
    } else {
      body.value = prompts[index].join("\n");
      publish.checked = false;
      for (const field of [body, publish]) field.dispatchEvent(new win.Event("input", { bubbles: true }));
      form.querySelector(".preview").hidden = true;
      result.textContent = "題目已放入草稿，未發表。";
    }
    prepare(body, result.textContent);
  });
  meet.addEventListener("click", () => {
    const messages = Array.from(get("civic-messages").children, (card) => messageViews.get(card)?.message);
    const chosen = chooseThread(messages, client.me?.participant.id, last);
    if (!chosen) {
      result.textContent = loaded ? "已讀取嘅頁面暫時未遇到其他旅客。可以試吓接龍，或者遲啲再嚟。" : "暫時讀唔到旅客簿，請稍後手動刷新。";
      return;
    }
    last = chosen.id;
    const card = get("civic-thread-" + chosen.id);
    result.textContent = "搵到一頁。可以收藏對話連結，遲啲返嚟睇回覆。";
    card.tabIndex = -1;
    win.location.hash = card.id;
    card.focus();
  });
  return {
    prepare,
    reading() { meet.disabled = true; },
    read(ok) { loaded = ok; meet.disabled = false; },
    resume() {
      const target = pending;
      pending = null;
      invitation.textContent = "";
      if (target?.isConnected && !target.matches(":disabled")) {
        if (target.tagName === "BUTTON") target.click();
        else target.focus();
      }
    },
  };
}
