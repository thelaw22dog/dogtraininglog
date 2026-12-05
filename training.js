(() => {
  const form = document.querySelector("#training-form");
  const dogSelect = document.querySelector("#dog");
  const activityInput = document.querySelector("#activity");
  const customActivityField = document.querySelector("#custom-activity-field");
  const customActivityInput = document.querySelector("#custom-activity");
  const successSelect = document.querySelector("#success");
  const durationInput = document.querySelector("#duration");
  const notesInput = document.querySelector("#notes");
  const saveButton = document.querySelector("#save-session");
  const notice = document.querySelector("#training-notice");
  const sessionList = document.querySelector("#session-list");
  const dailyProgress = document.querySelector("#daily-progress");
  const dailyProgressLabel = document.querySelector("#daily-progress-label");
  const dailyProgressCopy = document.querySelector("#daily-progress-copy");
  const dailyStars = [...document.querySelectorAll(".daily-star")];
  let sessions = [];
  let names = { A: "Dog A", B: "Dog B" };
  let dogs = [];
  let trainingActivities = [];

  function todayKey(date) {
    return [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0")
    ].join("-");
  }

  function formatDateTime(timestamp) {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short"
    }).format(new Date(timestamp));
  }

  function setControlsEnabled(enabled) {
    [dogSelect, activityInput, customActivityInput, successSelect, durationInput, notesInput, saveButton]
      .forEach((control) => { control.disabled = !enabled; });
    updateActivityField();
  }

  function updateActivityField() {
    const isCustom = activityInput.value === "Other";
    customActivityField.hidden = !isCustom;
    customActivityInput.required = isCustom;
    customActivityInput.disabled = !isCustom;
    if (isCustom) customActivityInput.focus();
  }

  function updateDogOptions() {
    const selectedDog = dogSelect.value;
    dogSelect.replaceChildren();
    dogs.forEach((dog) => {
      const option = document.createElement("option");
      option.value = dog.id;
      option.textContent = dog.name;
      dogSelect.append(option);
    });
    const canTrainTogether = dogs.some((dog) => dog.id === "A") &&
      dogs.some((dog) => dog.id === "B");
    if (canTrainTogether) {
      const together = document.createElement("option");
      together.value = "both";
      together.textContent = `${names.A} and ${names.B} together`;
      dogSelect.append(together);
    }
    if (dogs.some((dog) => dog.id === selectedDog) ||
        (selectedDog === "both" && canTrainTogether)) {
      dogSelect.value = selectedDog;
    }
  }

  function updateActivityOptions() {
    const selectedActivity = activityInput.value;
    activityInput.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "Choose an activity";
    placeholder.disabled = true;
    placeholder.selected = true;
    activityInput.append(placeholder);

    trainingActivities.forEach((activity) => {
      const option = document.createElement("option");
      option.value = activity;
      option.textContent = activity;
      activityInput.append(option);
    });

    const customOption = document.createElement("option");
    customOption.value = "Other";
    customOption.textContent = "Other (enter your own)";
    activityInput.append(customOption);

    if (trainingActivities.includes(selectedActivity) || selectedActivity === "Other") {
      activityInput.value = selectedActivity;
    }
  }

  function render() {
    const today = todayKey(new Date());
    const todaySessions = sessions.filter((session) =>
      todayKey(new Date(session.timestamp)) === today
    );
    document.querySelector("#count-sessions").textContent = String(todaySessions.length);
    document.querySelector("#count-minutes").textContent =
      String(todaySessions.reduce((total, session) => total + session.duration_minutes, 0));
    const starsEarned = Math.min(todaySessions.length, dailyStars.length);
    const percentage = Math.round(starsEarned / dailyStars.length * 100);
    dailyStars.forEach((star, index) => {
      const isLit = index < starsEarned;
      star.textContent = isLit ? "★" : "☆";
      star.classList.toggle("is-lit", isLit);
    });
    dailyProgress.setAttribute("aria-valuenow", String(starsEarned));
    dailyProgress.setAttribute(
      "aria-valuetext",
      `${starsEarned} of ${dailyStars.length} stars, ${percentage} percent`
    );
    dailyProgressLabel.textContent =
      `${starsEarned} / ${dailyStars.length} stars · ${percentage}%`;
    dailyProgressCopy.textContent =
      `${todaySessions.length} session${todaySessions.length === 1 ? "" : "s"} logged today. Five stars is 100%.`;

    sessionList.replaceChildren();
    if (sessions.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "No training sessions yet. Add a session above to start tracking progress.";
      sessionList.append(empty);
      return;
    }

    const successLabels = {
      great: "Great",
      good: "Good",
      practicing: "Practicing",
      difficult: "Needs more practice"
    };
    [...sessions].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp))
      .forEach((session) => {
        const card = document.createElement("article");
        card.className = "session";
        const content = document.createElement("div");
        content.className = "session-content";
        const title = document.createElement("p");
        title.className = "session-title";
        const participants = session.dog === "both"
          ? `${names.A} and ${names.B}`
          : names[session.dog] || session.dog;
        title.textContent = `${participants}: ${session.activity}`;
        const detail = document.createElement("p");
        detail.className = "session-detail";
        detail.textContent =
          `${successLabels[session.success]} · ${session.duration_minutes} min · ${formatDateTime(session.timestamp)}`;
        content.append(title, detail);
        if (session.notes) {
          const notes = document.createElement("p");
          notes.className = "session-notes";
          notes.textContent = session.notes;
          content.append(notes);
        }
        const remove = document.createElement("button");
        remove.className = "delete";
        remove.type = "button";
        remove.textContent = "Remove";
        remove.setAttribute("aria-label", `Remove training session: ${title.textContent}`);
        remove.dataset.removeId = session.id;
        card.append(content, remove);
        sessionList.append(card);
      });
  }

  async function loadSessions() {
    try {
      if (!await DogStorage.requireLogin()) return;
      const state = await DogStorage.getTrainingState();
      if (!Array.isArray(state.sessions) || !state.names ||
          typeof state.names.A !== "string" || typeof state.names.B !== "string" ||
          !Array.isArray(state.dogs) || !Array.isArray(state.training_activities) ||
          state.training_activities.some((activity) => typeof activity !== "string")) {
        throw new Error("The server returned data in an unexpected format.");
      }
      sessions = state.sessions;
      names = state.names;
      dogs = state.dogs.filter((dog) => dog.active);
      trainingActivities = state.training_activities;
      updateDogOptions();
      updateActivityOptions();
      setControlsEnabled(true);
      notice.textContent = "";
      render();
    } catch (error) {
      notice.textContent =
        `Couldn't load training history: ${error.message} Start the app with python server.py.`;
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const activity = activityInput.value === "Other"
      ? customActivityInput.value.trim()
      : activityInput.value;
    if (!activity) {
      notice.textContent = "Choose an activity or enter your own.";
      return;
    }
    const session = {
      dog: dogSelect.value,
      activity,
      success: successSelect.value,
      duration_minutes: Number(durationInput.value),
      notes: notesInput.value.trim()
    };
    saveButton.disabled = true;
    try {
      const saved = await DogStorage.createTraining(session);
      sessions.unshift(saved);
      form.reset();
      updateActivityField();
      durationInput.value = "10";
      notice.textContent = "";
      render();
      activityInput.focus();
    } catch (error) {
      notice.textContent = `Couldn't save this training session: ${error.message}`;
    } finally {
      saveButton.disabled = false;
    }
  });

  activityInput.addEventListener("change", updateActivityField);

  sessionList.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-remove-id]");
    if (!button) return;
    button.disabled = true;
    try {
      await DogStorage.deleteTraining(button.dataset.removeId);
      sessions = sessions.filter((session) =>
        String(session.id) !== button.dataset.removeId
      );
      notice.textContent = "";
      render();
    } catch (error) {
      notice.textContent = `Couldn't remove this training session: ${error.message}`;
      button.disabled = false;
    }
  });

  loadSessions();
})();
