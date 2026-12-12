const tmdbInput = document.getElementById("tmdb");
const geminiInput = document.getElementById("gemini");
const status = document.getElementById("status");

chrome.storage.local.get(["tmdbApiKey", "geminiApiKey"]).then((values) => {
  tmdbInput.value = values.tmdbApiKey || "";
  geminiInput.value = values.geminiApiKey || "";
});

document.getElementById("save").addEventListener("click", async () => {
  await chrome.storage.local.set({
    tmdbApiKey: tmdbInput.value.trim(),
    geminiApiKey: geminiInput.value.trim()
  });
  status.textContent = "Settings saved.";
});
