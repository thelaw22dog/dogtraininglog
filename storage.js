(() => {
  const databaseName = "dog-relationship-tracker";
  const databaseVersion = 2;
  const serverMode = window.location.port === "8765";
  const accountSessionKey = "dog-relationship-tracker-account";
  const passwordHashIterations = 310000;
  const defaultInteractionContexts = [
    "other dog", "person", "child", "stranger", "cat", "other"
  ];
  const defaultTrainingActivities = [
    "Sit",
    "Stay",
    "Recall / come when called",
    "Loose-leash walking",
    "Leave it",
    "Drop it",
    "Wait",
    "Place / mat",
    "Door manners",
    "Calm around the other dog",
    "Crate practice",
    "Handling / grooming"
  ];
  let databasePromise;

  function normalizeInteractionContexts(contexts) {
    if (!Array.isArray(contexts) || contexts.length < 1 || contexts.length > 30) {
      throw new Error("Provide between 1 and 30 interaction choices.");
    }
    const seen = new Set();
    return contexts.map((context) => {
      if (typeof context !== "string" || !context.trim() || context.trim().length > 40) {
        throw new Error("Each interaction choice must contain 1 to 40 characters.");
      }
      const normalized = context.trim();
      const key = normalized.toLocaleLowerCase();
      if (seen.has(key)) throw new Error("Interaction choices must be unique.");
      seen.add(key);
      return normalized;
    });
  }

  function interactionContextsFromSettings(settings, accountId) {
    const setting = settings.find((item) =>
      item.accountId === accountId && item.nameKey === "interaction_contexts"
    );
    if (!setting) return [...defaultInteractionContexts];
    let contexts;
    try {
      contexts = JSON.parse(setting.value);
    } catch (error) {
      throw new Error(`Saved interaction choices are invalid: ${error.message}`);
    }
    return normalizeInteractionContexts(contexts);
  }

  function normalizeTrainingActivities(activities) {
    if (!Array.isArray(activities) || activities.length > 30) {
      throw new Error("Provide no more than 30 training activities.");
    }
    const seen = new Set();
    return activities.map((activity) => {
      if (typeof activity !== "string" || !activity.trim() ||
          activity.trim().length > 80) {
        throw new Error("Each training activity must contain 1 to 80 characters.");
      }
      const normalized = activity.trim();
      const key = normalized.toLocaleLowerCase();
      if (key === "other") throw new Error("“Other” is reserved for custom activities.");
      if (seen.has(key)) throw new Error("Training activities must be unique.");
      seen.add(key);
      return normalized;
    });
  }

  function trainingActivitiesFromSettings(settings, accountId) {
    const setting = settings.find((item) =>
      item.accountId === accountId && item.nameKey === "training_activities"
    );
    if (!setting) return [...defaultTrainingActivities];
    let activities;
    try {
      activities = JSON.parse(setting.value);
    } catch (error) {
      throw new Error(`Saved training activities are invalid: ${error.message}`);
    }
    return normalizeTrainingActivities(activities);
  }

  function validateDogRecords(dogs) {
    if (!Array.isArray(dogs)) {
      throw new Error("Dog settings must be a list.");
    }
    const seenIds = new Set();
    const normalized = dogs.map((dog) => {
      if (!dog || typeof dog !== "object" || typeof dog.id !== "string" ||
          !/^[A-Za-z0-9_-]{1,80}$/.test(dog.id) || seenIds.has(dog.id) ||
          typeof dog.name !== "string" || !dog.name.trim() ||
          dog.name.trim().length > 40 || typeof dog.active !== "boolean") {
        throw new Error("Each dog needs a unique ID, a name of 1 to 40 characters, and an active status.");
      }
      seenIds.add(dog.id);
      return { id: dog.id, name: dog.name.trim(), active: dog.active };
    });
    const activeIds = new Set(normalized.filter((dog) => dog.active).map((dog) => dog.id));
    if (activeIds.size < 1 || activeIds.size > 4 ||
        !activeIds.has("A") || !seenIds.has("B")) {
      throw new Error("Keep Dog A active and retain Dog B in saved history, with no more than four active dogs.");
    }
    return normalized;
  }

  function legacyDogRecords(names) {
    return [
      { id: "A", name: names.dog_a_name || "Dog A", active: true },
      { id: "B", name: names.dog_b_name || "Dog B", active: true }
    ];
  }

  function dogRecordsFromSettings(settings, accountId) {
    const accountSettings = settings.filter((setting) => setting.accountId === accountId);
    const values = Object.fromEntries(accountSettings.map((setting) => [
      setting.nameKey, setting.value
    ]));
    if (typeof values.dogs !== "string") return legacyDogRecords(values);
    let dogs;
    try {
      dogs = JSON.parse(values.dogs);
    } catch (error) {
      throw new Error(`Saved dog settings are invalid: ${error.message}`);
    }
    return validateDogRecords(dogs);
  }

  function dogNames(dogs) {
    return Object.fromEntries(dogs.map((dog) => [dog.id, dog.name]));
  }

  function openDatabase() {
    if (!databasePromise) {
      databasePromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName, databaseVersion);
        request.onupgradeneeded = () => {
          const database = request.result;
          if (!database.objectStoreNames.contains("events")) {
            database.createObjectStore("events", { keyPath: "id" });
          }
          if (!database.objectStoreNames.contains("training")) {
            database.createObjectStore("training", { keyPath: "id" });
          }
          if (!database.objectStoreNames.contains("settings")) {
            database.createObjectStore("settings", { keyPath: "key" });
          }
          if (!database.objectStoreNames.contains("accounts")) {
            database.createObjectStore("accounts", { keyPath: "id" });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error("Unable to open local data storage."));
      });
    }
    return databasePromise;
  }

  async function requestJSON(url, options) {
    let response;
    try {
      response = await fetch(url, {
        ...(options || {}),
        credentials: "same-origin"
      });
    } catch (error) {
      if (error instanceof TypeError) {
        throw new Error(
          "Couldn't reach the app server. Make sure `python server.py` is still running, then reopen the app at the address printed in the terminal."
        );
      }
      throw error;
    }
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || `Request failed (${response.status}).`);
    return payload;
  }

  async function readStores(names) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(names, "readonly");
      const requests = names.map((name) =>
        transaction.objectStore(name).getAll()
      );
      transaction.oncomplete = () => {
        resolve(Object.fromEntries(names.map((name, index) => [name, requests[index].result])));
      };
      transaction.onerror = () => reject(transaction.error || new Error("Unable to read local data."));
      transaction.onabort = () => reject(transaction.error || new Error("Reading local data was cancelled."));
    });
  }

  async function writeStores(names, action) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(names, "readwrite");
      action(transaction);
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error || new Error("Unable to save local data."));
      transaction.onabort = () => reject(transaction.error || new Error("Saving local data was cancelled."));
    });
  }

  async function deleteOwnedRecord(storeName, id, accountId) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction([storeName], "readwrite");
      const store = transaction.objectStore(storeName);
      const request = store.get(id);
      let found = false;
      request.onsuccess = () => {
        if (request.result && request.result.accountId === accountId) {
          found = true;
          store.delete(id);
        }
      };
      transaction.oncomplete = () => {
        if (found) resolve({ deleted: id });
        else reject(new Error("That entry was not found in this account."));
      };
      transaction.onerror = () => reject(
        transaction.error || new Error("Unable to remove this entry.")
      );
      transaction.onabort = () => reject(
        transaction.error || new Error("Removing this entry was cancelled.")
      );
    });
  }

  function normalizeUsername(username) {
    if (typeof username !== "string") {
      throw new Error("Enter a username.");
    }
    const normalized = username.trim().toLowerCase();
    if (!/^[a-z0-9_.-]{3,32}$/.test(normalized)) {
      throw new Error("Use 3 to 32 letters, numbers, dots, underscores, or hyphens.");
    }
    return normalized;
  }

  function validatePassword(password) {
    if (typeof password !== "string" ||
        Array.from(password).length < 8 || Array.from(password).length > 128) {
      throw new Error("Use a password of 8 to 128 characters.");
    }
  }

  function bytesToHex(bytes) {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function hexToBytes(value) {
    return new Uint8Array(value.match(/.{2}/g).map((byte) => parseInt(byte, 16)));
  }

  async function derivePasswordHash(password, salt, iterations = passwordHashIterations) {
    if (!window.crypto || !window.crypto.subtle) {
      throw new Error("Secure local account storage requires HTTPS or localhost.");
    }
    const key = await window.crypto.subtle.importKey(
      "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]
    );
    const derived = await window.crypto.subtle.deriveBits({
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256"
    }, key, 256);
    return bytesToHex(new Uint8Array(derived));
  }

  async function getCurrentAccount() {
    if (serverMode) {
      const result = await requestJSON("/api/auth/session");
      return result.user;
    }
    const accountId = sessionStorage.getItem(accountSessionKey);
    if (!accountId) return null;
    const { accounts } = await readStores(["accounts"]);
    const account = accounts.find((item) => item.id === accountId);
    if (!account) {
      sessionStorage.removeItem(accountSessionKey);
      return null;
    }
    return { id: account.id, username: account.username };
  }

  async function requireLogin() {
    const account = await getCurrentAccount();
    if (!account) {
      window.location.replace("./login.html");
      return null;
    }
    document.querySelectorAll("[data-account-name]").forEach((element) => {
      element.textContent = `Signed in: ${account.username}`;
    });
    document.querySelectorAll("[data-admin-link]").forEach((element) => {
      element.hidden = !account.is_admin;
    });
    return account;
  }

  async function requireLocalAccount() {
    const account = await getCurrentAccount();
    if (!account) throw new Error("Sign in to access this account.");
    return account;
  }

  async function registerLocalAccount(account) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(
        ["accounts", "events", "training", "settings"], "readwrite"
      );
      const accountsStore = transaction.objectStore("accounts");
      const eventsStore = transaction.objectStore("events");
      const trainingStore = transaction.objectStore("training");
      const settingsStore = transaction.objectStore("settings");
      const usernameRequest = accountsStore.get(account.id);
      const countRequest = accountsStore.count();
      const eventsRequest = eventsStore.getAll();
      const trainingRequest = trainingStore.getAll();
      const settingsRequest = settingsStore.getAll();
      const requests = [
        usernameRequest, countRequest, eventsRequest, trainingRequest, settingsRequest
      ];
      let completedRequests = 0;
      let finalized = false;
      let duplicateUsername = false;

      const onRequestSuccess = () => {
        completedRequests += 1;
        if (completedRequests !== requests.length || finalized) return;
        finalized = true;
        if (usernameRequest.result) {
          duplicateUsername = true;
          transaction.abort();
          return;
        }

        accountsStore.add(account);
        if (countRequest.result === 0) {
          eventsRequest.result.forEach((event) => {
            if (!event.accountId) eventsStore.put({ ...event, accountId: account.id });
          });
          trainingRequest.result.forEach((session) => {
            if (!session.accountId) {
              trainingStore.put({ ...session, accountId: account.id });
            }
          });
          const legacySettings = Object.fromEntries(
            settingsRequest.result
              .filter((setting) => !setting.accountId)
              .map((setting) => [setting.key, setting.value])
          );
          const dogs = legacyDogRecords(legacySettings);
          settingsStore.put({
            key: `${account.id}:dogs`,
            accountId: account.id,
            nameKey: "dogs",
            value: JSON.stringify(dogs)
          });
          settingsStore.put({
            key: `${account.id}:dog_a_name`,
            accountId: account.id,
            nameKey: "dog_a_name",
            value: legacySettings.dog_a_name || "Dog A"
          });
          settingsStore.put({
            key: `${account.id}:dog_b_name`,
            accountId: account.id,
            nameKey: "dog_b_name",
            value: legacySettings.dog_b_name || "Dog B"
          });
        } else {
          const dogs = legacyDogRecords({});
          settingsStore.put({
            key: `${account.id}:dogs`,
            accountId: account.id,
            nameKey: "dogs",
            value: JSON.stringify(dogs)
          });
          settingsStore.put({
            key: `${account.id}:dog_a_name`,
            accountId: account.id,
            nameKey: "dog_a_name",
            value: "Dog A"
          });
          settingsStore.put({
            key: `${account.id}:dog_b_name`,
            accountId: account.id,
            nameKey: "dog_b_name",
            value: "Dog B"
          });
        }
      };

      requests.forEach((request) => {
        request.onsuccess = onRequestSuccess;
        request.onerror = () => {
          transaction.abort();
        };
      });
      transaction.oncomplete = resolve;
      transaction.onerror = () => {
        reject(duplicateUsername
          ? new Error("That username is already registered.")
          : transaction.error || new Error("Unable to create the local account."));
      };
      transaction.onabort = () => {
        reject(duplicateUsername
          ? new Error("That username is already registered.")
          : transaction.error || new Error("Creating the local account was cancelled."));
      };
    });
  }

  async function registerAccount(username, password) {
    const normalizedUsername = normalizeUsername(username);
    validatePassword(password);
    if (serverMode) {
      const result = await requestJSON("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: normalizedUsername, password })
      });
      return result.user;
    }

    const salt = window.crypto.getRandomValues(new Uint8Array(16));
    const account = {
      id: normalizedUsername,
      username: normalizedUsername,
      salt: bytesToHex(salt),
      passwordHash: await derivePasswordHash(password, salt),
      iterations: passwordHashIterations
    };
    await registerLocalAccount(account);
    sessionStorage.setItem(accountSessionKey, account.id);
    return { id: account.id, username: account.username };
  }

  async function loginAccount(username, password) {
    const normalizedUsername = normalizeUsername(username);
    validatePassword(password);
    if (serverMode) {
      const result = await requestJSON("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: normalizedUsername, password })
      });
      return result.user;
    }

    const { accounts } = await readStores(["accounts"]);
    const account = accounts.find((item) => item.id === normalizedUsername);
    if (!account) throw new Error("Username or password is incorrect.");
    if (!Number.isInteger(account.iterations) || account.iterations < 100000 ||
        account.iterations > 1000000) {
      throw new Error("This local account has invalid password settings.");
    }
    const hash = await derivePasswordHash(
      password, hexToBytes(account.salt), account.iterations
    );
    let difference = hash.length ^ account.passwordHash.length;
    for (let index = 0; index < Math.min(hash.length, account.passwordHash.length); index += 1) {
      difference |= hash.charCodeAt(index) ^ account.passwordHash.charCodeAt(index);
    }
    if (difference !== 0) throw new Error("Username or password is incorrect.");
    sessionStorage.setItem(accountSessionKey, account.id);
    return { id: account.id, username: account.username };
  }

  async function logoutAccount() {
    if (serverMode) {
      await requestJSON("/api/auth/logout", { method: "POST" });
    } else {
      sessionStorage.removeItem(accountSessionKey);
    }
  }

  async function getManagedAccounts() {
    if (!serverMode) {
      throw new Error("Account administration is only available on the local server.");
    }
    const result = await requestJSON("/api/admin/users");
    return result.users;
  }

  async function disableAccount(accountId) {
    if (!serverMode) {
      throw new Error("Account administration is only available on the local server.");
    }
    return requestJSON(`/api/admin/users/${encodeURIComponent(accountId)}`, {
      method: "DELETE"
    });
  }

  async function enableAccount(accountId) {
    if (!serverMode) {
      throw new Error("Account administration is only available on the local server.");
    }
    return requestJSON(
      `/api/admin/users/${encodeURIComponent(accountId)}/enable`,
      { method: "POST" }
    );
  }

  async function getState() {
    if (serverMode) return requestJSON("/api/state");
    const account = await requireLocalAccount();
    const stores = await readStores(["events", "settings"]);
    const dogs = dogRecordsFromSettings(stores.settings, account.id);
    return {
      events: stores.events.filter((event) => event.accountId === account.id)
        .map((event) => ({
          ...event,
          other_dog: event.other_dog ||
            (event.interaction_context ? "" : event.dog === "A" ? "B" : "A")
        })),
      names: dogNames(dogs),
      dogs,
      interaction_contexts: interactionContextsFromSettings(stores.settings, account.id),
      training_activities: trainingActivitiesFromSettings(stores.settings, account.id)
    };
  }

  async function getTrainingState() {
    if (serverMode) return requestJSON("/api/training");
    const account = await requireLocalAccount();
    const stores = await readStores(["training", "settings"]);
    const dogs = dogRecordsFromSettings(stores.settings, account.id);
    return {
      sessions: stores.training.filter((session) => session.accountId === account.id),
      names: dogNames(dogs),
      dogs,
      training_activities: trainingActivitiesFromSettings(stores.settings, account.id)
    };
  }

  async function saveDogs(dogs) {
    const nextDogs = validateDogRecords(dogs);
    if (serverMode) {
      return requestJSON("/api/names", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dogs: nextDogs })
      });
    }
    const account = await requireLocalAccount();
    await writeStores(["settings"], (transaction) => {
      const store = transaction.objectStore("settings");
      store.put({
        key: `${account.id}:dogs`,
        accountId: account.id,
        nameKey: "dogs",
        value: JSON.stringify(nextDogs)
      });
      nextDogs.filter((dog) => dog.id === "A" || dog.id === "B")
        .forEach((dog) => store.put({
          key: `${account.id}:dog_${dog.id.toLowerCase()}_name`,
          accountId: account.id,
          nameKey: `dog_${dog.id.toLowerCase()}_name`,
          value: dog.name
        }));
    });
    return { names: dogNames(nextDogs), dogs: nextDogs };
  }

  async function saveInteractionContexts(contexts) {
    const nextContexts = normalizeInteractionContexts(contexts);
    if (serverMode) {
      return requestJSON("/api/interaction-contexts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ interaction_contexts: nextContexts })
      });
    }
    const account = await requireLocalAccount();
    await writeStores(["settings"], (transaction) => {
      transaction.objectStore("settings").put({
        key: `${account.id}:interaction_contexts`,
        accountId: account.id,
        nameKey: "interaction_contexts",
        value: JSON.stringify(nextContexts)
      });
    });
    return { interaction_contexts: nextContexts };
  }

  async function saveTrainingActivities(activities) {
    const nextActivities = normalizeTrainingActivities(activities);
    if (serverMode) {
      return requestJSON("/api/training-activities", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ training_activities: nextActivities })
      });
    }
    const account = await requireLocalAccount();
    await writeStores(["settings"], (transaction) => {
      transaction.objectStore("settings").put({
        key: `${account.id}:training_activities`,
        accountId: account.id,
        nameKey: "training_activities",
        value: JSON.stringify(nextActivities)
      });
    });
    return { training_activities: nextActivities };
  }

  async function saveNames(names) {
    const current = await getState();
    const dogs = current.dogs.map((dog) => ({
      ...dog,
      name: names[dog.id] || dog.name
    }));
    return saveDogs(dogs);
  }

  function createId(prefix) {
    const values = new Uint32Array(2);
    crypto.getRandomValues(values);
    return `${prefix}-${Date.now()}-${values[0]}-${values[1]}`;
  }

  async function createEvent(event) {
    const comments = event.comments === undefined ? "" : event.comments;
    if (typeof comments !== "string" || comments.length > 1000) {
      throw new Error("Comments must be 1000 characters or fewer.");
    }
    const savedEvent = { ...event, comments };
    if (serverMode) {
      return requestJSON("/api/events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(savedEvent)
      });
    }
    const account = await requireLocalAccount();
    const saved = {
      ...savedEvent,
      accountId: account.id,
      id: createId("event"),
      timestamp: new Date().toISOString()
    };
    await writeStores(["events"], (transaction) => {
      transaction.objectStore("events").put(saved);
    });
    return saved;
  }

  async function deleteEvent(id) {
    if (serverMode) {
      return requestJSON(`/api/events/${encodeURIComponent(id)}`, { method: "DELETE" });
    }
    const account = await requireLocalAccount();
    return deleteOwnedRecord("events", id, account.id);
  }

  async function createTraining(session) {
    if (serverMode) {
      return requestJSON("/api/training", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(session)
      });
    }
    const account = await requireLocalAccount();
    const saved = {
      ...session,
      accountId: account.id,
      id: createId("training"),
      timestamp: new Date().toISOString()
    };
    await writeStores(["training"], (transaction) => {
      transaction.objectStore("training").put(saved);
    });
    return saved;
  }

  async function deleteTraining(id) {
    if (serverMode) {
      return requestJSON(`/api/training/${encodeURIComponent(id)}`, { method: "DELETE" });
    }
    const account = await requireLocalAccount();
    return deleteOwnedRecord("training", id, account.id);
  }

  function localDateKey(date) {
    return [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0")
    ].join("-");
  }

  function reportRange(date) {
    const [year, month, day] = date.split("-").map(Number);
    const start = new Date(year, month - 1, day);
    if (localDateKey(start) !== date) throw new Error("Choose a valid date.");
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    return { date, start: start.toISOString(), end: end.toISOString() };
  }

  function formatTimestamp(timestamp) {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short"
    }).format(new Date(timestamp));
  }

  async function reportBlob(url) {
    const response = await fetch(url);
    if (!response.ok) {
      let message = `Request failed (${response.status}).`;
      try {
        const payload = await response.json();
        if (payload.error) message = payload.error;
      } catch {
        throw new Error(message);
      }
      throw new Error(message);
    }
    return response.blob();
  }

  async function getRelationshipReport(date) {
    const range = reportRange(date);
    if (serverMode) {
      return reportBlob(`/api/export?${new URLSearchParams(range)}`);
    }
    const state = await getState();
    const events = state.events.filter((event) =>
      localDateKey(new Date(event.timestamp)) === date
    ).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    const friendly = events.filter((event) => event.behavior === "friendly").length;
    const lines = [
      `Dog Relationship Report — ${date}`,
      "=".repeat(46),
      `Interactions: ${events.length}`,
      `Friendly moments: ${friendly}`,
      `Aggressive moments: ${events.length - friendly}`,
      ""
    ];
    if (events.length === 0) lines.push("No interactions were logged for this date.");
    events.forEach((event, index) => {
      const description = event.interaction_context
        ? `${state.names[event.dog]} had a ${event.behavior} interaction with ${event.interaction_context}`
        : `${state.names[event.dog]} was ${event.behavior} toward ${state.names[event.other_dog]}`;
      lines.push(
        `${index + 1}. ${formatTimestamp(event.timestamp)}`,
        `   ${description}`
      );
      if (event.comments) {
        lines.push(`   Comments: ${event.comments.replace(/\r?\n/g, "\n      ")}`);
      }
      lines.push("");
    });
    return new Blob([`${lines.join("\n").trimEnd()}\n`], { type: "text/plain;charset=utf-8" });
  }

  async function getDailyTrainingReport(date) {
    const range = reportRange(date);
    if (serverMode) {
      return reportBlob(`/api/training/daily-report?${new URLSearchParams(range)}`);
    }
    const state = await getTrainingState();
    const sessions = state.sessions.filter((session) =>
      localDateKey(new Date(session.timestamp)) === date
    ).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
    return makeTrainingReport(sessions, state.names, date);
  }

  const successLabels = {
    great: "Great",
    good: "Good",
    practicing: "Practicing",
    difficult: "Needs more practice"
  };

  function trainingDogNames(dog, names) {
    if (dog === "both") return `${names.A} and ${names.B}`;
    return dog.split("|").map((id) => names[id] || id).join(" and ");
  }

  function makeTrainingReport(sessions, names, date) {
    const totalMinutes = sessions.reduce(
      (total, session) => total + session.duration_minutes, 0
    );
    const starsEarned = Math.min(sessions.length, 5);
    const lines = [
      `Daily Dog Training Report — ${date}`,
      "=".repeat(48),
      `Sessions: ${sessions.length}`,
      `Daily training stars: ${starsEarned}/5 (${starsEarned * 20}%)`,
      `Total training time: ${totalMinutes} minutes`,
      ""
    ];
    if (sessions.length === 0) lines.push("No training sessions were logged for this date.");
    sessions.forEach((session, index) => {
      lines.push(
        `Session ${index + 1}: ${formatTimestamp(session.timestamp)}`,
        `Dog(s): ${trainingDogNames(session.dog, names)}`,
        `Activity: ${session.activity}`,
        `Outcome: ${successLabels[session.success]}`,
        `Duration: ${session.duration_minutes} minutes`,
        `Notes: ${session.notes || "None"}`,
        "",
        "------------------------------",
        ""
      );
    });
    return new Blob([`${lines.join("\n").trimEnd()}\n`], { type: "text/plain;charset=utf-8" });
  }

  async function getFullTrainingLog() {
    if (serverMode) return reportBlob("/api/training/export");
    const state = await getTrainingState();
    const sessions = state.sessions.sort((a, b) =>
      Date.parse(a.timestamp) - Date.parse(b.timestamp)
    );
    const lines = [
      "Dog Training Log",
      "================",
      `Sessions: ${sessions.length}`,
      ""
    ];
    if (sessions.length === 0) lines.push("No training sessions have been logged yet.");
    sessions.forEach((session, index) => {
      lines.push(
        `Session ${index + 1}`,
        `Date and time: ${formatTimestamp(session.timestamp)}`,
        `Dog(s): ${trainingDogNames(session.dog, state.names)}`,
        `Activity: ${session.activity}`,
        `Outcome: ${successLabels[session.success]}`,
        `Duration: ${session.duration_minutes} minutes`,
        `Notes: ${session.notes || "None"}`,
        "",
        "------------------------------",
        ""
      );
    });
    return new Blob([`${lines.join("\n").trimEnd()}\n`], { type: "text/plain;charset=utf-8" });
  }

  async function getBackup() {
    if (serverMode) return reportBlob("/api/backup/export");
    const [relationshipState, trainingState] = await Promise.all([
      getState(),
      getTrainingState()
    ]);
    return new Blob([JSON.stringify({
      version: 5,
      exported_at: new Date().toISOString(),
      names: relationshipState.names,
      dogs: relationshipState.dogs,
      interaction_contexts: relationshipState.interaction_contexts,
      training_activities: trainingState.training_activities,
      events: relationshipState.events.map(({ accountId, ...event }) => event),
      training_sessions: trainingState.sessions.map(({ accountId, ...session }) => session)
    }, null, 2)], { type: "application/json;charset=utf-8" });
  }

  async function importBackup(backup) {
    if (serverMode) throw new Error("Import the backup into the installed app on that device.");
    if (!backup || ![1, 2, 3, 4, 5].includes(backup.version) || !backup.names ||
        typeof backup.names.A !== "string" || typeof backup.names.B !== "string" ||
        !backup.names.A.trim() || !backup.names.B.trim() ||
        backup.names.A.length > 40 || backup.names.B.length > 40 ||
        !Array.isArray(backup.events) || !Array.isArray(backup.training_sessions)) {
      throw new Error("This file is not a supported Dog Relationship Tracker backup.");
    }
    let importedDogs;
    try {
      importedDogs = validateDogRecords(backup.dogs || [
        { id: "A", name: backup.names.A, active: true },
        { id: "B", name: backup.names.B, active: true }
      ]);
    } catch (error) {
      throw new Error(`The backup contains invalid dog settings: ${error.message}`);
    }
    const currentState = await getState();
    const importedById = new Map(importedDogs.map((dog) => [dog.id, dog]));
    const mergedDogs = currentState.dogs.map((dog) =>
      importedById.get(dog.id) || { ...dog, active: false }
    );
    const existingIds = new Set(mergedDogs.map((dog) => dog.id));
    importedDogs.forEach((dog) => {
      if (!existingIds.has(dog.id)) mergedDogs.push(dog);
    });
    const nextDogs = validateDogRecords(mergedDogs);
    let nextInteractionContexts;
    try {
      nextInteractionContexts = backup.interaction_contexts === undefined
        ? currentState.interaction_contexts
        : normalizeInteractionContexts(backup.interaction_contexts);
    } catch (error) {
      throw new Error(`The backup contains invalid interaction choices: ${error.message}`);
    }
    let nextTrainingActivities;
    try {
      nextTrainingActivities = backup.training_activities === undefined
        ? currentState.training_activities
        : normalizeTrainingActivities(backup.training_activities);
    } catch (error) {
      throw new Error(`The backup contains invalid training activities: ${error.message}`);
    }
    const validEvents = backup.events.map((event) => {
      if (!event || typeof event !== "object") return event;
      const hasContext = typeof event.interaction_context === "string" &&
        event.interaction_context.trim();
      return {
        ...event,
        interaction_context: hasContext ? event.interaction_context : "",
        comments: event.comments === undefined ? "" : event.comments,
        other_dog: event.other_dog ||
          (hasContext ? "" : event.dog === "A" ? "B" : event.dog === "B" ? "A" : "")
      };
    }).filter((event) =>
      event && (typeof event.id === "string" ||
        (typeof event.id === "number" && Number.isFinite(event.id))) &&
      typeof event.dog === "string" && nextDogs.some((dog) => dog.id === event.dog) &&
      (event.interaction_context
        ? nextInteractionContexts.includes(event.interaction_context)
        : typeof event.other_dog === "string" &&
          nextDogs.some((dog) => dog.id === event.other_dog) &&
          event.dog !== event.other_dog) &&
      typeof event.comments === "string" && event.comments.length <= 1000 &&
      (event.behavior === "friendly" || event.behavior === "aggressive") &&
      Number.isFinite(Date.parse(event.timestamp))
    );
    const validSessions = backup.training_sessions.filter((session) =>
      session && (typeof session.id === "string" ||
        (typeof session.id === "number" && Number.isFinite(session.id))) &&
      typeof session.dog === "string" &&
      (session.dog === "both" || nextDogs.some((dog) => dog.id === session.dog)) &&
      typeof session.activity === "string" &&
      session.activity.trim().length >= 1 && session.activity.trim().length <= 80 &&
      Object.prototype.hasOwnProperty.call(successLabels, session.success) &&
      Number.isInteger(session.duration_minutes) &&
      session.duration_minutes >= 1 && session.duration_minutes <= 600 &&
      typeof session.notes === "string" && session.notes.length <= 1000 &&
      Number.isFinite(Date.parse(session.timestamp))
    );
    if (validEvents.length !== backup.events.length ||
        validSessions.length !== backup.training_sessions.length) {
      throw new Error("The backup contains invalid event or training data.");
    }

    const account = await requireLocalAccount();
    await writeStores(["events", "training", "settings"], (transaction) => {
      const eventsStore = transaction.objectStore("events");
      const trainingStore = transaction.objectStore("training");
      validEvents.forEach((event) => {
        eventsStore.put({
          id: `${account.id}:imported-event-${event.id}`,
          accountId: account.id,
          dog: event.dog,
          other_dog: event.other_dog || "",
          interaction_context: event.interaction_context || "",
          comments: event.comments,
          behavior: event.behavior,
          timestamp: event.timestamp
        });
      });
      validSessions.forEach((session) => {
        trainingStore.put({
          id: `${account.id}:imported-training-${session.id}`,
          accountId: account.id,
          dog: session.dog,
          activity: session.activity,
          success: session.success,
          duration_minutes: session.duration_minutes,
          notes: session.notes,
          timestamp: session.timestamp
        });
      });
      transaction.objectStore("settings").put({
        key: `${account.id}:dogs`,
        accountId: account.id,
        nameKey: "dogs",
        value: JSON.stringify(nextDogs)
      });
      transaction.objectStore("settings").put({
        key: `${account.id}:interaction_contexts`,
        accountId: account.id,
        nameKey: "interaction_contexts",
        value: JSON.stringify(nextInteractionContexts)
      });
      transaction.objectStore("settings").put({
        key: `${account.id}:training_activities`,
        accountId: account.id,
        nameKey: "training_activities",
        value: JSON.stringify(nextTrainingActivities)
      });
      nextDogs.filter((dog) => dog.id === "A" || dog.id === "B")
        .forEach((dog) => transaction.objectStore("settings").put({
          key: `${account.id}:dog_${dog.id.toLowerCase()}_name`,
          accountId: account.id,
          nameKey: `dog_${dog.id.toLowerCase()}_name`,
          value: dog.name
        }));
    });
    return { events: validEvents.length, sessions: validSessions.length };
  }

  window.DogStorage = {
    getCurrentAccount,
    requireLogin,
    registerAccount,
    loginAccount,
    logoutAccount,
    getManagedAccounts,
    disableAccount,
    enableAccount,
    getState,
    getTrainingState,
    saveDogs,
    saveInteractionContexts,
    saveTrainingActivities,
    saveNames,
    createEvent,
    deleteEvent,
    createTraining,
    deleteTraining,
    getRelationshipReport,
    getDailyTrainingReport,
    getFullTrainingLog,
    getBackup,
    importBackup,
    isServerMode: serverMode
  };
})();
