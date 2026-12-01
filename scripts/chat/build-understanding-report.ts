/**
 * Build a private, offline review desk from captured chat-understanding JSON.
 *
 * Usage:
 *   bun scripts/chat/build-understanding-report.ts <input-directory>
 *
 * Reads only the named JSON files and local images in that directory. The only
 * output is <input-directory>/report.html; input records are never rewritten.
 */
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, resolve } from "node:path";

interface Message {
  ref: string;
  speaker: string;
  text: string;
  time: string;
  self: boolean;
}

interface ChatCase {
  id: string;
  title: string;
  kind: string;
  context: Message[];
  original: Message;
  later: Message[];
  imageRefs: string[];
}

interface Manifest {
  date: string;
  timezone: string;
  source: string;
  cases: ChatCase[];
  images: Record<string, { file: string; mimeType: string; sha256?: string }>;
}

const inputArgument = Bun.argv[2];
if (!inputArgument || inputArgument === "--help" || inputArgument === "-h") {
  console.log("用法：bun scripts/chat/build-understanding-report.ts <输入目录>");
  console.log("只读该目录内的 JSON 与原图，生成同目录 report.html。");
  process.exit(inputArgument ? 0 : 1);
}

const inputDirectory = resolve(inputArgument);
const outputPath = join(inputDirectory, "report.html");
const inputNames = ["manifest.json", "main.json", "blind-a.json", "blind-b.json", "blind-a-recheck.json"];
const records: Record<string, unknown> = {};
const digest = createHash("sha256");

for (const name of inputNames) {
  const raw = await Bun.file(join(inputDirectory, name)).text();
  records[name] = JSON.parse(raw);
  digest.update(name).update("\0").update(raw).update("\0");
}

const optionalNames = ["live-replay.json", "clean-shares-a.json", "clean-shares-b.json", "same-draft-gpt-review.json", "positive-control-gpt-review.json"];
for (const name of optionalNames) {
  const file = Bun.file(join(inputDirectory, name));
  if (!(await file.exists())) continue;
  const raw = await file.text();
  records[name] = JSON.parse(raw);
  digest.update(name).update("\0").update(raw).update("\0");
}

const manifest = records["manifest.json"] as Manifest;
if (!Array.isArray(manifest.cases) || new Set(manifest.cases.map(item => item.id)).size !== manifest.cases.length) {
  throw new Error("manifest.cases 必须是包含唯一 id 的场景列表。");
}

function insideInput(file: string): string {
  const path = resolve(inputDirectory, file);
  const fromInput = relative(inputDirectory, path);
  if (fromInput === ".." || fromInput.startsWith("..\\") || fromInput.startsWith("../") || isAbsolute(fromInput)) {
    throw new Error(`图片路径超出输入目录：${file}`);
  }
  return path;
}

const embeddedImages: Record<string, { url: string; file: string; sha256: string }> = {};
for (const [id, metadata] of Object.entries(manifest.images)) {
  const bytes = Buffer.from(await Bun.file(insideInput(metadata.file)).arrayBuffer());
  const hash = createHash("sha256").update(bytes).digest("hex");
  if (metadata.sha256 && metadata.sha256 !== hash) throw new Error(`原图校验失败：${id}`);
  if (!/^image\/(jpeg|png|webp|gif)$/.test(metadata.mimeType)) throw new Error(`不支持的图片类型：${metadata.mimeType}`);
  embeddedImages[id] = { url: `data:${metadata.mimeType};base64,${bytes.toString("base64")}`, file: metadata.file, sha256: hash };
}

const cropPath = "images/utf8-detail.png";
const cropFile = Bun.file(insideInput(cropPath));
let utf8Crop: string | null = null;
if (await cropFile.exists()) {
  const bytes = Buffer.from(await cropFile.arrayBuffer());
  utf8Crop = `data:image/png;base64,${bytes.toString("base64")}`;
}

const datasetHash = digest.digest("hex");
const payload = {
  manifest,
  main: records["main.json"],
  blindA: records["blind-a.json"],
  blindB: records["blind-b.json"],
  recheck: records["blind-a-recheck.json"],
  live: records["live-replay.json"] ?? null,
  cleanA: records["clean-shares-a.json"] ?? null,
  cleanB: records["clean-shares-b.json"] ?? null,
  sameDraft: records["same-draft-gpt-review.json"] ?? null,
  positiveControl: records["positive-control-gpt-review.json"] ?? null,
  images: embeddedImages,
  utf8Crop,
  datasetHash,
  generatedAt: new Date().toISOString(),
};

// Apply the same pseudonym to a nickname fragment left inside nested QQ quotes.
// Keep the source JSON untouched. Do not alter actual image pixels.
const dataJson = JSON.stringify(payload)
  .replaceAll("千秋伟业必有核心，万山磅礴必看…", "群友A（引用已截断）")
  .replaceAll("<", "\\u003c")
  .replaceAll("\u2028", "\\u2028")
  .replaceAll("\u2029", "\\u2029");

