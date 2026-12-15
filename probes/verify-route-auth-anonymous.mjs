#!/usr/bin/env node
// probes/verify-route-auth-anonymous.mjs
//
// 钉死 2026-12-15 用户反馈：重启后「渠道中心」显示「签到状态未知」。
//
// ## 根因
//
// DSH 0.3 的 webServer 对未声明 `auth` 的插件路由默认按 `"required"` 鉴权
// （`auth ?? "required"`，见 host-webserver 的 authPolicy/authorize）。插件的
// 面板路由用同进程回环 fetch 扇出到各渠道自己的 `/plugins/*` 路由，但宿主的
// 会话 cookie 只在浏览器手里、内部 fetch 不带 cookie，于是所有扇出一律 401 →
// `probeChannel` 拿不到原始状态 → `row.checkin === undefined` → 前端渲染
// 「签到状态未知」。
//
// ## 契约（本探针钉住）
//
// 1. 插件内所有 `ctx.webServer.register(...)` 调用都显式传 `auth: "anonymous"`
//    （安全边界交给各 handler 的 `loopbackRequest`，而不是宿主 cookie）
// 2. 每条注册对应的 handler 仍然执行回环守卫（防止放开匿名后任意页面调用）
// 3. 注册数量与 auth 数量一致（没有漏网的调用点）
//
// 用法：node probes/verify-route-auth-anonymous.mjs [--installed]

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { installedPackageDir } from "./_installed.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = process.argv.includes("--installed") ? installedPackageDir() : join(HERE, "..");

let passed = 0;
let failed = 0;
const chain = [];
const ok = (label, fn) => chain.push({ label, fn });
const read = (rel) => readFileSync(join(REPO, rel), "utf8");

const FILES = [
	"lib/panel.js",
	"lib/providers/workbuddy/index.js",
	"lib/providers/trae/index.js",
	"lib/providers/qoder/index.js",
];

/** 取出一次 register 调用后的对象字面量文本（到配对的 `)` 为止）。 */
function registerCalls(src) {
	const calls = [];
	const needle = "webServer.register(";
	let at = 0;
	while ((at = src.indexOf(needle, at)) !== -1) {
		const start = at + needle.length;
		let depth = 1;
		let i = start;
		for (; i < src.length && depth > 0; i++) {
			const ch = src[i];
			if (ch === "(") depth++;
			else if (ch === ")") depth--;
		}
		calls.push(src.slice(start, i - 1));
		at = i;
	}
	return calls;
}

for (const rel of FILES) {
	ok(`${rel} 存在且可读`, () => {
		assert.ok(read(rel).length > 0, `${rel} 为空`);
	});
}

for (const rel of FILES) {
	ok(`${rel} 的每条 webServer.register 都显式声明 auth: "anonymous"`, () => {
		const src = read(rel);
		const calls = registerCalls(src);
		assert.ok(calls.length > 0, `${rel} 里没有 register 调用`);
		const missing = calls.filter((call) => !/auth:\s*"anonymous"/.test(call));
		assert.equal(
			missing.length,
			0,
			`${rel}: ${missing.length}/${calls.length} 条路由未声明 auth: "anonymous"（DSH 0.3 会按 required 返回 401）\n${missing.join("\n---\n")}`,
		);
	});
}

ok("panel.js 的 prefix 签到路由与 exact 路由共用同一注册循环", () => {
	const src = read("lib/panel.js");
	const loop = src.match(/for \(const \[route, handler\] of routes\)[\s\S]*?dsh-connect: \$\{spec\.path\}/);
	assert.ok(loop, "找不到 routes 注册循环");
	assert.match(loop[0], /auth:\s*"anonymous"/, "注册循环没有传 auth: anonymous");
});

ok("各渠道路由 handler 仍执行 loopbackRequest 守卫", () => {
	const panel = read("lib/panel.js");
	const hubBlock = panel.slice(panel.indexOf("export function registerHubRoutes"));
	const hubDefs = hubBlock.slice(0, hubBlock.indexOf("export function registerPanel"));
	assert.ok((hubDefs.match(/loopbackRequest\(req\)/g) ?? []).length >= 5, "panel hub 路由的 loopbackRequest 守卫数量不足");

	for (const [rel, expect] of [
		["lib/providers/workbuddy/index.js", 5],
		["lib/providers/trae/index.js", 1],
		["lib/providers/qoder/index.js", 1],
	]) {
		const src = read(rel);
		const guards = (src.match(/loopbackRequest\(req\)/g) ?? []).length;
		assert.ok(guards >= expect, `${rel}: loopbackRequest 守卫 ${guards} 处，少于预期的 ${expect}`);
	}
});

ok("trae/qoder 路由 handler 工厂内执行回环守卫", () => {
	for (const [rel, fn] of [
		["lib/providers/trae/index.js", "function traeRouteHandler(handle)"],
		["lib/providers/qoder/index.js", "function qoderRouteHandler(handle)"],
	]) {
		const src = read(rel);
		const start = src.indexOf(fn);
		assert.ok(start !== -1, `${rel}: 找不到 ${fn}`);
		const body = src.slice(start, start + 1200);
		assert.match(body, /loopbackRequest\(req\)/, `${rel}: ${fn} 内缺回环守卫`);
	}
});

ok("模拟 DSH 0.3 authPolicy：未声明 auth 的路由在无 cookie 时被拒（反向钉住本修复的意义）", () => {
	const authPolicy = (auth) => auth ?? "required";
	const authorize = (auth, peer) => {
		const policy = authPolicy(auth);
		if (policy === "anonymous") return { kind: "allow" };
		return policy === "required" && peer === undefined ? { kind: "deny", status: 401 } : { kind: "allow" };
	};
	assert.equal(authorize(undefined, undefined).kind, "deny", "默认 required 应拒绝无 cookie 的内部 fetch");
	assert.equal(authorize(undefined, undefined).status, 401, "拒绝状态应为 401");
	assert.equal(authorize("anonymous", undefined).kind, "allow", "anonymous 路由应放行回环扇出");
});

for (const { label, fn } of chain) {
	try {
		await fn();
		passed++;
		console.log(`  ✓ ${label}`);
	} catch (error) {
		failed++;
		console.error(`  ✗ ${label}\n    ${error instanceof Error ? error.message : String(error)}`);
	}
}

console.log(`\n${passed} 通过 / ${failed} 失败`);
process.exit(failed === 0 ? 0 : 1);
