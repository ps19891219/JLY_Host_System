(function () {
  "use strict";

  const manifests = {
    "/pages/studio-member-card.html": "/pages/studio-member-card.webmanifest",
    "/pages/studio-stored-value.html": "/pages/studio-stored-value.webmanifest"
  };
  const manifest = manifests[location.pathname];
  const panel = document.getElementById("installCardApp");
  const studio = new URLSearchParams(location.search).get("studio");
  if (!manifest || !panel || studio !== "kaiwei-private") return;

  const link = document.createElement("link");
  link.rel = "manifest";
  link.href = manifest;
  document.head.append(link);
  const touchIcon = document.createElement("link");
  touchIcon.rel = "apple-touch-icon";
  touchIcon.sizes = "180x180";
  touchIcon.href = "/assets/kaiwei-member-card-icon-180.png";
  document.head.append(touchIcon);
  if (matchMedia("(display-mode: standalone)").matches || navigator.standalone === true) return;

  panel.hidden = false;
  const button = document.getElementById("installCardButton");
  let installPrompt;
  addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    installPrompt = event;
    button.hidden = false;
  });
  button.onclick = async () => {
    if (!installPrompt) return;
    const prompt = installPrompt;
    installPrompt = null;
    button.hidden = true;
    await prompt.prompt();
  };
  addEventListener("appinstalled", () => { panel.hidden = true; });
})();
