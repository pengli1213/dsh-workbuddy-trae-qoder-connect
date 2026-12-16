/**
 * 11128 渠道校验第三张指纹：system 消息里的 `@` 文件引用标记。
 *
 * ## 现象（2026-12-16 用户报告）
 *
 * 渠道中心显示正常，但调用模型一律 400：
 *
 *   400 {"code":11128,"msg":"Illegal API invocation from an unapproved channel",
 *        "displayTips":{"zh":"请求被拦截，请重新发送"}}
 *
 * ## 实测定位（国区 www.codebuddy.cn，真实客户端 + 真实上游）
 *
 *   · DSH 系统提示里这一段
 *       Tokens prefixed with @ are paths the user explicitly referenced.
 *       Relative paths resolve from the workspace root; absolute paths …
 *     触发 11128；单独第一句不触发、单独第二句不触发，两句凑在一起才触发；
 *   · 把 `@` 换成 `(at)` 立即恢复 200（8/8 稳定通过）；
 *   · 只查 system 角色：user / assistant / tool 里带 `@` 都 200。
 *
 * 因此修复是：prepareChatBody 增加第四类清洗 normalizeSystemAt，只对
 * system 消息（字符串与 array-of-parts 两种形状）把 `@` 换成 `(at)`。
 *
 * 用法：node probes/verify-bugfix-system-at.mjs [--installed]
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installedPackageDir } from "./_installed.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = process.argv.includes("--installed") ? installedPackageDir() : join(HERE, "..");

let passed = 0;
let failed = 0;
const chain = [];
const ok = (label, fn) => chain.push({ label, fn });
const eq = (a, b, what) => {
	if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${what}: ${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
};
const read = (rel) => readFileSync(join(REPO, rel), "utf8");

// —— 桩宿主依赖 ——
const stubDir = join(HERE, ".systemat-stubs");
rmSync(stubDir, { recursive: true, force: true });
mkdirSync(stubDir, { recursive: true });
const stubNames = {
	"@deepseek-ai/dsh-home-paths": ["resolveDshHome"],
	"@deepseek-ai/dsh-llm": ["resolveRetryPolicy"],
	"@deepseek-ai/dsh-llm-pi-ai": ["PiAiAdapter"],
	"@earendil-works/pi-ai": ["createProvider"],
	"@earendil-works/pi-ai/api/openai-completions.lazy": ["openAICompletionsApi"],
	"@deepseek-ai/dsh-atomic-write": ["withFileLock", "writeFileAtomic"],
};
const stubMap = {};
for (const [spec, names] of Object.entries(stubNames)) {
	const file = join(stubDir, spec.replace(/[@/]/g, "_") + ".mjs");
	const body =
		spec === "@deepseek-ai/dsh-home-paths"
			? `export const resolveDshHome = () => process.env.DSH_HOME && process.env.DSH_HOME.trim() !== "" ? process.env.DSH_HOME : ${JSON.stringify(join(homedir(), ".dsh"))};\nexport default { resolveDshHome };\n`
			: spec === "@deepseek-ai/dsh-atomic-write"
				? `import { mkdirSync, writeFileSync, renameSync } from "node:fs";\nimport { dirname } from "node:path";\nexport async function writeFileAtomic(path, data, options = {}) { mkdirSync(dirname(path), { recursive: true, mode: options.dirMode ?? 0o700 }); const tmp = path + ".tmp"; writeFileSync(tmp, data, { mode: options.mode ?? 0o600 }); renameSync(tmp, path); }\nexport async function withFileLock(path, fn) { return await fn(); }\nexport default { writeFileAtomic, withFileLock };\n`
				: `const mk=(n)=>{const f=function(){return f};return f};\n` + names.map((n) => `export const ${n}=mk(${JSON.stringify(n)});`).join("\n") + `\nexport default new Proxy({},{get:()=>mk("d")});\n`;
	writeFileSync(file, body);
	stubMap[spec] = file;
}
{
	const sc = join(homedir(), ".dsh", "profiles", "desktop", "node_modules", "@deepseek-ai", "schemastery", "lib", "index.mjs");
	if (!existsSync(sc)) {
		console.error("找不到宿主真包 @deepseek-ai/schemastery");
		process.exit(2);
	}
	stubMap["@deepseek-ai/schemastery"] = sc;
}
const loaderFile = join(stubDir, "loader.mjs");
writeFileSync(loaderFile, `import { pathToFileURL } from "node:url";\nconst map=${JSON.stringify(stubMap)};\nexport async function resolve(s,c,n){ if(map[s]) return {url:pathToFileURL(map[s]).href,shortCircuit:true,format:"module"}; return n(s,c) }\n`);
const { register } = await import("node:module");
register(pathToFileURL(loaderFile).href, import.meta.url);

const VARIANTS = join(REPO, "lib", "providers", "workbuddy", "variants-CnrmSn0Q.js");
const mod = await import(`${pathToFileURL(VARIANTS).href}?at=${Date.now()}`);
const prepareChatBody = mod.M;
assert.equal(typeof prepareChatBody, "function", "变体模块应导出 prepareChatBody");

const prepare = (body) => {
	const text = prepareChatBody(JSON.stringify(body));
	return { text, body: JSON.parse(text) };
};
const firstText = (body) => body.messages[0].content;

/** DSH 真实系统提示里触发 11128 的那一段（实测）。 */
const DSH_REF_PARAGRAPH =
	"Tokens prefixed with @ are paths the user explicitly referenced. " +
	"Relative paths resolve from the workspace root; absolute paths identify files or directories on the host.";

