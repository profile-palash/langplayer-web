document.getElementById("open").addEventListener("click", () => {
  chrome.tabs.create({ url: "https://langplayer.palashh.com.bd/" });
  window.close();
});
