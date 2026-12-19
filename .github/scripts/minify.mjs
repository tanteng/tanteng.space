#!/usr/bin/env node
/**
 * CI 专用：在 `coscli sync` 之前把仓库里所有会被部署的 HTML 原地压缩。
 *
 * 站点本身没有任何构建步骤，这个脚本只活在 GitHub Actions 的工作目录里，
 * 压缩结果直接覆盖 checkout 出来的文件，所以 `coscli sync ./` 不用改。
 *
 * 失败即退出非 0：压缩器报错、某个文件变大、结构被破坏、整体没压下来，
 * 都会让 job 直接失败，不会出现「压缩坏了但站点照样上线」的情况。
 * 单个文件「压缩后字节数没变」不算失败（手工压缩过的页面本来就压不动），
 * 但会打一条 ::warning:: 出来。
 *
 * 用法：node .github/scripts/minify.mjs
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { minify } from 'html-minifier-terser';

// 仓库根目录 = 脚本位于 .github/scripts/ 下，往上两级。
const ROOT = fileURLToPath(new URL('../../', import.meta.url));

// 与 deploy.yml 的 COS_EXCLUDE 保持一致：这些目录不会进 COS，也就不需要压缩。
// node_modules 是 npm ci 装出来的，绝不能被当成站点文件。
const SKIP_DIRS = new Set([
  '.git',
  '.github',
  '.idea',
  '.workbuddy',
  'coscli_output',
  'node_modules',
]);

let minifierErrors = [];

const MINIFY_OPTIONS = {
  // 去掉标签之间的缩进/换行。<pre>/<textarea>/<script>/<style> 的内容不会被折叠
  // （minifier 按标签白名单保护），行内标签（a/span/code…）之间的空白同样保留，
  // 所以像 `<span class="badge">发</span> 加密` 里的那个空格不会丢。
  collapseWhitespace: true,
  // 删掉 HTML 注释（CSS/JS 注释由 clean-css / terser 各自处理）。
  removeComments: true,
  // <style> 走 clean-css level 1（默认），只做安全压缩，不重排规则顺序。
  minifyCSS: true,
  // <script> 走 terser；默认 toplevel:false，不会改顶层标识符，
  // 且不会碰 type="application/ld+json"（非可执行 MIME，直接跳过）。
  minifyJS: true,
  // 以下几项必须保持关闭，否则会破坏 srcset/sizes 里的空格或删掉结构标签。
  removeAttributeQuotes: false,
  removeEmptyAttributes: false,
  removeOptionalTags: false,
  removeScriptTypeAttributes: false,
  removeStyleLinkTypeAttributes: false,
  // 收集 clean-css / terser 的报错；它们默认只打日志然后静默回退原文，
  // 这里改成让 job 失败。html-minifier-terser 收尾时还会用同一个回调打一条
  // 「minified in: Nms」的信息，那条要放行。
  log: (message) => {
    if (typeof message === 'string' && message.startsWith('minified in:')) return;
    minifierErrors.push(message instanceof Error ? message.message : String(message));
  },
};

async function collectHtmlFiles(dir) {
  const found = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      found.push(...(await collectHtmlFiles(join(dir, entry.name))));
    } else if (entry.isFile() && /\.html?$/i.test(entry.name)) {
      found.push(join(dir, entry.name));
    }
  }
  return found.sort();
}

// 只数「活的」<script>/<style>：注释掉的那种不算。
// 源文件和产物都先剥掉注释再数，所以注释里的标签不会让校验误报，
// 而压缩器真的把某个活标签弄丢了，两边数量依然对不上，照样拦住。
const countTags = (html) => {
  const live = html.replace(/<!--[\s\S]*?-->/g, '');
  return {
    script: (live.match(/<script\b/gi) || []).length,
    style: (live.match(/<style\b/gi) || []).length,
  };
};

const kb = (bytes) => (bytes / 1024).toFixed(2).padStart(8) + ' KB';
const pct = (before, after) => (((after - before) / before) * 100).toFixed(1) + '%';

// 整体压缩率下限。当前实测约 25%，这里故意放宽到 5%：以后某个页面被手工压缩过、
// 或者站点内容结构变了，也不会因此卡住部署；但压缩器整体失效（产物和源文件一样大）
// 依然会被拦住，不会静悄悄地把未压缩的页面发上线。
const MIN_TOTAL_SAVING = 0.05;

async function minifyFile(file) {
  const source = await readFile(file, 'utf8');
  const rel = file.startsWith(ROOT) ? file.slice(ROOT.length) : file;

  minifierErrors = [];
  let output;
  try {
    output = await minify(source, MINIFY_OPTIONS);
  } catch (error) {
    throw new Error(`${rel}: 压缩失败 — ${error.message}`);
  }
  if (minifierErrors.length) {
    throw new Error(`${rel}: 压缩器报错 —\n  ${minifierErrors.join('\n  ')}`);
  }

  const sourceTags = countTags(source);
  const outputTags = countTags(output);
  if (
    sourceTags.script !== outputTags.script ||
    sourceTags.style !== outputTags.style
  ) {
    throw new Error(
      `${rel}: 结构被破坏 — <script> ${sourceTags.script}→${outputTags.script}，` +
        `<style> ${sourceTags.style}→${outputTags.style}`
    );
  }

  const beforeRaw = Buffer.byteLength(source);
  const afterRaw = Buffer.byteLength(output);
  // 只有「变大」才拦：压缩器把文件改大了说明配置有问题。
  // 「没变」是允许的（redirects/tony-album.html 这类手工压缩过的页面本来就压不动），
  // 交给下面的整体压缩率去兜底。
  if (afterRaw > beforeRaw) {
    throw new Error(
      `${rel}: 压缩后变大了（${beforeRaw} B → ${afterRaw} B），请检查压缩配置`
    );
  }

  await writeFile(file, output, 'utf8');

  const beforeGzip = gzipSync(source, { level: 9 }).length;
  const afterGzip = gzipSync(output, { level: 9 }).length;

  console.log(`\n${rel}`);
  console.log(`  raw   ${kb(beforeRaw)} → ${kb(afterRaw)}  (${pct(beforeRaw, afterRaw)})`);
  console.log(`  gzip  ${kb(beforeGzip)} → ${kb(afterGzip)}  (${pct(beforeGzip, afterGzip)})`);

  return { rel, beforeRaw, afterRaw, beforeGzip, afterGzip };
}

const files = await collectHtmlFiles(ROOT);
if (files.length === 0) {
  console.error('::error::没有找到任何 HTML 文件，checkout 可能不完整');
  process.exit(1);
}

console.log(`压缩 ${files.length} 个 HTML 文件：`);
const results = [];
const failures = [];
for (const file of files) {
  try {
    results.push(await minifyFile(file));
  } catch (error) {
    failures.push(error.message);
    console.error(`\n::error::${error.message}`);
  }
}

if (failures.length) {
  console.error(`\n${failures.length}/${files.length} 个文件压缩失败，终止部署`);
  process.exit(1);
}

const sum = (key) => results.reduce((total, item) => total + item[key], 0);

// 没压动的文件不算错，但要看得见：手工压缩过的页面压不动是正常的，
// 真出问题时这条 warning 就是线索。
const unchanged = results.filter((item) => item.afterRaw === item.beforeRaw);
if (unchanged.length) {
  console.log(
    `\n::warning::以下文件压缩后字节数没有变化（本来就手工压缩过的话属正常；` +
      `否则说明压缩配置可能已失效）：` +
      unchanged.map((item) => item.rel).join('、')
  );
}

const totalBefore = sum('beforeRaw');
const totalAfter = sum('afterRaw');
const saving = (totalBefore - totalAfter) / totalBefore;

console.log(
  `\n合计 raw ${kb(totalBefore)} → ${kb(totalAfter)} ` +
    `(${pct(totalBefore, totalAfter)})，` +
    `gzip ${kb(sum('beforeGzip'))} → ${kb(sum('afterGzip'))} ` +
    `(${pct(sum('beforeGzip'), sum('afterGzip'))})`
);

// 整体兜底：只要压缩器整体失效（产物没变小），或者压缩率低到离谱，就不让部署。
if (saving < MIN_TOTAL_SAVING) {
  console.error(
    `::error::整体压缩率 ${(saving * 100).toFixed(1)}% 低于要求的 ` +
      `${(MIN_TOTAL_SAVING * 100).toFixed(0)}%，压缩器可能已失效，终止部署`
  );
  process.exit(1);
}

console.log('✅ HTML 压缩完成');
