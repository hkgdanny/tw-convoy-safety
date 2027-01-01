import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const APP_URL = process.env.E2E_APP_URL || "http://127.0.0.1:4173";
function resolveBrowserPath() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
  ];
  return candidates.find((p) => fs.existsSync(p));
}

const CHROME_PATH = resolveBrowserPath();
const SHOT_DIRS = [
  path.resolve(process.cwd(), "..", "docs", "screenshots"),
  ...(process.env.EXTRA_SHOT_DIR ? [path.resolve(process.env.EXTRA_SHOT_DIR)] : []),
];

for (const dir of SHOT_DIRS) {
  fs.mkdirSync(dir, { recursive: true });
}

async function saveShot(page, filename) {
  const buf = await page.screenshot({ fullPage: false });
  for (const dir of SHOT_DIRS) {
    fs.writeFileSync(path.join(dir, filename), buf);
  }
  return path.join(SHOT_DIRS[0], filename);
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`E2E ASSERTION FAILED: ${msg}`);
  }
}

async function main() {
  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: true,
    args: ["--no-sandbox", "--use-gl=angle", "--use-angle=swiftshader"],
  });

  const consoleErrors = [];
  try {
    // =========================================================================
    // SCENARIO 1: Live online map + 1838 cameras + Highway 1 corridor simulation
    // =========================================================================
    const ctx1 = await browser.newContext({ viewport: { width: 1366, height: 820 } });
    const page1 = await ctx1.newPage();
    page1.on("pageerror", (e) => consoleErrors.push(`page1 pageerror: ${e.message}`));
    page1.on("console", (m) => {
      if (m.type() === "error") console.log("[page1 console.error]", m.text());
    });

    await page1.goto(APP_URL, { waitUntil: "networkidle" });
    await page1.waitForFunction(() => {
      const el = document.querySelector("#pill-data");
      return el && el.textContent && el.textContent.includes("測速點");
    }, { timeout: 15000 });

    const dataPillText = await page1.textContent("#pill-data");
    const disclaimerText = await page1.textContent(".disclaimer-bar");
    const mapAttrText = await page1.textContent(".maplibregl-ctrl-attrib");
    assert(dataPillText?.includes("1838"), `Expected 1838 cameras loaded, got: ${dataPillText}`);
    assert(disclaimerText?.includes("以現場標誌與速限為準"), "Missing safety disclaimer");
    assert(mapAttrText?.includes("OpenStreetMap"), `Missing OSM attribution, got: ${mapAttrText}`);
    console.log(`[PASS] S1.1 Dataset & attributions loaded: ${dataPillText}`);

    // Click Start Driving (Wake Lock + Voice unlock)
    await page1.click("#btn-start-driving");
    await page1.waitForSelector("#toast-box:not(.hidden)");
    const startToast = await page1.textContent("#toast-box");
    console.log(`[PASS] S1.2 Start Driving clicked: ${startToast}`);

    // Run Highway 1 southbound route simulation -> verify southbound 301.6K triggers & safety lock activates
    await page1.click("#btn-sim-route");
    await page1.waitForFunction(() => {
      const b = document.querySelector("#alert-banner");
      return b && !b.classList.contains("hidden") && (b.textContent || "").includes("固定測速");
    }, { timeout: 12000 });

    // Wait one more step so overspeed 500m / corridor details are super clear
    await page1.waitForTimeout(1600);
    const alertText = (await page1.textContent("#alert-banner")) || "";
    const corridorText = (await page1.textContent("#hud-corridor-status")) || "";
    const limitText = (await page1.textContent("#hud-limit")) || "";
    const lockVisible = await page1.isVisible("#safety-lock-banner");
    const nicknameDisabled = await page1.isDisabled("#input-nickname");

    assert(corridorText.includes("國道一號南向301.6公里"), `Expected southbound 301.6K, got: ${corridorText}`);
    assert(!corridorText.includes("北向301.5公里"), "False positive on opposite-lane northbound 301.5K!");
    assert(!corridorText.includes("平面側車道"), "False positive on off-corridor parallel road!");
    assert(limitText.trim() === "110", `Expected speed limit 110, got: ${limitText}`);
    assert(lockVisible && nicknameDisabled, "Expected driving safety lock (>25 km/h) to disable text inputs");

    const shot1 = await saveShot(page1, "verify_01_corridor_hud.png");
    console.log(`[PASS] S1.3 Highway 1 Corridor & Safety Lock verified | alert="${alertText}" | corridor="${corridorText}" | shot=${shot1}`);

    // Stop simulation so inputs unlock
    await page1.click("#btn-sim-route");
    await page1.waitForTimeout(300);
    assert(!(await page1.isDisabled("#input-nickname")), "Expected inputs to unlock when stopped");

    // =========================================================================
    // SCENARIO 2: 2-browser-context live convoy sync + preset + pause-sharing purge
    // =========================================================================
    await page1.fill("#input-nickname", "阿明露營車");
    await page1.check("#input-consent");
    await page1.click("#btn-create-room");
    try {
      await page1.waitForSelector("#convoy-active-card:not(.hidden)", { timeout: 6000 });
    } catch (e) {
      const wsPill = await page1.textContent("#pill-ws");
      const toast = await page1.textContent("#toast-box");
      const activeClass = await page1.getAttribute("#convoy-active-card", "class");
      console.log("[DEBUG S2.1]", { wsPill, toast, activeClass });
      throw e;
    }
    const roomCode = (await page1.textContent("#active-room-code"))?.trim() || "";
    assert(/^\d{6}$/.test(roomCode), `Expected 6-digit room code, got: ${roomCode}`);

    // Wait for QR code data URL
    await page1.waitForFunction(() => {
      const img = document.querySelector("#room-qr-img");
      return img && img.getAttribute("src")?.startsWith("data:image/png");
    });

    // Set meetup waypoint (國1 麻豆交流道集合點, option index 4)
    await page1.selectOption("#select-quick-wp", "4");
    await page1.click("#btn-add-quick-wp");
    console.log(`[PASS] S2.1 Created convoy room ${roomCode} with QR code & meetup waypoint`);

    // Second independent browser context (separate deviceId & localStorage!) joins via invite URL
    const ctx2 = await browser.newContext({ viewport: { width: 1366, height: 820 } });
    const page2 = await ctx2.newPage();
    page2.on("pageerror", (e) => consoleErrors.push(`page2 pageerror: ${e.message}`));

    await page2.goto(`${APP_URL}/?room=${roomCode}`, { waitUntil: "networkidle" });
    const prefilled = await page2.inputValue("#input-room-code");
    assert(prefilled === roomCode, `Expected invite link to prefill ${roomCode}, got: ${prefilled}`);

    await page2.fill("#input-nickname", "小花休旅");
    await page2.check("#input-consent");
    await page2.click("#btn-join-room");
    await page2.waitForSelector("#convoy-active-card:not(.hidden)", { timeout: 10000 });

    // Page 1 broadcasts live simulated GPS location + preset "我到服務區"
    await page1.click("#btn-sim-route");
    await page1.waitForTimeout(1200);
    await page1.click('[data-preset="at_service_area"]');

    // Page 2 MUST see 阿明露營車's live speed, relative time, distance to 麻豆交流道集合點, and preset message!
    await page2.waitForFunction(() => {
      const text = document.querySelector("#members-list")?.textContent || "";
      return (
        text.includes("阿明露營車") &&
        text.includes("km/h") &&
        text.includes("麻豆交流道集合點") &&
        text.includes("我到服務區")
      );
    }, { timeout: 10000 });

    const membersTextSynced = (await page2.textContent("#members-list"))?.replace(/\s+/g, " ").trim() || "";
    const memberMarkerVisible = await page2.isVisible(".map-marker-member");
    assert(memberMarkerVisible, "Expected convoy member map marker visible on Tab 2");
    const shot2 = await saveShot(page2, "verify_02_convoy_sync.png");
    console.log(`[PASS] S2.2 2-client sync verified on Client 2: "${membersTextSynced}" | shot=${shot2}`);

    // Page 1 clicks Pause Sharing -> Page 2 MUST immediately stop seeing location & show 已暫停分享
    await page1.click("#btn-toggle-share");
    await page2.waitForFunction(() => {
      const text = document.querySelector("#members-list")?.textContent || "";
      return text.includes("阿明露營車") && text.includes("已暫停分享") && text.includes("車速 --");
    }, { timeout: 10000 });

    const markerCountAfterPause = await page2.locator(".map-marker-member").count();
    assert(markerCountAfterPause === 0, `Expected 0 member markers after pause, got ${markerCountAfterPause}`);
    const shot3 = await saveShot(page2, "verify_03_convoy_paused.png");
    console.log(`[PASS] S2.3 Pause-sharing immediate location purge verified on Client 2 | shot=${shot3}`);

    // Cleanup convoy room
    await page1.click("#btn-sim-route"); // stop sim
    await page1.click("#btn-leave-room");
    await page2.click("#btn-leave-room");
    await ctx2.close();

    // =========================================================================
    // SCENARIO 3: Tile outage / offline graceful degradation
    // =========================================================================
    // Block all external tile requests at network layer AND enable simulated outage mode
    await page1.route("**/*openstreetmap.org/**", (route) => route.abort());
    await page1.click("#btn-sim-offline");
    await page1.waitForSelector("#tile-offline-banner:not(.hidden)", { timeout: 5000 });
    const offlineBanner = (await page1.textContent("#tile-offline-banner")) || "";

    // Start simulation while map tiles are completely broken/offline -> local alerts MUST still work!
    await page1.click("#btn-sim-route");
    await page1.waitForFunction(() => {
      const b = document.querySelector("#alert-banner");
      return b && !b.classList.contains("hidden") && (b.textContent || "").includes("固定測速");
    }, { timeout: 12000 });
    await page1.waitForTimeout(1600);

    const offlineAlertText = (await page1.textContent("#alert-banner")) || "";
    const offlineLimitText = (await page1.textContent("#hud-limit")) || "";
    assert(offlineLimitText.trim() === "110", `Expected speed limit 110 during tile outage, got: ${offlineLimitText}`);
    const shot4 = await saveShot(page1, "verify_04_offline_tile_fallback.png");
    console.log(
      `[PASS] S3 Tile-outage graceful degradation verified | banner="${offlineBanner}" | alert="${offlineAlertText}" | shot=${shot4}`
    );

    await ctx1.close();

    if (consoleErrors.length > 0) {
      throw new Error(`Uncaught page errors observed:\n${consoleErrors.join("\n")}`);
    }
    console.log("\n=== ALL E2E BROWSER VERIFICATION SCENARIOS PASSED ===");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
