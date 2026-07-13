// firebase.js — инициализация firebase (modular sdk v9, через cdn, без npm/сборки)
//
// storage не используется: firebase требует план blaze для default bucket,
// поэтому документы кандидатов (pdf) храним как base64 прямо в realtime database.

import { initializeApp, deleteApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
  setPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
  createUserWithEmailAndPassword,
  updatePassword,
  updateProfile,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getDatabase,
  ref,
  set,
  get,
  update,
  remove,
  push,
  onValue,
  off,
  query,
  orderByChild,
  equalTo,
  serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

const firebaseConfig = {
  apiKey: "AIzaSyDDJFKk7EfQRBFeK0RMo2UAWs_8cODeAIs",
  authDomain: "demcrm-1611.firebaseapp.com",
  databaseURL: "https://demcrm-1611-default-rtdb.europe-west1.firebasedatabase.app",
  projectId: "demcrm-1611",
  storageBucket: "demcrm-1611.firebasestorage.app",
  messagingSenderId: "792895512722",
  appId: "1:792895512722:web:b0f03add3addf25bffc64b",
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

// данные главного администратора — создаётся один раз при первом запуске
const MAIN_ADMIN = {
  email: "genedemi@mail.ru",
  password: "demicheva16",
  name: "Главный администратор",
  role: "admin",
};

// проверяет, был ли уже создан главный администратор, через отдельный публично
// читаемый флаг (сканировать /users до логина нельзя — rules требуют auth != null).
async function ensureMainAdmin() {
  const readyRef = ref(db, "meta/mainAdminReady");

  let alreadyReady = false;
  try {
    const snap = await get(readyRef);
    alreadyReady = snap.val() === true;
  } catch (err) {
    console.warn("ensureMainAdmin: не удалось проверить флаг", err.message);
    return;
  }
  if (alreadyReady) return;

  try {
    const cred = await createUserWithEmailAndPassword(auth, MAIN_ADMIN.email, MAIN_ADMIN.password);
    await updateProfile(cred.user, { displayName: MAIN_ADMIN.name });
    await set(ref(db, `users/${cred.user.uid}`), {
      name: MAIN_ADMIN.name,
      email: MAIN_ADMIN.email,
      role: MAIN_ADMIN.role,
      isMainAdmin: true,
      createdAt: serverTimestamp(),
    });
    await set(readyRef, true);
  } catch (err) {
    if (err.code === "auth/email-already-in-use") {
      // аккаунт в authentication уже есть, просто флаг не был выставлен — чиним его
      try { await set(readyRef, true); } catch (_) {}
    } else {
      console.warn("ensureMainAdmin:", err.message);
    }
  }
}

// создаёт нового пользователя через ВРЕМЕННЫЙ второй экземпляр firebase app.
// без этого createUserWithEmailAndPassword на основном auth моментально
// переключил бы текущую сессию администратора на нового юзера — стандартная
// проблема client-only sdk без cloud functions (которые требуют план blaze).
async function createUserAsAdmin({ email, password, name, role }) {
  const secondaryApp = initializeApp(firebaseConfig, `secondary-${Date.now()}`);
  const secondaryAuth = getAuth(secondaryApp);
  try {
    const cred = await createUserWithEmailAndPassword(secondaryAuth, email, password);
    await updateProfile(cred.user, { displayName: name });
    await set(ref(db, `users/${cred.user.uid}`), {
      name,
      email,
      role,
      isMainAdmin: false,
      createdAt: serverTimestamp(),
    });
    await signOut(secondaryAuth);
    return cred.user.uid;
  } finally {
    await deleteApp(secondaryApp);
  }
}

export {
  app,
  auth,
  db,
  // auth
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
  setPersistence,
  browserLocalPersistence,
  browserSessionPersistence,
  createUserWithEmailAndPassword,
  updatePassword,
  updateProfile,
  // database
  ref,
  set,
  get,
  update,
  remove,
  push,
  onValue,
  off,
  query,
  orderByChild,
  equalTo,
  serverTimestamp,
  // helpers
  ensureMainAdmin,
  createUserAsAdmin,
  MAIN_ADMIN,
};

