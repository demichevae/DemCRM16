import {
  auth, db,
  onAuthStateChanged, signInWithEmailAndPassword, signOut,
  setPersistence, browserLocalPersistence, browserSessionPersistence,
  ref, set, get, update, remove, push, onValue, serverTimestamp,
  ensureMainAdmin, createUserAsAdmin,
} from "./firebase.js";

const MAX_DOC_SIZE = 4 * 1024 * 1024; // 4мб — с запасом под base64-инфляцию в realtime db
const DOC_TYPES = [
  { key: "anketa", label: "анкета" },
  { key: "resume", label: "резюме" },
];

/* ===================== ГЛОБАЛЬНОЕ СОСТОЯНИЕ ===================== */
const state = {
  currentUser: null,   // { uid, name, email, role }
  vacancies: {},        // vacancyId -> vacancy
  candidates: {},        // candidateId -> candidate
  users: {},              // uid -> user
  activeSection: "vacancies",
  activeVacancyId: null,
};

const KANBAN_STAGES = [
  { id: "response", label: "отклик" },
  { id: "selected", label: "отобрано" },
  { id: "invited", label: "приглашён" },
  { id: "form", label: "анкета" },
  { id: "interview", label: "собеседование" },
  { id: "selected2", label: "отобрано" },
  { id: "director_interview", label: "собеседование с директором" },
  { id: "hired", label: "трудоустройство" },
];

/* ===================== УТИЛИТЫ: TOAST ===================== */
function showToast(message, type = "default") {
  const root = document.getElementById("toast-root");
  const el = document.createElement("div");
  el.className = `toast${type === "error" ? " toast-error" : ""}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

/* ===================== УТИЛИТЫ: МОДАЛКИ ===================== */
function openModal({ title, bodyHtml, wide = false, onMount, footerHtml }) {
  const root = document.getElementById("modal-root");
  root.innerHTML = "";

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal ${wide ? "modal-wide" : ""}">
      <div class="modal-header">
        <h2>${title}</h2>
        <button class="modal-close" aria-label="закрыть">✕</button>
      </div>
      <div class="modal-body">${bodyHtml}</div>
      ${footerHtml ? `<div class="modal-footer">${footerHtml}</div>` : ""}
    </div>
  `;
  root.appendChild(overlay);

  const close = () => { root.innerHTML = ""; };
  overlay.querySelector(".modal-close").addEventListener("click", close);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  document.addEventListener("keydown", function escHandler(e) {
    if (e.key === "Escape") { close(); document.removeEventListener("keydown", escHandler); }
  });

  if (onMount) onMount(overlay, close);
  return close;
}

function confirmDialog(message) {
  return new Promise((resolve) => {
    openModal({
      title: "подтверждение",
      bodyHtml: `<p style="margin:0;color:var(--text-secondary);font-size:14px;">${message}</p>`,
      footerHtml: `
        <button class="btn btn-secondary" id="confirm-cancel">отмена</button>
        <button class="btn btn-danger" id="confirm-ok">продолжить</button>
      `,
      onMount: (overlay, close) => {
        overlay.querySelector("#confirm-cancel").addEventListener("click", () => { close(); resolve(false); });
        overlay.querySelector("#confirm-ok").addEventListener("click", () => { close(); resolve(true); });
      },
    });
  });
}

/* ===================== АВТОРИЗАЦИЯ ===================== */
const loginForm = document.getElementById("login-form");
const loginScreen = document.getElementById("login-screen");
const appRoot = document.getElementById("app");

loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("login-email").value.trim();
  const password = document.getElementById("login-password").value;
  const remember = document.getElementById("login-remember").checked;
  const errorBox = document.getElementById("login-error");
  errorBox.hidden = true;

  try {
    await setPersistence(auth, remember ? browserLocalPersistence : browserSessionPersistence);
    await signInWithEmailAndPassword(auth, email, password);
  } catch (err) {
    errorBox.textContent = "неверный email или пароль";
    errorBox.hidden = false;
  }
});

onAuthStateChanged(auth, async (user) => {
  if (!user) {
    loginScreen.hidden = false;
    appRoot.hidden = true;
    return;
  }

  const snap = await get(ref(db, `users/${user.uid}`));
  const profile = snap.val();
  if (!profile) {
    // профиля нет в базе — не пускаем без роли
    await signOut(auth);
    return;
  }

  state.currentUser = { uid: user.uid, ...profile };
  loginScreen.hidden = true;
  appRoot.hidden = false;

  document.getElementById("user-name").textContent = profile.name || profile.email;
  document.getElementById("user-avatar").textContent = (profile.name || profile.email || "?").charAt(0).toUpperCase();

  document.querySelectorAll("[data-admin-only]").forEach((el) => {
    el.style.display = profile.role === "admin" ? "flex" : "none";
  });

  initDataListeners();
});

/* ===================== НАВИГАЦИЯ ===================== */
document.querySelectorAll(".nav-item[data-section]").forEach((btn) => {
  btn.addEventListener("click", () => switchSection(btn.dataset.section));
});

document.getElementById("kanban-back").addEventListener("click", () => switchSection("vacancies"));

function switchSection(section) {
  state.activeSection = section;
  document.querySelectorAll(".nav-item[data-section]").forEach((b) => b.classList.toggle("active", b.dataset.section === section));
  document.querySelectorAll(".section").forEach((s) => s.classList.remove("active"));
  const target = document.getElementById(`section-${section}`);
  if (target) target.classList.add("active");
}

