import { BrowserWindow as e, app as t, dialog as n, ipcMain as r, nativeImage as i, shell as a } from "electron";
import o from "node:path";
import { fileURLToPath as s } from "node:url";
//#region electron/main.ts
var c = o.dirname(s(import.meta.url));
process.env.DIST = o.join(c, "../dist"), process.env.VITE_PUBLIC = t.isPackaged ? process.env.DIST : o.join(process.env.DIST, "../public");
var l = o.join(process.env.VITE_PUBLIC, "logo.png"), u, d = process.env.VITE_DEV_SERVER_URL;
function f(e) {
	return d && e.startsWith(d) ? !0 : e.startsWith("file://");
}
function p() {
	if (process.platform === "darwin") {
		let e = i.createFromPath(l);
		t.dock.setIcon(e);
	}
	u = new e({
		width: 1200,
		height: 800,
		minWidth: 800,
		minHeight: 600,
		title: "Roven",
		icon: l,
		backgroundColor: "#0d0d0d",
		titleBarStyle: "hiddenInset",
		webPreferences: { preload: o.join(c, "preload.js") }
	}), u.webContents.on("did-finish-load", () => {
		u?.webContents.send("main-process-message", (/* @__PURE__ */ new Date()).toLocaleString());
	}), u.webContents.setWindowOpenHandler(({ url: e }) => f(e) ? { action: "allow" } : (a.openExternal(e), { action: "deny" })), u.webContents.on("will-navigate", (e, t) => {
		f(t) || (e.preventDefault(), a.openExternal(t));
	}), d ? u.loadURL(d) : u.loadFile(o.join(process.env.DIST, "index.html"));
}
t.on("window-all-closed", () => {
	process.platform !== "darwin" && (t.quit(), u = null);
}), t.on("activate", () => {
	e.getAllWindows().length === 0 && p();
}), r.handle("select-folder", async () => {
	let e = await n.showOpenDialog({ properties: ["openDirectory"] });
	return e.canceled || e.filePaths.length === 0 ? null : e.filePaths[0];
}), r.handle("open-external", async (e, t) => /^https?:\/\//i.test(t) ? (await a.openExternal(t), !0) : !1), t.whenReady().then(p);
//#endregion
