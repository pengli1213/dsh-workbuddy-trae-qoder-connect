/**
 * 设置入口契约（DSH 0.3）的探针：
 * 0.3 起 `settings.plugin.item` / `settings.plugins.tab` 两条 seam 已被宿主移除，
 * 插件设置页必须注册到 `settings.section`（id = dsh-connect），并在
 * `plugins.bundle.config` 上以 npm 包名作为 key 提供详情页配置。
 *
 * 反向验证：把 lib/client.js 里的 settings.section 改回 settings.plugins.tab，本探针必须变红。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");
const client = readFileSync(join(repo, "lib/client.js"), "utf8");
const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}${detail ? `\n      ${detail}` : ""}`); }
};

console.log("【1】0.3 宿主注入包清单");
const inject = pkg.dsh?.client?.inject ?? [];
check("注入 @deepseek-ai/dsh-client-ui-settings（0.3 的设置 shell）",
  inject.includes("@deepseek-ai/dsh-client-ui-settings"));
check("不再注入已移除的 ui-settings-plugins",
  !inject.includes("@deepseek-ai/dsh-client-ui-settings-plugins"));
check("engines.dsh 声明 ^0.3.0-rc.2", pkg.engines?.dsh === "^0.3.0-rc.2");

console.log("\n【2】设置页入口走 settings.section");
check("注册了 name: \"settings.section\"", /name:\s*"settings\.section"/.test(client));
check("id 仍是 dsh-connect", /id:\s*"dsh-connect"/.test(client) && /name:\s*"settings\.section"[\s\S]{0,200}id:\s*"dsh-connect"/.test(client));
check("有 label / locale 属性（设置导航需要）",
  /name:\s*"settings\.section"[\s\S]{0,300}label:/.test(client) && /name:\s*"settings\.section"[\s\S]{0,300}locale:\s*namespace/.test(client));
check("不再把入口注册到已移除的 settings.plugins.tab（注册调用）",
  !/register\(\s*\{[\s\S]{0,120}name:\s*"settings\.plugins\.tab"/.test(client));

console.log("\n【3】插件详情配置页以包名为 key");
check("plugins.bundle.config 注册存在", /name:\s*"plugins\.bundle\.config"/.test(client));
check("key 使用 BUNDLE_NAME 常量", /key:\s*BUNDLE_NAME/.test(client));
check("BUNDLE_NAME 等于包名", new RegExp(`const BUNDLE_NAME = "${pkg.name}"`).test(client));

console.log(`\n${pass} 通过 / ${fail} 失败`);
if (fail > 0) process.exitCode = 1;