/* ===================== ДАННЫЕ: REALTIME ПОДПИСКИ ===================== */
let listenersInitialized = false;
function initDataListeners() {
  if (listenersInitialized) return;
  listenersInitialized = true;

  onValue(ref(db, "vacancies"), (snap) => {
    state.vacancies = snap.val() || {};
    renderVacancies();
    renderCandidateFilters();
  });

  onValue(ref(db, "candidates"), (snap) => {
    state.candidates = snap.val() || {};
    renderVacancies(); // метрики вакансий зависят от кандидатов
    renderCandidatesTable();
    if (state.activeVacancyId) renderKanban();
  });

  onValue(ref(db, "users"), (snap) => {
    state.users = snap.val() || {};
    renderUsersTable();
  });
}

/* ===================== ВАКАНСИИ: РЕНДЕР ===================== */
const vacancyGrid = document.getElementById("vacancies-grid");
const vacancyEmpty = document.getElementById("vacancies-empty");
const vacancySearch = document.getElementById("vacancy-search");
const vacancyFilter = document.getElementById("vacancy-filter");

vacancySearch.addEventListener("input", renderVacancies);
vacancyFilter.addEventListener("change", renderVacancies);

const STATUS_LABELS = { active: "активна", paused: "приостановлена", closed: "закрыта" };

function vacancyMetrics(vacancyId) {
  const candidatesForVacancy = Object.entries(state.candidates).filter(([, c]) => c.vacancyId === vacancyId);
  const total = candidatesForVacancy.length;
  const hired = candidatesForVacancy.filter(([, c]) => c.stage === "hired").length;
  return { total, hired };
}

function renderVacancies() {
  const searchTerm = vacancySearch.value.trim().toLowerCase();
  const filterStatus = vacancyFilter.value;

  const entries = Object.entries(state.vacancies).filter(([, v]) => {
    const matchesSearch = !searchTerm || (v.title || "").toLowerCase().includes(searchTerm);
    const matchesStatus = filterStatus === "all" || v.status === filterStatus;
    return matchesSearch && matchesStatus;
  });

  vacancyGrid.innerHTML = "";
  vacancyEmpty.hidden = entries.length > 0;

  entries.forEach(([id, v]) => {
    const { total, hired } = vacancyMetrics(id);
    const positions = Number(v.positions) || 0;
    const progressPct = positions > 0 ? Math.min(100, Math.round((hired / positions) * 100)) : 0;

    const card = document.createElement("div");
    card.className = "vacancy-card";
    card.innerHTML = `
      <div class="vacancy-card-title">${escapeHtml(v.title || "без названия")}</div>
      <div class="vacancy-card-manager">${escapeHtml(v.manager || "—")}</div>
      <div class="vacancy-card-metrics">
        <span>кандидаты: <b>${total}</b></span>
        <span>места: <b>${positions}</b></span>
        <span>трудоустроено: <b>${hired}</b></span>
      </div>
      <div>
        <div class="progress-bar"><div class="progress-bar-fill" style="width:${progressPct}%"></div></div>
        <div class="progress-label">закрыто ${hired} из ${positions} мест</div>
      </div>
      <div class="vacancy-card-footer">
        <span class="status-pill status-${v.status || "active"}">${STATUS_LABELS[v.status] || "активна"}</span>
        <span class="progress-label">${v.openedAt ? formatDate(v.openedAt) : ""}</span>
      </div>
    `;
    card.addEventListener("click", () => openKanban(id));
    vacancyGrid.appendChild(card);
  });
}

function openKanban(vacancyId) {
  state.activeVacancyId = vacancyId;
  const v = state.vacancies[vacancyId];
  document.getElementById("kanban-title").textContent = v ? v.title : "—";
  switchSection("kanban");
  renderKanban();
}

/* ===================== ВАКАНСИИ: СОЗДАНИЕ ===================== */
document.getElementById("add-vacancy-btn").addEventListener("click", () => {
  openModal({
    title: "новая вакансия",
    bodyHtml: `
      <label class="field"><span class="field-label">название</span><input class="field-input" id="v-title" /></label>
      <label class="field"><span class="field-label">руководитель отдела</span><input class="field-input" id="v-manager" /></label>
      <label class="field"><span class="field-label">описание</span><textarea id="v-desc"></textarea></label>
      <label class="field"><span class="field-label">количество открытых мест</span><input type="number" min="1" class="field-input" id="v-positions" value="1" /></label>
      <label class="field"><span class="field-label">статус</span>
        <select class="select" id="v-status">
          <option value="active">активна</option>
          <option value="paused">приостановлена</option>
          <option value="closed">закрыта</option>
        </select>
      </label>
      <label class="field"><span class="field-label">дата открытия</span><input type="date" class="field-input" id="v-open-date" /></label>
      <label class="field"><span class="field-label">дата закрытия</span><input type="date" class="field-input" id="v-close-date" /></label>
      <label class="field"><span class="field-label">комментарий</span><textarea id="v-comment"></textarea></label>
    `,
    footerHtml: `
      <button class="btn btn-secondary" id="v-cancel">отмена</button>
      <button class="btn btn-primary" id="v-save">сохранить</button>
    `,
    onMount: (overlay, close) => {
      overlay.querySelectorAll(".field-input, .select, textarea").forEach((el) => {
        el.style.cssText = "height:38px;border:1px solid var(--border);border-radius:8px;padding:0 12px;background:var(--bg);color:var(--text);";
      });
      overlay.querySelector("#v-cancel").addEventListener("click", close);
      overlay.querySelector("#v-save").addEventListener("click", async () => {
        const title = overlay.querySelector("#v-title").value.trim();
        if (!title) { showToast("укажите название вакансии", "error"); return; }

        const payload = {
          title,
          manager: overlay.querySelector("#v-manager").value.trim(),
          description: overlay.querySelector("#v-desc").value.trim(),
          positions: Number(overlay.querySelector("#v-positions").value) || 1,
          status: overlay.querySelector("#v-status").value,
          openedAt: overlay.querySelector("#v-open-date").value || null,
          closedAt: overlay.querySelector("#v-close-date").value || null,
          comment: overlay.querySelector("#v-comment").value.trim(),
          createdAt: serverTimestamp(),
          createdBy: state.currentUser.uid,
        };

        try {
          await push(ref(db, "vacancies"), payload);
          showToast("вакансия создана");
          close();
        } catch (err) {
          showToast("ошибка сохранения вакансии", "error");
        }
      });
    },
  });
});

