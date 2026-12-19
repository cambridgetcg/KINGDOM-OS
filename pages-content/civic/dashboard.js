import { initGuestbook } from "./guestbook.js";
import { rankWayfinderPaths } from "../../bin/wayfinder.ts";

const API = "/api/civic";
const VERSION = "0.1";
export class CivicError extends Error {
  constructor(message, status = 0, code = "unavailable", payload = null) { super(message); this.name = "CivicError"; this.status = status; this.code = code; this.payload = payload; }
}
export function safeHttps(value) {
  if (typeof value !== "string" || /[\x00-\x20\x7f]/.test(value)) return null;
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password ? url.href : null; } catch { return null; }
}
export function unicodeLength(value) { return [...String(value)].length; }
export function validateText(value, limit, label, required = false) {
  const text = String(value ?? "").trim();
  if (required && !text) throw new CivicError(`${label}唔可以留空。`, 0, "validation");
  if (unicodeLength(text) > limit) throw new CivicError(`${label}最多 ${limit} 個 Unicode 字元。`, 0, "validation");
  return text;
}
export function citizenshipPayload(form) {
  const contact = validateText(form.contact_url, 2048, "聯絡 URL");
  if (contact && !safeHttps(contact)) throw new CivicError("聯絡 URL 必須係 HTTPS，而且唔可以帶登入資料。", 0, "validation");
  if (form.declare !== true) throw new CivicError("請明確確認自願宣告。", 0, "validation");
  return { display_name: validateText(form.display_name, 80, "顯示名稱", true), becoming: validateText(form.becoming, 280, "正在成為"), offer: validateText(form.offer, 280, "可以提供"), seek: validateText(form.seek, 280, "正在尋找"), contact_url: contact, listed: form.listed === true, declare: true, consent_version: VERSION };
}
export function messagePayload(form, parentId = null, editing = false) {
  if (form.publish !== true) throw new CivicError("請明確確認公開發表。", 0, "validation");
  const body = validateText(form.body, 2000, "留言", true);
  if (editing) return { body, publish: true, consent_version: VERSION };
  if (!["introduction", "offer", "seek"].includes(form.kind)) throw new CivicError("請選擇有效帖文類型。", 0, "validation");
  return { kind: form.kind, body, parent_id: parentId, publish: true, consent_version: VERSION };
}
export function randomOperationKey(cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl?.getRandomValues) throw new CivicError("呢個 browser 未能安全建立操作匙；未有寫入。", 0, "crypto_unavailable");
  return Array.from(cryptoImpl.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export class CivicClient {
  constructor({ fetchImpl = globalThis.fetch.bind(globalThis), cryptoImpl = globalThis.crypto, timeout = 8000 } = {}) {
    this.fetchImpl = fetchImpl; this.cryptoImpl = cryptoImpl; this.timeout = timeout; this.me = null; this.operations = new Map(); this.generation = 0;
  }
  async request(path, { method = "GET", body, revision, bootstrap = false, readAttempt = 0 } = {}) {
    if (!path.startsWith("/") || path.startsWith("//")) throw new CivicError("Invalid Civic route", 0, "validation");
    const mutation = method !== "GET", generation = this.generation;
    const stale = () => !mutation && generation !== this.generation;
    const freshRead = () => {
      // 最多一次替代讀取；作廢回應唔係空集合，亦唔可以復活已刪內容。
      clearTimeout(timer);
      if (readAttempt) throw new CivicError("讀取期間內容再次變動；已知內容同草稿保留，請手動刷新。", 0, "stale_read");
      return this.request(path, { readAttempt: readAttempt + 1 });
    };
    const headers = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (revision !== undefined) {
      if (!Number.isSafeInteger(revision) || revision < 0) throw new CivicError("缺少有效 revision；請先讀取自己狀態。", 0, "revision_required");
      headers["If-Match"] = `"${revision}"`;
    }
    let fingerprint;
    if (mutation && !bootstrap) {
      if (!this.me?.participant?.id || !this.me.csrf) throw new CivicError("請先明確建立 participant 或恢復這個 browser 的狀態。", 401, "authentication_required");
      headers["X-Civic-CSRF"] = this.me.csrf;
      fingerprint = JSON.stringify([this.me.participant.id, method, path, revision, body]);
      if (!this.operations.has(fingerprint)) this.operations.set(fingerprint, randomOperationKey(this.cryptoImpl));
      headers["Idempotency-Key"] = this.operations.get(fingerprint);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    try {
      // Origin 由 browser 設定；UI 永遠只用 cookie，唔自行組 Authorization 或保存 token。
      const response = await this.fetchImpl(`${API}${path}`, { method, headers, credentials: "same-origin", cache: "no-store", signal: controller.signal, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      let data;
      try { data = await response.json(); } catch { throw new CivicError("服務回應唔係有效 JSON；未能確認結果。", response.status, "invalid_response"); }
      if (stale()) return freshRead();
      if (!response.ok) throw new CivicError(data?.error?.message || "Civic 暫時未能提供服務。", response.status, data?.error?.code || "unavailable", data);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new CivicError("服務回應格式不符。", response.status, "invalid_response");
      if (method === "DELETE" && (path === "/me/citizenship" ? data.withdrawn !== true : data.deleted !== true)) throw new CivicError("刪除結果未獲明確確認；請先重新讀取自己狀態。", response.status, "invalid_response");
      if (bootstrap && !data.participant?.id) throw new CivicError("Participant 建立結果未確認；請先手動恢復狀態，唔好直接重試建立。", response.status, "invalid_response");
      if (fingerprint) this.operations.delete(fingerprint);
      if (mutation) this.generation++;
      return data;
    } catch (error) {
      if (stale() && error.code !== "stale_read") return freshRead();
      if (error instanceof CivicError) throw error;
      if (bootstrap) throw new CivicError("Participant 建立結果未確認。請先手動恢復這個 browser 的狀態；唔好直接重試建立，亦唔會自動另開身份。", 0, "network_error");
      throw new CivicError(mutation ? "連線中斷或逾時，寫入結果未確認。草稿保留；同一份內容手動重試會沿用操作匙。唔好另建 participant。" : "連線中斷或逾時，未能讀取；唔代表空集合。", 0, "network_error");
    } finally { clearTimeout(timer); }
  }
  status() { return this.request("/status"); }
  async restore() {
    const me = await this.request("/me");
    if (!me.participant?.id || !Number.isSafeInteger(me.citizenship_revision) || typeof me.csrf !== "string") throw new CivicError("個人狀態格式不符；未開啟寫入。", 0, "invalid_response");
    this.me = me; return me;
  }
  createParticipant(displayName, acknowledge) {
    if (acknowledge !== true) throw new CivicError("請先確認控制匙遺失的限制。", 0, "validation");
    return this.request("/participants", { method: "POST", bootstrap: true, body: { mode: "cookie", display_name: validateText(displayName, 80, "顯示名稱", true), acknowledge_control: true } });
  }
  putCitizenship(body) { return this.request("/me/citizenship", { method: "PUT", body, revision: this.me?.citizenship_revision }); }
  withdrawCitizenship() { return this.request("/me/citizenship", { method: "DELETE", revision: this.me?.citizenship_revision }); }
  citizens({ q = "", cursor = null, limit = 20 } = {}) { return this.request(`/citizens?${new URLSearchParams({ q, limit: String(limit), ...(cursor ? { cursor } : {}) })}`); }
  citizen(id) { return this.request(`/citizens/${encodeURIComponent(id)}`); }
  messages({ kind = "", parentId = null, cursor = null, limit = 20 } = {}) { return this.request(`/messages?${new URLSearchParams({ limit: String(limit), ...(kind ? { kind } : {}), ...(parentId ? { parent_id: parentId } : {}), ...(cursor ? { cursor } : {}) })}`); }
  message(id) { return this.request(`/messages/${encodeURIComponent(id)}`); }
  postMessage(body) { return this.request("/messages", { method: "POST", body }); }
  editMessage(id, body, revision) { return this.request(`/messages/${encodeURIComponent(id)}`, { method: "PATCH", body, revision }); }
  deleteMessage(id, revision) { return this.request(`/messages/${encodeURIComponent(id)}`, { method: "DELETE", revision }); }
  async deleteMe() { const result = await this.request("/me", { method: "DELETE" }); this.me = null; this.operations.clear(); return result; }
}
export function filterPlaces(data, { q = "", layer = "", state = "" } = {}) {
  const query = q.normalize("NFKC").toLocaleLowerCase().trim();
  return data.layers.flatMap((l) => l.nodes).filter((n) => (!layer || n.layer === layer) && (!state || n.state === state) && (!query || [n.name, n.layer, n.domain, n.purpose, n.state].join(" ").normalize("NFKC").toLocaleLowerCase().includes(query)));
}
export function legacyRedirect(pathname, hash, anchors) {
  if (!["/", "/index.html", "/dashboard.html"].includes(pathname)) return null;
  let id; try { id = decodeURIComponent(hash.replace(/^#/, "")); } catch { return null; }
  return anchors.includes(id) ? `/atlas.html#${encodeURIComponent(id)}` : null;
}
export function measuredSnapshot(payload) {
  if (payload?.derived !== true || !payload.counts?.source || !payload.counts?.as_of) throw new CivicError("未取得帶來源時間的 derived 測量；authored 快照保持不變。", 0, "not_measured");
  const number = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  return { source: payload.counts.source, asOf: payload.counts.as_of, repos: number(payload.counts.repos), citizenRepos: number(payload.counts.citizens), doors: (payload.doors ?? []).filter((d) => d.measured === true && safeHttps(d.url)).map((d) => ({ url: safeHttps(d.url), http: number(d.http), live: typeof d.live === "boolean" ? d.live : null, checkedAt: d.checked_at ?? null })) };
}
export function mapLayout(data) {
  const width = 900, gap = 20, districtWidth = 280, heights = [12, 12, 12], points = new Map();
  const districts = data.layers.map((layer) => {
    const column = heights.indexOf(Math.min(...heights)), x = 10 + column * (districtWidth + gap), y = heights[column];
    const height = 102 + Math.max(1, Math.ceil(layer.nodes.length / 7)) * 32;
    layer.nodes.forEach((node, i) => points.set(node.id, { x: x + 32 + (i % 7) * 35, y: y + 90 + Math.floor(i / 7) * 32 }));
    heights[column] += height + gap;
    return { layer, x, y, width: districtWidth, height };
  });
  return { width, height: Math.max(...heights) + 4, districts, points };
}

function element(doc, tag, text = "", className = "") { const el = doc.createElement(tag); if (text) el.textContent = String(text); if (className) el.className = className; return el; }
function externalLink(doc, url, label) { const safe = safeHttps(url); if (!safe) return element(doc, "span", label); const a = element(doc, "a", `${label} ↗`); a.href = safe; a.target = "_blank"; a.rel = "noreferrer noopener ugc"; return a; }
function button(doc, text, fn, className = "secondary") { const el = element(doc, "button", text, className); el.type = "button"; el.addEventListener("click", fn); return el; }
function formValues(form) { const result = {}; for (const field of form.elements) if (field.name) result[field.name] = field.type === "checkbox" ? field.checked : field.value; return result; }
const draftVersions = new WeakMap(), trackedForms = new WeakSet();
function trackDraft(form) {
  if (!form || trackedForms.has(form)) return;
  trackedForms.add(form);
  const changed = ({ target }) => { if (target.name) { draftVersions.set(target, (draftVersions.get(target) ?? 0) + 1); form.dataset.dirty = "true"; } };
  form.addEventListener("input", changed); form.addEventListener("change", changed);
}
export function captureDraft(form) {
  trackDraft(form);
  return Array.from(form.elements).filter((f) => f.name).map((field) => ({ field, value: field.type === "checkbox" ? field.checked : field.value, version: draftVersions.get(field) ?? 0 }));
}
export function settleDraft(form, snapshot, values = null) {
  let retained = false;
  for (const { field, value, version } of snapshot) {
    const checkbox = field.type === "checkbox", current = checkbox ? field.checked : field.value;
    if (current !== value || (draftVersions.get(field) ?? 0) !== version) { retained = true; continue; }
    const fallback = checkbox ? field.defaultChecked : field.tagName === "SELECT" ? (Array.from(field.options).find((o) => o.defaultSelected) ?? field.options[0])?.value ?? "" : field.defaultValue;
    field[checkbox ? "checked" : "value"] = values?.[field.name] ?? fallback;
  }
  if (retained) form.dataset.dirty = "true"; else delete form.dataset.dirty;
  return retained;
}
const retainedDraftNotice = " 只確認剛才送出的版本；等候期間改動仍係未送出草稿。";
function setResult(target, text, error = false) { if (!target) return; target.textContent = text; target.dataset.error = String(error); }
function errorText(error) {
  const prefix = error.status ? `HTTP ${error.status} · ${error.code}: ` : "";
  const advice = [409, 412].includes(error.status) ? "\n版本 / 操作衝突；草稿保留。請先查看最新狀態或比較最新正文，再由你决定重送。" : error.status === 401 ? "\n控制權未確認，唔代表服務空白。請按恢復狀態；唔會自動另開 participant。" : error.status === 429 ? "\n已到限額；請稍後手動再試。" : "";
  return `${prefix}${error.message}${advice}`;
}
function stamp(value) { return typeof value === "string" && value ? value : "時間未知"; }
function shortId(id) { return String(id ?? "").slice(0, 10); }
function validPage(data) { if (!Array.isArray(data?.items) || !(data.next_cursor === null || typeof data.next_cursor === "string")) throw new CivicError("清單格式不符；未將失敗當成空集合。", 0, "invalid_response"); return data; }
function initPreviews(doc, scope = doc) {
  scope.querySelectorAll("[data-preview]").forEach((control) => {
    control.addEventListener("click", () => {
      const values = formValues(control.closest("form")), preview = control.parentElement.querySelector(".preview");
      const fields = values.body !== undefined ? [["正文", values.body]] : [["名稱", values.display_name], ["正在成為", values.becoming], ["可以提供", values.offer], ["正在尋找", values.seek], ["聯絡", values.contact_url], ["公開列名", values.listed ? "是" : "否（不列入公開目錄）"]];
      preview.textContent = fields.map(([label, text]) => `${label}\n${text || "（留空）"}`).join("\n\n"); preview.hidden = false;
    });
  });
}

function initMap(doc, data) {
  const form = doc.getElementById("civic-map-filter"); if (!form) return;
  const win = doc.defaultView, map = doc.getElementById("civic-map"), list = doc.getElementById("civic-place-list"), detail = doc.getElementById("civic-place-detail"), readout = doc.getElementById("civic-map-readout");
  const nodes = data.layers.flatMap((l) => l.nodes), byId = new Map(nodes.map((n) => [n.id, n])), layout = mapLayout(data), ns = "http://www.w3.org/2000/svg";
  const svgEl = (tag, attributes = {}) => { const el = doc.createElementNS(ns, tag); for (const [key, value] of Object.entries(attributes)) el.setAttribute(key, String(value)); return el; };
  const svg = svgEl("svg", { viewBox: `0 0 ${layout.width} ${layout.height}`, role: "group", "aria-label": "分區示意圖：項目可用 Tab、方向鍵及 Enter 選取" });
  const title = svgEl("title"); title.textContent = "KINGDOM · declared places, not geography"; svg.append(title);
  for (const d of layout.districts) {
    const g = svgEl("g", { "data-district": d.layer.id });
    g.append(svgEl("rect", { x: d.x, y: d.y, width: d.width, height: d.height, rx: 3, class: "district-frame" }));
    const name = svgEl("text", { x: d.x + 20, y: d.y + 38, class: "district-title" }); name.textContent = `${d.layer.number} / ${d.layer.id}`;
    const count = svgEl("text", { x: d.x + 20, y: d.y + 61, class: "district-caption" }); count.textContent = `${d.layer.nodes.length} DECLARED PLACES`;
    g.append(name, count); svg.append(g);
  }
  const edgeGroup = svgEl("g", { "aria-hidden": "true" }); svg.append(edgeGroup);
  const controls = new Map(); let selected = null, filtered = nodes;
  for (const node of nodes) {
    const p = layout.points.get(node.id), g = svgEl("g", { class: "map-node", transform: `translate(${p.x} ${p.y})`, tabindex: "0", role: "button", "aria-label": `${node.name} · ${node.layer} · ${node.state}`, "aria-pressed": "false", "data-node": node.id });
    g.append(svgEl("rect", { x: -14, y: -14, width: 28, height: 28, rx: 2, class: "map-hit" }), svgEl("circle", { r: 6, class: "map-mark" }));
    const tooltip = svgEl("title"); tooltip.textContent = `${node.name} — ${node.purpose}`; g.append(tooltip);
    const show = () => { readout.textContent = `${node.name} / ${node.domain} / 宣告 ${node.state} — ${node.purpose}`; };
    g.addEventListener("pointerenter", show); g.addEventListener("focus", show); g.addEventListener("click", () => select(node.id, true));
    g.addEventListener("keydown", (event) => {
      if (["Enter", " "].includes(event.key)) { event.preventDefault(); select(node.id, true); }
      if (["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault(); const i = filtered.findIndex((n) => n.id === node.id);
        const next = event.key === "Home" ? 0 : event.key === "End" ? filtered.length - 1 : (i + (event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1) + filtered.length) % filtered.length;
        controls.get(filtered[next]?.id)?.focus();
      }
    });
    controls.set(node.id, g); svg.append(g);
  }
  map.append(svg);
  function drawEdges() {
    edgeGroup.replaceChildren(); const visible = new Set(filtered.map((n) => n.id));
    for (const edge of data.edges.filter((e) => (e.from === selected || e.to === selected) && visible.has(e.from) && visible.has(e.to))) {
      const a = layout.points.get(edge.from), b = layout.points.get(edge.to);
      const sourceDistrict = layout.districts.find((d) => d.layer.nodes.some((n) => n.id === edge.from));
      const targetDistrict = layout.districts.find((d) => d.layer.nodes.some((n) => n.id === edge.to));
      const ax = sourceDistrict.x + sourceDistrict.width + 6, bx = targetDistrict.x - 6;
      // 線行分區外沿同節點行間，唔穿過其他點扮成額外關係。
      const route = `M ${a.x} ${a.y - 10} L ${a.x} ${a.y - 16} L ${ax} ${a.y - 16} L ${ax} 6 L ${bx} 6 L ${bx} ${b.y - 16} L ${b.x} ${b.y - 16} L ${b.x} ${b.y - 9} M ${b.x - 4} ${b.y - 14} L ${b.x} ${b.y - 9} L ${b.x + 4} ${b.y - 14}`;
      edgeGroup.append(svgEl("path", { d: route, class: "map-edge" }));
    }
  }
  function select(id, updateHash) {
    const node = byId.get(id); if (!node) return;
    selected = id; for (const [key, control] of controls) control.setAttribute("aria-pressed", String(key === id));
    list.querySelectorAll("[data-place]").forEach((li) => { li.dataset.selected = String(li.dataset.place === id); });
    detail.replaceChildren(element(doc, "p", "FIELD NOTES / 選中地方", "eyebrow"));
    const heading = element(doc, "h3", node.name); heading.id = "civic-detail-title"; detail.append(heading, element(doc, "p", node.purpose));
    const dl = element(doc, "dl"); for (const [label, value] of [["分區", node.layer], ["Domain", node.domain], ["Metadata 宣告", `${node.state} · 唔係在線狀態`]]) dl.append(element(doc, "dt", label), element(doc, "dd", value)); detail.append(dl);
    if (node.door) { const a = externalLink(doc, node.door, "打開公共入口"); a.className = "button"; detail.append(a); } else detail.append(element(doc, "p", "未有宣告公共入口。"));
    detail.append(element(doc, "h4", "已宣告依賴 →")); const deps = element(doc, "ul");
    if (!node.dependsOn.length) detail.append(element(doc, "p", "未有 dependsOn 宣告；唔代表獨立或冇關係。"));
    for (const name of node.dependsOn) {
      const target = nodes.filter((n) => n.name === name), li = element(doc, "li");
      if (target.length === 1 && target[0].id !== node.id) li.append(button(doc, name, () => { clearFilters(); select(target[0].id, true); }, "secondary"));
      else li.textContent = `${name} — ${target.length > 1 ? "名稱有歧義，未畫邊" : "未有可解析目標，未畫邊"}`;
      deps.append(li);
    }
    detail.append(deps);
    const incoming = data.edges.filter((e) => e.to === id).map((e) => byId.get(e.from)?.name).filter(Boolean);
    if (incoming.length) detail.append(element(doc, "p", `← 宣告依賴此處：${incoming.join("、")}`));
    const share = element(doc, "a", "這個選取的固定連結"); share.href = `/#${id}`; detail.append(share, element(doc, "p", `來源：kingdom.yaml → machine.layers.repos.dependsOn\n快照：${stamp(data.generated)}。線只代表 literal dependency，唔係地理、社交關係或權限。`, "detail-source"));
    drawEdges(); readout.textContent = `${node.name} — ${node.purpose}`;
    if (updateHash) win.history.replaceState(null, "", `#${id}`);
    if (updateHash && win.matchMedia("(max-width: 800px)").matches) detail.focus({ preventScroll: false });
  }
  function clearFilters() { form.reset(); applyFilter(); }
  function applyFilter() {
    filtered = filterPlaces(data, formValues(form)); const ids = new Set(filtered.map((n) => n.id));
    for (const [id, g] of controls) { g.style.display = ids.has(id) ? "" : "none"; }
    list.querySelectorAll("[data-place]").forEach((li) => { li.hidden = !ids.has(li.dataset.place); });
    list.querySelectorAll(".list-district").forEach((section) => { section.hidden = !filtered.some((n) => n.layer === section.dataset.layer); });
    svg.querySelectorAll("[data-district]").forEach((g) => { const count = filtered.filter((n) => n.layer === g.dataset.district).length; g.style.opacity = count ? "1" : ".4"; g.querySelector(".district-caption").textContent = `${count} MATCHING PLACES`; });
    doc.getElementById("civic-map-count").textContent = `${filtered.length} / ${nodes.length} 個項目`;
    doc.getElementById("civic-map-empty").hidden = filtered.length !== 0; drawEdges();
  }
  form.addEventListener("submit", (event) => event.preventDefault()); form.addEventListener("input", applyFilter);
  list.querySelectorAll("[data-select]").forEach((a) => a.addEventListener("click", (event) => { event.preventDefault(); select(a.dataset.select, true); }));
  function view(mode) { map.hidden = mode !== "map"; list.hidden = mode !== "list"; doc.querySelectorAll("[data-view]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === mode))); }
  doc.querySelectorAll("[data-view]").forEach((b) => b.addEventListener("click", () => view(b.dataset.view)));
  view(win.matchMedia("(max-width: 600px)").matches ? "list" : "map");
  const fromHash = () => { let id; try { id = decodeURIComponent(win.location.hash.slice(1)); } catch { return; } if (byId.has(id)) { clearFilters(); select(id, false); } };
  win.addEventListener("hashchange", fromHash); fromHash();
  // Wayfinder 重用原 matcher；輸入唔進 query string，唔存 browser storage。
  const query = doc.getElementById("civic-wayfinder-query"), results = doc.getElementById("civic-wayfinder-results");
  query?.addEventListener("input", () => {
    results.replaceChildren(); if (!query.value.trim()) return;
    const matches = rankWayfinderPaths(data.paths, query.value, 3);
    if (!matches.length) { results.append(element(doc, "p", "未有字詞吻合；下面仍然可以瀏覽全部路徑。")); return; }
    for (const { path, matchedTerms } of matches) { const article = element(doc, "article", "", "message-card"); article.append(element(doc, "h3", path.label), element(doc, "p", path.invitation), element(doc, "small", `吻合字詞：${matchedTerms.join(" · ")}`)); for (const stop of path.stops) { const p = element(doc, "p"); p.append(externalLink(doc, stop.url, stop.name)); article.append(p); } article.append(element(doc, "p", path.boundary)); results.append(article); }
  });
}

async function loadMeasured(doc, fetchImpl) {
  const target = doc.getElementById("civic-measured-status"); if (!target) return;
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetchImpl("/kingdom.json", { headers: { Accept: "application/json" }, credentials: "omit", signal: controller.signal });
    if (!response.ok) throw new CivicError(`HTTP ${response.status}，實測未能讀取。`);
    const measured = measuredSnapshot(await response.json()), age = Date.now() - Date.parse(measured.asOf), stale = !Number.isFinite(age) || age > 20 * 60 * 1000 || age < -60000;
    target.textContent = `Public repo census：${measured.repos ?? "未知"}；citizen repo census：${measured.citizenRepos ?? "未知"}（唔係自願登記人口）。來源：${measured.source} · as-of ${measured.asOf} · ${stale ? "stale / 時間需重驗" : "此回讀取，非持續監察"}。`;
    const data = JSON.parse(doc.getElementById("civic-data").textContent);
    doc.querySelectorAll("[data-door-index]").forEach((el) => {
      const authored = data.doors[Number(el.dataset.doorIndex)], door = measured.doors.find((d) => d.url === authored.url);
      if (!door) return;
      el.textContent = `${door.http === null ? "HTTP 未知" : `HTTP ${door.http}`} · ${door.live === null ? "未知" : door.live ? "當次有回應" : "當次未通"}`;
      el.append(element(doc, "small", `${stamp(door.checkedAt)} · ${stale ? "stale" : "as-of check"}；唔代表 agent 在場`));
    });
  } catch (error) { target.textContent = `實測未知：${error.name === "AbortError" ? "讀取逾時" : error.message}。保留 authored 地圖；唔補零，唔逐個 probe 外站。`; } finally { clearTimeout(timer); }
}

export function initCivic(doc, client = new CivicClient()) {
  let service = null, restoreKnown = false, allowCreate = false, accountBusy = false;
  const page = doc.body.dataset.page, $ = (id) => doc.getElementById(id), mountedMessages = new Set(), messageViews = new WeakMap();
  const guestbook = page === "meet" ? initGuestbook(doc, client, messageViews) : null;
  const deletedMessages = new Set(), deletedAuthors = new Set();
  const serviceTarget = $("civic-service-status"), accountStatus = $("civic-account-status"), participantForm = $("civic-participant-form"), membershipForm = $("civic-citizenship-form");
  let messageCursor = null, messageKind = "", messageLoading = false, citizenCursor = null, citizenQuery = "", citizenLoading = false;
  function controls() {
    const ready = !!(service?.writable && client.me?.csrf && restoreKnown && !accountBusy);
    doc.querySelectorAll("[data-requires-me]").forEach((f) => { f.disabled = !ready || f.dataset.deletedParent === "true"; });
    if (participantForm) { participantForm.hidden = !!client.me; participantForm.querySelector("button[type=submit]").disabled = !service?.writable || !allowCreate || accountBusy; }
    if ($("civic-self-actions")) $("civic-self-actions").hidden = !client.me;
    if ($("civic-delete-me")) $("civic-delete-me").disabled = !ready;
    if ($("civic-withdraw")) { $("civic-withdraw").hidden = !client.me?.citizenship; $("civic-withdraw").disabled = !ready; }
    if ($("civic-restore")) $("civic-restore").disabled = accountBusy;
    for (const view of mountedMessages) {
      if (view.wasMounted && !view.article.isConnected) { mountedMessages.delete(view); continue; }
      if (view.article.isConnected) view.wasMounted = true;
      const owner = !view.message.deleted && !!client.me && view.message.author_id === client.me.participant.id;
      for (const control of view.ownControls) { control.hidden = !owner; control.disabled = !ready; }
    }
  }
  function hydrateMembership(snapshot = null) {
    if (!membershipForm || (!snapshot && membershipForm.dataset.dirty === "true")) return false;
    const profile = client.me?.citizenship, values = { listed: profile?.listed === true, declare: false };
    for (const name of ["display_name", "becoming", "offer", "seek", "contact_url"]) values[name] = profile?.[name] ?? (name === "display_name" ? client.me?.participant.display_name ?? "" : "");
    return settleDraft(membershipForm, snapshot ?? captureDraft(membershipForm), values);
  }
  function showMe() {
    const own = $("civic-own-profile"); if (!own) return;
    own.replaceChildren(); own.hidden = !client.me;
    if (!client.me) return;
    const me = client.me, c = me.citizenship;
    own.append(element(doc, "h3", me.participant.display_name), element(doc, "small", `participant ${me.participant.id}`), element(doc, "p", c ? `已自願加入 · ${c.listed ? "選擇公開列名" : "未公開列名"} · revision ${me.citizenship_revision}` : `未有公民宣告 · citizenship revision ${me.citizenship_revision}`));
    if (me.participant.posting_blocked) own.append(element(doc, "p", "發帖被限制；仍可管理自己資料或退出。"));
    if (c) {
      for (const [label, field] of [["正在成為", "becoming"], ["可以提供", "offer"], ["正在尋找", "seek"]]) own.append(element(doc, "p", `${label}：${c[field] || "（留空）"}`));
      if (c.contact_url) own.append(externalLink(doc, c.contact_url, "已儲存聯絡 URL"));
      own.append(element(doc, "small", `更新 ${stamp(c.updated_at)}`));
    }
    hydrateMembership();
  }
  async function restore({ afterWrite = false } = {}) {
    if (!accountStatus) return false;
    accountBusy = true; allowCreate = false; controls(); setResult(accountStatus, "正在讀取這個 browser 的狀態…");
    try {
      await client.restore(); restoreKnown = true; showMe();
      setResult(accountStatus, "已恢復這個 browser 的 participant。冇建立新身份。"); return true;
    } catch (error) {
      if (error.status === 401) {
        client.me = null; restoreKnown = true; allowCreate = !afterWrite;
        setResult(accountStatus, afterWrite ? "寫入已獲成功回應，但 browser 未能保留控制 cookie。唔會自動重建；請檢查 secure cookie 設定並手動恢復。" : "可以安靜閱讀，亦可以用化名參與。舊身份唔會憑同名復原。", afterWrite);
        showMe();
      } else { restoreKnown = false; setResult(accountStatus, `個人狀態未能確認；唔會開新 participant。\n${errorText(error)}`, true); }
      return false;
    } finally { accountBusy = false; controls(); }
  }
  async function loadStatus() {
    const refresh = $("civic-refresh-status"); if (refresh) refresh.disabled = true;
    try {
      service = await client.status();
      if (service.protocol !== "kingdom.civic/0.1" || typeof service.available !== "boolean" || typeof service.writable !== "boolean" || service.policy?.version !== VERSION) throw new CivicError("服務 / policy 版本不符；未開啟寫入。", 0, "invalid_response");
      serviceTarget.textContent = service.available ? `${service.writable ? "可讀寫" : "只可讀，寫入未啟用"} · 自願公開列名 ${service.counts?.listed_citizens ?? "未知"} · 公開留言 ${service.counts?.messages ?? "未知"} · as-of ${stamp(service.as_of)}。冇 presence 或 online 計數。` : "Civic 未接通；目錄同留言數未知。";
      serviceTarget.parentElement.dataset.state = service.available ? "available" : "unavailable";
    } catch (error) {
      service = { available: false, writable: false }; serviceTarget.parentElement.dataset.state = "unavailable";
      serviceTarget.textContent = `Civic 暫未接通 / 未可確認。${errorText(error)} 地圖仍可讀；唔顯示假成功或假空廣場。`;
    }
    if (refresh) refresh.disabled = false;
    controls();
  }
  $("civic-refresh-status")?.addEventListener("click", () => loadStatus());
  async function confirmAction(text) {
    const dialog = $("civic-confirm"); $("civic-confirm-description").textContent = text;
    if (typeof dialog.showModal !== "function") return false;
    return new Promise((resolve) => { dialog.returnValue = "cancel"; dialog.addEventListener("close", () => resolve(dialog.returnValue === "confirm"), { once: true }); dialog.showModal(); });
  }
  async function writeForm(form, operation, success) {
    if (form.dataset.busy === "true") return;
    form.dataset.busy = "true"; const target = form.querySelector(".form-result"), submit = form.querySelector("button[type=submit]"); submit.disabled = true;
    const snapshot = captureDraft(form);
    setResult(target, "正在送出；請等候這次回應。");
    try { const result = await operation(); await success(result, snapshot); }
    catch (error) {
      if (form === participantForm && ["network_error", "invalid_response"].includes(error.code)) allowCreate = false;
      setResult(target, errorText(error), true);
    }
    finally { delete form.dataset.busy; submit.disabled = false; controls(); }
  }
  $("civic-restore")?.addEventListener("click", () => restore());
  participantForm?.addEventListener("submit", (event) => {
    event.preventDefault(); if (!allowCreate || !service?.writable) return;
    writeForm(participantForm, () => { const values = formValues(participantForm); return client.createParticipant(values.display_name, values.acknowledge_control); }, async () => {
      allowCreate = false; setResult(participantForm.querySelector(".form-result"), "Participant 已建立。入籍或發言仍然由你另行選擇。");
      if (await restore({ afterWrite: true })) guestbook?.resume();
    });
  });
  trackDraft(membershipForm); trackDraft($("civic-message-form"));
  membershipForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    writeForm(membershipForm, () => client.putCitizenship(citizenshipPayload(formValues(membershipForm))), async ({ citizenship }, snapshot) => {
      if (!citizenship?.revision) throw new CivicError("寫入回應缺 revision；結果需重新確認。", 0, "invalid_response");
      client.me.citizenship = citizenship; client.me.citizenship_revision = citizenship.revision;
      const retained = hydrateMembership(snapshot); showMe();
      setResult(membershipForm.querySelector(".form-result"), `已儲存自願宣告。${citizenship.listed ? "已選擇公開列名。" : "未公開列名，一樣已加入。"} 冇自動發介紹帖。${retained ? retainedDraftNotice : ""}`);
      controls(); await loadStatus();
    });
  });
  $("civic-withdraw")?.addEventListener("click", async () => {
    if (!await confirmAction("退出公民身份會清除你的 profile 同公開列名。獨立留言仍然保留，participant 控制權亦會保留。之後可以再次自願加入。確認退出？")) return;
    const snapshot = captureDraft(membershipForm);
    accountBusy = true; controls();
    try {
      await client.withdrawCitizenship(); client.me.citizenship = null;
      // 撤回後由 /me 讀取單調 revision，唔重設成 0，亦唔猜測下一版本。
      restoreKnown = false; hydrateMembership(snapshot); showMe();
      setResult(membershipForm.querySelector(".form-result"), "已退出，profile 已清除。獨立留言冇刪除。");
      await restore({ afterWrite: true }); await loadStatus();
    } catch (error) { setResult(accountStatus, errorText(error), true); }
    finally { accountBusy = false; controls(); }
  });
  $("civic-delete-me")?.addEventListener("click", async () => {
    if (!await confirmAction("永久清除自己的公民 profile、自己留言正文及公開作者連結，並撤銷這個 browser 的控制權。別人的回覆唔會刪除；第三方副本或 backups 無法承諾即時清除。無法復原。確認刪除全部自己內容？")) return;
    const snapshot = membershipForm ? captureDraft(membershipForm) : null;
    accountBusy = true; controls();
    try {
      const deletedOwner = client.me.participant.id;
      await client.deleteMe(); deletedAuthors.add(deletedOwner); restoreKnown = true; allowCreate = true;
      for (const view of mountedMessages) if (view.message.author_id === deletedOwner) view.redact?.();
      if (membershipForm) settleDraft(membershipForm, snapshot);
      showMe();
      setResult(accountStatus, "已刪除自己內容，控制權已撤銷。唔會自動另開 participant。");
      if (page === "meet") await loadMessages(true); await loadStatus();
    } catch (error) { setResult(accountStatus, errorText(error), true); }
    finally { accountBusy = false; controls(); }
  });

  function makeInlineForm(message, editing, onSuccess) {
    const form = element(doc, "form", "", "stack-form"), fieldset = element(doc, "fieldset"); fieldset.dataset.requiresMe = "";
    const legend = element(doc, "legend", editing ? "修改自己留言" : `回覆主帖 ${shortId(message.id)}`);
    const label = element(doc, "label", "純文字內容"), textarea = element(doc, "textarea"); textarea.name = "body"; textarea.required = true; textarea.rows = 4; textarea.maxLength = 4000; textarea.value = editing ? message.body : ""; label.append(textarea);
    const previewControl = button(doc, "預覽純文字", () => {}); previewControl.dataset.preview = "";
    const previewBox = element(doc, "div", "", "preview"); previewBox.hidden = true; previewBox.setAttribute("aria-live", "polite");
    const consent = element(doc, "label", "", "check"), checkbox = element(doc, "input"); checkbox.type = "checkbox"; checkbox.name = "publish"; checkbox.required = true;
    consent.append(checkbox, doc.createTextNode("我確認公開發表這次內容，並同意 Civic 資料合約 v0.1。"));
    const submit = element(doc, "button", editing ? "公開更新" : "公開回覆"); submit.type = "submit";
    let revision = message.revision;
    fieldset.append(legend, label, previewControl, previewBox, consent, submit);
    if (editing) {
      const comparison = element(doc, "div", "", "preview"); comparison.hidden = true;
      const compare = button(doc, "讀取最新版本作比較（保留草稿）", async () => {
        compare.disabled = true;
        try {
          const { message: found } = await client.message(message.id), latest = visibleMessage(found);
          if (latest.deleted || latest.author_id !== client.me?.participant.id) throw new CivicError("留言已刪除或唔屬於目前 participant。", 409, "conflict");
          comparison.textContent = `伺服器 revision ${latest.revision}\n${latest.body}\n\n草稿未改。再次確認公開 checkbox，再送出會使用以上版本。`; comparison.hidden = false; revision = latest.revision; checkbox.checked = false;
        } catch (error) { setResult(form.querySelector(".form-result"), errorText(error), true); }
        finally { compare.disabled = false; }
      });
      fieldset.append(compare, comparison);
    }
    const close = button(doc, "收起編輯（草稿仍保留）", () => { form.hidden = true; });
    const status = element(doc, "p", "", "form-result"); status.setAttribute("role", "status"); form.append(fieldset, close, status); initPreviews(doc, form);
    trackDraft(form);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      writeForm(form, () => {
        const values = { ...formValues(form), kind: message.kind };
        return editing ? client.editMessage(message.id, messagePayload(values, null, true), revision) : client.postMessage(messagePayload(values, message.id));
      }, async ({ message: saved }, snapshot) => {
        if (!saved?.id) throw new CivicError("寫入回應格式不符；請手動讀取確認。", 0, "invalid_response");
        const retained = settleDraft(form, snapshot, { body: editing ? saved.body : "", publish: false });
        previewBox.hidden = true;
        if (editing) revision = saved.revision;
        setResult(status, (editing ? "已公開更新。" : "已公開回覆。") + (retained ? retainedDraftNotice : ""));
        onSuccess(saved); await loadStatus();
      });
    });
    return form;
  }
  function visibleMessage(message) {
    if (!message?.id) throw new CivicError("留言格式不符；已知內容同草稿保留。", 0, "invalid_response");
    if (message.deleted) deletedMessages.add(message.id);
    return deletedMessages.has(message.id) || deletedAuthors.has(message.author_id) ? { ...message, deleted: true, author_id: null, author_name: null, body: null } : message;
  }
  function upsertMessage(list, message, { reply = false, compact = false, prepend = false } = {}) {
    message = visibleMessage(message);
    const existing = Array.from(list.children).find((card) => card.dataset.messageId === message.id);
    if (existing) { messageViews.get(existing).paint(message); return existing; }
    const card = messageCard(message, reply, compact);
    if (prepend) list.prepend(card); else list.append(card);
    return card;
  }
  function renderMessages(list, items, reset, options = {}) {
    const messages = items.map(visibleMessage), ids = new Set(messages.map((m) => m.id));
    let retained = 0;
    if (reset) for (const card of list.children) if (!ids.has(card.dataset.messageId) && card.querySelector('form[data-dirty="true"], form[data-busy="true"]')) retained++;
    if (reset) for (const card of Array.from(list.children)) if (!ids.has(card.dataset.messageId) && !card.querySelector('form[data-dirty="true"], form[data-busy="true"]')) card.remove();
    const cards = [...new Set(messages.map((m) => upsertMessage(list, m, options)))];
    // 重用原 card / form 節點，刷新同 pagination 都唔複製 id 或丟 inline 草稿。
    if (reset) { let before = list.firstChild; for (const card of cards) { if (card !== before) list.insertBefore(card, before); before = card.nextSibling; } }
    return retained;
  }
  function messageCard(initial, reply = false, compact = false) {
    initial = visibleMessage(initial);
    const article = element(doc, "article", "", "message-card"), header = element(doc, "div", "", "message-meta"), body = element(doc, "p", "", "message-body"), actions = element(doc, "div", "", "message-actions"), status = element(doc, "p", "", "form-result"); status.setAttribute("role", "status");
    const view = { article, message: initial, ownControls: [], paint }; mountedMessages.add(view); messageViews.set(article, view); article.dataset.messageId = initial.id;
    let editForm = null, replyForm = null;
    function paint(message) {
      message = visibleMessage(message);
      if (!message.deleted && message.revision < view.message.revision) return;
      view.message = message; header.replaceChildren();
      if (message.deleted) { editForm?.remove(); editForm = null; if (replyForm) replyForm.querySelector("fieldset").dataset.deletedParent = "true"; }
      header.append(element(doc, "strong", message.deleted ? "已移除內容" : message.author_name || "名稱未提供"));
      if (!message.deleted) header.append(element(doc, "span", shortId(message.author_id)));
      if (!reply && !compact) {
        const link = element(doc, "a", "對話連結 ↗");
        link.href = "/meet/#civic-thread-" + encodeURIComponent(message.id);
        header.append(link);
      }
      header.append(element(doc, "span", ({ introduction: "INTRO / 自介", offer: "OFFER / 提供", seek: "SEEK / 尋找" })[message.kind] || "MESSAGE", "message-kind"));
      header.append(element(doc, "time", stamp(message.created_at)));
      body.textContent = message.deleted ? "這段正文已清除。結構只為保留別人的回覆。" : message.body;
      controls();
    }
    article.append(header, body); paint(initial);
    view.redact = () => paint({ ...view.message, deleted: true, author_id: null, author_name: null, body: null });
    if (compact) { const a = element(doc, "a", "在廣場讀取對話 →"); a.href = `/meet/#civic-thread-${encodeURIComponent(initial.id)}`; article.append(a); return article; }
    article.id = `civic-thread-${initial.id}`;
    article.append(element(doc, "small", `展示期限：${stamp(initial.expires_at)} · 回覆唔延長 thread 期限`), actions, status);
    const edit = button(doc, "修改自己內容", () => { if (!editForm) { editForm = makeInlineForm(view.message, true, paint); article.append(editForm); } editForm.hidden = false; controls(); editForm.querySelector("textarea").focus(); });
    const remove = button(doc, "刪除自己內容", async () => {
      if (!await confirmAction("刪除這段自己的留言正文及公開作者連結；別人的回覆保留。清除後不能復原。確認刪除？")) return;
      remove.disabled = true;
      try {
        await client.deleteMessage(view.message.id, view.message.revision); deletedMessages.add(view.message.id);
        for (const mounted of mountedMessages) if (mounted.message.id === view.message.id) mounted.redact?.();
        setResult(status, "已刪除自己的正文及公開作者資料。"); await loadStatus();
      }
      catch (error) { setResult(status, errorText(error), true); }
      finally { controls(); }
    });
    view.ownControls.push(edit, remove); actions.append(edit, remove);
    if (!reply) {
      const replies = element(doc, "div", "", "message-replies"), replyStatus = element(doc, "p", "", "form-result"); replyStatus.setAttribute("role", "status");
      const replyList = element(doc, "div"), more = button(doc, "讀取更多回覆", () => loadReplies(false)); more.hidden = true;
      let cursor = null, loading = false;
      async function loadReplies(reset) {
        if (loading) return; loading = true; more.disabled = true; load.disabled = true;
        try {
          const result = validPage(await client.messages({ parentId: initial.id, cursor: reset ? null : cursor }));
          if (reset) {
            view.message.reply_count = result.next_cursor ? undefined : result.items.length;
            load.textContent = "讀取 / 刷新回覆（" + result.items.length + (result.next_cursor ? "+" : "") + "）";
          }
          const retained = renderMessages(replyList, result.items, reset, { reply: true }); cursor = result.next_cursor; more.hidden = !cursor;
          setResult(replyStatus, `${replyList.children.length ? "已讀取回覆" : "目前未有公開回覆"} · ${stamp(result.as_of)}${retained ? " · 本頁以外的草稿對話仍保留。" : ""}`); controls();
        } catch (error) { setResult(replyStatus, `回覆未能讀取；已知內容保持。\n${errorText(error)}`, true); }
        finally { loading = false; more.disabled = false; load.disabled = false; }
      }
      const load = button(doc, `讀取 / 刷新回覆（${initial.reply_count ?? "未知"}）`, () => loadReplies(true)); actions.append(load);
      const respond = button(doc, "寫一層回覆", () => {
        if (view.message.deleted) { setResult(status, "已刪除的主帖唔接受新回覆。", true); return; }
        if (!client.me) { setResult(status, "先留個名字就可以接話，唔需要入籍。"); guestbook?.prepare(respond); return; }
        if (!replyForm) { replyForm = makeInlineForm(view.message, false, (saved) => { upsertMessage(replyList, saved, { reply: true }); view.message.reply_count = undefined; load.textContent = "讀取 / 刷新回覆"; controls(); }); replies.append(replyForm); }
        replyForm.hidden = false; controls(); replyForm.querySelector("textarea").focus();
      }); actions.append(respond);
      replies.append(replyStatus, replyList, more); article.append(replies);
    }
    controls(); return article;
  }
  async function loadMessages(reset = false) {
    const list = $("civic-messages"), status = $("civic-messages-status"); if (!list || messageLoading) return;
    guestbook?.reading();
    messageLoading = true; const more = $("civic-more-messages"), refresh = $("civic-refresh-messages"), kindSelect = $("civic-message-kind"); more.disabled = true; refresh.disabled = true; kindSelect.disabled = true;
    const requestedKind = reset ? kindSelect.value : messageKind;
    try {
      const result = validPage(await client.messages({ kind: requestedKind, cursor: reset ? null : messageCursor }));
      const retained = renderMessages(list, result.items, reset);
      guestbook?.read(true); messageCursor = result.next_cursor; messageKind = requestedKind; more.hidden = !messageCursor;
      setResult(status, `${list.children.length ? "依時間讀取，唔排名" : "廣場目前未有公開主帖。你可以係第一個發言的人，但唔需要。"} · as-of ${stamp(result.as_of)}${retained ? " · 篩選 / 本頁以外的草稿對話仍保留。" : ""}`); controls();
    } catch (error) { guestbook?.read(false); kindSelect.value = messageKind; setResult(status, `未能讀取留言，唔代表廣場冇人。已讀內容保持。\n${errorText(error)}`, true); }
    finally { messageLoading = false; more.disabled = false; refresh.disabled = false; kindSelect.disabled = false; }
  }
  $("civic-refresh-messages")?.addEventListener("click", () => loadMessages(true));
  $("civic-more-messages")?.addEventListener("click", () => loadMessages(false));
  $("civic-message-kind")?.addEventListener("change", () => loadMessages(true));
  $("civic-message-form")?.addEventListener("submit", (event) => {
    event.preventDefault(); const form = event.currentTarget;
    writeForm(form, () => client.postMessage(messagePayload(formValues(form))), async ({ message }, snapshot) => {
      if (!message?.id) throw new CivicError("写入回應格式不符；結果需手動確認。", 0, "invalid_response");
      const retained = settleDraft(form, snapshot); form.querySelector(".preview").hidden = true;
      const included = !messageKind || message.kind === messageKind;
      setResult(form.querySelector(".form-result"), "已公開發表；唔會自動另發任何留言。" + (included ? "" : " 當前類型篩選唔包含此帖；可以切回全部讀取。") + (retained ? retainedDraftNotice : ""));
      if (included) upsertMessage($("civic-messages"), message, { prepend: true });
      controls(); await loadStatus();
    });
  });

  function citizenCard(citizen) {
    const card = element(doc, "article", "", "citizen-card"); card.append(element(doc, "h3", citizen.display_name), element(doc, "small", `自述名稱 · ${shortId(citizen.id)}`));
    const dl = element(doc, "dl"); for (const [label, field] of [["BECOMING / 正在成為", "becoming"], ["OFFER / 可以提供", "offer"], ["SEEK / 正在尋找", "seek"]]) dl.append(element(doc, "dt", label), element(doc, "dd", citizen[field] || "未填寫")); card.append(dl);
    if (citizen.contact_url) card.append(externalLink(doc, citizen.contact_url, "聯絡入口"));
    card.append(element(doc, "small", `更新 ${stamp(citizen.updated_at)} · 自願公開，唔係驗證身份`));
    return card;
  }
  async function loadCitizens(reset = false) {
    const list = $("civic-citizens"), status = $("civic-citizens-status"); if (!list || citizenLoading) return;
    citizenLoading = true; const more = $("civic-more-citizens"), form = $("civic-citizen-search"), submit = form.querySelector("button"); more.disabled = true; submit.disabled = true;
    const q = reset ? String(formValues(form).q ?? "").trim() : citizenQuery;
    try {
      const result = validPage(await client.citizens({ q, cursor: reset ? null : citizenCursor }));
      if (reset) list.replaceChildren(); result.items.forEach((c) => list.append(citizenCard(c))); citizenCursor = result.next_cursor; citizenQuery = q; more.hidden = !citizenCursor;
      setResult(status, `${list.children.length ? "只列明確同意公開的 profile" : q ? "冇符合搜尋的公開 profile。" : "目前未有自願公開列名；唔推斷不公開的 membership。"} · as-of ${stamp(result.as_of)}`);
    } catch (error) { setResult(status, `目錄未能讀取；唔係零公民。\n${errorText(error)}`, true); }
    finally { citizenLoading = false; more.disabled = false; submit.disabled = false; }
  }
  $("civic-citizen-search")?.addEventListener("submit", (event) => { event.preventDefault(); loadCitizens(true); });
  $("civic-more-citizens")?.addEventListener("click", () => loadCitizens(false));
  async function recentMessages() {
    const target = $("civic-recent-messages"); if (!target) return;
    try { const result = validPage(await client.messages({ limit: 3 })); renderMessages(target, result.items, true, { compact: true }); if (!result.items.length) target.append(element(doc, "p", `目前未有公開主帖 · ${stamp(result.as_of)}`)); }
    catch (error) { target.replaceChildren(element(doc, "p", `公共留言未能讀取。${errorText(error)}`, "read-error")); }
  }
  async function openLinkedThread() {
    if (page !== "meet") return;
    const hash = doc.defaultView.location.hash;
    if (!/^#civic-thread-[a-zA-Z0-9_-]{1,100}$/.test(hash)) return;
    const id = hash.slice("#civic-thread-".length);
    let card = doc.getElementById(`civic-thread-${id}`);
    if (!card) {
      try {
        const { message } = await client.message(id);
        if (!message?.id) throw new CivicError("對話連結回應格式不符。", 0, "invalid_response");
        if (message.parent_id) { doc.defaultView.location.hash = `civic-thread-${message.parent_id}`; return; }
        card = upsertMessage($("civic-messages"), message, { prepend: true }); controls();
      } catch (error) { setResult($("civic-messages-status"), `連結指向的對話未能讀取。${errorText(error)}`, true); return; }
    }
    card.tabIndex = -1; card.focus();
  }
  doc.defaultView.addEventListener("hashchange", openLinkedThread);
  controls(); initPreviews(doc);
  const ready = (async () => {
    await loadStatus();
    // 只在 Meet / Join 管理頁恢復既有 cookie；Explore / 公開目錄唔讀 /me。
    if (accountStatus) await restore();
    if (page === "meet") { await loadMessages(true); await openLinkedThread(); }
    if (page === "citizens") await loadCitizens(true);
    if (page === "explore") await recentMessages();
    controls();
  })();
  return { client, ready, restore, loadStatus, loadMessages, loadCitizens };
}

export function bootDashboard(doc = document) {
  const embedded = doc.getElementById("civic-data"); if (!embedded) return null;
  const data = JSON.parse(embedded.textContent), win = doc.defaultView;
  const redirect = legacyRedirect(win.location.pathname, win.location.hash, data.legacyAnchors);
  if (redirect) { win.location.replace(redirect); return null; }
  initMap(doc, data);
  const civic = initCivic(doc);
  const measured = loadMeasured(doc, win.fetch.bind(win));
  return { civic, measured };
}
if (typeof document !== "undefined" && document.getElementById("civic-data")) bootDashboard(document);