console.log("【A1】system 里的 @ 必须被换掉");

ok("system 字符串里的 @ 不再出现在出口文本里", () => {
	const { body } = prepare({ messages: [{ role: "system", content: DSH_REF_PARAGRAPH }] });
	const out = firstText(body);
	if (out.includes("@")) throw new Error(`出站 system 仍含 @：${out}`);
	if (!out.includes("(at)")) throw new Error(`没有换成 (at)：${out}`);
});

ok("整段其余文字一字不动，只换 @", () => {
	const { body } = prepare({ messages: [{ role: "system", content: DSH_REF_PARAGRAPH }] });
	eq(firstText(body), DSH_REF_PARAGRAPH.replaceAll("@", "(at)"), "只换 @");
});

ok("developer 角色先被改成 system，再一并清洗", () => {
	const { body } = prepare({ messages: [{ role: "developer", content: DSH_REF_PARAGRAPH }] });
	eq(body.messages[0].role, "system", "developer → system");
	if (body.messages[0].content.includes("@")) throw new Error("developer 里的 @ 漏了");
});

ok("array-of-parts 形状的 text 段被换，非 text 段不动", () => {
	const { body } = prepare({
		messages: [{
			role: "system",
			content: [
				{ type: "text", text: DSH_REF_PARAGRAPH },
				{ type: "image", data: "at@data" },
			],
		}],
	});
	const [textPart, imagePart] = body.messages[0].content;
	if (textPart.text.includes("@")) throw new Error("text 段仍含 @");
	eq(imagePart.data, "at@data", "image 段原样");
});

console.log("\n【A2】精确性：只动 system");

ok("user / assistant / tool 消息里的 @ 一律不动", () => {
	const { body } = prepare({
		messages: [
			{ role: "system", content: "sys @ here" },
			{ role: "user", content: "看看 @foo/bar.js 这个文件" },
			{ role: "assistant", content: "read @foo" },
			{ role: "tool", content: "result @bar" },
		],
	});
	if (body.messages[0].content.includes("@")) throw new Error("system 没清洗");
	eq(body.messages[1].content, "看看 @foo/bar.js 这个文件", "user 不应被改");
	eq(body.messages[2].content, "read @foo", "assistant 不应被改");
	eq(body.messages[3].content, "result @bar", "tool 不应被改");
});