/* ===================== KANBAN ===================== */
const kanbanBoard = document.getElementById("kanban-board");

function renderKanban() {
  kanbanBoard.innerHTML = "";
  const candidatesForVacancy = Object.entries(state.candidates).filter(([, c]) => c.vacancyId === state.activeVacancyId);

  KANBAN_STAGES.forEach((stage) => {
    const stageCandidates = candidatesForVacancy.filter(([, c]) => c.stage === stage.id);

    const col = document.createElement("div");
    col.className = "kanban-column";
    col.dataset.stageId = stage.id;
    col.innerHTML = `
      <div class="kanban-column-header"><span>${stage.label}</span><span>${stageCandidates.length}</span></div>
      <div class="kanban-cards" data-stage="${stage.id}"></div>
    `;

    const cardsWrap = col.querySelector(".kanban-cards");
    stageCandidates
      .sort((a, b) => sortCandidates(a[1], b[1]))
      .forEach(([id, c]) => cardsWrap.appendChild(renderCandidateCard(id, c)));

    // drag & drop: зона приёма
    cardsWrap.addEventListener("dragover", (e) => e.preventDefault());
    cardsWrap.addEventListener("drop", (e) => {
      e.preventDefault();
      const candidateId = e.dataTransfer.getData("text/plain");
      handleCandidateDrop(candidateId, stage.id);
    });

    kanbanBoard.appendChild(col);
  });
}

function sortCandidates(a, b) {
  const aToday = isInterviewToday(a) ? 0 : 1;
  const bToday = isInterviewToday(b) ? 0 : 1;
  if (aToday !== bToday) return aToday - bToday;
  const aDate = a.interviewDate ? new Date(a.interviewDate).getTime() : Infinity;
  const bDate = b.interviewDate ? new Date(b.interviewDate).getTime() : Infinity;
  if (aDate !== bDate) return aDate - bDate;
  return (a.createdAt || 0) - (b.createdAt || 0);
}

function isInterviewToday(c) {
  if (!c.interviewDate) return false;
  const today = new Date().toISOString().slice(0, 10);
  return c.interviewDate === today;
}

function renderCandidateCard(id, c) {
  const card = document.createElement("div");
  card.className = "kanban-card";
  card.draggable = true;
  card.dataset.id = id;

  const tags = [];
  if (isInterviewToday(c)) tags.push('<span class="tag tag-warning">собеседование сегодня</span>');
  if (!c.hasForm) tags.push('<span class="tag tag-info">нет анкеты</span>');
  if (c.stage === "hired") tags.push('<span class="tag tag-success">трудоустроен</span>');
  if (c.archived) tags.push('<span class="tag tag-danger">архив</span>');

  card.innerHTML = `
    <div class="kanban-card-name">${escapeHtml(c.name || "без имени")}</div>
    <div class="kanban-card-phone">${escapeHtml(c.phone || "")}</div>
    <div class="kanban-card-tags">${tags.join("")}</div>
    <div class="kanban-card-footer">
      <span class="progress-label">${c.recruiterName ? escapeHtml(c.recruiterName) : ""}</span>
      <span class="progress-label">${c.createdAt ? formatDate(c.createdAt) : ""}</span>
    </div>
  `;

  card.addEventListener("dragstart", (e) => {
    card.classList.add("dragging");
    e.dataTransfer.setData("text/plain", id);
  });
  card.addEventListener("dragend", () => card.classList.remove("dragging"));
  card.addEventListener("click", () => openCandidateModal(id));

  return card;
}

// расширяемая система проверки переходов между этапами.
// каждое правило: { from, to, check(candidate) -> boolean, message }
const TRANSITION_RULES = [
  {
    from: "interview",
    to: "selected2",
    check: (c) => !!c.hasForm,
    message: "анкета кандидата не загружена.\n\nвы действительно хотите перевести кандидата на следующий этап без анкеты?",
  },
];

async function handleCandidateDrop(candidateId, targetStage) {
  const candidate = state.candidates[candidateId];
  if (!candidate || candidate.stage === targetStage) return;

  const rule = TRANSITION_RULES.find((r) => r.from === candidate.stage && r.to === targetStage);
  if (rule && !rule.check(candidate)) {
    const proceed = await confirmDialog(rule.message.replace(/\n/g, "<br>"));
    if (!proceed) return;
  }

  await moveCandidateToStage(candidateId, targetStage);
}

async function moveCandidateToStage(candidateId, targetStage) {
  const updates = { stage: targetStage };
  if (targetStage === "hired") updates.hiredAt = new Date().toISOString();

  await update(ref(db, `candidates/${candidateId}`), updates);
  await push(ref(db, `candidates/${candidateId}/history`), {
    action: `этап изменён на «${KANBAN_STAGES.find((s) => s.id === targetStage)?.label}»`,
    userName: state.currentUser.name || state.currentUser.email,
    at: serverTimestamp(),
  });
  showToast("этап обновлён");
}