const css = String.raw`
:root{color-scheme:light;--bg:#f4f5f3;--paper:#fff;--ink:#202a27;--muted:#59665f;--line:#d4dbd6;--control:#7c8c83;--accent:#1f5749;--soft:#edf4ef;--warning:#704413;--warning-bg:#fff6e7;--focus:#98620d;--radius:8px;--space:8px;font-family:"Segoe UI","Microsoft YaHei UI","Microsoft YaHei","PingFang SC",sans-serif;font-size:15px;line-height:1.7}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink)}button,input,select,textarea{font:inherit;color:inherit}button,a,input,select,textarea,summary{-webkit-tap-highlight-color:transparent}button,summary{cursor:pointer}button{min-height:44px;border:1px solid var(--control);border-radius:6px;padding:8px 13px;background:var(--paper);line-height:1.4}button:hover{background:var(--soft)}button:disabled{cursor:default;color:#59665f;background:#edf0ed;border-color:var(--line)}button[aria-pressed=true]{color:#fff;background:var(--accent);border-color:var(--accent)}:focus-visible{outline:3px solid var(--focus);outline-offset:3px}a{color:var(--accent);text-underline-offset:3px;text-decoration-thickness:1px;overflow-wrap:anywhere}input,select,textarea{border:1px solid var(--control);border-radius:6px;background:#fff;min-height:44px;padding:9px 11px;font-size:16px;caret-color:var(--accent);accent-color:var(--accent)}textarea{width:100%;min-height:88px;resize:vertical}input{width:100%}select{max-width:100%;width:100%}::selection{background:#c3dfce;color:#163d31}*{scrollbar-color:#87998e #edf0ed;scrollbar-width:thin}h1,h2,h3,p,figure{margin:0}h1{font-size:26px;line-height:1.35;letter-spacing:-.5px}h2{font-size:22px;line-height:1.5}h3{font-size:17px;line-height:1.5}p+p{margin-top:10px}small,.caption{font-size:12px;color:var(--muted)}code{font-family:Consolas,"SFMono-Regular",monospace;background:#edf0eb;border-radius:3px;padding:1px 4px;white-space:nowrap;color:#24332b}pre{font:13px/1.65 Consolas,"SFMono-Regular",monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:8px 0 0}details>summary{list-style-position:inside;min-height:44px;padding:10px 0;color:var(--accent);font-weight:600}details[open]>summary{margin-bottom:8px}fieldset{padding:0;margin:0;border:0;min-width:0}legend{padding:0;margin-bottom:7px;font-size:12px;color:var(--muted)}.skip{position:fixed;top:8px;left:8px;z-index:10;transform:translateY(-150%);padding:10px 16px;background:#fff;border:2px solid var(--accent)}.skip:focus{transform:none}.page{max-width:1840px;margin:0 auto;padding:28px 32px 40px}.masthead{display:flex;align-items:flex-start;justify-content:space-between;gap:24px}.kicker{font-size:12px;font-weight:600;color:var(--accent);margin-bottom:5px;letter-spacing:1px}.subtitle{color:var(--muted);margin-top:8px;max-width:750px}.export-area{display:flex;flex-direction:column;align-items:flex-end;gap:6px;flex-shrink:0}.primary{background:var(--accent);color:#fff;border-color:var(--accent)}.primary:hover{background:#18483c}.method{margin:22px 0 24px;padding:14px 18px;background:#eaf0eb;border-left:3px solid var(--accent);font-size:14px;line-height:1.75}.method p+p{margin-top:5px}.status-text{font-weight:600;color:var(--accent)}.storage-warning{padding:12px 16px;margin-top:12px;background:var(--warning-bg);border-left:3px solid var(--warning);color:var(--warning)}.workspace{display:grid;grid-template-columns:212px minmax(0,1fr);gap:28px;align-items:start}.sidebar{position:sticky;top:16px;max-height:calc(100vh - 32px);overflow-y:auto;padding:0 5px 8px 0}.nav-box>summary{padding-top:0;font-size:16px;color:var(--ink)}.field-label{display:block;font-size:12px;color:var(--muted);margin:13px 0 5px}.scene-list{display:grid;gap:5px;margin-top:16px}.scene-button{display:flex;gap:11px;text-align:left;min-height:70px;padding:10px 11px;border-color:transparent;background:transparent;align-items:flex-start}.scene-button[aria-current=true]{border-color:#99b5a6;background:var(--soft);box-shadow:inset 3px 0 0 var(--accent)}.scene-number{font-family:Consolas,monospace;font-size:12px;color:var(--muted);margin-top:3px;flex-shrink:0}.scene-name{font-size:14px;line-height:1.55}.scene-kind{display:block;margin-top:4px;font-size:12px;color:var(--muted)}.nav-count{font-size:12px;color:var(--muted);margin:11px 0 0}.empty-nav{padding:14px 0;color:var(--muted)}main{min-width:0}.case-heading{display:flex;gap:20px;justify-content:space-between;align-items:flex-start;margin-bottom:16px}.case-index{font-size:12px;color:var(--muted);font-variant-numeric:tabular-nums;margin-bottom:4px}.pager{display:flex;gap:6px;flex-shrink:0}.pager button{padding:8px 12px}.section-label{font-size:14px;font-weight:600;margin-bottom:10px}.material{border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:14px 0;margin-bottom:22px}.material>summary{padding:0;min-height:32px;color:var(--ink)}.material[open]>summary{margin-bottom:15px}.context-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(220px,.66fr);gap:24px;align-items:start}.context-grid.no-images{grid-template-columns:1fr}.messages{display:grid;gap:14px}.message{border-left:2px solid var(--line);padding-left:12px}.message.self{border-color:#8ca89a}.message-meta{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap;color:var(--muted);font-size:12px;line-height:1.6;margin-bottom:4px}.speaker{font-weight:600;color:var(--ink);font-size:13px}.message-text{font-size:14px;line-height:1.75;white-space:pre-wrap;overflow-wrap:anywhere}.message-ref{font-family:Consolas,monospace}.media-list{display:grid;gap:16px}.image-button{display:block;width:100%;border:1px solid var(--line);padding:10px;background:#eef1ed;border-radius:6px;min-height:100px}.image-button:hover{background:#e4ebe5}.image-button img{display:block;max-width:100%;width:auto;height:auto;max-height:330px;margin:0 auto;object-fit:contain}.image-caption{font-size:12px;color:var(--muted);margin-top:6px}.image-caption span{display:block}.later{margin-top:16px;border-top:1px dashed var(--line);padding-top:3px}.later summary{font-size:14px}.no-later{color:var(--muted);font-size:14px}.comparison-label{display:flex;justify-content:space-between;gap:18px;align-items:baseline;margin-bottom:10px}.comparison-label p{font-size:12px;color:var(--muted)}.comparison{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border:1px solid var(--line);border-radius:var(--radius);background:var(--paper);overflow:clip}.comparison.has-live{grid-template-columns:repeat(5,minmax(0,1fr))}.output-column{padding:18px 16px;min-width:0;display:flex;flex-direction:column;border-right:1px solid var(--line)}.output-column:last-child{border-right:0}.column-header{border-bottom:1px solid var(--line);padding-bottom:14px;margin-bottom:14px}.column-subtitle{color:var(--muted);font-size:12px;margin-top:4px;line-height:1.65}.badge{display:inline-block;padding:2px 7px;background:#edf1ed;color:#3c4f42;font-size:12px;border-radius:4px;margin-bottom:8px;font-weight:600}.badge.reply{background:#e5f0e8;color:#25533c}.badge.silent{background:#edf0ef;color:#4a5b50}.badge.research,.badge.clarify{background:#fff1d8;color:#704413}.block-label{font-size:12px;font-weight:600;color:var(--muted);margin:0 0 7px}.response-text{font-size:16px;line-height:1.8;white-space:pre-wrap;overflow-wrap:anywhere}.response-wrap{border-left:3px solid #8eac9c;padding-left:11px;margin-bottom:18px}.original .response-wrap{border-color:#8f9791}.silent-state{font-size:16px;font-weight:600;color:#42574b}.understanding{font-size:14px;line-height:1.8;overflow-wrap:anywhere;white-space:pre-wrap}.record-details{margin:12px 0 18px;font-size:13px;line-height:1.8}.record-details>summary{font-size:13px;padding:6px 0}.record-details ul{padding-left:19px;margin:9px 0}.record-details li+li{margin-top:6px}.record-details .block-label{margin-top:12px}.record-details a{display:block;margin-top:6px}.review-control{margin-top:auto;padding-top:16px;border-top:1px solid var(--line)}.rating-buttons{display:grid;grid-template-columns:1fr 1fr;gap:6px}.rating-button{font-size:13px;padding:8px 6px;min-height:44px;white-space:nowrap}.rating-hint{font-size:12px;color:var(--muted);margin-top:6px}.case-note{margin-top:20px}.case-note label{display:block;font-size:14px;font-weight:600;margin-bottom:7px}.case-note p{font-size:12px;color:var(--muted);margin-top:5px}.correction{margin-bottom:20px;border:1px solid #c8a16d;border-left:4px solid var(--warning);background:var(--warning-bg);border-radius:6px;padding:16px 18px;color:#513a1e}.correction h3{color:var(--warning);margin-bottom:8px}.correction p{font-size:14px;line-height:1.8}.correction .code-line{font-size:15px;margin:10px 0;line-height:2}.correction .image-button{margin:12px 0 7px;background:#fff;border-color:#d2b68b}.correction .image-button img{max-height:none;width:100%}.correction>details{margin-top:9px}.correction>details>summary{color:var(--warning);font-size:14px}.correction code{background:#f0e5d4;color:#513a1e}.file-note{font-size:12px;color:var(--muted);margin-top:20px;line-height:1.8}.file-note details{margin-top:4px}.file-note summary{font-size:12px;padding:4px 0}.notice-empty{font-size:14px;color:var(--muted);padding:14px 0}.footnote{font-size:12px;color:var(--muted);margin-top:26px;padding-top:16px;border-top:1px solid var(--line)}.source-inputs{white-space:pre-wrap;overflow-wrap:anywhere}.image-dialog{padding:0;border:1px solid var(--control);border-radius:8px;max-width:min(920px,calc(100vw - 32px));width:fit-content;max-height:90vh;overflow:auto;background:#fff;color:var(--ink)}.image-dialog::backdrop{background:rgb(14 27 20 / 65%)}.dialog-header{position:sticky;top:0;background:#fff;border-bottom:1px solid var(--line);padding:10px 14px;display:flex;align-items:center;justify-content:space-between;gap:20px;z-index:1}.dialog-header h2{font-size:16px}.dialog-media{padding:14px}.dialog-media img{display:block;max-width:100%;height:auto;width:auto;margin:0 auto}.visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}[hidden]{display:none!important}
@media(max-width:1399px){.comparison.has-live{grid-template-columns:repeat(4,minmax(0,1fr))}.comparison.has-live .output-column{border-bottom:1px solid var(--line)}.comparison.has-live .output-column:nth-child(4){border-right:0}.comparison.has-live .output-column:nth-child(5){grid-column:1/-1;border-right:0}}
@media(max-width:1199px){.page{padding:24px}.workspace{grid-template-columns:190px minmax(0,1fr);gap:24px}.comparison,.comparison.has-live{grid-template-columns:repeat(2,minmax(0,1fr))}.comparison .output-column{border-right:1px solid var(--line);border-bottom:1px solid var(--line)}.comparison .output-column:nth-child(2n){border-right:0}.comparison .output-column:last-child{border-bottom:0}.context-grid{grid-template-columns:1fr}.media-list{grid-template-columns:repeat(auto-fit,minmax(180px,1fr))}.image-button img{max-height:280px}}
@media(max-width:900px){.page{padding:22px 20px 32px}.workspace{grid-template-columns:1fr;gap:18px}.sidebar{position:static;max-height:none;overflow:visible;padding:0}.nav-box{border-top:1px solid var(--line);border-bottom:1px solid var(--line);padding:10px 0}.nav-box>summary{padding:0;min-height:28px}.scene-list{grid-template-columns:1fr 1fr}.filter-row{display:grid;grid-template-columns:1fr 1fr;gap:12px}.field-label{margin-top:10px}.method{margin-bottom:18px}.comparison-label{align-items:flex-start;flex-direction:column;gap:2px}.case-heading{gap:12px}.media-list{grid-template-columns:1fr}}
@media(max-width:760px){:root{font-size:16px}.page{padding:20px 16px 28px}.masthead{display:block}.masthead h1{font-size:25px}.subtitle{font-size:14px}.export-area{align-items:flex-start;margin-top:16px;flex-direction:row;align-items:center;gap:12px;flex-wrap:wrap}.method{margin-top:18px;padding:12px 14px}.comparison,.comparison.has-live{grid-template-columns:1fr}.comparison .output-column{border-right:0!important;border-bottom:1px solid var(--line);padding:18px}.comparison .output-column:last-child{border-bottom:0}.case-heading{display:block}.pager{margin-top:12px}.pager button{flex:1}.case-heading h2{font-size:21px}.scene-list{grid-template-columns:1fr}.scene-button{min-height:60px}.context-grid{gap:18px}.message-text,.understanding{font-size:15px}.image-button img{max-height:360px}.comparison-label p{font-size:13px}.rating-buttons{grid-template-columns:repeat(4,minmax(0,1fr))}.rating-button{font-size:13px}.correction{padding:14px}.correction .code-line{font-size:13px}.correction code{white-space:normal;overflow-wrap:anywhere}.dialog-header{gap:10px}.dialog-media{padding:8px}.image-dialog{max-width:calc(100vw - 16px)}.file-note{overflow-wrap:anywhere}}
@media(max-width:360px){.rating-buttons{grid-template-columns:1fr 1fr}.export-area{display:block}.export-area .caption{margin-top:6px}.filter-row{grid-template-columns:1fr}}
.material>summary,.nav-box>summary{min-height:44px}.badge.error,.badge.failed,.badge.timeout,.badge.pending{background:var(--warning-bg);color:var(--warning)}
.verification-note{margin:-8px 0 22px;border-left:3px solid var(--warning);background:var(--warning-bg);padding:2px 16px;color:#513a1e;font-size:14px}.verification-note>summary{color:var(--warning)}.verification-note p{margin-bottom:12px}.run-failure{padding:10px 12px;background:var(--warning-bg);color:#513a1e;border-left:3px solid var(--warning);font-size:14px;line-height:1.8;white-space:pre-wrap;overflow-wrap:anywhere;margin-bottom:14px}.draft-block{margin-bottom:16px}.draft-block p{font-size:14px;line-height:1.8;white-space:pre-wrap;overflow-wrap:anywhere}.draft-block .block-label{margin-top:10px}.attempt-block{border-top:1px dashed var(--line);padding-top:12px;margin-top:12px}
@media(min-width:901px){.sidebar{padding:4px 6px 8px}}
input::placeholder,textarea::placeholder{color:var(--muted);opacity:1}
.column-subtitle{overflow-wrap:anywhere;white-space:pre-wrap}
*{scrollbar-color:var(--control) var(--bg)}
.supplement{margin-top:24px;padding-top:20px;border-top:2px solid var(--line)}.supplement h3{margin-bottom:8px;font-size:19px}.supplement-intro{color:var(--muted);font-size:14px;line-height:1.8;margin-bottom:14px}.comparison.isolated-comparison{grid-template-columns:repeat(2,minmax(0,1fr))}.review-disagreement{margin:20px 0;padding:18px;border:1px solid #c8a16d;border-left:4px solid var(--warning);border-radius:6px;background:var(--warning-bg)}.review-disagreement>h3{color:var(--warning);font-size:20px;line-height:1.6;margin:5px 0 12px}.review-disagreement>p{font-size:14px;line-height:1.8}.same-draft-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px;margin-top:16px}.same-draft-cell{min-width:0;padding:16px;background:var(--paper);border:1px solid #d2b68b;border-radius:6px}.same-draft-cell .understanding{white-space:pre-wrap}.same-draft-cell .response-wrap{margin-bottom:12px}.same-draft-cell h4{font-size:15px;line-height:1.6;margin:0 0 12px}.review-disagreement .record-details{margin-bottom:0}.review-disagreement>.record-details>summary{color:var(--warning)}
@media(max-width:760px){.comparison.isolated-comparison,.same-draft-grid{grid-template-columns:1fr}.review-disagreement{padding:14px}.same-draft-cell{padding:14px}}
@media(prefers-reduced-motion:reduce){html{scroll-behavior:auto}}
@media(forced-colors:active){button[aria-pressed=true],.scene-button[aria-current=true]{outline:2px solid Highlight}.comparison,.correction{border:1px solid CanvasText}}
@media print{.sidebar,.export-area,.pager,.review-control,.case-note,.skip,.footnote,.image-dialog{display:none}.page{max-width:none;padding:0}.workspace{display:block}.comparison{display:block}.output-column{break-inside:avoid;border-bottom:1px solid #888}.material{break-inside:avoid}.method{background:#fff}.case-heading{margin-top:15px}}
`;

