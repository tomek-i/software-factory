import { spawn, execFileSync } from "node:child_process";
const c = spawn("docker", ["run","--rm","--init","--name","factory-spike-kill","factory-base","sleep","300"]);
await new Promise(r => setTimeout(r, 6000));
execFileSync("taskkill", ["/pid", String(c.pid), "/T", "/F"]);
await new Promise(r => setTimeout(r, 3000));
console.log("left after taskkill:", execFileSync("docker", ["ps","-q","-f","name=factory-spike-kill"]).toString().trim() || "none");
execFileSync("docker", ["kill","factory-spike-kill"]);
const w = spawn("wsl.exe", ["-d","Ubuntu","--","bash","-c","exec -a factory-spike-sleep sleep 300"]);
await new Promise(r => setTimeout(r, 4000));
execFileSync("taskkill", ["/pid", String(w.pid), "/T", "/F"]);
await new Promise(r => setTimeout(r, 3000));
let out; try { out = execFileSync("wsl.exe", ["-d","Ubuntu","--","pgrep","-fa","^factory-spike-sleep"]).toString().trim(); } catch { out = "none"; }
console.log("left in WSL after taskkill:", out);