/* ===================== КАНДИДАТ: ДОБАВЛЕНИЕ ===================== */
document.getElementById("add-candidate-btn").addEventListener("click", () => {
  if (!state.activeVacancyId) return;
  openModal({
    title: "новый кандидат",
    bodyHtml: `
      <label class="field"><span class="field-label">имя</span><input class="field-input" id="c-name" /></label>
      <label class="field"><span class="field-label">телефон</span><input class="field-input" id="c-phone" /></label>
      <label class="field"><span class="field-label">источник</span>
        <select class="select" id="c-source">
          <option value="hh">hh</option>
          <option value="avito">авито</option>
          <option value="other">прочее</option>
        </select>
      </label>
    `,
    footerHtml: `
      <button class="btn btn-secondary" id="c-cancel">отмена</button>
      <button class="btn btn-primary" id="c-save">сохранить</button>
    `,
    onMount: (overlay, close) => {
      overlay.querySelectorAll(".field-input, .select").forEach((el) => {
        el.style.cssText = "height:38px;border:1px solid var(--border);border-radius:8px;padding:0 12px;background:var(--bg);color:var(--text);";
      });
      overlay.querySelector("#c-cancel").addEventListener("click", close);
      overlay.querySelector("#c-save").addEventListener("click", async () => {
        const name = overlay.querySelector("#c-name").value.trim();
        if (!name) { showToast("укажите имя кандидата", "error"); return; }

        await push(ref(db, "candidates"), {
          name,
          phone: overlay.querySelector("#c-phone").value.trim(),
          source: overlay.querySelector("#c-source").value,
          vacancyId: state.activeVacancyId,
          stage: "response",
          hasForm: false,
          archived: false,
          recruiterId: state.currentUser.uid,
          recruiterName: state.currentUser.name || state.currentUser.email,
          createdAt: Date.now(),
        });
        showToast("кандидат добавлен");
        close();
      });
    },
  });
});

/* ===================== КАНДИДАТ: ПОЛНАЯ КАРТОЧКА (заглушка следующего этапа) ===================== */
function openCandidateModal(candidateId) {
  const c = state.candidates[candidateId];
  if (!c) return;
  // TODO(этап 10 по тз): автосохраняемые заметки с debounce, полная история изменений с постраничным выводом.
  openModal({
    title: escapeHtml(c.name || "кандидат"),
    wide: true,
    bodyHtml: `
      <label class="field"><span class="field-label">телефон</span><input class="field-input" id="cc-phone" value="${escapeHtml(c.phone || "")}" /></label>
      <label class="field"><span class="field-label">источник</span>
        <select class="select" id="cc-source">
          <option value="hh" ${c.source === "hh" ? "selected" : ""}>hh</option>
          <option value="avito" ${c.source === "avito" ? "selected" : ""}>авито</option>
          <option value="other" ${c.source === "other" ? "selected" : ""}>прочее</option>
        </select>
      </label>
      <div class="field"><span class="field-label">документы</span>
        <div class="doc-slots">${DOC_TYPES.map((t) => renderDocSlot(candidateId, t, c.documents?.[t.key])).join("")}</div>
      </div>
      <label class="field"><span class="field-label">заметки</span><textarea id="cc-notes">${escapeHtml(c.notes || "")}</textarea></label>
    `,
    footerHtml: `
      <button class="btn btn-danger" id="cc-delete">удалить</button>
      <button class="btn btn-secondary" id="cc-archive">архивировать</button>
      <button class="btn btn-primary" id="cc-save">сохранить</button>
    `,
    onMount: (overlay, close) => {
      overlay.querySelectorAll(".field-input, .select").forEach((el) => {
        el.style.cssText = "height:38px;border:1px solid var(--border);border-radius:8px;padding:0 12px;background:var(--bg);color:var(--text);";
      });

      bindDocSlots(overlay, candidateId);

      overlay.querySelector("#cc-save").addEventListener("click", async () => {
        await update(ref(db, `candidates/${candidateId}`), {
          phone: overlay.querySelector("#cc-phone").value.trim(),
          source: overlay.querySelector("#cc-source").value,
          notes: overlay.querySelector("#cc-notes").value,
        });
        showToast("сохранено");
        close();
      });
      overlay.querySelector("#cc-archive").addEventListener("click", async () => {
        await update(ref(db, `candidates/${candidateId}`), { archived: true, archivedAt: Date.now() });
        showToast("кандидат архивирован");
        close();
      });
      overlay.querySelector("#cc-delete").addEventListener("click", async () => {
        const ok = await confirmDialog("вы действительно хотите удалить кандидата?");
        if (!ok) return;
        await remove(ref(db, `candidates/${candidateId}`));
        showToast("кандидат удалён");
        close();
      });
    },
  });
}

/* ===================== ДОКУМЕНТЫ КАНДИДАТА (base64 в realtime database) ===================== */
function renderDocSlot(candidateId, docType, docData) {
  if (docData) {
    return `
      <div class="doc-slot doc-slot-filled" data-doc="${docType.key}">
        <div class="doc-slot-info">
          <span class="doc-slot-icon">📄</span>
          <div>
            <div class="doc-slot-name">${escapeHtml(docData.name)}</div>
            <div class="doc-slot-label">${docType.label}</div>
          </div>
        </div>
        <div class="doc-slot-actions">
          <button class="btn btn-ghost btn-sm" data-action="open" data-doc="${docType.key}">открыть</button>
          <button class="btn btn-secondary btn-sm" data-action="replace" data-doc="${docType.key}">заменить</button>
          <button class="btn btn-danger btn-sm" data-action="delete" data-doc="${docType.key}">удалить</button>
        </div>
        <input type="file" accept="application/pdf" hidden data-input="${docType.key}" />
      </div>
    `;
  }
  return `
    <div class="doc-slot doc-slot-empty" data-doc="${docType.key}">
      <div class="doc-slot-dropzone" data-dropzone="${docType.key}">
        <span>перетащите ${docType.label} (pdf) сюда или</span>
        <button class="btn btn-secondary btn-sm" data-action="pick" data-doc="${docType.key}">выбрать файл</button>
      </div>
      <input type="file" accept="application/pdf" hidden data-input="${docType.key}" />
    </div>
  `;
}

