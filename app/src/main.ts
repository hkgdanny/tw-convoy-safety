import "./styles.css";
import { AppController } from "./ui/appController.js";

const root = document.getElementById("app");
if (!root) {
  throw new Error("Root #app container not found");
}

const controller = new AppController(root);
void controller.mount();

// Register Service Worker for lightweight LRU tile cache + local camera data cache
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {
      // Service Worker is optional in unsupported environments
    });
  });
}
