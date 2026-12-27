(() => {
  "use strict";

  const CONFIG_KEY = "binyahya-sync-config";
  const SESSION_KEY = "binyahya-sync-session";
  let config = read(CONFIG_KEY);
  let session = read(SESSION_KEY);
  let database = null;
  let syncing = null;
  let syncTimer = 0;

  function read(key) {
    try {
      return JSON.parse(localStorage.getItem(key));
    } catch (error) {
      console.error(`تعذر قراءة ${key}`, error);
      return null;
    }
  }

  for (const collection of ["items", "moves", "custody", "audit"]) {
    const keyOf = record => collection === "items"
      ? record._syncCode || String(record.code || "")
      : record.syncId;
    const localIds = new Map(current[collection].map(record => [keyOf(record), record._localId]));
    for (const record of combined[collection]) {
      const localId = localIds.get(keyOf(record));
      if (localId !== undefined) record.id = localId;
      else delete record.id;
      delete record._localId;
    }
  }

  function saveSession(value) {
    session = value;
    if (value) localStorage.setItem(SESSION_KEY, JSON.stringify(value));
    else localStorage.removeItem(SESSION_KEY);
  }

  function baseUrl() {
    if (!config?.url || !config?.key) throw Error("أدخل إعدادات Supabase واحفظها أولًا");
    return config.url.replace(/\/+$/, "");
  }

  async function parseResponse(response) {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  async function authRequest(path, body, accessToken = null) {
    const response = await fetch(`${baseUrl()}/auth/v1/${path}`, {
      method: "POST",
      headers: {
        apikey: config.key,
        "Content-Type": "application/json",
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {})
      },
      body: JSON.stringify(body)
    });
    const data = await parseResponse(response);
    if (!response.ok) throw Error(data?.msg || data?.message || data?.error_description || data?.error || "فشل تسجيل الدخول");
    return data;
  }

  async function api(path, body, canRefresh = true) {
    const response = await fetch(`${baseUrl()}/rest/v1/${path}`, {
      method: "POST",
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${session?.access_token || config.key}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(body)
    });
    if (response.status === 401 && canRefresh && session?.refresh_token) {
      const refreshed = await authRequest("token?grant_type=refresh_token", { refresh_token: session.refresh_token });
      saveSession(refreshed);
      return api(path, body, false);
    }
    const data = await parseResponse(response);
    if (!response.ok) throw Error(data?.message || data?.msg || data?.hint || data?.details || "تعذرت مزامنة قاعدة البيانات");
    return data;
  }

  function storeRequest(store, method, value) {
    return new Promise((resolve, reject) => {
      const request = store[method](value);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || Error("فشل تحديث التخزين المحلي"));
    });
  }

  function getAll(store) {
    return new Promise((resolve, reject) => {
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || Error("تعذر قراءة قاعدة البيانات المحلية"));
    });
  }

  function savedBase() {
    return new Promise((resolve, reject) => {
      const request = database.transaction("syncMeta").objectStore("syncMeta").get("base");
      request.onsuccess = () => resolve(request.result?.qty || {});
      request.onerror = () => reject(request.error || Error("تعذر قراءة نقطة المزامنة"));
    });
  }

  async function snapshot() {
    const names = ["items", "moves", "custody", "audit"];
    const rows = await Promise.all(names.map(name =>
      getAll(database.transaction(name).objectStore(name))
    ));
    const result = Object.fromEntries(names.map((name, index) => [name, rows[index].map(row => {
      const copy = { ...row };
      copy._localId = row.id;
      delete copy.id;
      if (name === "items") {
        copy._syncCode = String(copy.code || `${localStorage.getItem("binyahya-device-id")}:${row.id}`);
        copy.syncUpdatedAt ||= new Date(0).toISOString();
      } else {
        copy.syncId ||= `${localStorage.getItem("binyahya-device-id")}:${name}:${row.id}`;
      }
      if (name === "moves") delete copy.itemId;
      return copy;
    })]));
    return result;
  }

  async function replaceLocal(data, submitted, sentDeletes) {
    const current = await snapshot();
    const currentDeletes = await getAll(database.transaction("syncDeletes").objectStore("syncDeletes"));
    const combined = {
      ...data,
      items: [...(data.items || [])],
      moves: [...(data.moves || [])],
      custody: [...(data.custody || [])],
      audit: [...(data.audit || [])]
    };
    const changedAfterSnapshot = (record, previous) =>
      !previous || String(record.syncUpdatedAt || "") > String(previous.syncUpdatedAt || "");

    for (const localItem of current.items) {
      const code = localItem._syncCode || String(localItem.code || "");
      const previous = submitted.items.find(item => (item._syncCode || String(item.code || "")) === code);
      if (!changedAfterSnapshot(localItem, previous)) continue;
      const index = combined.items.findIndex(item =>
        (item._syncCode || String(item.code || "")) === code
      );
      if (index < 0) {
        combined.items.push(localItem);
      } else {
        const remoteItem = combined.items[index];
        const delta = previous ? Number(localItem.qty || 0) - Number(previous.qty || 0) : 0;
        combined.items[index] = {
          ...(String(localItem.syncUpdatedAt || "") > String(remoteItem.syncUpdatedAt || "") ? localItem : remoteItem),
          qty: Number(remoteItem.qty || 0) + delta
        };
      }
    }

    for (const code of currentDeletes.map(row => row.code)) {
      combined.items = combined.items.filter(item =>
        (item._syncCode || String(item.code || "")) !== code
      );
    }

    for (const collection of ["moves", "custody", "audit"]) {
      for (const localRecord of current[collection]) {
        const previous = submitted[collection].find(item => item.syncId === localRecord.syncId);
        if (!changedAfterSnapshot(localRecord, previous)) continue;
        const index = combined[collection].findIndex(item => item.syncId === localRecord.syncId);
        if (index < 0) combined[collection].push(localRecord);
        else combined[collection][index] = localRecord;
      }
    }

    for (const collection of ["items", "moves", "custody", "audit"]) {
      const keyOf = record => collection === "items"
        ? record._syncCode || String(record.code || "")
        : record.syncId;
      const localIds = new Map(current[collection].map(record => [keyOf(record), record._localId]));
      for (const record of combined[collection]) {
        const localId = record._localId ?? localIds.get(keyOf(record));
        if (localId !== undefined) record.id = localId;
        else delete record.id;
        delete record._localId;
      }
    }

    const names = ["items", "moves", "custody", "audit"];
    await new Promise((resolve, reject) => {
      const transaction = database.transaction(names, "readwrite");
      for (const name of names) {
        const store = transaction.objectStore(name);
        store.clear();
        for (const original of combined[name] || []) {
          const record = { ...original };
          if (name === "moves") delete record.itemId;
          store.add(record);
        }
      }
      transaction.oncomplete = resolve;
      transaction.onerror = transaction.onabort = () =>
        reject(transaction.error || Error("تعذر تحديث البيانات المحلية بعد المزامنة"));
    });
    const qty = Object.fromEntries((data.items || []).map(item => [
      item._syncCode || String(item.code || ""),
      Number(item.qty || 0)
    ]));
    await storeRequest(database.transaction("syncMeta", "readwrite").objectStore("syncMeta"), "put", {
      id: "base",
      qty,
      syncedAt: new Date().toISOString()
    });
    await new Promise((resolve, reject) => {
      const transaction = database.transaction("syncDeletes", "readwrite");
      const store = transaction.objectStore("syncDeletes");
      for (const row of currentDeletes) {
        if (!sentDeletes.includes(row.code)) continue;
        store.delete(row.code);
      }
      transaction.oncomplete = resolve;
      transaction.onerror = transaction.onabort = () =>
        reject(transaction.error || Error("تعذر مسح قائمة الحذف المتزامنة"));
    });
  }

  async function performSync() {
    if (!navigator.onLine) return false;
    if (!session?.access_token || !config?.url || !config?.key) return false;
    if (!database) throw Error("قاعدة البيانات المحلية لم تفتح بعد");

    const [data, baseQty] = await Promise.all([
      snapshot(),
      savedBase()
    ]);
    const existingDeletes = await getAll(database.transaction("syncDeletes").objectStore("syncDeletes"));
    const deleteCodes = new Set(existingDeletes.map(row => row.code));
    const localCodes = new Set(data.items.map(item => item._syncCode || String(item.code || "")));
    for (const code of Object.keys(baseQty)) {
      if (!localCodes.has(code) && !deleteCodes.has(code)) {
        await storeRequest(
          database.transaction("syncDeletes", "readwrite").objectStore("syncDeletes"),
          "put",
          { code, deletedAt: new Date().toISOString() }
        );
      }
    }
    const deletes = await getAll(database.transaction("syncDeletes").objectStore("syncDeletes"));
    const syncData = Object.fromEntries(Object.entries(data).map(([name, records]) =>
      [name, records.map(record => {
        const copy = { ...record };
        delete copy._localId;
        return copy;
      })]
    ));
    const merged = await api("rpc/merge_warehouse_data", {
      p_data: syncData,
      p_base_qty: baseQty,
      p_deleted_codes: deletes.map(row => row.code)
    });
    if (!merged || !Array.isArray(merged.items)) throw Error("استجابة المزامنة غير مكتملة");
    await replaceLocal(merged, data, deletes.map(row => row.code));
    const meta = database.transaction("syncMeta", "readwrite").objectStore("syncMeta");
    await storeRequest(meta, "put", { id: "status", syncedAt: new Date().toISOString() });
    const message = `تمت المزامنة ✓ ${new Date().toLocaleTimeString("ar-YE")}`;
    const status = document.getElementById("dbstat");
    if (status) status.textContent = `محلي + سحابي — ${message}`;
    const syncMessage = document.getElementById("syncMsg");
    if (syncMessage) syncMessage.textContent = message;
    window.dispatchEvent(new Event("warehouse-sync-complete"));
    return true;
  }

  window.saveSyncConfig = function () {
    try {
      const parsed = new URL(document.getElementById("syncUrl").value.trim());
      if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(parsed.hostname)) {
        throw Error("يجب أن يستخدم رابط Supabase اتصال HTTPS");
      }
      const next = { url: parsed.origin, key: document.getElementById("syncKey").value.trim() };
      if (!next.key) throw Error("أدخل مفتاح anon / publishable");
      if (config && (config.url !== next.url || config.key !== next.key)) saveSession(null);
      config = next;
      localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
      localStorage.setItem("binyahya-sync-url", config.url);
      document.getElementById("syncMsg").textContent = "تم حفظ إعدادات المزامنة على هذا الجهاز ✓";
      return true;
    } catch (error) {
      document.getElementById("syncMsg").textContent = error.message;
      return false;
    }
  };

  window.connectSync = async function () {
    try {
      if (!config && !window.saveSyncConfig()) return;
      const result = await authRequest("token?grant_type=password", {
        email: document.getElementById("syncEmail").value.trim(),
        password: document.getElementById("syncPassword").value
      });
      saveSession(result);
      document.getElementById("syncPassword").value = "";
      document.getElementById("syncMsg").textContent = "تم الاتصال بحساب المزامنة ✓";
      await window.syncNow();
    } catch (error) {
      document.getElementById("syncMsg").textContent = `تعذر الاتصال: ${error.message}`;
    }
  };

  window.fillSyncSettings = function () {
    setTimeout(() => {
      const urlField = document.getElementById("syncUrl");
      const keyField = document.getElementById("syncKey");
      if (urlField && config) urlField.value = config.url;
      if (keyField && config) keyField.value = config.key;
      const emailField = document.getElementById("syncEmail");
      if (emailField && session?.user?.email) emailField.value = session.user.email;
    }, 0);
  };

  window.disconnectSync = async function () {
    try {
      if (session?.access_token) await authRequest("logout", {}, session.access_token);
      saveSession(null);
      const message = document.getElementById("syncMsg");
      if (message) message.textContent = "تم فصل حساب المزامنة؛ سيستمر التطبيق محليًا.";
    } catch (error) {
      saveSession(null);
      const message = document.getElementById("syncMsg");
      if (message) message.textContent = `فُصل الحساب محليًا؛ تعذر إنهاء الجلسة على الخادم: ${error.message}`;
    }
  };

  window.syncNow = function () {
    if (syncing) return syncing;
    syncing = performSync().catch(error => {
      const message = document.getElementById("syncMsg");
      if (message) message.textContent = `تعذر المزامنة؛ بيانات هذا الجوال محفوظة: ${error.message}`;
      const status = document.getElementById("dbstat");
      if (status) status.textContent = `حفظ محلي — تعذرت المزامنة: ${error.message}`;
      throw error;
    }).finally(() => { syncing = null; });
    return syncing;
  };

  window.scheduleCloudSync = function () {
    if (!navigator.onLine || !session?.access_token) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      window.syncNow().catch(error => {
        const message = document.getElementById("syncMsg");
        if (message) message.textContent = `ستُعاد المحاولة عند توفر الاتصال: ${error.message}`;
        const status = document.getElementById("dbstat");
        if (status) status.textContent = `حفظ محلي — ستُعاد المزامنة: ${error.message}`;
      });
    }, 2500);
  };

  window.initLocalSync = function (db) {
    database = db;
    if (config) window.fillSyncSettings();
  };

  window.addEventListener("online", () => window.syncNow().catch(error => {
    const message = document.getElementById("syncMsg");
    if (message) message.textContent = `تعذر الاتصال بالسحابة: ${error.message}`;
    const status = document.getElementById("dbstat");
    if (status) status.textContent = `حفظ محلي — تعذر الاتصال بالسحابة: ${error.message}`;
  }));
})();