function bindDocSlots(overlay, candidateId) {
  DOC_TYPES.forEach((docType) => bindSingleDocSlot(overlay, candidateId, docType));
}

async function handleDocUpload(candidateId, docType, file, overlay) {
  if (file.type !== "application/pdf") {
    showToast("нужен файл в формате pdf", "error");
    return;
  }
  if (file.size > MAX_DOC_SIZE) {
    showToast("файл слишком большой (максимум 4мб)", "error");
    return;
  }
  showToast(`загружаю ${docType.label}...`);
  try {
    const dataUrl = await fileToBase64(file);
    await uploadCandidateDocument(candidateId, docType, file, dataUrl);
    showToast(`${docType.label} загружена`);
    refreshDocSlot(overlay, candidateId, docType);
  } catch (err) {
    showToast("не удалось загрузить файл. проверьте соединение и попробуйте снова", "error");
  }
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function openBase64Pdf(dataUrl) {
  try {
    const base64 = dataUrl.split(",")[1];
    const byteChars = atob(base64);
    const bytes = new Uint8Array(byteChars.length);
    for (let i = 0; i < byteChars.length; i++) bytes[i] = byteChars.charCodeAt(i);
    const blob = new Blob([bytes], { type: "application/pdf" });
    window.open(URL.createObjectURL(blob), "_blank");
  } catch (err) {
    showToast("не удалось открыть файл", "error");
  }
}

function refreshDocSlot(overlay, candidateId, docType) {
  const c = state.candidates[candidateId];
  const oldSlot = overlay.querySelector(`.doc-slot[data-doc="${docType.key}"]`);
  if (!oldSlot) return;
  const wrapper = document.createElement("div");
  wrapper.innerHTML = renderDocSlot(candidateId, docType, c?.documents?.[docType.key]);
  const newSlot = wrapper.firstElementChild;
  oldSlot.replaceWith(newSlot);
  bindSingleDocSlot(overlay, candidateId, docType);
}

function bindSingleDocSlot(overlay, candidateId, docType) {
  const slot = overlay.querySelector(`.doc-slot[data-doc="${docType.key}"]`);
  if (!slot) return;
  const fileInput = slot.querySelector(`input[data-input="${docType.key}"]`);
  const pickBtn = slot.querySelector('[data-action="pick"]');
  const replaceBtn = slot.querySelector('[data-action="replace"]');
  const deleteBtn = slot.querySelector('[data-action="delete"]');
  const openBtn = slot.querySelector('[data-action="open"]');

  if (pickBtn) pickBtn.addEventListener("click", () => fileInput.click());
  if (replaceBtn) replaceBtn.addEventListener("click", () => fileInput.click());
  if (openBtn) openBtn.addEventListener("click", () => {
    const c = state.candidates[candidateId];
    const docData = c?.documents?.[docType.key];
    if (docData) openBase64Pdf(docData.dataUrl);
  });
  if (deleteBtn) deleteBtn.addEventListener("click", async () => {
    const ok = await confirmDialog(`удалить ${docType.label}?`);
    if (!ok) return;
    await deleteCandidateDocument(candidateId, docType);
    refreshDocSlot(overlay, candidateId, docType);
  });
  fileInput.addEventListener("change", async () => {
    const file = fileInput.files[0];
    if (!file) return;
    await handleDocUpload(candidateId, docType, file, overlay);
  });

  const dropzone = slot.querySelector(`[data-dropzone="${docType.key}"]`);
  if (dropzone) {
    dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("doc-dropzone-active"); });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("doc-dropzone-active"));
    dropzone.addEventListener("drop", async (e) => {
      e.preventDefault();
      dropzone.classList.remove("doc-dropzone-active");
      const file = e.dataTransfer.files[0];
      if (!file) return;
      await handleDocUpload(candidateId, docType, file, overlay);
    });
  }
}

async function uploadCandidateDocument(candidateId, docType, file, dataUrl) {
  const docPayload = { name: file.name, dataUrl, size: file.size, uploadedAt: Date.now(), uploadedBy: state.currentUser.uid };
  const updates = { [`documents/${docType.key}`]: docPayload };
  // анкета напрямую влияет на проверку перехода "собеседование → отобрано"
  if (docType.key === "anketa") updates.hasForm = true;

  await update(ref(db, `candidates/${candidateId}`), updates);
  await push(ref(db, `candidates/${candidateId}/history`), {
    action: `загрузил(а) ${docType.label}`,
    userName: state.currentUser.name || state.currentUser.email,
    at: serverTimestamp(),
  });
}

async function deleteCandidateDocument(candidateId, docType) {
  const updates = { [`documents/${docType.key}`]: null };
  if (docType.key === "anketa") updates.hasForm = false;
  await update(ref(db, `candidates/${candidateId}`), updates);
  await push(ref(db, `candidates/${candidateId}/history`), {
    action: `удалил(а) ${docType.label}`,
    userName: state.currentUser.name || state.currentUser.email,
    at: serverTimestamp(),
  });
  showToast(`${docType.label} удалена`);
}

/* ===================== БАЗА КАНДИДАТОВ ===================== */
const candidatesTableBody = document.getElementById("candidates-table-body");
const candidatesSearch = document.getElementById("candidates-search");
const filterVacancy = document.getElementById("candidates-filter-vacancy");
const filterStage = document.getElementById("candidates-filter-stage");
const filterSource = document.getElementById("candidates-filter-source");

[candidatesSearch, filterVacancy, filterStage, filterSource].forEach((el) => el.addEventListener("input", renderCandidatesTable));

function renderCandidateFilters() {
  filterVacancy.innerHTML = '<option value="all">все вакансии</option>' +
    Object.entries(state.vacancies).map(([id, v]) => `<option value="${id}">${escapeHtml(v.title)}</option>`).join("");
  filterStage.innerHTML = '<option value="all">все этапы</option>' +
    KANBAN_STAGES.map((s) => `<option value="${s.id}">${s.label}</option>`).join("");
}

