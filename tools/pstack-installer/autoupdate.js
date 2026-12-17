// 读取或设置 cursor-plugins 插件市场的 autoUpdate。开启后 Claude Code 每次启动时更新该市场和 pstack。
// 用法: bun autoupdate.js <settings.json 路径> get|on|off
const fs = require("fs");
const [path, mode] = process.argv.slice(2);
const settings = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : {};
const markets = (settings.extraKnownMarketplaces ??= {});
const entry = (markets["cursor-plugins"] ??= {
  source: { source: "github", repo: "cursor/plugins" },
});

if (mode === "get") {
  console.log(entry.autoUpdate === undefined ? "unset" : entry.autoUpdate ? "on" : "off");
} else if (mode === "on" || mode === "off") {
  entry.autoUpdate = mode === "on";
  fs.mkdirSync(require("path").dirname(path), { recursive: true });
  fs.writeFileSync(path, JSON.stringify(settings, null, 2) + "\n");
  console.log(mode);
} else {
  console.error("用法: bun autoupdate.js <settings.json> get|on|off");
  process.exit(2);
}