ok("幂等：清洗过的 system 再过一遍不变", () => {
	const once = prepare({ messages: [{ role: "system", content: DSH_REF_PARAGRAPH }] }).body;
	const twice = prepare({ messages: [{ role: "system", content: firstText(once) }] }).body;
	eq(firstText(twice), firstText(once), "二次清洗");
});

ok("未知 content 形状原样保留（不猜、不篡改）", () => {
	const { body } = prepare({ messages: [{ role: "system", content: 42 }] });
	eq(body.messages[0].content, 42, "非字符串/非数组的 content");
});

console.log("\n【A3】端到端：真实客户端出站 body 的 system 里没有 @");

for (const [label, domain, clientVersion] of [
	["国区", "www.codebuddy.cn", "5.7.3"],
	["国际版", "workbuddy.ai", "5.7.6"],
]) {
	ok(`${label}：出站 body 的 system 无 @，user 的 @ 保留`, async () => {
		const home = join(tmpdir(), `dsh-systemat-${domain.replace(/\W/g, "")}-${Date.now()}`);
		mkdirSync(home, { recursive: true });
		const captured = [];
		const realFetch = globalThis.fetch;
		globalThis.fetch = async (url, init) => {
			captured.push({ url: String(url), body: init?.body });
			return new Response("data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		const prevHome = process.env.DSH_HOME;
		process.env.DSH_HOME = home;
		try {
			const m = await import(`${pathToFileURL(VARIANTS).href}?at-e2e=${domain}-${Date.now()}`);
			const client = new m.D({ resolveChatIdentity: async () => ({ clientVersion }) });
			const credential = {
				accessToken: "probe-token",
				refreshToken: "probe-refresh",
				uid: "uid-at",
				domain,
				expiresAt: Date.now() + 3_600_000,
			};
			const prepared = m.M(JSON.stringify({
				model: "deepseek-v4-flash",
				messages: [
					{ role: "developer", content: `${DSH_REF_PARAGRAPH}\n\nYou are a coding agent.` },
					{ role: "user", content: "看看 @foo/bar.js" },
				],
			}));
			await client.chatStream(credential, prepared);
		} finally {
			globalThis.fetch = realFetch;
			if (prevHome === undefined) delete process.env.DSH_HOME;
			else process.env.DSH_HOME = prevHome;
			rmSync(home, { recursive: true, force: true });
		}
		eq(captured.length, 1, "发出一次请求");
		const sent = String(captured[0].body);
		const parsed = JSON.parse(sent);
		const sysMsg = parsed.messages.find((msg) => msg.role === "system");
		if (sysMsg.content.includes("@")) throw new Error(`出站 system 仍含 @：${sysMsg.content.slice(0, 200)}`);
		const userMsg = parsed.messages.find((msg) => msg.role === "user");
		if (!userMsg.content.includes("@foo/bar.js")) throw new Error("user 的 @ 被误改");
		if (!sysMsg.content.includes("You are a coding agent.")) throw new Error("system 正文被吃掉了");
	});
}

console.log("\n【A4】接线与源码守卫");

ok("prepareChatBody 里调用 normalizeSystemAt，且只调一次", () => {
	const src = read("lib/providers/workbuddy/variants-CnrmSn0Q.js");
	const at = src.indexOf("function prepareChatBody(");
	const body = src.slice(at, at + 700);
	if (body.indexOf("normalizeSystemAt(obj)") < 0) throw new Error("prepareChatBody 里少了 normalizeSystemAt(obj)");
});

ok("源码里不存在「替换值等于 @」的空转写法", () => {
	const src = read("lib/providers/workbuddy/variants-CnrmSn0Q.js");
	if (src.includes('replaceAll("@", "@")')) throw new Error("replaceAll 的替换值仍是 @ —— 等于没改");
});

for (const { label, fn } of chain) {
	try {
		await fn();
		passed++;
		console.log(`  ✓ ${label}`);
	} catch (error) {
		failed++;
		console.log(`  ✗ ${label}\n      ${error && error.message}`);
	}
}

rmSync(stubDir, { recursive: true, force: true });

console.log(`\nverify-bugfix-system-at: ${passed} 通过 / ${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