function renderCandidatesTable() {
  const term = candidatesSearch.value.trim().toLowerCase();
  const vId = filterVacancy.value;
  const stg = filterStage.value;
  const src = filterSource.value;

  candidatesTableBody.innerHTML = "";
  Object.entries(state.candidates)
    .filter(([, c]) => {
      const matchesTerm = !term ||
        (c.name || "").toLowerCase().includes(term) ||
        (c.phone || "").toLowerCase().includes(term) ||
        (state.vacancies[c.vacancyId]?.title || "").toLowerCase().includes(term);
      const matchesVacancy = vId === "all" || c.vacancyId === vId;
      const matchesStage = stg === "all" || c.stage === stg;
      const matchesSource = src === "all" || c.source === src;
      return matchesTerm && matchesVacancy && matchesStage && matchesSource;
    })
    .forEach(([id, c]) => {
      const tr = document.createElement("tr");
      const stageLabel = KANBAN_STAGES.find((s) => s.id === c.stage)?.label || c.stage;
      tr.innerHTML = `
        <td>${escapeHtml(c.name || "")}</td>
        <td>${escapeHtml(c.phone || "")}</td>
        <td>${escapeHtml(state.vacancies[c.vacancyId]?.title || "—")}</td>
        <td>${escapeHtml(stageLabel || "")}</td>
        <td>${escapeHtml(c.source || "")}</td>
        <td>${c.createdAt ? formatDate(c.createdAt) : ""}</td>
        <td>${escapeHtml(c.recruiterName || "")}</td>
      `;
      tr.addEventListener("click", () => openCandidateModal(id));
      candidatesTableBody.appendChild(tr);
    });
}

/* ===================== ПОЛЬЗОВАТЕЛИ ===================== */
const usersTableBody = document.getElementById("users-table-body");

