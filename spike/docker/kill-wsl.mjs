import { spawn, execFileSync } from "node:child_process";
const count = () => { try { return execFileSync("wsl.exe", ["-d","Ubuntu","--","pgrep","-c","-x","sleep"]).toString().trim(); } catch (e) { return String(e.stdout).trim(); } };
const w = spawn("wsl.exe", ["-d","Ubuntu","--","/home/YOU/factory-spike/root/usr/bin/bwrap","--die-with-parent","--unshare-pid","--ro-bind","/","/","--proc","/proc","--dev","/dev","sh","-c","sleep 301 & sleep 302"]);
await new Promise(r => setTimeout(r, 4000)); console.log("sleeps while running:", count());
execFileSync("taskkill", ["/pid", String(w.pid), "/T", "/F"]);
await new Promise(r => setTimeout(r, 3000)); console.log("sleeps after taskkill:", count());