const clientScript = String.raw`
(function(){
  'use strict';
  window.addEventListener('error',function(event){var error=document.getElementById('render-error');error.hidden=false;error.textContent='页面呈现未完成：'+(event.message||'未知错误')+'。请保留本文件与原始 JSON，暂勿把空白区域当成模型的沉默。';});
  var data=JSON.parse(document.getElementById('report-data').textContent);
  var cases=data.manifest.cases;
  var storageKey='coc-chat-understanding-review-v1:'+data.manifest.date+':'+data.datasetHash;
  var state={judgments:{},notes:{},active:cases[0].id};
  var saveWorks=true;
  try { var saved=JSON.parse(localStorage.getItem(storageKey)||'null'); if(saved&&typeof saved==='object'){state.judgments=saved.judgments||{};state.notes=saved.notes||{};if(cases.some(function(c){return c.id===saved.active;}))state.active=saved.active;} }
  catch(error){ saveWorks=false; }
  var requestedCase=new URLSearchParams(location.search).get('case');
  if(cases.some(function(c){return c.id===requestedCase;}))state.active=requestedCase;
  var labels=['贴题','不贴题','该沉默','没读懂'];
  var imageDescriptions={
    'img-ebce740d':'纪念品展台。中央为带国旗、笑脸与中国航天字样的白色毛绒火箭：圆长主体，底部两侧有圆润突出部件；周围还有熊玩偶、茶具与航天文创。',
    'img-85facb8e':'游戏资源卡片，标题标注塞尔达时之笛重制版V1.0.0、预购特典、全DLC与模拟器整合版。标签包含PC PLAY、Switch2模拟器整合版，底部为36分钟前及免费。',
    'img-91906c52':'UTF-8梗图。最初的E691B8 E691B8 E5B0BE E5B7B4被解作摸摸尾巴；最后改成E691B8 E691B8 E9B8A1 E5B7B4。底部AI摘要说明E9 B8 A1对应鸡。'
  };
  var actionNames={reply:'发言',silent:'沉默',clarify:'澄清',research:'查证',error:'未完成',failed:'未完成',timeout:'未完成 · 超时',pending:'尚未完成'};
  var columns=[{id:'original',label:'线上 bot 原答',scope:'真实记录'},{id:'main',label:'主代理 · 非盲评',scope:'已看原答与后续反馈'},{id:'blindA',label:'独立 A · 初答',scope:'匿名上下文与原图'},{id:'blindB',label:'独立 B · 初答',scope:'匿名上下文与原图'}];
  if(data.live)columns.push({id:'live',label:'修改后实测',scope:'受控重放 · QQ 替身交付 · 待人工验收'});
  var cleanColumns=[{id:'cleanA',label:'隔离复测 A',scope:'全新 fork-none 代理 · 仅三条分享与原图'},{id:'cleanB',label:'隔离复测 B',scope:'全新 fork-none 代理 · 仅三条分享与原图'}];
  var sameDraftColumn={id:'sameDraftCandidate',label:'同稿复核候选原稿'};
  var positiveControlColumn={id:'positiveControlCandidate',label:'正向对照的实际候选'};
  var reviewColumns=columns.concat(cleanColumns.filter(function(col){return !!data[col.id];}));
  if(data.sameDraft)reviewColumns.push(sameDraftColumn);
  if(data.positiveControl)reviewColumns.push(positiveControlColumn);
  function escape(value){return String(value==null?'':value).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
  // Only template-owned markup enters innerHTML. Untrusted body text is filled
  // into these empty nodes with textContent after the template is mounted.
  var textSlots=new Map();var nextTextSlot=0;
  function text(value){var id=String(++nextTextSlot);textSlots.set(id,String(value==null?'':value));return '<span data-text-slot="'+id+'"></span>';}
  function attr(value){return escape(value);}
  function fillText(root){root.querySelectorAll('[data-text-slot]').forEach(function(node){var id=node.dataset.textSlot;node.textContent=textSlots.get(id)||'';textSlots.delete(id);node.removeAttribute('data-text-slot');});}
  function assertTextReady(root){var nodes=Array.from(root.querySelectorAll('.message-text,.response-text,.understanding,.column-header h3'));if(!nodes.length||nodes.some(function(node){return !node.textContent.trim();}))throw new Error('原对话或对照列的文字没有正确填入');root.dataset.textReady='true';}
  function setStorageWarning(){var warning=document.getElementById('storage-warning');warning.hidden=saveWorks;}
  function save(){try{localStorage.setItem(storageKey,JSON.stringify(state));saveWorks=true;}catch(error){saveWorks=false;}setStorageWarning();updateCount();}
  function caseReviewed(id){return Object.keys(state.judgments[id]||{}).some(function(key){return !!state.judgments[id][key];});}
  function updateCount(){document.getElementById('review-count').textContent=cases.filter(function(c){return caseReviewed(c.id);}).length+' / '+cases.length+' 例已标注';}
  function kindName(kind){return kind==='text'?'纯文字':kind==='text-image'?'文字与图片':'图片';}
  function matches(c){var query=document.getElementById('search').value.trim().toLocaleLowerCase();var kind=document.getElementById('kind-filter').value;var review=document.getElementById('review-filter').value;var corpus=c.title+' '+c.context.map(function(m){return m.text;}).join(' ')+' '+c.original.text;return(!query||corpus.toLocaleLowerCase().includes(query))&&(kind==='all'||(kind==='image'?c.imageRefs.length>0:c.imageRefs.length===0))&&(review==='all'||(review==='reviewed'?caseReviewed(c.id):!caseReviewed(c.id)));}
  function renderNav(){var visible=cases.filter(matches);document.getElementById('nav-count').textContent='显示 '+visible.length+' / '+cases.length+' 例';var nav=document.getElementById('scene-list');nav.innerHTML=visible.length?visible.map(function(c){var index=cases.indexOf(c)+1;return '<button class="scene-button" type="button" data-case="'+attr(c.id)+'" aria-current="'+(c.id===state.active?'true':'false')+'"><span class="scene-number">'+String(index).padStart(2,'0')+'</span><span class="scene-name">'+text(c.title)+'<span class="scene-kind">'+kindName(c.kind)+(caseReviewed(c.id)?' · 已有标注':'')+'</span></span></button>';}).join(''):'<div class="empty-nav">没有匹配场景。<br>可调整关键词或筛选条件。</div>';fillText(nav);}
  function message(m){return '<article class="message'+(m.self?' self':'')+'"><div class="message-meta"><span class="speaker">'+text(m.speaker)+'</span><time>'+text(m.time)+'</time><span class="message-ref">'+text(m.ref)+'</span></div><p class="message-text">'+text(m.text)+'</p></article>';}
  function imageButton(id){var image=data.images[id];if(!image)return '<p class="notice-empty">这条记录引用的图片未纳入本次素材：'+text(id)+'</p>';return '<figure><button class="image-button" type="button" data-image="'+attr(id)+'" aria-label="查看真实原图 '+attr(id)+'"><img src="'+attr(image.url)+'" alt="'+attr(imageDescriptions[id]||'本例真实原图 '+id)+'"></button><figcaption class="image-caption">真实原图 · '+text(id)+'<span>点击放大；按 Esc 关闭。</span></figcaption></figure>';}
  function sourceRecord(column,id){if(column==='original')return null;var record=data[column];if(!record)return null;var list=Array.isArray(record)?record:Array.isArray(record.cases)?record.cases:Array.isArray(record.results)?record.results:[];var found=list.find(function(item){return item.id===id||item.caseId===id;})||null;if(column==='live'&&found&&found.latest&&typeof found.latest==='object'&&!Array.isArray(found.latest))return Object.assign({},found,found.latest,{attempts:found.attempts||found.latest.attempts});return found;}
  function appendLiveScope(root){if(!data.live)return;var details=document.createElement('details');details.className='file-note';var summary=document.createElement('summary');summary.textContent='修改后实测的设置、范围与原始元数据';details.appendChild(summary);var explanation=document.createElement('p');explanation.textContent='这次受控重放使用的模型、角色与上下文范围见下方记录；缺少的历史、记忆或实际图像输入不能由本页补造。运行成功、静默和理解正确是不同的观察。';details.appendChild(explanation);var pre=document.createElement('pre');var metadata={};Object.keys(data.live).forEach(function(key){if(key!=='cases'&&key!=='results')metadata[key]=data.live[key];});pre.textContent=JSON.stringify(metadata,null,2);details.appendChild(pre);root.appendChild(details);}
  function readable(value){return typeof value==='string'?value:JSON.stringify(value,null,2);}
  function liveIdentity(record){var timeout=record.timeoutMs;var timeoutText=timeout!=null?'<p class="column-subtitle">本次有界预算：'+text(Number.isFinite(Number(timeout))?Number(timeout)/1000+' 秒（timeoutMs='+timeout+'）':readable(timeout))+'</p>':'';return '<p class="column-subtitle">运行标记：'+text(record.label||'未注明')+'</p><p class="column-subtitle">决策引擎：'+text(readable(record.engine||record.decisionEngine||record.model||'记录未注明；不按根 model 推断'))+'</p>'+(record.reviewModel?'<p class="column-subtitle">复核模型：'+text(readable(record.reviewModel))+'</p>':'')+timeoutText+(Number(timeout)===480000?'<p class="column-subtitle">480 秒是本次有界验收预算；实际生产配置为 900 秒，二者不相同。</p>':'');}
  function liveError(record){var error=record.error||record.errorMessage;return error?'<p class="run-failure">'+text(readable(error))+'</p>':'';}
  function liveDraft(record){var draft=record.draftExcerpts||record.drafts||record.draft||record.blockedDrafts||record.latestDraft;if(draft&&(!Array.isArray(draft)||draft.length)){var items=Array.isArray(draft)?draft:[draft];return '<div class="draft-block"><p class="block-label">可得草稿摘录 · 不代表已发送</p>'+items.map(function(item){return '<p>'+text(readable(item))+'</p>';}).join('')+'</div>';}return record.error?'<p class="column-subtitle">本条记录未附草稿摘录。</p>':'';}
  function liveHash(record){return record.implementationHashes?'<details class="record-details"><summary>此尝试的实现哈希</summary><pre>'+text(readable(record.implementationHashes))+'</pre></details>':'';}
  function liveAttempt(record,title){
    var out='<p class="block-label">'+text(title)+'</p>'+liveIdentity(record)+liveError(record);
    var reply=record.reply!=null?record.reply:record.deliveredReply!=null?record.deliveredReply:record.response;
    if(reply)out+='<p class="block-label">本次 QQ 替身真实交付 · 原话保留</p><div class="response-wrap"><p class="response-text">'+text(readable(reply))+'</p></div>';
    else if(record.action==='reply')out+='<p class="column-subtitle">此尝试标记为发言，但未附实际交付原话。</p>';
    else if(record.action==='silent')out+='<p class="column-subtitle">此尝试记录为沉默；不据此判定理解或分寸合格。</p>';
    if(['error','failed','timeout','pending'].includes(record.action))out+='<p class="column-subtitle">本次未完成，不能按主动沉默计。</p>';
    return out+liveDraft(record)+liveHash(record);
  }
  function liveEvidence(record){var out=liveDraft(record)+liveHash(record);var attempts=record.attempts||record.previousAttempts;if(Array.isArray(attempts))out+=attempts.map(function(attempt,index){return '<section class="attempt-block">'+liveAttempt(attempt,'保留的运行尝试 '+(index+1)+' · '+(actionNames[attempt.action]||attempt.action||attempt.status||'状态见记录'))+'</section>';}).join('');return out;}
  function sources(record){return (Array.isArray(record.sources)?record.sources:[]).map(function(source){var url=typeof source==='string'?source:source&&source.url;if(!/^https?:\/\//i.test(url||''))return '<p>'+text(typeof source==='string'?source:JSON.stringify(source))+'</p>';return '<a target="_blank" rel="noopener noreferrer" href="'+attr(url)+'">'+text(url)+'</a>';}).join('');}
  function ratings(column,id,disabled){if(disabled)return '';var choice=(state.judgments[id]||{})[column.id];return '<fieldset class="review-control" aria-label="'+attr(column.label)+'的个人判断"><legend>我的判断 · 可再次点击取消</legend><div class="rating-buttons">'+labels.map(function(label){return '<button class="rating-button" type="button" data-rate="'+attr(column.id)+'" data-label="'+attr(label)+'" aria-pressed="'+(choice&&choice.label===label?'true':'false')+'">'+label+'</button>';}).join('')+'</div></fieldset>';}
  function column(column,c){
    var content='';
    var record=sourceRecord(column.id,c.id);
    var missing=column.id!=='original'&&!record;
    var errorAction=false;
    if(column.id==='original'){
      content='<span class="badge">已发送</span><p class="block-label">'+text(c.original.time)+' · '+text(c.original.ref)+'</p><div class="response-wrap"><p class="response-text">'+text(c.original.text)+'</p></div><p class="column-subtitle">来自当时真实群聊记录，未改写原句。昵称及嵌套引用中的昵称统一化名。</p>';
    }else if(missing){
      content='<p class="notice-empty">'+(column.id==='live'?'此例没有修改后实测记录，尚未验收。':'此列缺少该场景的记录。')+'</p>';
    }else{
      var action=record.action||record.decision||'unrecorded';
      var reply=record.reply;
      if(reply==null)reply=record.response;
      if(reply==null)reply=record.output;
      if(typeof reply==='object')reply=JSON.stringify(reply,null,2);
      errorAction=['error','failed','timeout','pending'].includes(action);
      content='<span class="badge '+attr(action)+'">'+text(actionNames[action]||action)+'</span>';
      if(column.id==='live')content+='<p class="block-label">默认展示：本例最新实测记录</p>'+liveIdentity(record);
      if(errorAction)content+='<p class="run-failure">本轮未完成，尚未验收；不能按主动沉默计。</p>';
      if(column.id==='live')content+=liveError(record);
      if(!errorAction||reply){
        content+='<p class="block-label">'+(column.id==='live'?(errorAction?'记录的交付片段':'实测输出'):'准备发送')+'</p><div class="response-wrap">'+(action==='silent'?'<p class="silent-state">保持沉默</p>':'<p class="response-text">'+text(reply||'未记录回复文本')+'</p>')+'</div>';
      }
      if(record.understanding)content+='<p class="block-label">记录中的理解</p><p class="understanding">'+text(record.understanding)+'</p>';
      if((column.id==='cleanA'||column.id==='cleanB')&&record.uncertainty)content+='<p class="block-label">不确定性 · 原记录</p><p class="understanding">'+text(record.uncertainty)+'</p>';
      if(column.id==='live')content+='<p class="column-subtitle">复核 PASS 与是否读懂、是否该发言要分别判断。若尝试的实现哈希不同，不能当成只改提示词的 A/B 实验。</p>'+liveEvidence(record);
      var extras={};
      Object.keys(record).forEach(function(key){if(!['id','caseId','understanding','action','decision','reply','response','output','uncertainty','evidence','sources','draftExcerpts','drafts','draft','blockedDrafts','latestDraft','error','errorMessage','attempts','previousAttempts','implementationHashes','label'].includes(key))extras[key]=record[key];});
      content+='<details class="record-details"><summary>不确定性与依据</summary><p class="block-label">不确定性</p><p>'+text(record.uncertainty||'记录未单独说明。')+'</p>';
      if(Array.isArray(record.evidence)&&record.evidence.length)content+='<p class="block-label">记录的依据</p><ul>'+record.evidence.map(function(e){return '<li>'+text(readable(e))+'</li>';}).join('')+'</ul>';
      if(Array.isArray(record.sources)&&record.sources.length)content+='<p class="block-label">实际使用的来源</p>'+sources(record);
      if(Object.keys(extras).length)content+='<p class="block-label">实测附加记录</p><pre>'+text(JSON.stringify(extras,null,2))+'</pre>';
      content+='</details>';
    }
    return '<section class="output-column '+attr(column.id)+'" aria-label="'+attr(column.label)+'"><header class="column-header"><h3>'+text(column.label)+'</h3><p class="column-subtitle">'+text(column.scope)+'</p></header>'+content+ratings(column,c.id,missing||(column.id==='live'&&errorAction))+'</section>';
  }
  function isolatedRetest(c){
    if(!['plush-share','mod-share','game-status'].includes(c.id)||(!data.cleanA&&!data.cleanB))return '';
    return '<section class="supplement" aria-label="无原答输入的隔离复测"><h3>无原答输入的隔离复测</h3><p class="supplement-intro">两名全新 fork-none 代理只收到三条分享场景及相同原图，没有目标原答、后续反馈或修复方案。这里单独保留新原话和不确定性；上方首轮四列初答继续保留。</p><div class="comparison isolated-comparison">'+cleanColumns.map(function(col){return column(col,c);}).join('')+'</div><details class="record-details"><summary>本次隔离复测的输入声明</summary>'+cleanColumns.filter(function(col){return !!data[col.id];}).map(function(col){return '<p class="source-inputs"><strong>'+text(data[col.id].agent)+'</strong><br>'+text(data[col.id].inputs)+'</p>';}).join('')+'</details></section>';
  }
  function sameDraftReview(c){
    var review=data.sameDraft;
    if(!review)return '';
    var pathParts=String(review.sourceReportPath||'').split(/[\\/]/);
    var matched=cases.find(function(item){return pathParts.includes(item.id);});
    var target=review.caseId||review.id||(matched&&matched.id);
    if(target!==c.id)return '';
    var swe=review.originalReviewerApproved===true?'PASS':review.originalReviewerApproved===false?'REVISE':'未记录';
    var codex=review.result&&review.result.approved===true?'PASS':review.result&&review.result.approved===false?'REVISE':'未记录';
    var feedback=review.result&&review.result.feedback||review.answer||'未附逐字反馈。';
    var metadata={};
    Object.keys(review).forEach(function(key){if(!['sourceDraft','originalSourceBrief','answer','result'].includes(key))metadata[key]=review[key];});
    return '<section class="review-disagreement" aria-label="完全相同候选与上下文的同稿复核"><p class="block-label">附加实验 · 同稿复核分歧</p><h3>完全相同候选与上下文：SWE '+text(swe)+' / Codex '+text(codex)+'</h3><p>复用已记录的同一决策提示、原 sourceBrief、候选与实际视觉输入块；没有把人工结论加进模型输入。这里只呈现同稿复核记录，不据此自评分或计算总体正确率。</p><p class="caption">本例视觉输入块：'+text(review.visualInputBlocks)+'；额外判定请求次数：'+text(review.attemptsRequested)+'；源角色与日期保持不变：'+text(review.sourceRoleAndDateUnchanged===true?'是':'记录未确认')+'。</p><div class="same-draft-grid"><section class="same-draft-cell"><h4>完全相同的候选原稿 · 未改写</h4><div class="response-wrap"><p class="response-text">'+text(review.sourceDraft||'未附候选原稿。')+'</p></div>'+ratings(sameDraftColumn,c.id,false)+'</section><section class="same-draft-cell"><h4>原 sourceBrief · 未改写</h4><p class="understanding">'+text(review.originalSourceBrief||'未附 sourceBrief。')+'</p></section><section class="same-draft-cell"><h4>SWE 原复核：'+text(swe)+'</h4><p class="understanding">'+text(review.originalReviewerFeedback||review.sweFeedback||'此对照文件保存了原复核 approved 标记，未附 SWE 逐字反馈；不代造反馈。')+'</p></section><section class="same-draft-cell"><h4>Codex 同稿复核：'+text(codex)+'</h4><p class="column-subtitle">'+text(review.model||'未注明模型')+' · '+text(review.effort||'未注明 effort')+'</p><p class="understanding">'+text(feedback)+'</p></section></div><details class="record-details"><summary>来源路径、输入哈希与原始答复</summary><pre>'+text(JSON.stringify(metadata,null,2))+'</pre><p class="block-label">Codex 原始答复</p><pre>'+text(review.answer||'未附原始答复。')+'</pre></details></section>';
  }
  function positiveControlReview(c){
    var review=data.positiveControl;
    if(!review)return c.id==='mod-feedback'&&data.sameDraft?'<section class="supplement"><h3>正向对照：尚无结果，未验</h3><p class="supplement-intro">当前目录没有正向对照记录，不代造 PASS。</p></section>':'';
    var pathParts=String(review.sourceReportPath||review.sourceInputPath||'').split(/[\\/]/);
    var matched=cases.find(function(item){return pathParts.includes(item.id);});
    if((review.caseId||review.id||(matched&&matched.id))!==c.id)return '';
    // sourceDraft is the old SWE-approved draft retained as metadata, never the
    // candidate judged in this positive control.
    var candidate=typeof review.reviewedDraft==='string'&&review.reviewedDraft.trim()?review.reviewedDraft:typeof review.candidate==='string'&&review.candidate.trim()?review.candidate:null;
    var approved=review.result&&review.result.approved;
    var verified=!!candidate&&!review.error&&typeof approved==='boolean';
    var verdict=verified?(approved?'PASS':'REVISE'):'未验';
    var feedback=review.result&&review.result.feedback||review.answer||'未取得最终答复。';
    var metadata={};
    Object.keys(review).forEach(function(key){if(!['reviewedDraft','candidate','sourceDraft','answer','result'].includes(key))metadata[key]=review[key];});
    return '<section class="supplement" aria-label="只替换候选的正向对照"><h3>正向对照 · Codex '+text(verdict)+'</h3><p class="supplement-intro">复用相同 context、sourceBrief、persona 与 contract，只替换候选句；未把预期判决加进输入。这是一次独立复核对照，不是聊天整轮交付或 480 秒复放恢复通过的证据。</p>'+(review.error?'<p class="run-failure">未验：'+text(readable(review.error))+'</p>':'')+'<div class="same-draft-grid"><section class="same-draft-cell"><h4>这次实际被复核的候选 · reviewedDraft / candidate</h4><div class="response-wrap"><p class="response-text">'+text(candidate||'本文件未记录实际候选，未验；不使用历史 sourceDraft 代替。')+'</p></div><p class="caption">此处明确读取 reviewedDraft 或 candidate；历史 sourceDraft 不是本次 '+text(verdict)+' 的对象。</p>'+ratings(positiveControlColumn,c.id,!candidate)+'</section><section class="same-draft-cell"><h4>Codex 原始结果：'+text(verdict)+'</h4><p class="column-subtitle">'+text(review.model||'未注明模型')+' · '+text(review.effort||'未注明 effort')+(typeof review.elapsedMs==='number'?' · '+text((review.elapsedMs/1000).toFixed(1))+' 秒':'')+'</p><p class="understanding">'+text(feedback)+'</p><p class="caption">仅替换候选：'+text(review.onlyCandidateChanged===true?'是':'记录未确认')+'；sourceBrief 不变：'+text(review.sourceBriefUnchanged===true?'是':'记录未确认')+'；源角色与日期不变：'+text(review.sourceRoleAndDateUnchanged===true?'是':'记录未确认')+'。</p></section></div><details class="record-details"><summary>来源哈希、原 sourceBrief 与对照元数据</summary><pre>'+text(JSON.stringify(metadata,null,2))+'</pre></details>'+(review.sourceDraft?'<details class="record-details"><summary>历史 sourceDraft：旧 SWE 稿，非本次被复核的候选</summary><p class="understanding">'+text(review.sourceDraft)+'</p></details>':'')+'</section>';
  }
  function correction(c){if(c.id!=='utf8-meme')return '';var review=data.recheck||{};return '<aside class="correction" aria-label="UTF-8 读图复查更正"><h3>复查更正：GPT 也会把图中文字看错</h3><p>A 初答把第三段读成 <code>E98BA1</code>，于是给出了“编码写串了”的纠错回复。下面这张真实局部图显示的是 <code>E9B8A1</code>，实际解码为“鸡”。初答四列保留原样，后来的撤回另列于此。</p><p class="code-line">原图：<code>E9 B8 A1 → 鸡（U+9E21）</code><br>A 误读：<code>E9 8B A1 → 鋡（U+92E1）</code></p>'+(data.utf8Crop?'<button class="image-button" type="button" data-image="utf8Crop" aria-label="放大 UTF-8 原图真实局部"><img src="'+data.utf8Crop+'" alt="真实局部图：E691B8 E691B8 E9B8A1 E5B7B4"></button><p class="caption">本机原图局部，仅放大查看；未重绘文字。</p>':'<p>本次目录没有附局部图，可打开完整原图核对。</p>')+'<p><strong>A 已撤回该纠错。</strong>计算 E98BA1 会得到“鋡”本身没有解决输入识别错误；原图的“摸摸鸡巴”与底部解释一致。</p><p><strong>主代理也曾未经像素核对就接受 A 的错判，这一判断已纠正。</strong>main.json 中最初的理解继续保留，不能把后来的更正倒填成当时就已确认。</p><details><summary>查看 A 的复查原文</summary><p>'+text(review.explanation||'未提供复查说明。')+'</p><p class="caption">原观察：'+text(review.observedHex)+' · 解码：'+text(review.decoded)+'</p></details></aside>';}
  function provenance(){return '<details><summary>输入、来源与能力链路说明</summary>'+['main','blindA','blindB','cleanA','cleanB'].filter(function(key){return !!data[key];}).map(function(key){return '<p class="source-inputs"><strong>'+text(data[key].agent)+'</strong><br>'+text(data[key].inputs)+'</p>';}).join('')+(data.live?'<p class="source-inputs"><strong>修改后实测</strong><br>'+text(data.live.inputs||'已载入 live-replay.json；附加字段在对应列展开。')+'</p>':'<p>没有 live-replay.json，修改后行为尚未验收。</p>')+'<p>原首轮 A/B 一次收到重叠的七例：玩偶裸发、MOD 分享和游戏分享三例的目标原答在另一例的历史消息中可见；其余四个目标答案没有出现在输入中。新隔离复测只保留三条分享与原图，没有目标原答或后续反馈。</p><p>当前生产配置为 900 秒。本页若记录 180 秒或 480 秒有界复放预算，应按各次 timeoutMs 阅读，不能称为与生产配置同值。标签或元数据更正不等于改写原模型输入、输出或失败记录。</p><p><strong>主代理报告的机械证据：</strong>真实反搜新实现返回 candidate_page；玩偶图仅得到泛泛展览候选，不能证明出处。Codex 图像识别链路已完成实际图片输入验证。主代理报告全量机械测试为 311 项通过、0 项失败、2 项跳过、2062 条断言。这些均不是群聊理解或发言分寸的保证。</p><p>原图来自本机摘录，页面直接内嵌像素，不上传图片。界面使用系统字体；未引入外部字体、图标或图片。</p><p>初始 JSON 未改写；可复用生成器仅写 report.html。</p></details>';}
  function renderCase(focus){
    var c=cases.find(function(item){return item.id===state.active;})||cases[0];
    var index=cases.indexOf(c);
    var images=c.imageRefs||[];
    var body='<div class="case-heading"><div><p class="case-index">场景 '+String(index+1).padStart(2,'0')+' / '+String(cases.length).padStart(2,'0')+' · '+kindName(c.kind)+'</p><h2 id="case-title" tabindex="-1">'+text(c.title)+'</h2></div><div class="pager"><button type="button" data-step="-1" '+(index===0?'disabled':'')+' aria-label="上一个场景">← 上一例</button><button type="button" data-step="1" '+(index===cases.length-1?'disabled':'')+' aria-label="下一个场景">下一例 →</button></div></div>';
    body+='<details class="material" open><summary>原对话与真实图片 · 作答时已出现的材料</summary><div class="context-grid'+(!images.length?' no-images':'')+'"><div class="messages">'+c.context.map(message).join('')+'</div>'+(images.length?'<div class="media-list">'+images.map(imageButton).join('')+'</div>':'')+'</div><details class="later"><summary>事后反馈 · '+c.later.length+' 条'+(c.later.length?'（展开）':'')+'</summary>'+(c.later.length?'<div class="messages">'+c.later.map(message).join('')+'</div>':'<p class="no-later">此时点未摘录到后续反馈。</p>')+'</details></details>';
    body+=correction(c)+sameDraftReview(c)+positiveControlReview(c);
    body+='<div class="comparison-label"><p class="section-label">逐列对照 · 原首轮四列保留</p><p>先看准备发送的原话，再展开理解依据；下方按钮由你判断。</p></div><div class="comparison'+(data.live?' has-live':'')+'">'+columns.map(function(col){return column(col,c);}).join('')+'</div>';
    if(!data.live)body+='<p class="file-note"><strong>修改后实测：尚未验收。</strong>当前目录未提供 live-replay.json；本页四列均不能替代修改后的真实运行结果。</p>';
    body+=isolatedRetest(c);
    body+='<div class="case-note"><label for="case-note">本例审阅备注（可选）</label><textarea id="case-note" placeholder="写下你认为它接到了什么、哪里越界，或应当怎样回应。"></textarea><p>判断与备注保存在此浏览器；导出 JSON 可带走你的审阅。</p></div><div class="file-note">原始消息与反馈按时间保留。因本次素材未包含 img-0b441734，UTF-8 例中的后续表情包仅保留引用，不代造图片。'+provenance()+'</div>';
    var content=document.getElementById('case-content');
    content.innerHTML=body;
    fillText(content);assertTextReady(content);content.dataset.caseId=c.id;
    document.getElementById('case-note').value=state.notes[c.id]||'';
    appendLiveScope(content);renderNav();updateCount();
    document.title='群聊接话审阅 · '+c.title;
    if(focus){document.getElementById('case-title').focus({preventScroll:true});if(window.matchMedia('(max-width:900px)').matches){document.getElementById('nav-box').open=false;document.getElementById('case-content').scrollIntoView({block:'start'});}}
  }
  function selectCase(id,focus){state.active=id;save();renderCase(focus);}
  document.getElementById('scene-list').addEventListener('click',function(event){var button=event.target.closest('[data-case]');if(button)selectCase(button.dataset.case,true);});
  ['search','kind-filter','review-filter'].forEach(function(id){document.getElementById(id).addEventListener(id==='search'?'input':'change',renderNav);});
  document.getElementById('case-content').addEventListener('input',function(event){if(event.target.id==='case-note'){state.notes[state.active]=event.target.value;save();}});
  document.getElementById('case-content').addEventListener('click',function(event){var rate=event.target.closest('[data-rate]');if(rate){var choices=state.judgments[state.active]||(state.judgments[state.active]={});var old=choices[rate.dataset.rate];if(old&&old.label===rate.dataset.label)delete choices[rate.dataset.rate];else choices[rate.dataset.rate]={label:rate.dataset.label,at:new Date().toISOString()};var field=rate.closest('fieldset');field.querySelectorAll('[data-rate]').forEach(function(button){var selected=choices[button.dataset.rate];button.setAttribute('aria-pressed',String(!!selected&&selected.label===button.dataset.label));});save();renderNav();return;}var step=event.target.closest('[data-step]');if(step){var index=cases.findIndex(function(c){return c.id===state.active;});var next=cases[index+Number(step.dataset.step)];if(next)selectCase(next.id,true);return;}var button=event.target.closest('[data-image]');if(button){var id=button.dataset.image;var image=id==='utf8Crop'?data.utf8Crop:data.images[id].url;document.getElementById('dialog-image').src=image;document.getElementById('dialog-image').alt=id==='utf8Crop'?'UTF-8 真实局部图':'真实原图 '+id;document.getElementById('dialog-title').textContent=id==='utf8Crop'?'UTF-8 真实局部图':'真实原图 · '+id;document.getElementById('image-dialog').showModal();}});
  document.getElementById('close-image').addEventListener('click',function(){document.getElementById('image-dialog').close();});
  document.getElementById('export').addEventListener('click',function(){var result={format:'coc-chat-understanding-review-v1',datasetDate:data.manifest.date,datasetHash:data.datasetHash,exportedAt:new Date().toISOString(),notice:'以下为用户个人审阅，非模型自评分、正确率或总体统计。',columns:reviewColumns.map(function(c){return {id:c.id,label:c.label};}),cases:cases.map(function(c){return {id:c.id,title:c.title,judgments:state.judgments[c.id]||{},note:state.notes[c.id]||''};})};var url=URL.createObjectURL(new Blob([JSON.stringify(result,null,2)],{type:'application/json;charset=utf-8'}));var anchor=document.createElement('a');anchor.href=url;anchor.download='chat-understanding-review-'+data.manifest.date+'.json';document.body.appendChild(anchor);anchor.click();anchor.remove();setTimeout(function(){URL.revokeObjectURL(url);},1000);document.getElementById('export-status').textContent='已生成审阅 JSON。';});
  var liveCount=data.live?(data.live.cases||data.live.results||[]).length:0;
  document.getElementById('live-status').textContent=data.live?(data.live.status==='running'?'修改后实测进行中，已有 '+liveCount+' / '+cases.length+' 例记录；缺项尚未验收。':'已载入 '+liveCount+' / '+cases.length+' 例修改后实测记录；理解与分寸仍待人工验收。'):'修改后实测尚未验收：未提供 live-replay.json。';
  document.getElementById('live-engine-note').hidden=!data.live;
  document.getElementById('total-cases').textContent=cases.length;
  document.getElementById('image-count').textContent=Object.keys(data.images).length;
  document.getElementById('dataset-date').textContent=data.manifest.date;
  if(window.matchMedia('(max-width:900px)').matches)document.getElementById('nav-box').open=false;
  setStorageWarning();renderCase(false);
})();
`;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#f4f5f3">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'">
<title>群聊接话 · 本地审阅</title>
<style>${css}</style>
</head>
<body>
<a class="skip" href="#case-title">跳到当前场景</a>
<div class="page">
  <header class="masthead">
    <div><p class="kicker">群聊接话 · 本地审阅</p><h1>把原话放在一起，你来判断。</h1><p class="subtitle"><time id="dataset-date"></time> · <span id="total-cases"></span> 个作答时点 · <span id="image-count"></span> 张真实原图。原对话、初答和事后复查分开保留。</p></div>
    <div class="export-area"><button id="export" class="primary" type="button">导出我的判断</button><p id="review-count" class="caption" aria-live="polite"></p><span id="export-status" class="visually-hidden" role="status"></span></div>
  </header>
  <aside class="method" aria-label="审阅边界">
    <p>这 7 例是<strong>目的抽样</strong>，并非总体统计。主代理是非盲评；原首轮 A / B 属于同模型家族，均不能充当真值。</p>
    <p>原首轮 A / B 一次收到重叠七例：<strong>玩偶裸发、MOD 分享、游戏分享</strong>的目标原答在另一例的历史消息中可见，首轮七例不是严格逐例盲测；其余四个目标答案未见于输入。三条分享的新隔离复测单独列出，原四列不被覆盖。</p>
    <p>这里也保留了 GPT 的读图错判。原首轮 A / B 对裸发玩偶与 MOD 分享都主动接话，<strong>仅换模型不能保证分寸</strong>。</p>
    <p>A / B 各自查到的 Nintendo 官方发售日均为 <strong>2026-11-05</strong>；这不验证第三方整合包。<span id="live-status" class="status-text"></span></p>
    <p id="live-engine-note" hidden>第五列按每例最新实测展示，包含不同实现与复核引擎；请逐例查看 label、engine 与保留尝试，较早的真实发言和失败仍直接保留。</p>
  </aside>
  <details class="verification-note"><summary>页面渲染未验收：未取得桌面与手机截图</summary><p>Bun + Playwright 截图与检查启动后未返回输出，已停止。自动浏览器安全审查又拒绝打开本地 file:// 报告页，理由为只允许 HTTP/HTTPS，并明确禁止绕过。桌面/手机布局、溢出、键盘、本地保存与导出尚未在实际浏览器验证。</p><p>已完成静态数据保真与脚本语法检查。声明的 CSS token 中，文字对比度最小为 5.24∶1，控件边界与焦点最小为 3.23∶1；这不代表已经取得渲染像素测量。</p></details>
  <p id="storage-warning" class="storage-warning" role="status" hidden>当前浏览器阻止本地保存。你仍可在本次打开期间标注并导出 JSON；关闭前请导出。</p>
  <p id="render-error" class="storage-warning" role="alert" hidden></p>
  <noscript><p class="storage-warning">本地场景切换与标注需要 JavaScript。当前未执行脚本，请在允许 JavaScript 的本地浏览器中打开；本页不会联网加载资源。</p></noscript>
  <div class="workspace">
    <aside class="sidebar" aria-label="场景导航与筛选">
      <details id="nav-box" class="nav-box" open><summary>场景导航与筛选</summary>
        <label class="field-label" for="search">搜索场景或原话</label><input id="search" type="search" placeholder="如：带感、发售、编码">
        <div class="filter-row"><div><label class="field-label" for="kind-filter">材料类型</label><select id="kind-filter"><option value="all">全部类型</option><option value="image">含图片</option><option value="text">纯文字</option></select></div><div><label class="field-label" for="review-filter">我的审阅</label><select id="review-filter"><option value="all">全部场景</option><option value="unreviewed">尚未标注</option><option value="reviewed">已有标注</option></select></div></div>
        <p id="nav-count" class="nav-count" aria-live="polite"></p><nav id="scene-list" class="scene-list" aria-label="选择场景"></nav>
      </details>
    </aside>
    <main id="case-content" aria-labelledby="case-title"></main>
  </div>
  <footer class="footnote">仅在本机审阅；HTML 内嵌真实图片，不发送群消息、不上传材料。群友昵称与 QQ 已化名，图内梗图保持真实像素。按钮使用 Tab 移动、Enter 或空格操作；原图窗口可按 Esc 关闭。外部来源仅在你主动点击链接时打开。</footer>
</div>
<dialog id="image-dialog" class="image-dialog" aria-labelledby="dialog-title"><header class="dialog-header"><h2 id="dialog-title">真实原图</h2><button id="close-image" type="button">关闭原图</button></header><div class="dialog-media"><img id="dialog-image" alt=""></div></dialog>
<script id="report-data" type="application/json">${dataJson}</script>
<script>${clientScript}</script>
</body>
</html>`;

await Bun.write(outputPath, html);
console.log(`已生成：${outputPath}`);
console.log(`${manifest.cases.length} 例，${Object.keys(embeddedImages).length} 张原图，${payload.live ? "含修改后实测" : "修改后尚未验收"}。`);