function renderUsersTable() {
  usersTableBody.innerHTML = "";
  Object.entries(state.users).forEach(([uid, u]) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(u.name || "")}</td>
      <td>${escapeHtml(u.email || "")}</td>
      <td>${u.role === "admin" ? "администратор" : "рекрутер"}</td>
      <td style="text-align:right;">
        ${u.isMainAdmin ? '<span class="progress-label">главный админ</span>' : `
          <button class="btn btn-ghost btn-sm" data-action="edit-user" data-uid="${uid}">изменить</button>
          <button class="btn btn-ghost btn-sm" data-action="delete-user" data-uid="${uid}">удалить</button>
        `}
      </td>
    `;
    usersTableBody.appendChild(tr);
  });

  usersTableBody.querySelectorAll('[data-action="edit-user"]').forEach((btn) =>
    btn.addEventListener("click", () => openEditUserModal(btn.dataset.uid)));
  usersTableBody.querySelectorAll('[data-action="delete-user"]').forEach((btn) =>
    btn.addEventListener("click", () => handleDeleteUser(btn.dataset.uid)));
}

document.getElementById("add-user-btn").addEventListener("click", () => {
  openModal({
    title: "новый пользователь",
    bodyHtml: `
      <label class="field"><span class="field-label">имя</span><input class="field-input" id="u-name" /></label>
      <label class="field"><span class="field-label">email</span><input type="email" class="field-input" id="u-email" /></label>
      <label class="field"><span class="field-label">пароль</span><input type="password" class="field-input" id="u-password" /></label>
      <label class="field"><span class="field-label">роль</span>
        <select class="select" id="u-role">
          <option value="recruiter">рекрутер</option>
          <option value="admin">администратор</option>
        </select>
      </label>
    `,
    footerHtml: `
      <button class="btn btn-secondary" id="u-cancel">отмена</button>
      <button class="btn btn-primary" id="u-save">создать</button>
    `,
    onMount: (overlay, close) => {
      overlay.querySelectorAll(".field-input, .select").forEach((el) => {
        el.style.cssText = "height:38px;border:1px solid var(--border);border-radius:8px;padding:0 12px;background:var(--bg);color:var(--text);";
      });
      overlay.querySelector("#u-cancel").addEventListener("click", close);
      overlay.querySelector("#u-save").addEventListener("click", async () => {
        const name = overlay.querySelector("#u-name").value.trim();
        const email = overlay.querySelector("#u-email").value.trim();
        const password = overlay.querySelector("#u-password").value;
        const role = overlay.querySelector("#u-role").value;

        if (!name || !email || password.length < 6) {
          showToast("заполните имя, email и пароль (мин. 6 символов)", "error");
          return;
        }

        const saveBtn = overlay.querySelector("#u-save");
        saveBtn.disabled = true;
        try {
          await createUserAsAdmin({ email, password, name, role });
          showToast("пользователь создан");
          close();
        } catch (err) {
          showToast(err.code === "auth/email-already-in-use" ? "такой email уже используется" : "ошибка создания пользователя", "error");
          saveBtn.disabled = false;
        }
      });
    },
  });
});

function openEditUserModal(uid) {
  const u = state.users[uid];
  if (!u) return;
  openModal({
    title: "изменить пользователя",
    bodyHtml: `
      <label class="field"><span class="field-label">имя</span><input class="field-input" id="eu-name" value="${escapeHtml(u.name || "")}" /></label>
      <label class="field"><span class="field-label">роль</span>
        <select class="select" id="eu-role">
          <option value="recruiter" ${u.role === "recruiter" ? "selected" : ""}>рекрутер</option>
          <option value="admin" ${u.role === "admin" ? "selected" : ""}>администратор</option>
        </select>
      </label>
      <p style="color:var(--text-secondary);font-size:12px;margin:0;">
        смена пароля другого пользователя недоступна на бесплатном тарифе firebase (нужен admin sdk / план blaze) —
        пусть меняет пароль сам через настройки → профиль.
      </p>
    `,
    footerHtml: `
      <button class="btn btn-secondary" id="eu-cancel">отмена</button>
      <button class="btn btn-primary" id="eu-save">сохранить</button>
    `,
    onMount: (overlay, close) => {
      overlay.querySelectorAll(".field-input, .select").forEach((el) => {
        el.style.cssText = "height:38px;border:1px solid var(--border);border-radius:8px;padding:0 12px;background:var(--bg);color:var(--text);";
      });
      overlay.querySelector("#eu-cancel").addEventListener("click", close);
      overlay.querySelector("#eu-save").addEventListener("click", async () => {
        await update(ref(db, `users/${uid}`), {
          name: overlay.querySelector("#eu-name").value.trim(),
          role: overlay.querySelector("#eu-role").value,
        });
        showToast("пользователь обновлён");
        close();
      });
    },
  });
}

async function handleDeleteUser(uid) {
  const u = state.users[uid];
  if (!u) return;
  const ok = await confirmDialog(`удалить пользователя «${escapeHtml(u.name)}»? его кандидаты перейдут главному администратору.`);
  if (!ok) return;

  const mainAdminEntry = Object.entries(state.users).find(([, x]) => x.isMainAdmin);
  if (!mainAdminEntry) { showToast("не найден главный администратор для передачи кандидатов", "error"); return; }
  const [mainAdminUid, mainAdminData] = mainAdminEntry;

  // передаём кандидатов
  const reassignedCandidates = Object.entries(state.candidates).filter(([, c]) => c.recruiterId === uid);
  const updates = {};
  reassignedCandidates.forEach(([id]) => {
    updates[`candidates/${id}/recruiterId`] = mainAdminUid;
    updates[`candidates/${id}/recruiterName`] = mainAdminData.name;
  });
  updates[`users/${uid}`] = null;

  await update(ref(db), updates);
  // примечание: сама учётная запись в firebase authentication остаётся (без admin sdk
  // её нельзя удалить удалённо), но без профиля в /users вход в приложение для неё заблокирован —
  // см. onAuthStateChanged.
  showToast("пользователь удалён, кандидаты переданы главному администратору");
}

/* ===================== НАСТРОЙКИ ===================== */
document.getElementById("settings-btn").addEventListener("click", () => {
  const currentTheme = document.documentElement.dataset.theme || "light";
  const u = state.currentUser;
  const stats = computeAnalytics();

  openModal({
    title: "настройки",
    wide: true,
    bodyHtml: `
      <div class="settings-block">
        <h3 class="settings-block-title">профиль</h3>
        <label class="field"><span class="field-label">имя</span><input class="field-input" id="s-name" value="${escapeHtml(u.name || "")}" /></label>
        <label class="field"><span class="field-label">email</span><input class="field-input" value="${escapeHtml(u.email || "")}" disabled /></label>
        <label class="field"><span class="field-label">новый пароль (необязательно, мин. 6 символов)</span><input type="password" class="field-input" id="s-password" /></label>
        <button class="btn btn-secondary" id="s-save-profile">сохранить профиль</button>
      </div>

      <div class="settings-block">
        <h3 class="settings-block-title">внешний вид</h3>
        <label class="field"><span class="field-label">тема</span>
          <select class="select" id="theme-select">
            <option value="light" ${currentTheme === "light" ? "selected" : ""}>светлая</option>
            <option value="dark" ${currentTheme === "dark" ? "selected" : ""}>тёмная</option>
          </select>
        </label>
      </div>

      ${u.role === "admin" ? `
      <div class="settings-block">
        <h3 class="settings-block-title">аналитика</h3>
        <div class="analytics-grid">
          <div class="analytics-card"><div class="analytics-num">${stats.totalCandidates}</div><div class="analytics-label">всего кандидатов</div></div>
          <div class="analytics-card"><div class="analytics-num">${stats.activeVacancies}</div><div class="analytics-label">активных вакансий</div></div>
          <div class="analytics-card"><div class="analytics-num">${stats.hired}</div><div class="analytics-label">трудоустроено</div></div>
          <div class="analytics-card"><div class="analytics-num">${stats.archived}</div><div class="analytics-label">архивных кандидатов</div></div>
          <div class="analytics-card"><div class="analytics-num">${stats.interviewsToday}</div><div class="analytics-label">собеседований сегодня</div></div>
        </div>
        <div class="analytics-bars">
          <div class="analytics-bars-title">кандидаты по источникам</div>
          ${renderBarChart(stats.bySource)}
        </div>
        <div class="analytics-bars">
          <div class="analytics-bars-title">кандидаты по этапам</div>
          ${renderBarChart(stats.byStage)}
        </div>
      </div>

      <div class="settings-block">
        <h3 class="settings-block-title">резервное копирование</h3>
        <div class="section-actions">
          <button class="btn btn-secondary" id="s-export">экспортировать базу</button>
          <label class="btn btn-secondary" for="s-import-input" style="cursor:pointer;">импортировать базу</label>
          <input type="file" id="s-import-input" accept="application/json" hidden />
        </div>
      </div>
      ` : ""}
    `,
    onMount: (overlay) => {
      overlay.querySelectorAll(".field-input, .select").forEach((el) => {
        el.style.cssText = "height:38px;border:1px solid var(--border);border-radius:8px;padding:0 12px;background:var(--bg);color:var(--text);width:100%;";
      });

      overlay.querySelector("#theme-select").addEventListener("change", (e) => {
        document.documentElement.dataset.theme = e.target.value;
        localStorage.setItem("demcrm-theme", e.target.value);
      });

      overlay.querySelector("#s-save-profile").addEventListener("click", async () => {
        const name = overlay.querySelector("#s-name").value.trim();
        const newPassword = overlay.querySelector("#s-password").value;
        try {
          if (name && name !== u.name) {
            await update(ref(db, `users/${u.uid}`), { name });
          }
          if (newPassword) {
            if (newPassword.length < 6) { showToast("пароль должен быть от 6 символов", "error"); return; }
            await updatePassword(auth.currentUser, newPassword);
          }
          showToast("профиль обновлён");
        } catch (err) {
          showToast("не удалось обновить профиль. возможно, нужно перезайти в систему", "error");
        }
      });

      const exportBtn = overlay.querySelector("#s-export");
      if (exportBtn) exportBtn.addEventListener("click", exportDatabase);

      const importInput = overlay.querySelector("#s-import-input");
      if (importInput) importInput.addEventListener("change", async () => {
        const file = importInput.files[0];
        if (!file) return;
        const ok = await confirmDialog("импорт полностью заменит текущие данные вакансий и кандидатов. продолжить?");
        if (!ok) return;
        await importDatabase(file);
      });
    },
  });
});

function computeAnalytics() {
  const candidates = Object.values(state.candidates);
  const today = new Date().toISOString().slice(0, 10);
  const bySource = {};
  const byStage = {};
  candidates.forEach((c) => {
    bySource[c.source || "прочее"] = (bySource[c.source || "прочее"] || 0) + 1;
    const stageLabel = KANBAN_STAGES.find((s) => s.id === c.stage)?.label || c.stage || "—";
    byStage[stageLabel] = (byStage[stageLabel] || 0) + 1;
  });
  return {
    totalCandidates: candidates.length,
    activeVacancies: Object.values(state.vacancies).filter((v) => v.status === "active").length,
    hired: candidates.filter((c) => c.stage === "hired").length,
    archived: candidates.filter((c) => c.archived).length,
    interviewsToday: candidates.filter((c) => c.interviewDate === today).length,
    bySource,
    byStage,
  };
}

function renderBarChart(dataObj) {
  const entries = Object.entries(dataObj);
  const max = Math.max(1, ...entries.map(([, v]) => v));
  return entries.map(([label, value]) => `
    <div class="bar-row">
      <span class="bar-label">${escapeHtml(label)}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${(value / max) * 100}%"></div></div>
      <span class="bar-value">${value}</span>
    </div>
  `).join("") || '<div class="empty-state" style="padding:12px 0;">нет данных</div>';
}

function exportDatabase() {
  const payload = {
    exportedAt: new Date().toISOString(),
    vacancies: state.vacancies,
    candidates: state.candidates,
    users: Object.fromEntries(Object.entries(state.users).map(([uid, u]) => [uid, { name: u.name, email: u.email, role: u.role }])),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `demcrm-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  showToast("база экспортирована");
}

async function importDatabase(file) {
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data.vacancies || !data.candidates) throw new Error("некорректный формат файла");

    await update(ref(db), {
      vacancies: data.vacancies,
      candidates: data.candidates,
    });
    showToast("база импортирована");
  } catch (err) {
    showToast("не удалось импортировать файл. проверьте формат и попробуйте снова", "error");
  }
}

// применяем сохранённую тему при загрузке
const savedTheme = localStorage.getItem("demcrm-theme");
if (savedTheme) document.documentElement.dataset.theme = savedTheme;

/* ===================== ГЛОБАЛЬНЫЙ ПОИСК CTRL+K ===================== */
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openGlobalSearch();
  }
});

function openGlobalSearch() {
  openModal({
    title: "глобальный поиск",
    bodyHtml: `
      <input type="text" id="gs-input" class="field-input" placeholder="кандидаты, вакансии..." style="height:40px;border:1px solid var(--border);border-radius:8px;padding:0 12px;background:var(--bg);color:var(--text);" />
      <div id="gs-results" class="gs-results"></div>
    `,
    onMount: (overlay) => {
      const input = overlay.querySelector("#gs-input");
      const results = overlay.querySelector("#gs-results");
      input.focus();

      input.addEventListener("input", () => {
        const term = input.value.trim().toLowerCase();
        results.innerHTML = "";
        if (!term) return;

        const vacancyMatches = Object.entries(state.vacancies).filter(([, v]) => (v.title || "").toLowerCase().includes(term));
        const candidateMatches = Object.entries(state.candidates).filter(([, c]) => (c.name || "").toLowerCase().includes(term) || (c.phone || "").includes(term));

        vacancyMatches.forEach(([id, v]) => {
          const row = document.createElement("div");
          row.className = "gs-result";
          row.innerHTML = `<span class="tag tag-info">вакансия</span> ${escapeHtml(v.title)}`;
          row.addEventListener("click", () => { document.getElementById("modal-root").innerHTML = ""; openKanban(id); });
          results.appendChild(row);
        });
        candidateMatches.forEach(([id, c]) => {
          const row = document.createElement("div");
          row.className = "gs-result";
          row.innerHTML = `<span class="tag tag-success">кандидат</span> ${escapeHtml(c.name)} · ${escapeHtml(c.phone || "")}`;
          row.addEventListener("click", () => { document.getElementById("modal-root").innerHTML = ""; switchSection("candidates"); openCandidateModal(id); });
          results.appendChild(row);
        });
        if (!vacancyMatches.length && !candidateMatches.length) {
          results.innerHTML = '<div class="empty-state" style="padding:16px 0;">ничего не найдено</div>';
        }
      });
    },
  });
}

/* ===================== ХЕЛПЕРЫ ===================== */
function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (m) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[m]));
}

function formatDate(value) {
  const d = typeof value === "number" ? new Date(value) : new Date(value);
  if (isNaN(d.getTime())) return "";
  return d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit", year: "numeric" });
}

/* ===================== СТАРТ ===================== */
ensureMainAdmin();
